import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { RoomManager } from './roomManager.js';
import {
  UserStore,
  DEFAULT_SERVER_ID,
  canMoveOrModerate,
  resolvePermissions,
  VALID_ROLES
} from './userStore.js';
import { TtsService, NEURAL_VOICES } from './ttsService.js';
import { MediaStore } from './mediaStore.js';
import { createMailer, buildVerificationEmail } from './mailer.js';
import { PendingRegistrations, maskEmail } from './registration.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, 'config.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function safeDecodeUriComponent(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function pipeFileToResponse(filePath, res, opts = undefined) {
  const readStream = fs.createReadStream(filePath, opts);
  const cleanup = () => {
    if (!readStream.destroyed) readStream.destroy();
  };
  res.once('close', cleanup);
  readStream.once('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  readStream.pipe(res);
}

function extractClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function readJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendHttpJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Filename',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function hasActorPermission(actor, permKey) {
  if (!actor) return false;
  if (actor.role === 'admin') return true;
  if (actor.role && actor.role !== 'user') return Boolean(actor.permissions?.[permKey]);
  return false;
}

function extractInviteCode(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    if (/^(https?|openspeak):\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      const q = parsed.searchParams.get('convite') || parsed.searchParams.get('invite');
      if (q) return q.trim();
      const segs = parsed.pathname.split('/').filter(Boolean);
      if (segs.length >= 2 && /^(invite|convite)$/i.test(segs[0])) {
        return segs[1].trim();
      }
    }
  } catch {}
  return trimmed.replace(/^.*(?:convite|invite)=/i, '').split(/[&#\s]/)[0].trim();
}

export function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  }

  const configuredToken = (process.env.ADMIN_TOKEN || fileConfig.adminToken || '').trim();
  const iceServers = Array.isArray(fileConfig.iceServers)
    ? [...fileConfig.iceServers]
    : [{ urls: 'stun:stun.l.google.com:19302' }];

  if (process.env.TURN_URLS) {
    iceServers.push({
      urls: process.env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined
    });
  }

  const usersFilePath =
    process.env.USERS_FILE_PATH !== undefined
      ? process.env.USERS_FILE_PATH
      : fileConfig.usersFilePath !== undefined
        ? fileConfig.usersFilePath
        : 'data/users.json';

  return {
    serverName: process.env.SERVER_NAME || fileConfig.serverName || 'Ricardinho Speak Server',
    host: process.env.HOST || fileConfig.host || '0.0.0.0',
    port: process.env.PORT !== undefined ? Number(process.env.PORT) : (fileConfig.port ?? 3000),
    adminToken: configuredToken || `os-${crypto.randomBytes(4).toString('hex')}`,
    inviteCode: (process.env.INVITE_CODE || fileConfig.inviteCode || '').trim(),
    databaseUrl: (process.env.DATABASE_URL || fileConfig.databaseUrl || '').trim(),
    sessionSecret: (process.env.SESSION_SECRET || fileConfig.sessionSecret || '').trim(),
    usersFilePath: usersFilePath ? path.resolve(ROOT_DIR, usersFilePath) : null,
    bootstrapAdmin:
      process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD
        ? { username: process.env.ADMIN_USERNAME, password: process.env.ADMIN_PASSWORD }
        : fileConfig.bootstrapAdmin || null,
    maxUsersPerChannel: fileConfig.maxUsersPerChannel ?? 16,
    // E-mail é salvo no cadastro (para recuperação futura de senha), sem exigir código por padrão.
    // Se um dia quiser ativar confirmação por código novamente, basta definir REQUIRE_EMAIL_VERIFICATION=true.
    requireEmailVerification:
      process.env.REQUIRE_EMAIL_VERIFICATION !== undefined
        ? process.env.REQUIRE_EMAIL_VERIFICATION === 'true'
        : Boolean(fileConfig.requireEmailVerification),
    requireEmailOnRegister:
      process.env.REQUIRE_EMAIL_ON_REGISTER !== undefined
        ? process.env.REQUIRE_EMAIL_ON_REGISTER !== 'false'
        : fileConfig.requireEmailOnRegister !== false,
    // Política de senha forte (desative com STRONG_PASSWORDS=false)
    strongPasswords:
      process.env.STRONG_PASSWORDS !== undefined
        ? process.env.STRONG_PASSWORDS !== 'false'
        : fileConfig.strongPasswords !== false,
    tls: fileConfig.tls || { enabled: false, certPath: '', keyPath: '' },
    iceServers,
    defaultChannels: fileConfig.defaultChannels
  };
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function createOpenSpeakServer(overrides = {}) {
  const config = { ...loadConfig(), ...overrides };
  const roomManager = new RoomManager(config);
  const userStore = new UserStore({
    databaseUrl: config.databaseUrl,
    filePath: config.usersFilePath,
    sessionSecret: config.sessionSecret,
    sessionTtlMs: config.sessionTtlMs,
    adminToken: config.adminToken,
    inviteCode: config.inviteCode,
    bootstrapAdmin: config.bootstrapAdmin,
    defaultServerName: config.serverName,
    strongPasswords: config.strongPasswords !== false
  });
  const mailer = overrides.mailer || createMailer();
  const pendingRegistrations = new PendingRegistrations();
  const failedLogins = new Map(); // ip -> [timestamps]
  const isLoginThrottled = (ip) => {
    const now = Date.now();
    const hits = (failedLogins.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
    failedLogins.set(ip, hits);
    return hits.length >= 10;
  };
  const registerFailedLogin = (ip) => {
    const hits = failedLogins.get(ip) || [];
    hits.push(Date.now());
    failedLogins.set(ip, hits);
  };

  async function sendVerificationCode(email, code, nickname) {
    const mail = buildVerificationEmail({ code, nickname, minutes: 10 });
    if (mailer.configured) {
      await mailer.send({ to: email, ...mail });
      return true;
    }
    // Sem provedor configurado: em produção (Render) bloqueia; localmente mostra o código no console
    if (process.env.RENDER) {
      throw Object.assign(new Error('EMAIL_NOT_CONFIGURED'), { code: 'EMAIL_NOT_CONFIGURED' });
    }
    console.log(`📧 [DEV] Código de confirmação para ${email}: ${code}`);
    return true;
  }
  const ttsService = new TtsService();
  const mediaDirPath =
    overrides.mediaDirPath !== undefined
      ? overrides.mediaDirPath
      : path.join(ROOT_DIR, 'data', 'media');
  const mediaStore = new MediaStore({
    dirPath: mediaDirPath,
    ttlMs: overrides.mediaTtlMs,
    onExpire: (id) => roomManager.pruneExpiredMedia(id)
  });
  const socketsByUserId = new Map();
  const helloLocksByUser = new Map();
  const sessionProbeTimeoutMs = Math.max(50, Number(config.sessionProbeTimeoutMs) || 1200);
  const heartbeatIntervalMs = Math.max(50, Number(config.heartbeatIntervalMs) || 15000);
  const maxMissedHeartbeats = Math.max(1, Number(config.maxMissedHeartbeats) || 2);

  function withUserHelloLock(username, task) {
    const key = String(username || '').toLowerCase();
    const prev = helloLocksByUser.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(task);
    const wrapped = run.finally(() => {
      if (helloLocksByUser.get(key) === wrapped) {
        helloLocksByUser.delete(key);
      }
    });
    helloLocksByUser.set(key, wrapped);
    return run;
  }

  function probeSocketAlive(sock, timeoutMs = sessionProbeTimeoutMs) {
    return new Promise((resolve) => {
      if (!sock || sock.readyState !== WebSocket.OPEN) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (alive) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.off('pong', onAlive);
        sock.off('message', onAlive);
        sock.off('close', onDead);
        sock.off('error', onDead);
        resolve(alive);
      };
      const onAlive = () => done(true);
      const onDead = () => done(false);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      sock.once('pong', onAlive);
      sock.once('message', onAlive);
      sock.once('close', onDead);
      sock.once('error', onDead);
      try {
        sock.ping();
        sendJson(sock, { type: 'session-probe', ts: Date.now() });
      } catch {
        done(false);
      }
    });
  }

  const handleHttpRequest = async (req, res) => {
    try {
      await routeHttpRequest(req, res);
    } catch (err) {
      if (isMainModule) {
        console.error('[HTTP] Erro interno:', err?.message || err);
      }
      if (!res.headersSent) {
        sendHttpJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', error: 'Erro interno no servidor.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const routeHttpRequest = async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Filename',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/api/health') {
      const state = roomManager.getPublicState(DEFAULT_SERVER_ID);
      sendHttpJson(res, 200, {
        status: 'ok',
        app: 'Ricardinho Speak',
        serverName: config.serverName,
        authRequired: true,
        requireInviteCode: Boolean(config.inviteCode),
        emailVerification: Boolean(config.requireEmailVerification),
        requireEmail: config.requireEmailOnRegister !== false,
        strongPasswords: config.strongPasswords !== false,
        storageType: userStore.storageType,
        users: roomManager.users.size,
        channels: state.channels.length,
        servers: userStore.servers.size
      });
      return;
    }

    if (reqUrl.pathname.startsWith('/api/invites/') && req.method === 'GET') {
      const decoded = safeDecodeUriComponent(reqUrl.pathname.slice('/api/invites/'.length));
      if (decoded === null) {
        sendHttpJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'Link de convite malformado.' });
        return;
      }
      const code = decoded.trim();
      const srv = userStore.getServerByInvite(code);
      if (!srv) {
        sendHttpJson(res, 404, { ok: false, code: 'INVALID_INVITE', error: 'Convite não encontrado.' });
        return;
      }
      sendHttpJson(res, 200, {
        ok: true,
        server: {
          id: srv.id,
          name: srv.name,
          icon: srv.icon || '',
          description: srv.description || '',
          themeColor: srv.themeColor || '',
          inviteCode: srv.inviteCode,
          memberCount: userStore.memberships.get(srv.id)?.size || 0,
          onlineCount: roomManager.getServerOnlineCount(srv.id)
        }
      });
      return;
    }

    if (reqUrl.pathname === '/api/updates/latest.json' && req.method === 'GET') {
      const repo = (process.env.GITHUB_REPO || 'rvandre13/ricardinho-speak').trim();
      const ghToken = (process.env.GITHUB_TOKEN || '').trim();
      const headers = {
        'User-Agent': 'Open-Speak-Updater',
        Accept: 'application/vnd.github+json'
      };
      if (ghToken) headers.Authorization = `Bearer ${ghToken}`;

      try {
        const relRes = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
        if (!relRes.ok) {
          sendHttpJson(res, 404, { ok: false, error: 'Nenhuma release acessível encontrada.' });
          return;
        }
        const release = await relRes.json();
        const manifestAsset = (release.assets || []).find((a) => a.name === 'latest.json');
        if (!manifestAsset) {
          sendHttpJson(res, 404, { ok: false, error: 'latest.json não publicado nesta release.' });
          return;
        }
        const assetRes = await fetch(manifestAsset.url, {
          headers: { ...headers, Accept: 'application/octet-stream' }
        });
        if (!assetRes.ok) {
          sendHttpJson(res, 502, { ok: false, error: 'Falha ao ler latest.json da release.' });
          return;
        }
        const manifest = await assetRes.json();
        // Se o repositório for privado (com GITHUB_TOKEN), redireciona o download do .exe pelo nosso proxy autenticado
        if (ghToken && manifest?.platforms?.['windows-x86_64']) {
          const proto = req.headers['x-forwarded-proto'] || protocol;
          const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
          manifest.platforms['windows-x86_64'].url = `${proto}://${hostHeader}/api/updates/download`;
        }
        sendHttpJson(res, 200, manifest);
      } catch (err) {
        sendHttpJson(res, 502, { ok: false, error: err?.message || 'Erro ao consultar atualizações.' });
      }
      return;
    }

    if (reqUrl.pathname === '/api/updates/download' && req.method === 'GET') {
      const repo = (process.env.GITHUB_REPO || 'rvandre13/ricardinho-speak').trim();
      const ghToken = (process.env.GITHUB_TOKEN || '').trim();
      const headers = {
        'User-Agent': 'Open-Speak-Updater',
        Accept: 'application/vnd.github+json'
      };
      if (ghToken) headers.Authorization = `Bearer ${ghToken}`;

      try {
        const relRes = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
        if (!relRes.ok) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const release = await relRes.json();
        const exeAsset =
          (release.assets || []).find((a) => a.name === 'Ricardinho-Speak-Installer.exe') ||
          (release.assets || []).find((a) => a.name === 'Open-Speak-Installer.exe');
        if (!exeAsset) {
          res.writeHead(404);
          res.end('Installer Not Found');
          return;
        }
        const binRes = await fetch(exeAsset.url, {
          headers: { ...headers, Accept: 'application/octet-stream' }
        });
        if (!binRes.ok) {
          res.writeHead(502);
          res.end('Download Failed');
          return;
        }
        const contentLength = binRes.headers.get('content-length');
        const outHeaders = {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${exeAsset.name}"`
        };
        if (contentLength) outHeaders['Content-Length'] = contentLength;
        res.writeHead(200, outHeaders);
        if (binRes.body) {
          pipeline(Readable.fromWeb(binRes.body), res, () => {});
        } else {
          res.end();
        }
      } catch {
        res.writeHead(502);
        res.end('Proxy Error');
      }
      return;
    }

    if (reqUrl.pathname === '/api/tts/voices' && req.method === 'GET') {
      sendHttpJson(res, 200, { ok: true, voices: NEURAL_VOICES });
      return;
    }

    if (reqUrl.pathname === '/api/media/upload' && req.method === 'POST') {
      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const account = userStore.verifySessionToken(token);
      if (!account) {
        sendHttpJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: 'Faça login para enviar arquivos.' });
        return;
      }

      let rawFilename = '';
      try {
        rawFilename = decodeURIComponent(String(req.headers['x-filename'] || ''));
      } catch {
        rawFilename = String(req.headers['x-filename'] || '');
      }

      const saved = await mediaStore.saveFromStream(req, {
        contentType: req.headers['content-type'] || '',
        filename: rawFilename
      });
      if (!saved.ok) {
        sendHttpJson(res, saved.status || 400, { ok: false, code: saved.code, error: saved.error });
        return;
      }
      sendHttpJson(res, 200, { ok: true, media: saved.media });
      return;
    }

    if (reqUrl.pathname.startsWith('/api/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const mediaId = reqUrl.pathname.slice('/api/media/'.length).replace(/[^a-f0-9]/gi, '');
      const entry = mediaStore.get(mediaId);
      if (!entry) {
        res.writeHead(410, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end('Mídia expirada ou não encontrada (arquivos duram 24h).');
        return;
      }

      const fileSize = entry.size;
      const rangeHeader = req.headers.range;
      if (rangeHeader && typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
        const [startStr, endStr] = rangeHeader.replace(/^bytes=/, '').split('-');
        const start = Math.max(0, Number.parseInt(startStr, 10) || 0);
        const end = endStr ? Math.min(fileSize - 1, Number.parseInt(endStr, 10)) : fileSize - 1;
        if (start >= fileSize || end < start) {
          res.writeHead(416, {
            'Content-Range': `bytes */${fileSize}`,
            'Access-Control-Allow-Origin': '*'
          });
          res.end();
          return;
        }
        const chunkSize = end - start + 1;
        res.writeHead(206, {
          'Content-Type': entry.mime,
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'private, max-age=3600'
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        pipeFileToResponse(entry.filePath, res, { start, end });
        return;
      }

      res.writeHead(200, {
        'Content-Type': entry.mime,
        'Content-Length': fileSize,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'private, max-age=3600'
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeFileToResponse(entry.filePath, res);
      return;
    }

    if (reqUrl.pathname === '/api/tts' && req.method === 'GET') {
      const text = reqUrl.searchParams.get('text') || '';
      const voice = reqUrl.searchParams.get('voice') || '';
      if (!text.trim()) {
        sendHttpJson(res, 400, { ok: false, error: 'Texto vazio.' });
        return;
      }
      try {
        const audioBuf = await ttsService.synthesize(text, voice);
        if (!audioBuf || !audioBuf.length) {
          sendHttpJson(res, 502, { ok: false, error: 'Falha ao gerar voz neural.' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': audioBuf.length,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=86400'
        });
        res.end(audioBuf);
      } catch (err) {
        sendHttpJson(res, 502, { ok: false, error: err?.message || 'Erro no serviço de voz neural.' });
      }
      return;
    }

    if (reqUrl.pathname === '/api/auth/register' && req.method === 'POST') {
      if (config.requireEmailVerification) {
        sendHttpJson(res, 400, {
          ok: false,
          code: 'EMAIL_VERIFICATION_REQUIRED',
          error: 'Atualize o Ricardinho Speak para a versão mais recente: é necessário confirmar o e-mail para criar conta.'
        });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = await userStore.register({
          username: body.username,
          nickname: body.nickname,
          email: body.email,
          password: body.password,
          confirmPassword: body.confirmPassword,
          adminToken: body.adminToken,
          inviteCode: body.inviteCode,
          requireEmail: config.requireEmailOnRegister !== false
        });
        if (!result.ok) {
          sendHttpJson(res, 400, result);
          return;
        }
        sendHttpJson(res, 201, result);
      } catch {
        sendHttpJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'Requisição inválida.' });
      }
      return;
    }

    // Compatibilidade: se um cliente antigo (v3.1.0/v3.1.1) chamar /register/start quando a
    // confirmação por código está desativada, cria a conta direto com o e-mail salvo sem erro!
    if (reqUrl.pathname === '/api/auth/register/start' && req.method === 'POST') {
      const ip = extractClientIp(req);
      try {
        const body = await readJsonBody(req);
        if (!config.requireEmailVerification) {
          const result = await userStore.register({
            username: body.username,
            nickname: body.nickname,
            email: body.email,
            password: body.password,
            confirmPassword: body.confirmPassword,
            adminToken: body.adminToken,
            inviteCode: body.inviteCode,
            requireEmail: config.requireEmailOnRegister !== false
          });
          if (!result.ok) {
            sendHttpJson(res, 400, result);
            return;
          }
          sendHttpJson(res, 201, result);
          return;
        }
        if (!pendingRegistrations.hitIp(ip, 8)) {
          sendHttpJson(res, 429, {
            ok: false,
            code: 'RATE_LIMITED',
            error: 'Muitas tentativas de cadastro. Aguarde alguns minutos.'
          });
          return;
        }
        const prep = userStore.prepareRegistration({
          username: body.username,
          nickname: body.nickname,
          email: body.email,
          password: body.password,
          confirmPassword: body.confirmPassword,
          adminToken: body.adminToken,
          inviteCode: body.inviteCode,
          requireEmail: true
        });
        if (!prep.ok) {
          sendHttpJson(res, 400, prep);
          return;
        }
        if (pendingRegistrations.isUsernameReserved(prep.key, prep.email)) {
          sendHttpJson(res, 400, {
            ok: false,
            code: 'USERNAME_TAKEN',
            error: 'Este nome de usuário está aguardando confirmação de outro cadastro.'
          });
          return;
        }
        const allowed = pendingRegistrations.canSend(prep.email);
        if (!allowed.ok) {
          sendHttpJson(res, 429, allowed);
          return;
        }
        const code = pendingRegistrations.create(prep);
        try {
          await sendVerificationCode(prep.email, code, prep.nickname);
        } catch (err) {
          pendingRegistrations.byEmail.delete(prep.email);
          if (err?.code === 'EMAIL_NOT_CONFIGURED') {
            sendHttpJson(res, 503, {
              ok: false,
              code: 'EMAIL_NOT_CONFIGURED',
              error: 'Cadastro temporariamente indisponível: o envio de e-mails ainda não foi configurado no servidor.'
            });
          } else {
            console.warn('Falha ao enviar e-mail de confirmação:', err?.message || err);
            sendHttpJson(res, 502, {
              ok: false,
              code: 'EMAIL_SEND_FAILED',
              error: 'Não foi possível enviar o e-mail de confirmação. Confira o endereço e tente novamente.'
            });
          }
          return;
        }
        sendHttpJson(res, 200, {
          ok: true,
          pending: true,
          email: prep.email,
          maskedEmail: maskEmail(prep.email),
          expiresInSec: 600,
          resendInSec: 60
        });
      } catch {
        sendHttpJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'Requisição inválida.' });
      }
      return;
    }

    // Etapa 2 do cadastro: confere o código e cria a conta
    if (reqUrl.pathname === '/api/auth/register/verify' && req.method === 'POST') {
      const ip = extractClientIp(req);
      try {
        const body = await readJsonBody(req);
        if (!pendingRegistrations.hitIp(`verify:${ip}`, 20)) {
          sendHttpJson(res, 429, { ok: false, code: 'RATE_LIMITED', error: 'Muitas tentativas. Aguarde alguns minutos.' });
          return;
        }
        const email = String(body.email || '').trim().toLowerCase();
        const check = pendingRegistrations.verify(email, body.code);
        if (!check.ok) {
          sendHttpJson(res, 400, check);
          return;
        }
        const result = await userStore.createAccountFromRegistration(check.prep, { emailVerified: true });
        if (!result.ok) {
          sendHttpJson(res, 400, result);
          return;
        }
        sendHttpJson(res, 201, result);
      } catch {
        sendHttpJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'Requisição inválida.' });
      }
      return;
    }

    // Reenvio do código (com intervalo mínimo de 60s)
    if (reqUrl.pathname === '/api/auth/register/resend' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const allowed = pendingRegistrations.canSend(email);
        if (!allowed.ok) {
          sendHttpJson(res, 429, allowed);
          return;
        }
        const again = pendingRegistrations.resend(email);
        if (!again) {
          sendHttpJson(res, 400, {
            ok: false,
            code: 'CODE_EXPIRED',
            error: 'Cadastro expirado. Preencha os dados novamente.'
          });
          return;
        }
        try {
          await sendVerificationCode(email, again.code, again.prep.nickname);
        } catch {
          sendHttpJson(res, 502, { ok: false, code: 'EMAIL_SEND_FAILED', error: 'Não foi possível reenviar o e-mail.' });
          return;
        }
        sendHttpJson(res, 200, { ok: true, maskedEmail: maskEmail(email), resendInSec: 60 });
      } catch {
        sendHttpJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'Requisição inválida.' });
      }
      return;
    }

    if (reqUrl.pathname === '/api/auth/login' && req.method === 'POST') {
      const ip = extractClientIp(req);
      if (isLoginThrottled(ip)) {
        sendHttpJson(res, 429, {
          ok: false,
          code: 'RATE_LIMITED',
          error: 'Muitas tentativas de login erradas. Aguarde 15 minutos.'
        });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = userStore.login({
          username: body.username,
          password: body.password
        });
        if (!result.ok) {
          registerFailedLogin(ip);
          sendHttpJson(res, 401, result);
          return;
        }
        sendHttpJson(res, 200, result);
      } catch {
        sendHttpJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'Requisição inválida.' });
      }
      return;
    }

    if (reqUrl.pathname === '/api/auth/disconnect' && req.method === 'POST') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        body = {};
      }
      const authHeader = String(req.headers.authorization || '');
      const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const token = headerToken || (typeof body.token === 'string' ? body.token.trim() : '');
      const account = userStore.verifySessionToken(token);
      if (!account) {
        sendHttpJson(res, 200, { ok: true, disconnected: 0 });
        return;
      }
      const reqInstanceId = typeof body.clientInstanceId === 'string' ? body.clientInstanceId.trim().slice(0, 64) : '';
      const isLogout = Boolean(body.logout);
      let disconnected = 0;
      const matches = roomManager.findUsersByUsername(account.username);
      for (const existing of matches) {
        const meta = roomManager.getUserConnectionMeta(existing.id);
        if (isLogout || (reqInstanceId && meta?.clientInstanceId === reqInstanceId)) {
          evictUserSession(existing.id, { closeCode: 1000, closeReason: 'Client disconnected' });
          disconnected++;
        }
      }
      sendHttpJson(res, 200, { ok: true, disconnected });
      return;
    }

    if (reqUrl.pathname === '/api/auth/me' && req.method === 'GET') {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const user = userStore.verifySessionToken(token);
      if (!user) {
        sendHttpJson(res, 401, { ok: false, code: 'INVALID_SESSION', error: 'Sessão expirada.' });
        return;
      }
      sendHttpJson(res, 200, { ok: true, user: { ...user, ...(userStore.getAccountPrivate(user.username) || {}) } });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let relativePath = safeDecodeUriComponent(reqUrl.pathname);
    if (relativePath === null) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (relativePath === '/') relativePath = '/index.html';
    if (relativePath === '/join') relativePath = '/join.html';

    const resolvedPath = path.resolve(PUBLIC_DIR, `.${relativePath}`);
    const relFromPublic = path.relative(PUBLIC_DIR, resolvedPath);
    if (relFromPublic.startsWith('..') || path.isAbsolute(relFromPublic)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(resolvedPath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache'
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      pipeFileToResponse(resolvedPath, res);
    });
  };

  let server;
  let protocol = 'http';

  if (config.tls?.enabled && config.tls.certPath && config.tls.keyPath) {
    const cert = fs.readFileSync(path.resolve(ROOT_DIR, config.tls.certPath));
    const key = fs.readFileSync(path.resolve(ROOT_DIR, config.tls.keyPath));
    server = https.createServer({ cert, key }, handleHttpRequest);
    protocol = 'https';
  } else {
    server = http.createServer(handleHttpRequest);
  }

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  function buildAllServersPayload() {
    return userStore.listAllServersDetailed(
      (sid) => roomManager.getServerOnlineCount(sid),
      (sid) =>
        Array.from(roomManager.channels.values()).filter(
          (ch) => (ch.serverId || DEFAULT_SERVER_ID) === sid && !ch.isCategory
        ).length
    );
  }

  function broadcastServer(serverId, payload, excludeUserId = null) {
    if (!serverId) return;
    const sid = String(serverId);
    const serialized = JSON.stringify(payload);
    for (const uid of roomManager.getServerViewingUserIds(sid)) {
      if (uid === excludeUserId) continue;
      const client = socketsByUserId.get(uid);
      if (client && client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  function broadcastChannel(channelId, payload, excludeUserId = null) {
    const peers = roomManager.getChannelPeers(channelId, excludeUserId);
    const serialized = JSON.stringify(payload);
    for (const uid of peers) {
      const client = socketsByUserId.get(uid);
      if (client && client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  function broadcastState(serverId = null) {
    if (!serverId) return;
    const sid = String(serverId);
    broadcastServer(sid, { type: 'state', state: roomManager.getPublicState(sid) });
  }

  function evictUserSession(
    targetUserId,
    { replacePayload = null, closeCode = 4009, closeReason = 'Session replaced' } = {}
  ) {
    const oldWs = socketsByUserId.get(targetUserId) || null;
    socketsByUserId.delete(targetUserId);
    const removed = roomManager.removeUser(targetUserId);
    if (removed) {
      if (removed.previousChannelId) {
        if (removed.hadScreenShare) {
          broadcastChannel(removed.previousChannelId, {
            type: 'screen-share-stopped',
            userId: targetUserId,
            channelId: removed.previousChannelId
          });
        }
        broadcastChannel(removed.previousChannelId, {
          type: 'peer-left',
          channelId: removed.previousChannelId,
          userId: targetUserId,
          nickname: removed.user.nickname
        });
      }
      broadcastState(removed.serverId);
      if (removed.voiceServerId && removed.voiceServerId !== removed.serverId) {
        broadcastState(removed.voiceServerId);
      }
    }
    if (oldWs) {
      if (replacePayload && oldWs.readyState === WebSocket.OPEN) {
        sendJson(oldWs, replacePayload);
      }
      if (oldWs.readyState === WebSocket.OPEN || oldWs.readyState === WebSocket.CONNECTING) {
        try {
          oldWs.close(closeCode, closeReason);
        } catch {}
      }
    }
    return removed;
  }

  async function resolveSessionConflicts(
    username,
    { currentClientType, currentClientInstanceId, clientIp, forceTakeover = false, verifyLiveness = true }
  ) {
    const existingUsers = roomManager.findUsersByUsername(username);
    if (!existingUsers.length) return { conflict: null };

    const candidates = [];
    for (const existing of existingUsers) {
      const sock = socketsByUserId.get(existing.id);
      const meta = roomManager.getUserConnectionMeta(existing.id);
      const isOpen = Boolean(sock && sock.readyState === WebSocket.OPEN);

      // 1) Socket já fechado/morto -> remove silenciosamente com código 4000 (não dispara overlay de expulsão)
      if (!isOpen) {
        evictUserSession(existing.id, { closeCode: 4000, closeReason: 'Stale session replaced' });
        continue;
      }

      // 2) Mesma aba / mesmo app Desktop reconectando após oscilação ou fechamento rápido -> substitui sem conflito
      if (
        currentClientInstanceId &&
        meta?.clientInstanceId &&
        meta.clientInstanceId === currentClientInstanceId
      ) {
        evictUserSession(existing.id, { closeCode: 4000, closeReason: 'Same instance reconnected' });
        continue;
      }

      candidates.push({ user: existing, meta, sock });
    }

    if (!candidates.length) return { conflict: null };

    // 3) Antes de bloquear com session-conflict, faz sondagem ativa (ping/pong real) nos sockets suspeitos
    // para eliminar 100% de falsos bloqueios por sockets zumbis/meio-abertos (app fechado abruptamente, crash, proxy Render).
    let liveConflicts = candidates;
    if (!forceTakeover && verifyLiveness) {
      const checked = await Promise.all(
        candidates.map(async (entry) => ({
          entry,
          alive: await probeSocketAlive(entry.sock, sessionProbeTimeoutMs)
        }))
      );
      liveConflicts = [];
      for (const { entry, alive } of checked) {
        if (!alive) {
          evictUserSession(entry.user.id, { closeCode: 4000, closeReason: 'Unresponsive ghost session evicted' });
          try {
            entry.sock.terminate();
          } catch {}
        } else if (roomManager.users.has(entry.user.id) && entry.sock.readyState === WebSocket.OPEN) {
          liveConflicts.push(entry);
        }
      }
      if (!liveConflicts.length) return { conflict: null };
    }

    if (!forceTakeover) {
      const primary = liveConflicts[0];
      const existingClientType = liveConflicts.some((c) => c.meta?.clientType === 'desktop')
        ? 'desktop'
        : primary.meta?.clientType || 'web';
      const inVoiceChannel = liveConflicts.some((c) => Boolean(c.user.channelId));
      const sameIp = liveConflicts.some((c) => Boolean(c.meta?.ip && c.meta.ip === clientIp));

      let message;
      if (existingClientType === 'desktop' && currentClientType === 'web') {
        message =
          'Sua conta já está conectada no Aplicativo Desktop. Não é permitido ficar logado no aplicativo e no navegador ao mesmo tempo.';
      } else if (existingClientType === 'web' && currentClientType === 'desktop') {
        message =
          'Sua conta já está conectada no Navegador. Não é permitido ficar logado no aplicativo e no navegador ao mesmo tempo.';
      } else if (existingClientType === 'desktop') {
        message =
          'Sua conta já está conectada no Aplicativo Desktop em outro dispositivo. Não é permitido ficar logado em dois lugares ao mesmo tempo.';
      } else {
        message =
          'Sua conta já está conectada em outro Navegador ou aba. Não é permitido ficar logado em dois lugares ao mesmo tempo.';
      }

      return {
        conflict: {
          type: 'session-conflict',
          code: 'ACCOUNT_ALREADY_CONNECTED',
          username,
          existingClientType,
          currentClientType,
          sameClientType: existingClientType === currentClientType,
          sameIp,
          inVoiceChannel,
          activeCount: liveConflicts.length,
          message
        }
      };
    }

    // forceTakeover === true: derruba imediatamente todas as sessões anteriores antes de aceitar a nova
    for (const { user: oldUser, meta } of liveConflicts) {
      const oldType = meta?.clientType || 'web';
      const sameIp = Boolean(meta?.ip && meta.ip === clientIp);
      const shouldCloseDesktop = oldType === 'desktop' && currentClientType === 'web';
      evictUserSession(oldUser.id, {
        replacePayload: {
          type: 'session-replaced',
          code: 'SESSION_REPLACED',
          replacedBy: currentClientType,
          sameIp,
          closeDesktopApp: shouldCloseDesktop,
          message:
            currentClientType === 'desktop'
              ? 'Sua conta foi conectada no Aplicativo Desktop. Esta sessão foi encerrada porque só é permitido 1 acesso por vez.'
              : 'Sua conta foi conectada em um Navegador. Esta sessão foi encerrada porque só é permitido 1 acesso por vez.'
        },
        closeCode: 4009,
        closeReason: 'Session replaced'
      });
    }

    return { conflict: null };
  }

  function getFallbackServerId(username, excludeServerId = null) {
    const list = userStore.getUserServers(username);
    const next = list.find((s) => s.id !== excludeServerId);
    return next ? next.id : null;
  }

  function switchUserToServer(
    ws,
    uid,
    username,
    clientIp,
    targetServerId,
    { channelId = null, password = '', notice = '', disconnectVoice = false } = {}
  ) {
    if (!targetServerId) {
      const sw = roomManager.switchServer(uid, null, {
        role: 'user',
        roleName: 'Usuário',
        roleColor: '',
        permissions: resolvePermissions('user'),
        disconnectVoice
      });
      if (!sw.ok) return false;
      if (sw.voiceChanged && sw.previousChannelId) {
        broadcastChannel(
          sw.previousChannelId,
          { type: 'peer-left', channelId: sw.previousChannelId, userId: uid, nickname: sw.user.nickname },
          uid
        );
      }
      if (sw.previousServerId) broadcastState(sw.previousServerId);
      if (sw.previousVoiceServerId && sw.previousVoiceServerId !== sw.previousServerId) {
        broadcastState(sw.previousVoiceServerId);
      }
      const userServers = userStore.getUserServers(username);
      const voiceSrv = sw.voiceServerId ? userStore.getServer(sw.voiceServerId) : null;
      sendJson(ws, {
        type: 'server-switched',
        activeServerId: null,
        activeServer: null,
        serverName: '',
        role: 'user',
        roleName: 'Usuário',
        roleColor: '',
        permissions: resolvePermissions('user'),
        serverRoles: [],
        voiceChanged: Boolean(sw.voiceChanged),
        voiceServerId: sw.voiceServerId || null,
        voiceServerName: voiceSrv?.name || '',
        currentChannelId: sw.channelId || null,
        channelName: sw.channelName || null,
        channelMuted: Boolean(sw.channelMuted),
        channelAfk: Boolean(sw.channelAfk),
        peers: sw.peers,
        messages: sw.messages,
        passwordRequiredChannel: null,
        state: { serverId: null, channels: [], totalUsers: 0 },
        servers: userServers,
        notice
      });
      return true;
    }

    const srv = userStore.getServer(targetServerId);
    if (!srv) {
      sendJson(ws, { type: 'error', code: 'SERVER_NOT_FOUND', message: 'Servidor não encontrado.' });
      return false;
    }
    const srvBan = userStore.getServerBan(targetServerId, clientIp);
    if (srvBan) {
      sendJson(ws, {
        type: 'error',
        code: 'BANNED_FROM_SERVER',
        message: `Você está banido de "${srv.name}": ${srvBan.reason}`
      });
      return false;
    }
    const member = userStore.getServerMember(targetServerId, username);
    if (!member) {
      sendJson(ws, {
        type: 'error',
        code: 'NOT_A_MEMBER',
        message: 'Você não faz parte deste servidor. Use um link de convite para entrar.'
      });
      return false;
    }

    roomManager.ensureServer(targetServerId);
    const sw = roomManager.switchServer(uid, targetServerId, {
      role: member.role,
      roleName: member.roleName,
      roleColor: member.roleColor,
      permissions: member.permissions,
      channelId,
      password,
      disconnectVoice
    });
    if (!sw.ok) {
      sendJson(ws, { type: 'error', code: sw.code, message: sw.error });
      return false;
    }

    if (sw.voiceChanged) {
      if (sw.previousChannelId && sw.previousChannelId !== sw.channelId) {
        broadcastChannel(
          sw.previousChannelId,
          { type: 'peer-left', channelId: sw.previousChannelId, userId: uid, nickname: sw.user.nickname },
          uid
        );
      }
      if (sw.channelId) {
        broadcastChannel(
          sw.channelId,
          { type: 'peer-joined', channelId: sw.channelId, user: sw.user },
          uid
        );
      }
    }

    if (sw.previousServerId && sw.previousServerId !== targetServerId) {
      broadcastState(sw.previousServerId);
    }
    if (sw.previousVoiceServerId && sw.previousVoiceServerId !== targetServerId && sw.previousVoiceServerId !== sw.previousServerId) {
      broadcastState(sw.previousVoiceServerId);
    }
    broadcastState(targetServerId);

    const userServers = userStore.getUserServers(username);
    const activeSrvInfo = userServers.find((s) => s.id === targetServerId) || {
      id: srv.id,
      name: srv.name,
      icon: srv.icon || '',
      inviteCode: srv.inviteCode,
      afkEnabled: Boolean(srv.afkEnabled),
      afkTimeoutMinutes: Math.max(1, Math.min(240, Number(srv.afkTimeoutMinutes) || 10)),
      afkChannelId: srv.afkChannelId || null,
      isMain: srv.id === DEFAULT_SERVER_ID,
      isOwner: srv.ownerUsername.toLowerCase() === username.toLowerCase(),
      role: member.role,
      permissions: member.permissions
    };

    const voiceSrv = sw.voiceServerId ? userStore.getServer(sw.voiceServerId) : null;

    sendJson(ws, {
      type: 'server-switched',
      activeServerId: targetServerId,
      activeServer: activeSrvInfo,
      serverName: srv.name,
      role: member.role,
      roleName: member.roleName,
      roleColor: member.roleColor,
      permissions: member.permissions,
      serverRoles: userStore.listServerRoles(targetServerId),
      voiceChanged: Boolean(sw.voiceChanged),
      voiceServerId: sw.voiceServerId || null,
      voiceServerName: voiceSrv?.name || '',
      currentChannelId: sw.channelId || null,
      channelName: sw.channelName || null,
      channelMuted: Boolean(sw.channelMuted),
      channelAfk: Boolean(sw.channelAfk),
      peers: sw.peers,
      messages: sw.messages,
      passwordRequiredChannel: sw.passwordRequiredChannel,
      state: roomManager.getPublicState(targetServerId),
      servers: userServers,
      notice
    });
    return true;
  }

  wss.on('connection', (ws, req) => {
    let userId = null;
    let helloInProgress = false;
    let msgQueue = Promise.resolve();
    const clientIp = extractClientIp(req);
    ws.isAlive = true;
    ws.missedHeartbeats = 0;
    ws.lastSeenAt = Date.now();

    const existingBan = userStore.getBan(clientIp);
    if (existingBan) {
      sendJson(ws, {
        type: 'banned',
        reason: existingBan.reason,
        by: existingBan.by
      });
      ws.close(4003, 'Banned');
      return;
    }

    ws.on('pong', () => {
      ws.isAlive = true;
      ws.missedHeartbeats = 0;
      ws.lastSeenAt = Date.now();
    });

    ws.on('message', (raw) => {
      ws.isAlive = true;
      ws.missedHeartbeats = 0;
      ws.lastSeenAt = Date.now();

      let msg;
      try {
        msg = JSON.parse(raw.toString('utf-8'));
      } catch {
        sendJson(ws, { type: 'error', code: 'BAD_JSON', message: 'Mensagem inválida.' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'ping') {
        sendJson(ws, { type: 'pong', ts: msg.ts });
        return;
      }
      if (msg.type === 'session-probe-ack' || msg.type === 'pong') {
        return;
      }

      msgQueue = msgQueue
        .then(() => handleWsMessage(msg))
        .catch((err) => {
          if (isMainModule) {
            console.error('[WS] Erro interno:', err?.message || err);
          }
          sendJson(ws, { type: 'error', code: 'INTERNAL_ERROR', message: 'Erro interno ao processar comando.' });
        });
    });

    async function handleWsMessage(msg) {
      if (msg.type === 'hello') {
        if (!userId && !helloInProgress) {
          helloInProgress = true;
          try {
            const account = userStore.verifySessionToken(msg.token);
            if (!account) {
              sendJson(ws, {
                type: 'error',
                code: 'AUTH_REQUIRED',
                message: 'Sessão inválida ou expirada. Faça login novamente.'
              });
              ws.close(4002, 'Auth required');
              return;
            }

            const currentClientType = msg.clientType === 'desktop' ? 'desktop' : 'web';
            const currentClientInstanceId =
              typeof msg.clientInstanceId === 'string' ? msg.clientInstanceId.trim().slice(0, 64) : '';
            const forceTakeover = Boolean(msg.forceTakeover);

            // Serializa handshakes da mesma conta para impedir corrida entre dois logins simultâneos
            await withUserHelloLock(account.username, async () => {
              if (userId || ws.readyState !== WebSocket.OPEN) return;

              if (!forceTakeover) {
                const preCheck = await resolveSessionConflicts(account.username, {
                  currentClientType,
                  currentClientInstanceId,
                  clientIp,
                  forceTakeover: false,
                  verifyLiveness: true
                });
                if (preCheck.conflict) {
                  sendJson(ws, preCheck.conflict);
                  return;
                }
              }

              if (ws.readyState !== WebSocket.OPEN) return;

              let activeServerId = null;
              let inviteNotice = '';
              let expiredInvite = false;
              let inviteError = '';

              const rawInvite = extractInviteCode(msg.inviteCode || '');
              if (rawInvite) {
                const targetSrv = userStore.getServerByInvite(rawInvite);
                if (!targetSrv) {
                  expiredInvite = true;
                  inviteError = 'Este link de convite expirou, foi renovado ou o servidor foi excluído.';
                } else if (userStore.getServerBan(targetSrv.id, clientIp)) {
                  inviteError = `Você está banido do servidor "${targetSrv.name}".`;
                } else {
                  const joinSrv = await userStore.joinServerByInvite(account.username, rawInvite);
                  if (joinSrv.ok) {
                    activeServerId = joinSrv.server.id;
                    if (!joinSrv.alreadyMember) {
                      inviteNotice = `Você entrou no servidor "${joinSrv.server.name}"!`;
                    }
                  }
                }
              } else if (typeof msg.serverId === 'string' && msg.serverId.trim()) {
                const reqSrvId = msg.serverId.trim();
                if (
                  userStore.getServerMember(reqSrvId, account.username) &&
                  !userStore.getServerBan(reqSrvId, clientIp)
                ) {
                  activeServerId = reqSrvId;
                }
              }

              if (ws.readyState !== WebSocket.OPEN) {
                return;
              }

              // Checagem final sob o lock da conta antes de registrar addUser
              const finalCheck = await resolveSessionConflicts(account.username, {
                currentClientType,
                currentClientInstanceId,
                clientIp,
                forceTakeover,
                verifyLiveness: false
              });
              if (finalCheck.conflict) {
                sendJson(ws, finalCheck.conflict);
                return;
              }

              const userServers = userStore.getUserServers(account.username);
              if (!activeServerId) {
                const firstAllowed = userServers.find((s) => !userStore.getServerBan(s.id, clientIp));
                activeServerId = firstAllowed ? firstAllowed.id : null;
              }

              const member = activeServerId
                ? userStore.getServerMember(activeServerId, account.username) || {
                    role: 'user',
                    roleName: 'Usuário',
                    roleColor: '',
                    permissions: resolvePermissions('user')
                  }
                : {
                    role: 'user',
                    roleName: 'Usuário',
                    roleColor: '',
                    permissions: resolvePermissions('user')
                  };

              const activeSrv = activeServerId ? userStore.getServer(activeServerId) : null;
              if (activeServerId) {
                roomManager.ensureServer(activeServerId);
              }

              userId = crypto.randomBytes(6).toString('hex');
              socketsByUserId.set(userId, ws);

              const displayNick = account.nickname || account.username;
              const joined = roomManager.addUser(userId, displayNick, {
                ip: clientIp,
                serverId: activeServerId,
                username: account.username,
                tag: account.tag || '',
                memberSince: account.createdAt || null,
                role: member.role,
                roleName: member.roleName,
                roleColor: member.roleColor,
                permissions: member.permissions,
                channelId: activeServerId && typeof msg.channelId === 'string' ? msg.channelId : null,
                password: typeof msg.password === 'string' ? msg.password : '',
                clientType: currentClientType,
                clientInstanceId: currentClientInstanceId
              });

              const activeSrvInfo = activeSrv
                ? userServers.find((s) => s.id === activeServerId) || {
                    id: activeSrv.id,
                    name: activeSrv.name,
                    icon: activeSrv.icon || '',
                    inviteCode: activeSrv.inviteCode,
                    afkEnabled: Boolean(activeSrv.afkEnabled),
                    afkTimeoutMinutes: Math.max(1, Math.min(240, Number(activeSrv.afkTimeoutMinutes) || 10)),
                    afkChannelId: activeSrv.afkChannelId || null,
                    isMain: activeSrv.id === DEFAULT_SERVER_ID,
                    isOwner: activeSrv.ownerUsername.toLowerCase() === account.username.toLowerCase(),
                    role: member.role,
                    permissions: member.permissions
                  }
                : null;

              sendJson(ws, {
                type: 'welcome',
                userId,
                username: account.username,
                nickname: displayNick,
                tag: account.tag || '',
                email: userStore.getAccountPrivate(account.username)?.email || '',
                role: member.role,
                roleName: member.roleName,
                roleColor: member.roleColor,
                permissions: member.permissions,
                serverRoles: activeServerId ? userStore.listServerRoles(activeServerId) : [],
                isGlobalAdmin: account.role === 'admin',
                createdAt: account.createdAt,
                storageType: userStore.storageType,
                activeServerId,
                activeServer: activeSrvInfo,
                servers: userServers,
                serverName: activeSrv ? activeSrv.name : '',
                iceServers: config.iceServers,
                voiceServerId: joined.voiceServerId || null,
                voiceServerName: joined.voiceServerId && activeSrv ? activeSrv.name : '',
                currentChannelId: joined.channelId || null,
                channelName: joined.channelName || null,
                channelMuted: Boolean(joined.channelMuted),
                channelAfk: Boolean(joined.channelAfk),
                peers: joined.peers,
                messages: joined.messages,
                passwordRequiredChannel: joined.passwordRequiredChannel,
                notice: inviteNotice,
                expiredInvite,
                inviteError,
                state: activeServerId
                  ? roomManager.getPublicState(activeServerId)
                  : { serverId: null, channels: [], totalUsers: 0 }
              });

              if (joined.channelId) {
                broadcastChannel(
                  joined.channelId,
                  { type: 'peer-joined', channelId: joined.channelId, user: joined.user },
                  userId
                );
              }
              if (activeServerId) {
                broadcastState(activeServerId);
              }
            });
          } finally {
            helloInProgress = false;
          }
        }
        return;
      }

      if (!userId) {
        sendJson(ws, { type: 'error', code: 'NOT_AUTHENTICATED', message: 'Faça login primeiro.' });
        return;
      }

      switch (msg.type) {
        case 'create-server': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const res = await userStore.createServer({
            name: msg.name,
            ownerUsername: actor.username,
            icon: msg.icon || ''
          });
          if (!res.ok) {
            sendJson(ws, { type: 'error', code: res.code, message: res.error });
            return;
          }
          const defaultLobbyId = roomManager.ensureServer(res.server.id);
          const defaultLobbyCat = roomManager.channels.get(`cat-lobby-${res.server.id}`);
          const defaultLobbyRoom = roomManager.channels.get(defaultLobbyId);
          if (defaultLobbyCat) await userStore.saveChannel(defaultLobbyCat);
          if (defaultLobbyRoom) await userStore.saveChannel(defaultLobbyRoom);
          switchUserToServer(ws, userId, actor.username, clientIp, res.server.id, {
            notice: `Servidor "${res.server.name}" criado! Você é o Admin dele.`
          });
          break;
        }

        case 'join-server': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const code = extractInviteCode(msg.inviteCode || '');
          if (!code) {
            sendJson(ws, { type: 'error', code: 'INVALID_INVITE', message: 'Informe um link ou código de convite válido.' });
            return;
          }
          const targetSrv = userStore.getServerByInvite(code);
          if (!targetSrv) {
            sendJson(ws, { type: 'error', code: 'INVALID_INVITE', message: 'Convite não encontrado.' });
            return;
          }
          const srvBan = userStore.getServerBan(targetSrv.id, clientIp);
          if (srvBan) {
            sendJson(ws, {
              type: 'error',
              code: 'BANNED_FROM_SERVER',
              message: `Você está banido de "${targetSrv.name}": ${srvBan.reason}`
            });
            return;
          }
          const res = await userStore.joinServerByInvite(actor.username, code);
          if (!res.ok) {
            sendJson(ws, { type: 'error', code: res.code, message: res.error });
            return;
          }
          switchUserToServer(ws, userId, actor.username, clientIp, res.server.id, {
            notice: res.alreadyMember
              ? `Você voltou para "${res.server.name}".`
              : `Bem-vindo ao servidor "${res.server.name}"!`
          });
          break;
        }

        case 'switch-server': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const targetServerId = typeof msg.serverId === 'string' ? msg.serverId.trim() : '';
          if (!targetServerId || targetServerId === actor.serverId) return;
          switchUserToServer(ws, userId, actor.username, clientIp, targetServerId, {
            channelId: typeof msg.channelId === 'string' ? msg.channelId : null
          });
          break;
        }

        case 'leave-server': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const targetServerId = typeof msg.serverId === 'string' ? msg.serverId.trim() : actor.serverId;
          const res = await userStore.leaveServer(actor.username, targetServerId);
          if (!res.ok) {
            sendJson(ws, { type: 'error', code: res.code, message: res.error });
            return;
          }
          if (actor.serverId === targetServerId) {
            switchUserToServer(ws, userId, actor.username, clientIp, getFallbackServerId(actor.username, targetServerId), {
              disconnectVoice: actor.voiceServerId === targetServerId,
              notice: 'Você saiu do servidor.'
            });
          } else {
            if (actor.voiceServerId === targetServerId) {
              const left = roomManager.leaveChannel(userId);
              if (left.ok && left.previousChannelId) {
                broadcastChannel(
                  left.previousChannelId,
                  { type: 'peer-left', channelId: left.previousChannelId, userId, nickname: actor.nickname },
                  userId
                );
                broadcastState(targetServerId);
                sendJson(ws, { type: 'channel-left', previousChannelId: left.previousChannelId });
              }
            }
            sendJson(ws, { type: 'servers-list', servers: userStore.getUserServers(actor.username) });
          }
          break;
        }

        case 'delete-server': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const targetServerId = typeof msg.serverId === 'string' ? msg.serverId.trim() : actor.serverId;
          const srv = userStore.getServer(targetServerId);
          if (!srv) {
            sendJson(ws, { type: 'error', code: 'SERVER_NOT_FOUND', message: 'Servidor não encontrado.' });
            return;
          }
          const globalAcc = userStore.getAccount(actor.username);
          const isGlobalAdmin = globalAcc?.role === 'admin';
          const isOwner = srv.ownerUsername.toLowerCase() === actor.username.toLowerCase();
          if (!isOwner && !isGlobalAdmin) {
            sendJson(ws, {
              type: 'error',
              code: 'FORBIDDEN',
              message: 'Apenas o dono do servidor ou o Admin do aplicativo pode excluí-lo.'
            });
            return;
          }

          // Captura TODOS os membros antes de apagar para atualizar a barra lateral de todos em tempo real
          const memberKeys = new Set(userStore.getServerMemberUsernames(targetServerId));
          const affectedIds = new Set(roomManager.getServerUserIds(targetServerId));
          const srvName = srv.name;
          const delRes = await userStore.deleteServer(targetServerId);
          if (!delRes.ok) {
            sendJson(ws, { type: 'error', code: delRes.code, message: delRes.error });
            return;
          }
          roomManager.removeServer(targetServerId);

          for (const uid of affectedIds) {
            const u = roomManager.getUser(uid);
            const sock = socketsByUserId.get(uid);
            if (!u || !sock) continue;
            if (u.serverId === targetServerId) {
              switchUserToServer(
                sock,
                uid,
                u.username,
                roomManager.getUserIp(uid) || 'unknown',
                getFallbackServerId(u.username, targetServerId),
                {
                  disconnectVoice: u.voiceServerId === targetServerId,
                  notice: `O servidor "${srvName}" foi excluído por ${actor.nickname}.`
                }
              );
            } else if (u.voiceServerId === targetServerId) {
              const left = roomManager.leaveChannel(uid);
              sendJson(sock, {
                type: 'channel-left',
                previousChannelId: left.previousChannelId,
                notice: `O servidor "${srvName}" foi excluído por ${actor.nickname}.`
              });
              sendJson(sock, {
                type: 'servers-list',
                servers: userStore.getUserServers(u.username)
              });
            }
          }

          // Atualiza também a barra lateral de membros que estavam conectados em OUTRO servidor no momento
          for (const [uid, sock] of socketsByUserId.entries()) {
            if (affectedIds.has(uid)) continue;
            const u = roomManager.getUser(uid);
            if (!u) continue;
            const uKey = String(u.username || '').toLowerCase();
            if (memberKeys.has(uKey) || uid === userId) {
              sendJson(sock, {
                type: 'servers-list',
                servers: userStore.getUserServers(u.username),
                notice: `O servidor "${srvName}" foi excluído.`
              });
            }
          }

          if (isGlobalAdmin) {
            sendJson(ws, {
              type: 'all-servers-list',
              storageType: userStore.storageType,
              servers: buildAllServersPayload()
            });
          }
          break;
        }

        case 'rename-server': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const targetServerId = typeof msg.serverId === 'string' ? msg.serverId.trim() : actor.serverId;
          const member = userStore.getServerMember(targetServerId, actor.username);
          if (!member || member.role !== 'admin') {
            sendJson(ws, { type: 'error', code: 'FORBIDDEN', message: 'Apenas Admins podem renomear o servidor.' });
            return;
          }
          const res = await userStore.renameServer(targetServerId, msg.name);
          if (!res.ok) {
            sendJson(ws, { type: 'error', code: res.code, message: res.error });
            return;
          }
          for (const uid of roomManager.getServerUserIds(targetServerId)) {
            const u = roomManager.getUser(uid);
            const sock = socketsByUserId.get(uid);
            if (u && sock) {
              sendJson(sock, {
                type: 'servers-list',
                activeServerName: res.server.name,
                servers: userStore.getUserServers(u.username)
              });
            }
          }
          break;
        }

        case 'regenerate-invite': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const targetServerId = typeof msg.serverId === 'string' ? msg.serverId.trim() : actor.serverId;
          const member = userStore.getServerMember(targetServerId, actor.username);
          if (!member || member.role !== 'admin') {
            sendJson(ws, { type: 'error', code: 'FORBIDDEN', message: 'Apenas Admins podem renovar o convite.' });
            return;
          }
          const res = await userStore.regenerateInviteCode(targetServerId);
          if (!res.ok) {
            sendJson(ws, { type: 'error', code: res.code, message: res.error });
            return;
          }
          sendJson(ws, {
            type: 'servers-list',
            servers: userStore.getUserServers(actor.username),
            notice: 'Novo link de convite gerado!'
          });
          break;
        }

        case 'join-channel': {
          const targetChObj = roomManager.channels.get(msg.channelId);
          const curU = roomManager.getUser(userId);
          const targetVoiceMember =
            targetChObj && curU?.username
              ? userStore.getServerMember(targetChObj.serverId || DEFAULT_SERVER_ID, curU.username)
              : null;
          const result = roomManager.joinChannel(userId, msg.channelId, msg.password, {
            voiceRole: targetVoiceMember?.role || null,
            voiceRoleName: targetVoiceMember?.roleName || '',
            voiceRoleColor: targetVoiceMember?.roleColor || ''
          });
          if (!result.ok) {
            sendJson(ws, { type: 'error', code: result.code, message: result.error, channelId: msg.channelId });
            return;
          }

          if (!result.alreadyInChannel) {
            const joiningUser = roomManager.getUser(userId);
            if (result.previousChannelId) {
              if (result.hadScreenShare) {
                broadcastChannel(
                  result.previousChannelId,
                  { type: 'screen-share-stopped', userId, channelId: result.previousChannelId },
                  userId
                );
              }
              broadcastChannel(
                result.previousChannelId,
                { type: 'peer-left', channelId: result.previousChannelId, userId, nickname: joiningUser?.nickname || '' },
                userId
              );
            }
            broadcastChannel(
              result.channelId,
              { type: 'peer-joined', channelId: result.channelId, user: joiningUser },
              userId
            );
          }

          if (result.previousVoiceServerId && result.previousVoiceServerId !== result.voiceServerId) {
            broadcastState(result.previousVoiceServerId);
          }
          broadcastState(result.voiceServerId || DEFAULT_SERVER_ID);

          const voiceSrv = userStore.getServer(result.voiceServerId || DEFAULT_SERVER_ID);
          sendJson(ws, {
            type: 'channel-joined',
            voiceServerId: result.voiceServerId || DEFAULT_SERVER_ID,
            voiceServerName: voiceSrv?.name || '',
            channelId: result.channelId,
            channelName: roomManager.channels.get(result.channelId)?.name || result.channelId,
            channelMuted: Boolean(result.channelMuted),
            channelAfk: Boolean(result.channelAfk),
            peers: result.peers,
            messages: result.messages
          });
          break;
        }

        case 'leave-channel': {
          const actor = roomManager.getUser(userId);
          const res = roomManager.leaveChannel(userId);
          if (!res.ok) return;
          if (res.previousChannelId) {
            if (res.hadScreenShare) {
              broadcastChannel(
                res.previousChannelId,
                { type: 'screen-share-stopped', userId, channelId: res.previousChannelId },
                userId
              );
            }
            broadcastChannel(
              res.previousChannelId,
              { type: 'peer-left', channelId: res.previousChannelId, userId, nickname: actor?.nickname || '' },
              userId
            );
          }
          if (res.previousVoiceServerId) {
            broadcastState(res.previousVoiceServerId);
          }
          sendJson(ws, {
            type: 'channel-left',
            previousChannelId: res.previousChannelId || null
          });
          break;
        }

        case 'create-channel': {
          const actor = roomManager.getUser(userId);
          const sid = actor?.serverId || DEFAULT_SERVER_ID;
          const canManageChannels = hasActorPermission(actor, 'manageChannels');
          if (!canManageChannels) {
            sendJson(ws, {
              type: 'error',
              code: 'FORBIDDEN',
              message: 'Apenas administradores ou cargos autorizados podem criar salas.'
            });
            return;
          }
          const permanent = Boolean(msg.permanent);
          const parentId = typeof msg.parentId === 'string' && msg.parentId.trim() ? msg.parentId.trim() : null;

          const created = roomManager.createChannel({
            serverId: sid,
            name: msg.name,
            description: msg.description,
            password: msg.password,
            createdBy: userId,
            permanent,
            parentId,
            mutedRoom: Boolean(msg.mutedRoom)
          });

          if (!created.ok) {
            sendJson(ws, { type: 'error', code: created.code, message: created.error });
            return;
          }

          if (permanent && created.rawChannel) {
            await userStore.saveChannel(created.rawChannel);
          }

          broadcastState(sid);

          if (msg.autoJoin !== false) {
            const joinRes = roomManager.joinChannel(userId, created.channel.id, msg.password);
            if (joinRes.ok && !joinRes.alreadyInChannel) {
              const creatorUser = roomManager.getUser(userId);
              if (joinRes.previousChannelId) {
                broadcastChannel(
                  joinRes.previousChannelId,
                  { type: 'peer-left', channelId: joinRes.previousChannelId, userId, nickname: creatorUser?.nickname || '' },
                  userId
                );
              }
              if (joinRes.previousVoiceServerId && joinRes.previousVoiceServerId !== sid) {
                broadcastState(joinRes.previousVoiceServerId);
              }
              broadcastState(sid);
              const voiceSrv = userStore.getServer(sid);
              sendJson(ws, {
                type: 'channel-joined',
                voiceServerId: sid,
                voiceServerName: voiceSrv?.name || '',
                channelId: joinRes.channelId,
                channelName: created.channel.name,
                channelMuted: Boolean(joinRes.channelMuted),
                channelAfk: Boolean(joinRes.channelAfk),
                peers: joinRes.peers,
                messages: joinRes.messages
              });
            }
          }
          break;
        }

        case 'user-state': {
          const prev = roomManager.getUser(userId);
          const updated = roomManager.updateUserState(userId, msg);
          if (!updated || !prev) return;

          const voiceSid = updated.voiceServerId || updated.serverId || DEFAULT_SERVER_ID;
          const onlySpeakingChanged =
            prev.muted === updated.muted &&
            prev.deafened === updated.deafened &&
            prev.speaking !== updated.speaking;

          if (onlySpeakingChanged) {
            broadcastServer(voiceSid, {
              type: 'speaking',
              userId,
              speaking: updated.speaking
            });
          } else {
            broadcastState(voiceSid);
            if (updated.serverId && updated.serverId !== voiceSid) {
              broadcastState(updated.serverId);
            }
          }
          break;
        }

        case 'chat': {
          let verifiedAttachment = null;
          if (typeof msg.attachmentId === 'string' && msg.attachmentId.trim()) {
            const entry = mediaStore.get(msg.attachmentId.trim());
            if (!entry) {
              sendJson(ws, {
                type: 'error',
                code: 'MEDIA_EXPIRED',
                message: 'O arquivo enviado expirou ou não foi encontrado.'
              });
              return;
            }
            verifiedAttachment = mediaStore.serialize(entry);
          }

          const result = roomManager.addMessage(userId, msg.text || '', verifiedAttachment);
          if (!result.ok) {
            sendJson(ws, { type: 'error', code: result.code, message: result.error });
            return;
          }
          broadcastChannel(result.channelId, {
            type: 'chat',
            channelId: result.channelId,
            message: result.message
          });
          break;
        }

        case 'signal': {
          const targetId = msg.targetId;
          if (!targetId || !msg.data) return;
          if (!roomManager.areUsersInSameChannel(userId, targetId)) return;

          const targetWs = socketsByUserId.get(targetId);
          if (targetWs) {
            sendJson(targetWs, {
              type: 'signal',
              fromId: userId,
              data: msg.data
            });
          }
          break;
        }

        case 'screen-share-state': {
          const prev = roomManager.getUser(userId);
          if (!prev) return;
          const wantActive = Boolean(msg.active);
          if (wantActive && !prev.channelId) {
            sendJson(ws, {
              type: 'error',
              code: 'NOT_IN_CHANNEL',
              message: 'Entre em uma sala de voz antes de transmitir a tela.'
            });
            return;
          }
          const updated = roomManager.setUserScreenShare(
            userId,
            wantActive
              ? {
                  active: true,
                  resolution: msg.resolution,
                  fps: msg.fps,
                  hasAudio: Boolean(msg.hasAudio)
                }
              : null
          );
          if (!updated) return;

          const voiceSid = updated.voiceServerId || updated.serverId || DEFAULT_SERVER_ID;
          broadcastState(voiceSid);
          if (updated.serverId && updated.serverId !== voiceSid) {
            broadcastState(updated.serverId);
          }
          if (!wantActive && prev.screenShare?.active && prev.channelId) {
            broadcastChannel(
              prev.channelId,
              { type: 'screen-share-stopped', userId, channelId: prev.channelId },
              userId
            );
          }
          break;
        }

        case 'watch-screen': {
          const streamerId = typeof msg.streamerId === 'string' ? msg.streamerId.trim() : '';
          if (!streamerId || streamerId === userId) return;
          if (!roomManager.areUsersInSameChannel(userId, streamerId)) return;
          const watching = Boolean(msg.watching);
          const streamer = roomManager.getUser(streamerId);
          if (!streamer) return;
          if (watching && !streamer.screenShare?.active) {
            sendJson(ws, {
              type: 'screen-share-stopped',
              userId: streamerId,
              channelId: streamer.channelId
            });
            return;
          }
          const streamerWs = socketsByUserId.get(streamerId);
          if (streamerWs) {
            sendJson(streamerWs, {
              type: 'screen-watcher',
              watcherId: userId,
              watching
            });
          }
          break;
        }

        case 'auth-admin': {
          const token = typeof msg.token === 'string' ? msg.token.trim() : '';
          if (!safeTokenEquals(token, config.adminToken)) {
            sendJson(ws, {
              type: 'error',
              code: 'INVALID_ADMIN_TOKEN',
              message: 'Token de administrador inválido.'
            });
            return;
          }
          const currentUser = roomManager.getUser(userId);
          const sid = currentUser?.serverId || DEFAULT_SERVER_ID;
          if (currentUser?.username) {
            await userStore.promoteGlobalAdmin(currentUser.username);
            if (sid && sid !== DEFAULT_SERVER_ID) {
              await userStore.setMemberRole(sid, currentUser.username, 'admin');
            }
          }
          const adminPerms = resolvePermissions('admin');
          const promoted = roomManager.setUserRole(userId, 'admin', adminPerms, 'Admin', '#f59e0b', { serverId: sid });
          sendJson(ws, {
            type: 'admin-auth',
            ok: true,
            role: promoted?.role || 'admin',
            permissions: adminPerms,
            isGlobalAdmin: true
          });
          broadcastState(sid);
          break;
        }

        case 'change-nickname': {
          const currentUser = roomManager.getUser(userId);
          if (!currentUser?.username) return;
          const res = await userStore.updateNickname(currentUser.username, msg.nickname);
          if (!res.ok) {
            sendJson(ws, { type: 'error', code: res.code, message: res.error });
            return;
          }
          const newNick = res.account.nickname;
          const newTag = res.account.tag || '';
          const onlineMatches = roomManager.findUsersByUsername(currentUser.username);
          const affectedServers = new Set();
          for (const u of onlineMatches) {
            roomManager.updateNickname(u.id, newNick, newTag);
            if (u.serverId) affectedServers.add(u.serverId);
            if (u.voiceServerId) affectedServers.add(u.voiceServerId);
            const targetWs = socketsByUserId.get(u.id);
            if (targetWs) {
              sendJson(targetWs, {
                type: 'nickname-changed',
                ok: true,
                username: currentUser.username,
                nickname: newNick,
                tag: newTag
              });
            }
          }
          for (const sid of affectedServers) {
            broadcastState(sid);
          }
          break;
        }

        case 'change-password': {
          const currentUser = roomManager.getUser(userId);
          if (!currentUser?.username) return;
          const loginCheck = userStore.login({
            username: currentUser.username,
            password: msg.currentPassword
          });
          if (!loginCheck.ok) {
            sendJson(ws, { type: 'error', code: 'WRONG_CURRENT_PASSWORD', message: 'Senha atual incorreta.' });
            return;
          }
          const res = await userStore.resetPassword(currentUser.username, msg.newPassword);
          if (!res.ok) {
            sendJson(ws, { type: 'error', code: res.code, message: res.error });
            return;
          }
          const refreshedToken = userStore.signSessionToken(currentUser.username.toLowerCase());
          sendJson(ws, { type: 'password-changed', ok: true, token: refreshedToken });
          break;
        }

        case 'admin-action': {
          const actor = roomManager.getUser(userId);
          if (!actor) return;
          const actorGlobalAcc = userStore.getAccount(actor.username);
          const isGlobalAdmin = actorGlobalAcc?.role === 'admin';
          const action = msg.action;

          // Ações exclusivas do ADM DONO DO APP (Banco de dados de grupos da comunidade)
          if (action === 'list-all-servers') {
            if (!isGlobalAdmin) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Apenas o Administrador dono do aplicativo tem acesso ao banco de servidores.'
              });
              return;
            }
            sendJson(ws, {
              type: 'all-servers-list',
              storageType: userStore.storageType,
              servers: buildAllServersPayload()
            });
            break;
          }

          if (action === 'inspect-server') {
            if (!isGlobalAdmin) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Apenas o Administrador dono do aplicativo pode inspecionar qualquer servidor.'
              });
              return;
            }
            const targetSrvId = typeof msg.serverId === 'string' ? msg.serverId.trim() : '';
            const targetSrv = userStore.getServer(targetSrvId);
            if (!targetSrv) {
              sendJson(ws, { type: 'error', code: 'SERVER_NOT_FOUND', message: 'Servidor não encontrado.' });
              return;
            }
            if (!userStore.getServerMember(targetSrvId, actor.username)) {
              await userStore.addMemberToServer(targetSrvId, actor.username, 'admin', null);
            }
            switchUserToServer(ws, userId, actor.username, clientIp, targetSrvId, {
              notice: `Entrou em "${targetSrv.name}" como Administrador do App.`
            });
            break;
          }

          if (!actor.role || actor.role === 'user') {
            sendJson(ws, {
              type: 'error',
              code: 'FORBIDDEN',
              message: 'Apenas administradores ou cargos autorizados podem executar esta ação.'
            });
            return;
          }

          const sid = actor.serverId || DEFAULT_SERVER_ID;

          // Ações de moderação com permissões configuráveis + hierarquia estrita (mod NUNCA atua sobre admin ou outro mod)
          if (action === 'move') {
            if (!hasActorPermission(actor, 'moveUsers')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para mover usuários.'
              });
              return;
            }
            const targetId = msg.targetUserId;
            const targetChannelId = msg.targetChannelId;
            const targetUser = roomManager.getUser(targetId);
            if (!targetUser || (targetUser.serverId !== sid && targetUser.voiceServerId !== sid)) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado neste servidor.' });
              return;
            }
            const targetRoleInSid = userStore.getServerMember(sid, targetUser.username)?.role || 'user';
            if (!canMoveOrModerate(actor.role, targetRoleInSid)) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Moderadores não podem mover administradores ou outros moderadores.'
              });
              return;
            }
            const targetMemberInSid = userStore.getServerMember(sid, targetUser.username);
            const moveRes = roomManager.joinChannel(targetId, targetChannelId, '', {
              bypassPassword: true,
              allowedServerId: sid,
              voiceRole: targetMemberInSid?.role || 'user',
              voiceRoleName: targetMemberInSid?.roleName || '',
              voiceRoleColor: targetMemberInSid?.roleColor || ''
            });
            if (!moveRes.ok) {
              sendJson(ws, { type: 'error', code: moveRes.code, message: moveRes.error });
              return;
            }
            if (!moveRes.alreadyInChannel) {
              const movedUser = roomManager.getUser(targetId);
              if (moveRes.previousChannelId) {
                broadcastChannel(
                  moveRes.previousChannelId,
                  {
                    type: 'peer-left',
                    channelId: moveRes.previousChannelId,
                    userId: targetId,
                    nickname: movedUser?.nickname || targetUser.nickname,
                    wasMoved: true
                  },
                  targetId
                );
              }
              broadcastChannel(
                moveRes.channelId,
                { type: 'peer-joined', channelId: moveRes.channelId, user: movedUser, wasMoved: true },
                targetId
              );
              if (moveRes.previousVoiceServerId && moveRes.previousVoiceServerId !== sid) {
                broadcastState(moveRes.previousVoiceServerId);
              }
              broadcastState(sid);
              const targetWs = socketsByUserId.get(targetId);
              const voiceSrv = userStore.getServer(sid);
              if (targetWs) {
                sendJson(targetWs, {
                  type: 'channel-joined',
                  voiceServerId: sid,
                  voiceServerName: voiceSrv?.name || '',
                  channelId: moveRes.channelId,
                  channelName: roomManager.channels.get(moveRes.channelId)?.name || moveRes.channelId,
                  channelMuted: Boolean(moveRes.channelMuted),
                  channelAfk: Boolean(moveRes.channelAfk),
                  peers: moveRes.peers,
                  messages: moveRes.messages,
                  movedBy: actor.nickname
                });
              }
            }
            break;
          }

          if (action === 'server-mute') {
            if (!hasActorPermission(actor, 'serverMute')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para mutar microfones no servidor.'
              });
              return;
            }
            const targetId = msg.targetUserId;
            const targetUser = roomManager.getUser(targetId);
            if (!targetUser || (targetUser.serverId !== sid && targetUser.voiceServerId !== sid)) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado neste servidor.' });
              return;
            }
            const targetRoleInSid = userStore.getServerMember(sid, targetUser.username)?.role || 'user';
            if (!canMoveOrModerate(actor.role, targetRoleInSid)) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Moderadores não podem mutar administradores ou outros moderadores.'
              });
              return;
            }
            const nextMuted = typeof msg.value === 'boolean' ? msg.value : !targetUser.serverMuted;
            roomManager.setServerMuted(targetId, nextMuted);
            const targetWs = socketsByUserId.get(targetId);
            if (targetWs) {
              sendJson(targetWs, {
                type: 'server-muted',
                serverMuted: nextMuted,
                by: actor.nickname
              });
            }
            broadcastState(sid);
            break;
          }

          if (action === 'kick') {
            if (!hasActorPermission(actor, 'banUsers')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão de banimentos/kick neste grupo.'
              });
              return;
            }
            const targetId = msg.targetUserId;
            if (!targetId || targetId === userId) {
              sendJson(ws, { type: 'error', code: 'INVALID_TARGET', message: 'Alvo inválido para kick.' });
              return;
            }
            const targetWs = socketsByUserId.get(targetId);
            const targetUser = roomManager.getUser(targetId);
            if (!targetWs || !targetUser || (targetUser.serverId !== sid && targetUser.voiceServerId !== sid)) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado neste servidor.' });
              return;
            }
            const targetRoleInSid = userStore.getServerMember(sid, targetUser.username)?.role || 'user';
            if (!canMoveOrModerate(actor.role, targetRoleInSid)) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Moderadores não podem kickar administradores ou outros moderadores.'
              });
              return;
            }
            const reason =
              typeof msg.reason === 'string' && msg.reason.trim()
                ? msg.reason.trim().slice(0, 120)
                : 'Removido da sala.';

            if (sid === DEFAULT_SERVER_ID) {
              sendJson(targetWs, { type: 'kicked', reason, by: actor.nickname });
              targetWs.close(4001, 'Kicked');
            } else {
              switchUserToServer(
                targetWs,
                targetId,
                targetUser.username,
                roomManager.getUserIp(targetId) || 'unknown',
                getFallbackServerId(targetUser.username, sid),
                {
                  disconnectVoice: targetUser.voiceServerId === sid,
                  notice: `Você foi kickado do servidor por ${actor.nickname}: ${reason}`
                }
              );
            }
            break;
          }

          if (action === 'ban') {
            if (!hasActorPermission(actor, 'banUsers')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para banir usuários.'
              });
              return;
            }
            const targetId = msg.targetUserId;
            if (!targetId || targetId === userId) {
              sendJson(ws, { type: 'error', code: 'INVALID_TARGET', message: 'Alvo inválido para ban.' });
              return;
            }
            const targetUser = roomManager.getUser(targetId);
            const targetIp = roomManager.getUserIp(targetId);
            if (!targetUser || !targetIp || (targetUser.serverId !== sid && targetUser.voiceServerId !== sid)) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado neste servidor.' });
              return;
            }
            const targetRoleInSid = userStore.getServerMember(sid, targetUser.username)?.role || 'user';
            if (!canMoveOrModerate(actor.role, targetRoleInSid)) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Moderadores não podem banir administradores ou outros moderadores.'
              });
              return;
            }
            const reason =
              typeof msg.reason === 'string' && msg.reason.trim()
                ? msg.reason.trim().slice(0, 120)
                : 'Banido por um administrador.';

            await userStore.addServerBan(sid, targetIp, {
              nickname: targetUser.nickname,
              reason,
              by: actor.nickname
            });

            for (const uid of roomManager.getServerUserIds(sid)) {
              if (uid === userId) continue;
              if (roomManager.getUserIp(uid) === targetIp) {
                const sock = socketsByUserId.get(uid);
                const u = roomManager.getUser(uid);
                if (!sock || !u) continue;
                if (sid === DEFAULT_SERVER_ID) {
                  sendJson(sock, { type: 'banned', reason, by: actor.nickname });
                  sock.close(4003, 'Banned by admin');
                } else {
                  switchUserToServer(
                    sock,
                    uid,
                    u.username,
                    targetIp,
                    getFallbackServerId(u.username, sid),
                    {
                      disconnectVoice: u.voiceServerId === sid,
                      notice: `Você foi banido do servidor por ${actor.nickname}: ${reason}`
                    }
                  );
                }
              }
            }
            sendJson(ws, { type: 'bans-list', bans: userStore.listServerBans(sid) });
            break;
          }

          if (action === 'list-bans') {
            if (!hasActorPermission(actor, 'banUsers')) {
              sendJson(ws, { type: 'error', code: 'FORBIDDEN', message: 'Sem permissão para ver banimentos.' });
              return;
            }
            sendJson(ws, { type: 'bans-list', bans: userStore.listServerBans(sid) });
            break;
          }

          if (action === 'unban') {
            if (!hasActorPermission(actor, 'banUsers')) {
              sendJson(ws, { type: 'error', code: 'FORBIDDEN', message: 'Sem permissão para desbanir.' });
              return;
            }
            const ip = typeof msg.ip === 'string' ? msg.ip.trim() : '';
            await userStore.removeServerBan(sid, ip);
            sendJson(ws, { type: 'bans-list', bans: userStore.listServerBans(sid) });
            break;
          }

          if (action === 'create-category') {
            if (!hasActorPermission(actor, 'manageChannels')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Apenas administradores (ou moderadores autorizados) podem criar categorias.'
              });
              return;
            }
            const created = roomManager.createCategory({
              serverId: sid,
              name: msg.name,
              description: msg.description,
              createdBy: userId
            });
            if (!created.ok) {
              sendJson(ws, { type: 'error', code: created.code, message: created.error });
              return;
            }
            if (created.rawChannel) {
              await userStore.saveChannel(created.rawChannel);
            }
            broadcastState(sid);
            break;
          }

          if (action === 'rename-channel') {
            if (!hasActorPermission(actor, 'manageChannels')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para renomear salas ou categorias.'
              });
              return;
            }
            const targetCh = roomManager.channels.get(msg.targetChannelId);
            if (!targetCh || targetCh.serverId !== sid) {
              sendJson(ws, { type: 'error', code: 'CHANNEL_NOT_FOUND', message: 'Canal não encontrado neste servidor.' });
              return;
            }
            const res = roomManager.renameChannel(msg.targetChannelId, {
              name: msg.name,
              description: msg.description
            });
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            if (res.rawChannel?.permanent) {
              await userStore.saveChannel(res.rawChannel);
            }
            broadcastState(sid);
            break;
          }

          if (action === 'edit-channel') {
            if (!hasActorPermission(actor, 'manageChannels')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para editar configurações de sala.'
              });
              return;
            }
            const targetCh = roomManager.channels.get(msg.targetChannelId);
            if (!targetCh || targetCh.serverId !== sid) {
              sendJson(ws, { type: 'error', code: 'CHANNEL_NOT_FOUND', message: 'Canal não encontrado neste servidor.' });
              return;
            }
            const prevMuted = Boolean(targetCh.mutedRoom);
            const res = roomManager.updateChannel(msg.targetChannelId, {
              name: msg.name,
              description: msg.description,
              parentId: msg.parentId,
              password: msg.password,
              clearPassword: Boolean(msg.clearPassword),
              mutedRoom: typeof msg.mutedRoom === 'boolean' ? msg.mutedRoom : undefined
            });
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            if (res.rawChannel?.permanent || res.rawChannel?.isCategory) {
              await userStore.saveChannel(res.rawChannel);
            }
            broadcastState(sid);
            if (prevMuted !== Boolean(res.channel.mutedRoom)) {
              for (const uid of res.affectedUserIds || []) {
                const targetWs = socketsByUserId.get(uid);
                if (targetWs) {
                  sendJson(targetWs, {
                    type: 'channel-muted',
                    channelId: res.channel.id,
                    channelName: res.channel.name,
                    mutedRoom: Boolean(res.channel.mutedRoom),
                    by: actor.nickname
                  });
                }
              }
            }
            break;
          }

          if (action === 'move-channel') {
            if (!hasActorPermission(actor, 'manageChannels')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para reorganizar salas.'
              });
              return;
            }
            const targetCh = roomManager.channels.get(msg.targetChannelId);
            if (!targetCh || targetCh.serverId !== sid) {
              sendJson(ws, { type: 'error', code: 'CHANNEL_NOT_FOUND', message: 'Canal não encontrado neste servidor.' });
              return;
            }
            const parentId = typeof msg.parentId === 'string' && msg.parentId.trim() ? msg.parentId.trim() : null;
            const res = roomManager.moveChannelToCategory(msg.targetChannelId, parentId);
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            if (res.rawChannel?.permanent) {
              await userStore.saveChannel(res.rawChannel);
            }
            broadcastState(sid);
            break;
          }

          if (action === 'reorder-channels') {
            if (!hasActorPermission(actor, 'manageChannels')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para reorganizar categorias e salas.'
              });
              return;
            }
            const res = roomManager.reorderChannels(sid, msg.updates);
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            for (const ch of res.updatedChannels || []) {
              if (ch.permanent || ch.isCategory) {
                await userStore.saveChannel(ch);
              }
            }
            broadcastState(sid);
            break;
          }

          if (action === 'delete-message') {
            if (!hasActorPermission(actor, 'deleteMessages')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para excluir mensagens.'
              });
              return;
            }
            const targetChannelId = typeof msg.channelId === 'string' ? msg.channelId.trim() : actor.channelId;
            const targetCh = roomManager.channels.get(targetChannelId);
            if (!targetCh || targetCh.serverId !== sid) {
              sendJson(ws, { type: 'error', code: 'CHANNEL_NOT_FOUND', message: 'Canal não encontrado neste servidor.' });
              return;
            }
            const delMsgRes = roomManager.deleteMessage(targetChannelId, msg.messageId);
            if (!delMsgRes.ok) {
              sendJson(ws, { type: 'error', code: delMsgRes.code, message: delMsgRes.error });
              return;
            }
            broadcastChannel(targetChannelId, {
              type: 'chat-deleted',
              channelId: targetChannelId,
              messageId: delMsgRes.messageId,
              by: actor.nickname
            });
            break;
          }

          if (action === 'delete-channel') {
            const targetChannelId = msg.targetChannelId;
            const targetChannel = roomManager.channels.get(targetChannelId);
            if (!targetChannel || targetChannel.serverId !== sid) {
              sendJson(ws, { type: 'error', code: 'CHANNEL_NOT_FOUND', message: 'Canal não encontrado neste servidor.' });
              return;
            }
            if (!hasActorPermission(actor, 'manageChannels')) {
              sendJson(ws, {
                type: 'error',
                code: 'FORBIDDEN',
                message: 'Você não tem permissão para remover salas ou categorias.'
              });
              return;
            }
            const delRes = roomManager.deleteChannel(targetChannelId);
            if (!delRes.ok) {
              sendJson(ws, { type: 'error', code: delRes.code, message: delRes.error });
              return;
            }
            if (delRes.wasPermanent || delRes.wasCategory) {
              await userStore.deletePersistedChannel(targetChannelId);
            }
            // Se era o servidor principal e ainda não havia canais salvos no BD, persiste os restantes para que o canal excluído nunca volte após reiniciar
            if (sid === DEFAULT_SERVER_ID && userStore.listChannels(DEFAULT_SERVER_ID).length === 0) {
              for (const rem of roomManager.channels.values()) {
                if ((rem.serverId || DEFAULT_SERVER_ID) === DEFAULT_SERVER_ID && (rem.permanent || rem.isCategory)) {
                  await userStore.saveChannel(rem);
                }
              }
            }
            for (const child of delRes.detachedChildren || []) {
              if (child.permanent) {
                await userStore.saveChannel(child);
              }
            }
            broadcastState(sid);
            const fallbackChannel = roomManager.channels.get(delRes.fallbackChannelId);
            const voiceSrvDel = userStore.getServer(sid);
            for (const stoppedId of delRes.stoppedScreenShareUserIds || []) {
              broadcastChannel(delRes.fallbackChannelId, {
                type: 'screen-share-stopped',
                userId: stoppedId,
                channelId: msg.targetChannelId
              });
            }
            for (const movedId of delRes.movedUserIds) {
              const movedUser = roomManager.getUser(movedId);
              if (movedUser) {
                broadcastChannel(
                  delRes.fallbackChannelId,
                  { type: 'peer-joined', channelId: delRes.fallbackChannelId, user: movedUser },
                  movedId
                );
              }
              const movedWs = socketsByUserId.get(movedId);
              if (movedWs) {
                sendJson(movedWs, {
                  type: 'channel-joined',
                  voiceServerId: sid,
                  voiceServerName: voiceSrvDel?.name || '',
                  channelId: delRes.fallbackChannelId,
                  channelName: delRes.fallbackChannelName,
                  channelMuted: Boolean(delRes.fallbackChannelMuted),
                  channelAfk: Boolean(delRes.fallbackChannelAfk),
                  peers: roomManager.getChannelPeers(delRes.fallbackChannelId, movedId),
                  messages: roomManager.getChannelMessages(fallbackChannel),
                  movedBy: `${actor.nickname} (sala removida)`
                });
              }
            }
            break;
          }

          // Ações EXCLUSIVAS de Administrador deste servidor (Mod nunca tem acesso!)
          if (actor.role !== 'admin') {
            sendJson(ws, {
              type: 'error',
              code: 'FORBIDDEN',
              message: 'Apenas administradores podem executar esta ação.'
            });
            return;
          }

          if (action === 'update-server-profile') {
            const res = await userStore.updateServerProfile(sid, {
              name: msg.name,
              description: msg.description,
              icon: msg.icon,
              themeColor: msg.themeColor,
              welcomeMessage: msg.welcomeMessage,
              maxUsersPerChannel: msg.maxUsersPerChannel
            });
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            roomManager.setServerMaxUsers(sid, res.server.maxUsersPerChannel);
            broadcastState(sid);

            const memberKeys = new Set(userStore.getServerMemberUsernames(sid));
            for (const [uid, sock] of socketsByUserId.entries()) {
              const u = roomManager.getUser(uid);
              if (!u) continue;
              const uKey = String(u.username || '').toLowerCase();
              if (!memberKeys.has(uKey) && u.serverId !== sid && u.voiceServerId !== sid) continue;
              sendJson(sock, {
                type: 'servers-list',
                activeServerName: u.serverId === sid ? res.server.name : undefined,
                servers: userStore.getUserServers(u.username),
                notice: uid === userId ? `Dados do servidor "${res.server.name}" salvos!` : undefined
              });
            }
            break;
          }

          if (action === 'update-server-settings') {
            const wantAfk = Boolean(msg.afkEnabled);
            const rawMinutes =
              msg.afkTimeoutMinutes !== undefined ? Number(msg.afkTimeoutMinutes) : undefined;
            const srv = userStore.getServer(sid);
            if (!srv) {
              sendJson(ws, { type: 'error', code: 'SERVER_NOT_FOUND', message: 'Servidor não encontrado.' });
              return;
            }

            let nextAfkChannelId = srv.afkChannelId || null;

            if (wantAfk) {
              const afkCh = roomManager.ensureAfkChannel(sid);
              await userStore.saveChannel(afkCh);
              nextAfkChannelId = afkCh.id;
            } else {
              const existingAfk =
                (srv.afkChannelId && roomManager.channels.get(srv.afkChannelId)) ||
                Array.from(roomManager.channels.values()).find(
                  (c) => (c.serverId || DEFAULT_SERVER_ID) === sid && !c.isCategory && c.isAfk
                );
              if (existingAfk) {
                const delRes = roomManager.deleteChannel(existingAfk.id, { allowDeleteAfk: true });
                if (delRes.ok) {
                  await userStore.deletePersistedChannel(existingAfk.id);
                  const fallbackChannel = roomManager.channels.get(delRes.fallbackChannelId);
                  for (const movedId of delRes.movedUserIds) {
                    const movedUser = roomManager.getUser(movedId);
                    if (movedUser) {
                      broadcastChannel(
                        delRes.fallbackChannelId,
                        { type: 'peer-joined', channelId: delRes.fallbackChannelId, user: movedUser, wasMoved: true },
                        movedId
                      );
                    }
                    const movedWs = socketsByUserId.get(movedId);
                    if (movedWs) {
                      sendJson(movedWs, {
                        type: 'channel-joined',
                        voiceServerId: sid,
                        voiceServerName: srv.name || '',
                        channelId: delRes.fallbackChannelId,
                        channelName: delRes.fallbackChannelName,
                        channelMuted: Boolean(delRes.fallbackChannelMuted),
                        channelAfk: Boolean(delRes.fallbackChannelAfk),
                        peers: roomManager.getChannelPeers(delRes.fallbackChannelId, movedId),
                        messages: roomManager.getChannelMessages(fallbackChannel),
                        movedBy: `${actor.nickname} (sala AFK desativada)`
                      });
                    }
                  }
                }
              }
              nextAfkChannelId = null;
            }

            const upd = await userStore.updateServerAfkConfig(sid, {
              afkEnabled: wantAfk,
              afkTimeoutMinutes: rawMinutes,
              afkChannelId: nextAfkChannelId
            });
            if (!upd.ok) {
              sendJson(ws, { type: 'error', code: upd.code, message: upd.error });
              return;
            }

            broadcastState(sid);
            for (const uid of roomManager.getServerUserIds(sid)) {
              const u = roomManager.getUser(uid);
              const sock = socketsByUserId.get(uid);
              if (u && sock) {
                sendJson(sock, {
                  type: 'servers-list',
                  servers: userStore.getUserServers(u.username),
                  notice:
                    uid === userId
                      ? wantAfk
                        ? `Sala AFK automática ativada (${upd.server.afkTimeoutMinutes} min)!`
                        : 'Sala AFK automática desativada.'
                      : undefined
                });
              }
            }
            break;
          }

          if (action === 'list-roles') {
            sendJson(ws, {
              type: 'roles-list',
              serverId: sid,
              roles: userStore.listServerRoles(sid)
            });
            break;
          }

          if (action === 'create-role') {
            const res = await userStore.createServerRole(sid, {
              name: msg.name,
              color: msg.color,
              permissions: msg.permissions
            });
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            sendJson(ws, {
              type: 'roles-list',
              serverId: sid,
              roles: userStore.listServerRoles(sid),
              notice: `Cargo "${res.role.name}" criado!`
            });
            break;
          }

          if (action === 'update-role') {
            const res = await userStore.updateServerRole(sid, msg.roleId, {
              name: msg.name,
              color: msg.color,
              permissions: msg.permissions
            });
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            for (const uname of res.affectedUsernames || []) {
              const onlineMatches = roomManager.findUsersByUsername(uname, sid);
              for (const u of onlineMatches) {
                roomManager.setUserRole(u.id, res.role.id, res.role.permissions, res.role.name, res.role.color);
                const targetWs = socketsByUserId.get(u.id);
                if (targetWs) {
                  sendJson(targetWs, {
                    type: 'admin-auth',
                    ok: true,
                    role: res.role.id,
                    roleName: res.role.name,
                    roleColor: res.role.color,
                    permissions: res.role.permissions,
                    by: actor.nickname,
                    permissionsUpdated: true
                  });
                }
              }
            }
            broadcastState(sid);
            sendJson(ws, {
              type: 'roles-list',
              serverId: sid,
              roles: userStore.listServerRoles(sid),
              notice: `Permissões do cargo "${res.role.name}" salvas!`
            });
            sendJson(ws, {
              type: 'accounts-list',
              serverId: sid,
              storageType: userStore.storageType,
              accounts: sid === DEFAULT_SERVER_ID ? userStore.listAccounts() : userStore.listServerMembers(sid)
            });
            break;
          }

          if (action === 'delete-role') {
            const res = await userStore.deleteServerRole(sid, msg.roleId);
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            const userPerms = resolvePermissions('user');
            for (const uname of res.affectedUsernames || []) {
              const onlineMatches = roomManager.findUsersByUsername(uname, sid);
              for (const u of onlineMatches) {
                roomManager.setUserRole(u.id, 'user', userPerms, 'Usuário', '');
                const targetWs = socketsByUserId.get(u.id);
                if (targetWs) {
                  sendJson(targetWs, {
                    type: 'admin-auth',
                    ok: true,
                    role: 'user',
                    roleName: 'Usuário',
                    roleColor: '',
                    permissions: userPerms,
                    by: actor.nickname
                  });
                }
              }
            }
            broadcastState(sid);
            sendJson(ws, {
              type: 'roles-list',
              serverId: sid,
              roles: userStore.listServerRoles(sid),
              notice: `Cargo "${res.deletedRoleName}" excluído.`
            });
            sendJson(ws, {
              type: 'accounts-list',
              serverId: sid,
              storageType: userStore.storageType,
              accounts: sid === DEFAULT_SERVER_ID ? userStore.listAccounts() : userStore.listServerMembers(sid)
            });
            break;
          }

          if (action === 'set-role') {
            const nextRole = msg.value;
            if (!userStore.isValidServerRole(sid, nextRole)) {
              sendJson(ws, { type: 'error', code: 'INVALID_ROLE', message: 'Cargo inválido.' });
              return;
            }

            let targetUsername = typeof msg.username === 'string' ? msg.username.trim() : '';
            if (!targetUsername && msg.targetUserId) {
              const onlineTarget = roomManager.getUser(msg.targetUserId);
              if (onlineTarget && onlineTarget.serverId === sid) targetUsername = onlineTarget.username;
            }
            if (!targetUsername) {
              sendJson(ws, { type: 'error', code: 'USER_NOT_FOUND', message: 'Usuário não encontrado.' });
              return;
            }
            if (targetUsername.toLowerCase() === actor.username.toLowerCase()) {
              sendJson(ws, {
                type: 'error',
                code: 'INVALID_TARGET',
                message: 'Você não pode alterar seu próprio cargo.'
              });
              return;
            }

            const storeRes = await userStore.setMemberRole(sid, targetUsername, nextRole);
            if (!storeRes.ok) {
              sendJson(ws, { type: 'error', code: storeRes.code, message: storeRes.error });
              return;
            }

            const nextPerms = storeRes.account.permissions;
            const onlineMatches = roomManager.findUsersByUsername(targetUsername, sid);
            for (const u of onlineMatches) {
              roomManager.setUserRole(
                u.id,
                storeRes.account.role,
                nextPerms,
                storeRes.account.roleName,
                storeRes.account.roleColor
              );
              const targetWs = socketsByUserId.get(u.id);
              if (targetWs) {
                sendJson(targetWs, {
                  type: 'admin-auth',
                  ok: true,
                  role: storeRes.account.role,
                  roleName: storeRes.account.roleName,
                  roleColor: storeRes.account.roleColor,
                  permissions: nextPerms,
                  by: actor.nickname
                });
              }
            }

            broadcastState(sid);
            sendJson(ws, {
              type: 'accounts-list',
              serverId: sid,
              storageType: userStore.storageType,
              accounts: sid === DEFAULT_SERVER_ID ? userStore.listAccounts() : userStore.listServerMembers(sid)
            });
            break;
          }

          if (action === 'set-permissions') {
            const targetUsername = typeof msg.username === 'string' ? msg.username.trim() : '';
            const storeRes = await userStore.setMemberPermissions(sid, targetUsername, msg.permissions);
            if (!storeRes.ok) {
              sendJson(ws, { type: 'error', code: storeRes.code, message: storeRes.error });
              return;
            }

            const nextPerms = storeRes.account.permissions;
            const onlineMatches = roomManager.findUsersByUsername(targetUsername, sid);
            for (const u of onlineMatches) {
              roomManager.setUserPermissions(u.id, nextPerms);
              const targetWs = socketsByUserId.get(u.id);
              if (targetWs) {
                sendJson(targetWs, {
                  type: 'admin-auth',
                  ok: true,
                  role: storeRes.account.role,
                  permissions: nextPerms,
                  by: actor.nickname,
                  permissionsUpdated: true
                });
              }
            }

            broadcastState(sid);
            sendJson(ws, {
              type: 'accounts-list',
              serverId: sid,
              storageType: userStore.storageType,
              accounts: sid === DEFAULT_SERVER_ID ? userStore.listAccounts() : userStore.listServerMembers(sid),
              notice: `Permissões de ${storeRes.account.username} atualizadas!`
            });
            break;
          }

          if (action === 'list-accounts') {
            sendJson(ws, {
              type: 'accounts-list',
              serverId: sid,
              storageType: userStore.storageType,
              accounts: sid === DEFAULT_SERVER_ID ? userStore.listAccounts() : userStore.listServerMembers(sid)
            });
            break;
          }

          // Ações globais de banco de contas (apenas Admin dono do app no servidor principal)
          if (sid !== DEFAULT_SERVER_ID || !isGlobalAdmin) {
            sendJson(ws, {
              type: 'error',
              code: 'FORBIDDEN',
              message: 'Esta ação global só está disponível para o Administrador dono do aplicativo.'
            });
            return;
          }

          if (action === 'create-account') {
            const res = await userStore.adminCreateAccount({
              username: msg.username,
              password: msg.password,
              role: msg.role || 'user'
            });
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            sendJson(ws, {
              type: 'accounts-list',
              storageType: userStore.storageType,
              accounts: userStore.listAccounts(),
              notice: `Conta ${res.account.username} criada no banco de dados!`
            });
            break;
          }

          if (action === 'reset-password') {
            const targetUsername = typeof msg.username === 'string' ? msg.username.trim() : '';
            const res = await userStore.resetPassword(targetUsername, msg.newPassword);
            if (!res.ok) {
              sendJson(ws, { type: 'error', code: res.code, message: res.error });
              return;
            }
            // Desconecta sessões ativas do usuário cuja senha foi redefinida (exceto se o próprio admin redefiniu a si)
            if (targetUsername.toLowerCase() !== actor.username.toLowerCase()) {
              for (const u of roomManager.findUsersByUsername(targetUsername)) {
                evictUserSession(u.id, {
                  replacePayload: {
                    type: 'kicked',
                    reason: 'Sua senha foi redefinida pelo administrador. Faça login novamente.',
                    by: actor.nickname
                  },
                  closeCode: 4001,
                  closeReason: 'Password reset'
                });
              }
            }
            sendJson(ws, {
              type: 'accounts-list',
              storageType: userStore.storageType,
              accounts: userStore.listAccounts(),
              notice: `Senha de ${res.account.username} redefinida!`
            });
            break;
          }

          if (action === 'delete-account') {
            const targetUsername = typeof msg.username === 'string' ? msg.username.trim() : '';
            if (!targetUsername || targetUsername.toLowerCase() === actor.username.toLowerCase()) {
              sendJson(ws, { type: 'error', code: 'INVALID_TARGET', message: 'Conta inválida para remoção.' });
              return;
            }
            const del = await userStore.deleteAccount(targetUsername);
            if (!del.ok) {
              sendJson(ws, { type: 'error', code: del.code, message: del.error });
              return;
            }
            const onlineMatches = roomManager.findUsersByUsername(targetUsername);
            for (const u of onlineMatches) {
              const sock = socketsByUserId.get(u.id);
              if (sock) {
                sendJson(sock, {
                  type: 'kicked',
                  reason: 'Sua conta foi removida pelo administrador.',
                  by: actor.nickname
                });
                sock.close(4001, 'Account deleted');
              }
            }
            sendJson(ws, {
              type: 'accounts-list',
              storageType: userStore.storageType,
              accounts: userStore.listAccounts()
            });
            break;
          }

          sendJson(ws, { type: 'error', code: 'UNKNOWN_ADMIN_ACTION', message: `Ação inválida: ${action}` });
          break;
        }

        default:
          sendJson(ws, { type: 'error', code: 'UNKNOWN_TYPE', message: `Tipo desconhecido: ${msg.type}` });
      }
    }

    ws.on('close', (code) => {
      if (!userId) return;
      if (socketsByUserId.get(userId) === ws) {
        socketsByUserId.delete(userId);
      }
      const removed = roomManager.removeUser(userId);
      if (removed) {
        if (isMainModule) {
          console.log(`[-] ${removed.user.nickname} desconectou (code=${code})`);
        }
        if (removed.previousChannelId) {
          if (removed.hadScreenShare) {
            broadcastChannel(removed.previousChannelId, {
              type: 'screen-share-stopped',
              userId,
              channelId: removed.previousChannelId
            });
          }
          broadcastChannel(removed.previousChannelId, {
            type: 'peer-left',
            channelId: removed.previousChannelId,
            userId,
            nickname: removed.user.nickname
          });
        }
        broadcastState(removed.serverId);
        if (removed.voiceServerId && removed.voiceServerId !== removed.serverId) {
          broadcastState(removed.voiceServerId);
        }
      }
    });
  });

  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    for (const [ipKey, hits] of failedLogins.entries()) {
      const fresh = hits.filter((t) => now - t < 15 * 60 * 1000);
      if (fresh.length) failedLogins.set(ipKey, fresh);
      else failedLogins.delete(ipKey);
    }
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.missedHeartbeats = (client.missedHeartbeats || 0) + 1;
        if (client.missedHeartbeats >= maxMissedHeartbeats) {
          client.terminate();
          continue;
        }
      } else {
        client.missedHeartbeats = 0;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {}
    }
  }, heartbeatIntervalMs);
  heartbeatInterval.unref();

  const afkCheckIntervalMs = Math.max(50, Number(config.afkCheckIntervalMs) || 5000);
  const afkUnitMs = Math.max(20, Number(config.afkUnitMs) || 60000);
  const afkCheckInterval = setInterval(() => {
    const now = Date.now();
    for (const user of roomManager.users.values()) {
      if (!user.channelId || !user.voiceServerId) continue;
      if (!(user.muted || user.deafened) || !user.afkSince) continue;
      const sid = user.voiceServerId;
      const srv = userStore.getServer(sid);
      if (!srv || !srv.afkEnabled || !srv.afkChannelId) continue;
      if (user.channelId === srv.afkChannelId) continue;

      const timeoutMinutes = Math.max(1, Math.min(240, Number(srv.afkTimeoutMinutes) || 10));
      if (now - user.afkSince < timeoutMinutes * afkUnitMs) continue;

      const afkCh = roomManager.channels.get(srv.afkChannelId);
      if (!afkCh || (afkCh.serverId || DEFAULT_SERVER_ID) !== sid || afkCh.isCategory) continue;

      const moveRes = roomManager.joinChannel(user.id, afkCh.id, '', {
        bypassPassword: true,
        allowedServerId: sid
      });
      if (!moveRes.ok || moveRes.alreadyInChannel) continue;

      const movedUser = roomManager.getUser(user.id);
      if (moveRes.previousChannelId) {
        broadcastChannel(
          moveRes.previousChannelId,
          {
            type: 'peer-left',
            channelId: moveRes.previousChannelId,
            userId: user.id,
            nickname: movedUser?.nickname || user.nickname,
            wasMoved: true
          },
          user.id
        );
      }
      broadcastChannel(
        moveRes.channelId,
        { type: 'peer-joined', channelId: moveRes.channelId, user: movedUser, wasMoved: true },
        user.id
      );
      broadcastState(sid);

      const targetWs = socketsByUserId.get(user.id);
      if (targetWs) {
        sendJson(targetWs, {
          type: 'channel-joined',
          voiceServerId: sid,
          voiceServerName: srv.name,
          channelId: moveRes.channelId,
          channelName: afkCh.name,
          channelMuted: true,
          channelAfk: true,
          afkAutoMoved: true,
          afkMinutes: timeoutMinutes,
          peers: moveRes.peers,
          messages: moveRes.messages
        });
      }
    }
  }, afkCheckIntervalMs);
  afkCheckInterval.unref();

  const keepAliveUrl = String(
    config.keepAliveUrl !== undefined
      ? config.keepAliveUrl
      : process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL || ''
  )
    .trim()
    .replace(/\/+$/, '');
  const keepAliveIntervalMs = Math.max(60_000, Number(config.keepAliveIntervalMs) || 10 * 60 * 1000);
  let keepAliveTimer = null;

  async function start() {
    await userStore.init();
    roomManager.loadPersistedChannels(userStore.listChannels());
    for (const srv of userStore.listAllServers()) {
      roomManager.setServerMaxUsers(srv.id, srv.maxUsersPerChannel);
      if (srv.afkEnabled && (!srv.afkChannelId || !roomManager.channels.has(srv.afkChannelId))) {
        const afkCh = roomManager.ensureAfkChannel(srv.id);
        await userStore.saveChannel(afkCh);
        await userStore.updateServerAfkConfig(srv.id, { afkChannelId: afkCh.id });
      }
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    if (keepAliveUrl && /^https?:\/\//i.test(keepAliveUrl)) {
      const pingSelfHealth = () => {
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), 15000);
        abortTimer.unref?.();
        fetch(`${keepAliveUrl}/api/health`, {
          method: 'GET',
          headers: { 'User-Agent': 'RicardinhoSpeak-KeepAlive/1.0' },
          signal: controller.signal
        })
          .catch(() => {})
          .finally(() => clearTimeout(abortTimer));
      };
      keepAliveTimer = setInterval(pingSelfHealth, keepAliveIntervalMs);
      keepAliveTimer.unref();
    }

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : config.port;
    return {
      protocol,
      host: config.host,
      port: actualPort,
      storageType: userStore.storageType,
      mailProvider: mailer.provider || null,
      keepAliveEnabled: Boolean(keepAliveTimer),
      url: `${protocol}://localhost:${actualPort}`
    };
  }

  async function close() {
    clearInterval(heartbeatInterval);
    clearInterval(afkCheckInterval);
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    pendingRegistrations.close();
    mediaStore.close();
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    await userStore.close();
  }

  return { server, wss, roomManager, userStore, mediaStore, config, start, close };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  const app = createOpenSpeakServer();
  app
    .start()
    .then(({ url, host, port, storageType, mailProvider, keepAliveEnabled }) => {
      console.log(`🎙️  Ricardinho Speak rodando em ${url} (bind ${host}:${port})`);
      console.log(`💾 Banco de contas: ${storageType === 'postgresql' ? 'PostgreSQL (DATABASE_URL)' : 'Arquivo local (data/users.json)'}`);
      if (keepAliveEnabled) {
        console.log('💓 Keep-alive interno ativo (GET /api/health periódico)');
      }
      if (app.config.requireEmailVerification) {
        console.log(
          mailProvider
            ? `📧 Verificação de e-mail ativa via ${mailProvider.toUpperCase()}`
            : '⚠️  Verificação de e-mail ativa sem provedor (configure BREVO_API_KEY ou RESEND_API_KEY + MAIL_FROM)'
        );
      }
      console.log(`🛡️  Token de Administrador: ${app.config.adminToken}`);
      if (app.config.inviteCode) {
        console.log(`🔒 Código de Convite ativo para cadastro`);
      }
    })
    .catch((err) => {
      console.error('Erro ao iniciar Ricardinho Speak:', err);
      process.exit(1);
    });
}
