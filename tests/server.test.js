import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOpenSpeakServer as createRealOpenSpeakServer } from '../server/index.js';

// Mantém os testes legados (v1–v2.9) usando cadastro direto com senhas curtas;
// o teste v3.1 abaixo valida o comportamento real de produção (e-mail + código + senha forte).
function createOpenSpeakServer(overrides = {}) {
  return createRealOpenSpeakServer({
    requireEmailVerification: false,
    requireEmailOnRegister: false,
    strongPasswords: false,
    ...overrides
  });
}

async function registerUser(baseUrl, { username, password = '1234', adminToken = '', inviteCode = '' }) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, adminToken, inviteCode })
  });
  const json = await res.json();
  return { status: res.status, ...json };
}

async function loginUser(baseUrl, { username, password = '1234' }) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const json = await res.json();
  return { status: res.status, ...json };
}

function createClient(wsUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers });
    const queue = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8'));
      const waiterIdx = waiters.findIndex((w) => w.predicate(msg));
      if (waiterIdx !== -1) {
        const [waiter] = waiters.splice(waiterIdx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        send(payload) {
          ws.send(JSON.stringify(payload));
        },
        waitFor(predicate, timeoutMs = 3000) {
          const queuedIdx = queue.findIndex(predicate);
          if (queuedIdx !== -1) {
            return Promise.resolve(queue.splice(queuedIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === res);
              if (idx !== -1) waiters.splice(idx, 1);
              rej(new Error('Timeout esperando mensagem WebSocket'));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
        waitClose(timeoutMs = 3000) {
          return new Promise((res, rej) => {
            if (ws.readyState === WebSocket.CLOSED) return res(1000);
            const timer = setTimeout(() => rej(new Error('Timeout esperando close')), timeoutMs);
            ws.once('close', (code) => {
              clearTimeout(timer);
              res(code);
            });
          });
        },
        expectNoMessage(predicate, durationMs = 150) {
          return new Promise((res, rej) => {
            const existing = queue.find(predicate);
            if (existing) {
              rej(new Error(`Mensagem inesperada recebida: ${JSON.stringify(existing)}`));
              return;
            }
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.reject === rej);
              if (idx !== -1) waiters.splice(idx, 1);
              res();
            }, durationMs);
            waiters.push({
              predicate,
              reject: rej,
              timer,
              resolve: (msg) => {
                clearTimeout(timer);
                rej(new Error(`Mensagem inesperada recebida: ${JSON.stringify(msg)}`));
              }
            });
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once('close', res);
            ws.close();
          });
        }
      });
    });

    ws.once('error', reject);
  });
}

test('Open Speak: cadastro, login, WASM, canais com senha, chat e sinalização WebRTC', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'secret-admin-123',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  // 1. Health, logo e RNNoise WASM
  const healthRes = await fetch(`${url}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.authRequired, true);

  const logoRes = await fetch(`${url}/assets/logo.png`);
  assert.equal(logoRes.status, 200);

  const joinRes = await fetch(`${url}/join?canal=squad-1`);
  assert.equal(joinRes.status, 200);
  const joinHtml = await joinRes.text();
  assert.match(joinHtml, /openspeak:\/\/connect/);

  const voicesRes = await fetch(`${url}/api/tts/voices`);
  assert.equal(voicesRes.status, 200);
  const voicesJson = await voicesRes.json();
  assert.ok(Array.isArray(voicesJson.voices) && voicesJson.voices.length >= 5);

  const wasmRes = await fetch(`${url}/vendor/rnnoise.wasm`);
  assert.equal(wasmRes.status, 200);
  assert.match(wasmRes.headers.get('content-type') || '', /application\/wasm/);

  // 2. Conexão sem token é rejeitada
  const anon = await createClient(wsUrl);
  anon.send({ type: 'hello', token: 'token-invalido' });
  const authErr = await anon.waitFor((m) => m.type === 'error');
  assert.equal(authErr.code, 'AUTH_REQUIRED');
  assert.equal(await anon.waitClose(), 4002);

  // 3. Cadastro e login de Alice (Admin) e Bob (Usuário Comum)
  const aliceReg = await registerUser(url, { username: 'Alice', password: 'pass1', adminToken: 'secret-admin-123' });
  assert.equal(aliceReg.status, 201);
  assert.equal(aliceReg.user.role, 'admin');

  const dupReg = await registerUser(url, { username: 'alice', password: 'pass2' });
  assert.equal(dupReg.status, 400);
  assert.equal(dupReg.code, 'USERNAME_TAKEN');

  const bobReg = await registerUser(url, { username: 'Bob', password: 'pass2' });
  assert.equal(bobReg.status, 201);
  assert.equal(bobReg.user.role, 'user');

  const bobLogin = await loginUser(url, { username: 'Bob', password: 'pass2' });
  assert.equal(bobLogin.status, 200);

  const alice = await createClient(wsUrl);
  const bob = await createClient(wsUrl);
  t.after(async () => {
    await alice.close();
    await bob.close();
  });

  alice.send({ type: 'hello', token: aliceReg.token });
  const aliceWelcome = await alice.waitFor((m) => m.type === 'welcome');
  assert.equal(aliceWelcome.currentChannelId, null);
  assert.equal(aliceWelcome.username, 'Alice');

  // Alice clica em Lobby para conectar na voz
  alice.send({ type: 'join-channel', channelId: 'lobby' });
  await alice.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  bob.send({ type: 'hello', token: bobLogin.token, inviteCode: 'principal' });
  const bobWelcome = await bob.waitFor((m) => m.type === 'welcome');
  assert.equal(bobWelcome.activeServerId, 'main');
  assert.equal(bobWelcome.currentChannelId, null);

  bob.send({ type: 'join-channel', channelId: 'lobby' });
  const bobJoinedLobby = await bob.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');
  assert.deepEqual(bobJoinedLobby.peers, [aliceWelcome.userId]);

  // 4. Sinalização WebRTC dentro do mesmo canal
  bob.send({
    type: 'signal',
    targetId: aliceWelcome.userId,
    data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0' } }
  });
  const signalAtAlice = await alice.waitFor((m) => m.type === 'signal');
  assert.equal(signalAtAlice.fromId, bobWelcome.userId);

  // 5. Usuário comum (Bob) NÃO pode criar sala; Admin (Alice) cria canal temporário com senha
  bob.send({ type: 'create-channel', name: 'Sala Proibida' });
  const bobCreateErr = await bob.waitFor((m) => m.type === 'error' && m.code === 'FORBIDDEN');
  assert.equal(bobCreateErr.code, 'FORBIDDEN');

  alice.send({
    type: 'create-channel',
    name: 'Squad Secreto',
    password: 'ggwp',
    autoJoin: true
  });
  const aliceJoinedTemp = await alice.waitFor((m) => m.type === 'channel-joined');
  const tempChannelId = aliceJoinedTemp.channelId;

  bob.send({ type: 'join-channel', channelId: tempChannelId, password: 'errada' });
  const wrongPassErr = await bob.waitFor((m) => m.type === 'error');
  assert.equal(wrongPassErr.code, 'WRONG_PASSWORD');

  bob.send({ type: 'join-channel', channelId: tempChannelId, password: 'ggwp' });
  const bobJoinedTemp = await bob.waitFor((m) => m.type === 'channel-joined');
  assert.equal(bobJoinedTemp.channelId, tempChannelId);
  const aliceHeardBobJoin = await alice.waitFor((m) => m.type === 'peer-joined' && m.channelId === tempChannelId);
  assert.equal(aliceHeardBobJoin.user?.nickname, 'Bob');

  // Remoção automática ao esvaziar
  alice.send({ type: 'join-channel', channelId: 'lobby' });
  await alice.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');
  const bobHeardAliceLeave = await bob.waitFor((m) => m.type === 'peer-left' && m.channelId === tempChannelId);
  assert.equal(bobHeardAliceLeave.nickname, 'Alice');
  bob.send({ type: 'join-channel', channelId: 'lobby' });
  await bob.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  const finalState = await alice.waitFor(
    (m) => m.type === 'state' && !m.state.channels.some((c) => c.id === tempChannelId)
  );
  assert.equal(finalState.state.channels.some((c) => c.id === tempChannelId), false);
});

test('Open Speak: hierarquia estrita Admin > Moderador > Usuário e banimento por IP', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'dono-secret',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  // Criar 3 contas: Dono (admin), ModUser (será promovido a mod), Comum (user)
  const donoReg = await registerUser(url, { username: 'Dono', password: '1234', adminToken: 'dono-secret' });
  assert.equal(donoReg.user.role, 'admin');

  const modReg = await registerUser(url, { username: 'Moderador1', password: '1234' });
  const comumReg = await registerUser(url, { username: 'JogadorComum', password: '1234' });

  const dono = await createClient(wsUrl);
  const mod = await createClient(wsUrl);
  const comum = await createClient(wsUrl, { 'x-forwarded-for': '198.51.100.77' });
  t.after(async () => {
    await dono.close();
    await mod.close();
    await comum.close();
  });

  dono.send({ type: 'hello', token: donoReg.token, channelId: 'squad-1' });
  const donoWelcome = await dono.waitFor((m) => m.type === 'welcome');
  assert.equal(donoWelcome.role, 'admin');
  assert.equal(donoWelcome.currentChannelId, 'squad-1');

  mod.send({ type: 'hello', token: modReg.token, inviteCode: 'principal' });
  const modWelcome = await mod.waitFor((m) => m.type === 'welcome');

  comum.send({ type: 'hello', token: comumReg.token, inviteCode: 'principal' });
  const comumWelcome = await comum.waitFor((m) => m.type === 'welcome');

  // 1. Usuário comum NÃO pode mover ninguém
  comum.send({ type: 'admin-action', action: 'move', targetUserId: modWelcome.userId, targetChannelId: 'afk' });
  const comumErr = await comum.waitFor((m) => m.type === 'error');
  assert.equal(comumErr.code, 'FORBIDDEN');

  // 2. Admin promove Moderador1 para cargo 'mod'
  dono.send({ type: 'admin-action', action: 'set-role', username: 'Moderador1', value: 'mod' });
  const modPromoted = await mod.waitFor((m) => m.type === 'admin-auth' && m.role === 'mod');
  assert.equal(modPromoted.role, 'mod');

  const accountsList = await dono.waitFor((m) => m.type === 'accounts-list');
  assert.equal(accountsList.accounts.find((a) => a.username === 'Moderador1')?.role, 'mod');

  // 3. Moderador PODE mover e mutar usuário comum
  mod.send({ type: 'admin-action', action: 'move', targetUserId: comumWelcome.userId, targetChannelId: 'squad-2' });
  const comumMoved = await comum.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'squad-2');
  assert.equal(comumMoved.movedBy, 'Moderador1');

  mod.send({ type: 'admin-action', action: 'server-mute', targetUserId: comumWelcome.userId, value: true });
  const comumMuted = await comum.waitFor((m) => m.type === 'server-muted');
  assert.equal(comumMuted.serverMuted, true);

  // 4. Moderador NUNCA tem poder sobre o Admin (mover, mutar, kickar, alterar cargo ou banir)
  for (const forbiddenCmd of [
    { action: 'move', targetUserId: donoWelcome.userId, targetChannelId: 'afk' },
    { action: 'server-mute', targetUserId: donoWelcome.userId, value: true },
    { action: 'kick', targetUserId: donoWelcome.userId },
    { action: 'set-role', username: 'Dono', value: 'user' },
    { action: 'ban', targetUserId: donoWelcome.userId }
  ]) {
    mod.send({ type: 'admin-action', ...forbiddenCmd });
    const denied = await mod.waitFor((m) => m.type === 'error');
    assert.equal(denied.code, 'FORBIDDEN');
  }

  // 5. Admin PODE mover o Moderador e Banir/Desbanir IP do usuário comum
  dono.send({ type: 'admin-action', action: 'move', targetUserId: modWelcome.userId, targetChannelId: 'squad-1' });
  const modMoved = await mod.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'squad-1');
  assert.equal(modMoved.movedBy, 'Dono');

  const comumClosed = comum.waitClose();
  dono.send({ type: 'admin-action', action: 'ban', targetUserId: comumWelcome.userId, reason: 'Teste ban' });
  const bans = await dono.waitFor((m) => m.type === 'bans-list');
  assert.equal(bans.bans.length, 1);
  assert.equal(await comumClosed, 4003);

  // Desbanir libera novamente
  dono.send({ type: 'admin-action', action: 'unban', ip: '198.51.100.77' });
  const emptyBans = await dono.waitFor((m) => m.type === 'bans-list' && m.bans.length === 0);
  assert.equal(emptyBans.bans.length, 0);

  // 6. Admin cria conta direto no banco e redefine senha
  dono.send({
    type: 'admin-action',
    action: 'create-account',
    username: 'AmigoBanco',
    password: 'initpass',
    role: 'mod'
  });
  const afterCreate = await dono.waitFor(
    (m) => m.type === 'accounts-list' && m.accounts.some((a) => a.username === 'AmigoBanco')
  );
  assert.equal(afterCreate.accounts.find((a) => a.username === 'AmigoBanco')?.role, 'mod');

  const firstLogin = await loginUser(url, { username: 'AmigoBanco', password: 'initpass' });
  assert.equal(firstLogin.status, 200);
  assert.equal(firstLogin.user.role, 'mod');

  dono.send({
    type: 'admin-action',
    action: 'reset-password',
    username: 'AmigoBanco',
    newPassword: 'newpass99'
  });
  await dono.waitFor((m) => m.type === 'accounts-list' && /redefinida/i.test(m.notice || ''));

  const oldLoginFail = await loginUser(url, { username: 'AmigoBanco', password: 'initpass' });
  assert.equal(oldLoginFail.status, 401);

  const newLoginOk = await loginUser(url, { username: 'AmigoBanco', password: 'newpass99' });
  assert.equal(newLoginOk.status, 200);
});

test('Open Speak: categorias em árvore, permissões granulares de moderador e mídia temporária', async (t) => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');
  const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openspeak-media-'));

  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'admin-tree-token',
    usersFilePath: null,
    mediaDirPath: tmpMediaDir,
    mediaTtlMs: 300 // TTL curto só no teste para validar expiração
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
    fs.rmSync(tmpMediaDir, { recursive: true, force: true });
  });

  const adminReg = await registerUser(url, { username: 'AdminTree', password: '1234', adminToken: 'admin-tree-token' });
  const modReg = await registerUser(url, { username: 'ModPerms', password: '1234' });
  const userReg = await registerUser(url, { username: 'Player1', password: '1234' });

  const admin = await createClient(wsUrl);
  const mod = await createClient(wsUrl);
  const player = await createClient(wsUrl);
  t.after(async () => {
    await admin.close();
    await mod.close();
    await player.close();
  });

  admin.send({ type: 'hello', token: adminReg.token });
  await admin.waitFor((m) => m.type === 'welcome');

  mod.send({ type: 'hello', token: modReg.token, inviteCode: 'principal' });
  await mod.waitFor((m) => m.type === 'welcome');

  player.send({ type: 'hello', token: userReg.token, inviteCode: 'principal' });
  const playerWelcome = await player.waitFor((m) => m.type === 'welcome');

  // 1. Admin cria categoria "Counter-Strike" (não comunicável) e sala permanente dentro dela
  admin.send({ type: 'admin-action', action: 'create-category', name: 'Counter-Strike' });
  const stateWithCat = await admin.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.name === 'Counter-Strike' && c.isCategory)
  );
  const csCat = stateWithCat.state.channels.find((c) => c.name === 'Counter-Strike');
  assert.equal(csCat.isCategory, true);

  // Entrar na categoria deve retornar IS_CATEGORY
  player.send({ type: 'join-channel', channelId: csCat.id });
  const catJoinErr = await player.waitFor((m) => m.type === 'error' && m.code === 'IS_CATEGORY');
  assert.equal(catJoinErr.code, 'IS_CATEGORY');

  // Admin cria sala permanente "Sala CS - 1" dentro da categoria Counter-Strike
  admin.send({
    type: 'create-channel',
    name: 'Sala CS - 1',
    parentId: csCat.id,
    permanent: true,
    autoJoin: false
  });
  const stateWithCsRoom = await admin.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.name === 'Sala CS - 1' && c.parentId === csCat.id)
  );
  const csRoom = stateWithCsRoom.state.channels.find((c) => c.name === 'Sala CS - 1');
  assert.equal(csRoom.permanent, true);
  assert.equal(csRoom.parentId, csCat.id);

  // Admin reordena/move sala via reorder-channels (drag & drop)
  admin.send({
    type: 'admin-action',
    action: 'reorder-channels',
    updates: [{ id: csRoom.id, parentId: csCat.id, order: 10 }]
  });
  const reorderedState = await admin.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.id === csRoom.id && c.order === 10)
  );
  assert.equal(reorderedState.state.channels.find((c) => c.id === csRoom.id)?.order, 10);

  // Admin move Player1 para "Sala CS - 1"
  admin.send({
    type: 'admin-action',
    action: 'move',
    targetUserId: playerWelcome.userId,
    targetChannelId: csRoom.id
  });
  const movedPlayer = await player.waitFor((m) => m.type === 'channel-joined' && m.channelId === csRoom.id);
  assert.equal(movedPlayer.movedBy, 'AdminTree');

  // 2. Admin promove ModPerms a moderador e remove a permissão moveUsers
  admin.send({ type: 'admin-action', action: 'set-role', username: 'ModPerms', value: 'mod' });
  await mod.waitFor((m) => m.type === 'admin-auth' && m.role === 'mod');

  admin.send({
    type: 'admin-action',
    action: 'set-permissions',
    username: 'ModPerms',
    permissions: { manageChannels: false, moveUsers: false, serverMute: true, banUsers: false, deleteMessages: true }
  });
  const updatedModAuth = await mod.waitFor((m) => m.type === 'admin-auth' && m.permissionsUpdated === true);
  assert.equal(updatedModAuth.permissions.moveUsers, false);
  assert.equal(updatedModAuth.permissions.serverMute, true);

  // Mod sem moveUsers não pode mover Player1
  mod.send({
    type: 'admin-action',
    action: 'move',
    targetUserId: playerWelcome.userId,
    targetChannelId: 'lobby'
  });
  const modMoveDenied = await mod.waitFor((m) => m.type === 'error' && m.code === 'FORBIDDEN');
  assert.equal(modMoveDenied.code, 'FORBIDDEN');

  // 3. Upload de imagem temporária + Range request + chat com anexo + expiração automática
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
  const uploadRes = await fetch(`${url}/api/media/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${userReg.token}`,
      'Content-Type': 'image/png',
      'X-Filename': encodeURIComponent('print-cs.png')
    },
    body: fakePng
  });
  assert.equal(uploadRes.status, 200);
  const uploadJson = await uploadRes.json();
  assert.equal(uploadJson.ok, true);
  assert.equal(uploadJson.media.kind, 'image');

  const getMediaRes = await fetch(`${url}${uploadJson.media.url}`);
  assert.equal(getMediaRes.status, 200);
  const gotBuf = Buffer.from(await getMediaRes.arrayBuffer());
  assert.deepEqual(gotBuf, fakePng);

  const rangeRes = await fetch(`${url}${uploadJson.media.url}`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(rangeRes.status, 206);
  const partialBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(partialBuf.length, 4);

  // Enviar no chat da sala
  player.send({ type: 'chat', text: 'Olha o clutch', attachmentId: uploadJson.media.id });
  const chatMsg = await player.waitFor((m) => m.type === 'chat' && m.message?.attachment?.id === uploadJson.media.id);
  assert.equal(chatMsg.message.attachment.filename, 'print-cs.png');

  // Aguarda expirar TTL (300ms no teste) e verifica 410 Gone
  await new Promise((r) => setTimeout(r, 380));
  const expiredRes = await fetch(`${url}${uploadJson.media.url}`);
  assert.equal(expiredRes.status, 410);
});

test('Open Speak v2.0: servidores individuais estilo Discord, convites, isolamento e cargos por servidor', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'root-admin-v2',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  // Dois usuários comuns + 1 Admin Dono do App
  const appOwnerReg = await registerUser(url, { username: 'DonoApp', password: '1234', adminToken: 'root-admin-v2' });
  const joaoReg = await registerUser(url, { username: 'JoaoCriador', password: '1234' });
  const mariaReg = await registerUser(url, { username: 'MariaAmiga', password: '1234' });
  assert.equal(appOwnerReg.user.role, 'admin');
  assert.equal(joaoReg.user.role, 'user');

  const appOwner = await createClient(wsUrl);
  const joao = await createClient(wsUrl);
  const maria = await createClient(wsUrl);
  t.after(async () => {
    await appOwner.close();
    await joao.close();
    await maria.close();
  });

  appOwner.send({ type: 'hello', token: appOwnerReg.token });
  const ownerWelcome = await appOwner.waitFor((m) => m.type === 'welcome');
  assert.equal(ownerWelcome.isGlobalAdmin, true);

  joao.send({ type: 'hello', token: joaoReg.token });
  const joaoWelcome = await joao.waitFor((m) => m.type === 'welcome');
  assert.equal(joaoWelcome.activeServerId, null);
  assert.equal(joaoWelcome.servers.length, 0);
  assert.equal(joaoWelcome.role, 'user');
  assert.equal(joaoWelcome.isGlobalAdmin, false);

  maria.send({ type: 'hello', token: mariaReg.token });
  const mariaWelcome = await maria.waitFor((m) => m.type === 'welcome');
  assert.equal(mariaWelcome.activeServerId, null);
  assert.equal(mariaWelcome.servers.length, 0); // Novo usuário não entra automaticamente no Open Speak Server!

  // 1. João cria seu próprio servidor "Clã do CS2" e vira Admin APENAS nele
  joao.send({ type: 'create-server', name: 'Clã do CS2' });
  const joaoSwitched = await joao.waitFor((m) => m.type === 'server-switched');
  assert.equal(joaoSwitched.serverName, 'Clã do CS2');
  assert.equal(joaoSwitched.role, 'admin');
  const inviteCode = joaoSwitched.activeServer.inviteCode;
  assert.ok(inviteCode && inviteCode.length >= 4);

  // Verifica que o servidor novo já nasce com a categoria "Lobby" contendo a sala "Lobby"
  const initLobbyCat = joaoSwitched.state.channels.find((c) => c.name === 'Lobby' && c.isCategory);
  const initLobbyRoom = joaoSwitched.state.channels.find((c) => c.name === 'Lobby' && !c.isCategory);
  assert.ok(initLobbyCat, 'Categoria Lobby deve ser criada automaticamente');
  assert.ok(initLobbyRoom, 'Sala Lobby deve ser criada automaticamente');
  assert.equal(initLobbyRoom.parentId, initLobbyCat.id);

  // João (apenas Admin do próprio grupo) NÃO tem acesso ao BD global de servidores
  joao.send({ type: 'admin-action', action: 'list-all-servers' });
  const joaoDbDenied = await joao.waitFor((m) => m.type === 'error' && m.code === 'FORBIDDEN');
  assert.equal(joaoDbDenied.code, 'FORBIDDEN');

  // Dono do App TEM acesso ao BD global de servidores da comunidade
  appOwner.send({ type: 'admin-action', action: 'list-all-servers' });
  const ownerAllSrvs = await appOwner.waitFor((m) => m.type === 'all-servers-list');
  assert.ok(ownerAllSrvs.servers.some((s) => s.id === joaoSwitched.activeServerId && s.ownerUsername === 'JoaoCriador'));

  // 2. Endpoint público de convite (/api/invites/:code) retorna nome e contagem
  const invRes = await fetch(`${url}/api/invites/${encodeURIComponent(inviteCode)}`);
  assert.equal(invRes.status, 200);
  const invJson = await invRes.json();
  assert.equal(invJson.server.name, 'Clã do CS2');
  assert.equal(invJson.server.onlineCount, 1);

  // 3. João cria uma categoria e sala permanente dentro do servidor dele
  joao.send({ type: 'admin-action', action: 'create-category', name: 'Counter-Strike' });
  const stateWithCat = await joao.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.name === 'Counter-Strike' && c.isCategory)
  );
  const csCat = stateWithCat.state.channels.find((c) => c.name === 'Counter-Strike' && c.isCategory);
  // Maria (no servidor main) NÃO vê a categoria do servidor do João
  await maria.expectNoMessage((m) => m.type === 'state' && m.state.channels.some((c) => c.name === 'Counter-Strike'), 120);

  // 3b. João entra na sala Lobby criada e tenta apagar enquanto ela é a ÚNICA sala -> retorna LAST_ROOM
  const customLobbyId = initLobbyRoom.id;
  joao.send({ type: 'join-channel', channelId: customLobbyId });
  await joao.waitFor((m) => m.type === 'channel-joined' && m.channelId === customLobbyId);
  joao.send({ type: 'admin-action', action: 'delete-channel', targetChannelId: customLobbyId });
  const lastRoomErr = await joao.waitFor((m) => m.type === 'error' && m.code === 'LAST_ROOM');
  assert.equal(lastRoomErr.code, 'LAST_ROOM');

  // João cria uma nova sala permanente "Espera AFK" e agora CONSEGUE apagar o Lobby do servidor criado!
  joao.send({
    type: 'create-channel',
    name: 'Espera AFK',
    parentId: csCat.id,
    permanent: true,
    mutedRoom: false,
    autoJoin: false
  });
  const stateWithAfk = await joao.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.name === 'Espera AFK')
  );
  const afkRoom = stateWithAfk.state.channels.find((c) => c.name === 'Espera AFK');
  assert.equal(afkRoom.mutedRoom, false);

  joao.send({ type: 'admin-action', action: 'delete-channel', targetChannelId: customLobbyId });
  const joaoMovedFallback = await joao.waitFor(
    (m) => m.type === 'channel-joined' && m.channelId === afkRoom.id
  );
  assert.equal(joaoMovedFallback.channelName, 'Espera AFK');

  // 4. Maria entra no servidor do João usando o link de convite completo (visualiza primeiro sem auto-entrar na sala)
  maria.send({ type: 'join-server', inviteCode: `${url}/join?convite=${inviteCode}` });
  const mariaJoined = await maria.waitFor((m) => m.type === 'server-switched' && m.activeServerId === joaoSwitched.activeServerId);
  assert.equal(mariaJoined.role, 'user');
  assert.equal(mariaJoined.currentChannelId, null);
  assert.ok(mariaJoined.state.channels.some((c) => c.name === 'Counter-Strike'));
  assert.equal(mariaJoined.state.channels.some((c) => c.id === customLobbyId), false);

  // Maria clica para entrar na sala "Espera AFK"
  maria.send({ type: 'join-channel', channelId: afkRoom.id });
  await maria.waitFor((m) => m.type === 'channel-joined' && m.channelId === afkRoom.id);

  // 4b. João edita "Espera AFK" para virar "Sala Silenciosa" + Sala Mutada (mic bloqueado)
  joao.send({
    type: 'admin-action',
    action: 'edit-channel',
    targetChannelId: afkRoom.id,
    name: 'Sala Silenciosa',
    description: 'Apenas ouvintes',
    mutedRoom: true
  });
  const mariaMutedEvt = await maria.waitFor((m) => m.type === 'channel-muted' && m.channelId === afkRoom.id);
  assert.equal(mariaMutedEvt.mutedRoom, true);

  // Maria tenta ativar speaking na sala mutada -> servidor bloqueia speaking=false
  maria.send({ type: 'user-state', speaking: true });
  await joao.expectNoMessage((m) => m.type === 'speaking' && m.userId === mariaJoined.user?.id && m.speaking === true, 120);

  // 4c. Sistema de Cargos & Permissões (Moderador pré-existente + Cargo personalizado + Excluir mensagens)
  joao.send({ type: 'admin-action', action: 'list-roles' });
  const initialRoles = await joao.waitFor((m) => m.type === 'roles-list');
  assert.ok(initialRoles.roles.some((r) => r.id === 'mod' && r.name === 'Moderador' && r.isSystem));

  // Não é possível excluir o cargo Moderador padrão
  joao.send({ type: 'admin-action', action: 'delete-role', roleId: 'mod' });
  const delModDenied = await joao.waitFor((m) => m.type === 'error' && m.code === 'CANNOT_DELETE_SYSTEM_ROLE');
  assert.equal(delModDenied.code, 'CANNOT_DELETE_SYSTEM_ROLE');

  // João cria cargo personalizado "Sub-Líder" com permissão de excluir mensagens e mover, mas SEM criar salas
  joao.send({
    type: 'admin-action',
    action: 'create-role',
    name: 'Sub-Líder',
    color: '#a855f7',
    permissions: { manageChannels: false, moveUsers: true, serverMute: false, banUsers: false, deleteMessages: true }
  });
  const rolesAfterCreate = await joao.waitFor(
    (m) => m.type === 'roles-list' && m.roles.some((r) => r.name === 'Sub-Líder')
  );
  const subLeaderRole = rolesAfterCreate.roles.find((r) => r.name === 'Sub-Líder');
  assert.equal(subLeaderRole.color, '#a855f7');

  // João atribui o cargo "Sub-Líder" para Maria
  joao.send({ type: 'admin-action', action: 'set-role', username: 'MariaAmiga', value: subLeaderRole.id });
  const mariaCustomAuth = await maria.waitFor((m) => m.type === 'admin-auth' && m.role === subLeaderRole.id);
  assert.equal(mariaCustomAuth.roleName, 'Sub-Líder');
  assert.equal(mariaCustomAuth.permissions.deleteMessages, true);
  assert.equal(mariaCustomAuth.permissions.manageChannels, false);

  // Maria com "Sub-Líder" (manageChannels: false) NÃO pode criar sala
  maria.send({ type: 'create-channel', name: 'Nao Pode' });
  const mariaCreateDenied = await maria.waitFor((m) => m.type === 'error' && m.code === 'FORBIDDEN');
  assert.equal(mariaCreateDenied.code, 'FORBIDDEN');

  // João manda mensagem no chat e Maria (deleteMessages: true) exclui a mensagem em tempo real
  joao.send({ type: 'chat', text: 'Mensagem para apagar' });
  const sentChat = await maria.waitFor((m) => m.type === 'chat' && m.message?.text === 'Mensagem para apagar');
  maria.send({
    type: 'admin-action',
    action: 'delete-message',
    channelId: afkRoom.id,
    messageId: sentChat.message.id
  });
  const deletedEvt = await joao.waitFor(
    (m) => m.type === 'chat-deleted' && m.messageId === sentChat.message.id
  );
  assert.equal(deletedEvt.messageId, sentChat.message.id);

  // João exclui o cargo "Sub-Líder" -> Maria volta automaticamente para 'user'
  joao.send({ type: 'admin-action', action: 'delete-role', roleId: subLeaderRole.id });
  const mariaDemotedAfterDel = await maria.waitFor((m) => m.type === 'admin-auth' && m.role === 'user');
  assert.equal(mariaDemotedAfterDel.role, 'user');

  // 5. João promove Maria a Admin (líder) no servidor dele — mas Maria AINDA não pode excluir o servidor (só dono ou Dono do App!)
  joao.send({ type: 'admin-action', action: 'set-role', username: 'MariaAmiga', value: 'admin' });
  const mariaLeader = await maria.waitFor((m) => m.type === 'admin-auth' && m.role === 'admin');
  assert.equal(mariaLeader.role, 'admin');

  maria.send({ type: 'delete-server', serverId: joaoSwitched.activeServerId });
  const mariaDelDenied = await maria.waitFor((m) => m.type === 'error' && m.code === 'FORBIDDEN');
  assert.equal(mariaDelDenied.code, 'FORBIDDEN');

  // Maria entra também no 'main' por convite para testar remoção da barra lateral mesmo estando em outro grupo
  maria.send({ type: 'join-server', inviteCode: 'principal' });
  const mariaOnMain = await maria.waitFor((m) => m.type === 'server-switched' && m.activeServerId === 'main');
  assert.ok(mariaOnMain.servers.some((s) => s.id === joaoSwitched.activeServerId));

  // 6. João exclui o servidor dele -> SOME IMEDIATAMENTE da barra lateral da Maria mesmo ela estando em 'main', e João fica sem servidor (activeServerId: null)!
  joao.send({ type: 'delete-server', serverId: joaoSwitched.activeServerId });
  const joaoAfterDel = await joao.waitFor((m) => m.type === 'server-switched' && m.activeServerId === null);
  assert.equal(joaoAfterDel.servers.length, 0);
  const mariaUpdatedRail = await maria.waitFor(
    (m) => m.type === 'servers-list' && !m.servers.some((s) => s.id === joaoSwitched.activeServerId)
  );
  assert.equal(mariaUpdatedRail.servers.some((s) => s.id === joaoSwitched.activeServerId), false);

  // 7. Link antigo do servidor excluído agora dá expirado (/api/invites -> 404, join-server -> INVALID_INVITE, hello -> expiredInvite)
  const deadInvRes = await fetch(`${url}/api/invites/${encodeURIComponent(inviteCode)}`);
  assert.equal(deadInvRes.status, 404);

  maria.send({ type: 'join-server', inviteCode });
  const deadJoinErr = await maria.waitFor((m) => m.type === 'error' && m.code === 'INVALID_INVITE');
  assert.equal(deadJoinErr.code, 'INVALID_INVITE');

  await maria.close();
  const lateVisitor = await createClient(wsUrl);
  t.after(async () => lateVisitor.close());
  lateVisitor.send({ type: 'hello', token: mariaReg.token, inviteCode });
  const lateWelcome = await lateVisitor.waitFor((m) => m.type === 'welcome');
  assert.equal(lateWelcome.expiredInvite, true);
});

test('Open Speak: salas padrão apagadas no servidor principal não retornam após reiniciar', async (t) => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openspeak-persist-'));
  const usersFile = path.join(tmpDir, 'users.json');

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1ª execução: Admin exclui squad-1, squad-2 e afk
  const app1 = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'persist-admin',
    usersFilePath: usersFile
  });
  const started1 = await app1.start();
  const adminReg = await registerUser(started1.url, {
    username: 'AdminPersist',
    password: '1234',
    adminToken: 'persist-admin'
  });
  const ws1 = await createClient(`ws://127.0.0.1:${started1.port}/ws`);
  ws1.send({ type: 'hello', token: adminReg.token });
  await ws1.waitFor((m) => m.type === 'welcome');

  for (const chId of ['squad-1', 'squad-2', 'afk']) {
    ws1.send({ type: 'admin-action', action: 'delete-channel', targetChannelId: chId });
    await ws1.waitFor((m) => m.type === 'state' && !m.state.channels.some((c) => c.id === chId));
  }
  await ws1.close();
  await app1.close();

  // 2ª execução (simulando restart/deploy no Render): squad-1, squad-2 e afk NÃO devem voltar!
  const app2 = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'persist-admin',
    usersFilePath: usersFile
  });
  t.after(async () => app2.close());
  const started2 = await app2.start();
  const ws2 = await createClient(`ws://127.0.0.1:${started2.port}/ws`);
  t.after(async () => ws2.close());
  ws2.send({ type: 'hello', token: adminReg.token });
  const welcome2 = await ws2.waitFor((m) => m.type === 'welcome');
  const ids = welcome2.state.channels.map((c) => c.id);
  assert.equal(ids.includes('lobby'), true);
  assert.equal(ids.includes('squad-1'), false);
  assert.equal(ids.includes('squad-2'), false);
  assert.equal(ids.includes('afk'), false);
});

test('Open Speak v2.3: Sala AFK automática, bloqueio de nome reservado, mover entre categorias e timer AFK', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'afk-admin-token',
    usersFilePath: null,
    afkCheckIntervalMs: 50,
    afkUnitMs: 120 // 1 "minuto" = 120ms no teste para validar o timer AFK rápido
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(async () => app.close());

  const adminReg = await registerUser(url, { username: 'AdminAfk', password: '1234', adminToken: 'afk-admin-token' });
  const playerReg = await registerUser(url, { username: 'JogadorAfk', password: '1234' });

  const admin = await createClient(wsUrl);
  const player = await createClient(wsUrl);
  t.after(async () => {
    await admin.close();
    await player.close();
  });

  admin.send({ type: 'hello', token: adminReg.token });
  await admin.waitFor((m) => m.type === 'welcome');

  player.send({ type: 'hello', token: playerReg.token });
  await player.waitFor((m) => m.type === 'welcome');

  // Cria servidor novo do admin para testar AFK limpo
  admin.send({ type: 'create-server', name: 'Grupo AFK' });
  const srvSwitched = await admin.waitFor((m) => m.type === 'server-switched');
  const inviteCode = srvSwitched.activeServer.inviteCode;

  player.send({ type: 'join-server', inviteCode });
  const playerSw = await player.waitFor((m) => m.type === 'server-switched' && m.activeServerId === srvSwitched.activeServerId);
  const groupLobby = playerSw.state.channels.find((c) => !c.isCategory);
  player.send({ type: 'join-channel', channelId: groupLobby.id });
  await player.waitFor((m) => m.type === 'channel-joined' && m.channelId === groupLobby.id);
  admin.send({ type: 'join-channel', channelId: groupLobby.id });
  await admin.waitFor((m) => m.type === 'channel-joined' && m.channelId === groupLobby.id);

  // 1. Tentar criar sala manualmente com nome "AFK" ou "afk" é bloqueado
  admin.send({ type: 'create-channel', name: 'AFK', permanent: true, autoJoin: false });
  const reservedErr1 = await admin.waitFor((m) => m.type === 'error' && m.code === 'RESERVED_AFK_NAME');
  assert.equal(reservedErr1.code, 'RESERVED_AFK_NAME');

  admin.send({ type: 'create-channel', name: 'afk', permanent: true, autoJoin: false });
  const reservedErr2 = await admin.waitFor((m) => m.type === 'error' && m.code === 'RESERVED_AFK_NAME');
  assert.equal(reservedErr2.code, 'RESERVED_AFK_NAME');

  // 2. Ativar opção de Sala AFK automática cria a sala AFK (isAfk: true, mutedRoom: true)
  admin.send({
    type: 'admin-action',
    action: 'update-server-settings',
    afkEnabled: true,
    afkTimeoutMinutes: 1
  });
  const stateWithAfk = await admin.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.isAfk && c.name === 'AFK')
  );
  const afkCh = stateWithAfk.state.channels.find((c) => c.isAfk);
  assert.equal(afkCh.mutedRoom, true);
  assert.equal(afkCh.isAfk, true);

  // 3. Sala AFK pode ser movida para uma categoria, mas não pode ser apagada diretamente
  const lobbyCat = stateWithAfk.state.channels.find((c) => c.isCategory);
  assert.ok(lobbyCat);
  admin.send({ type: 'admin-action', action: 'move-channel', targetChannelId: afkCh.id, parentId: lobbyCat.id });
  const stateAfkMovedCat = await admin.waitFor(
    (m) => m.type === 'state' && m.state.channels.some((c) => c.id === afkCh.id && c.parentId === lobbyCat.id)
  );
  assert.equal(stateAfkMovedCat.state.channels.find((c) => c.id === afkCh.id)?.parentId, lobbyCat.id);

  admin.send({ type: 'admin-action', action: 'delete-channel', targetChannelId: afkCh.id });
  const directDelErr = await admin.waitFor((m) => m.type === 'error' && m.code === 'CANNOT_DELETE_AFK_DIRECTLY');
  assert.equal(directDelErr.code, 'CANNOT_DELETE_AFK_DIRECTLY');

  // 4. Jogador muta microfone -> após timeout AFK é movido automaticamente para a sala AFK!
  player.send({ type: 'user-state', muted: true });
  const afkAutoJoin = await player.waitFor(
    (m) => m.type === 'channel-joined' && m.channelId === afkCh.id && m.afkAutoMoved === true
  );
  assert.equal(afkAutoJoin.channelAfk, true);
  assert.equal(afkAutoJoin.channelMuted, true);
  assert.equal(afkAutoJoin.afkMinutes, 1);

  // Admin recebeu peer-left com wasMoved: true (silencioso para os outros)
  const peerLeftEvt = await admin.waitFor((m) => m.type === 'peer-left' && m.wasMoved === true);
  assert.equal(peerLeftEvt.wasMoved, true);

  // 5. Desativar Sala AFK remove a sala AFK e devolve o jogador para a sala normal
  admin.send({
    type: 'admin-action',
    action: 'update-server-settings',
    afkEnabled: false,
    afkTimeoutMinutes: 1
  });
  const playerReturned = await player.waitFor(
    (m) => m.type === 'channel-joined' && m.channelId !== afkCh.id
  );
  assert.equal(playerReturned.channelAfk, false);
  const stateNoAfk = await admin.waitFor(
    (m) => m.type === 'state' && !m.state.channels.some((c) => c.isAfk)
  );
  assert.equal(stateNoAfk.state.channels.some((c) => c.isAfk), false);
});

test('Open Speak v2.4: navegar entre grupos sem sair da sala atual e entrar apenas ao clicar na sala', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'browse-admin',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(async () => app.close());

  const u1Reg = await registerUser(url, { username: 'Navegador1', password: '1234' });
  const u2Reg = await registerUser(url, { username: 'AmigoSala', password: '1234' });

  const u1 = await createClient(wsUrl);
  const u2 = await createClient(wsUrl);
  t.after(async () => {
    await u1.close();
    await u2.close();
  });

  // 1. Ao abrir o app (com convite para 'main'), NÃO conecta automaticamente em nenhuma sala
  u1.send({ type: 'hello', token: u1Reg.token, inviteCode: 'principal' });
  const u1Welcome = await u1.waitFor((m) => m.type === 'welcome');
  assert.equal(u1Welcome.activeServerId, 'main');
  assert.equal(u1Welcome.currentChannelId, null);
  assert.equal(u1Welcome.voiceServerId, null);

  u2.send({ type: 'hello', token: u2Reg.token, inviteCode: 'principal' });
  const u2Welcome = await u2.waitFor((m) => m.type === 'welcome');
  assert.equal(u2Welcome.activeServerId, 'main');
  assert.equal(u2Welcome.currentChannelId, null);

  // 2. Ambos clicam em Lobby no servidor principal para conectar na voz
  u1.send({ type: 'join-channel', channelId: 'lobby' });
  await u1.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');
  u2.send({ type: 'join-channel', channelId: 'lobby' });
  await u2.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  // 3. u1 cria outro servidor -> muda a visualização para ver o novo servidor SEM desconectar do Lobby de 'main'!
  u1.send({ type: 'create-server', name: 'Grupo Espiada' });
  const swB = await u1.waitFor((m) => m.type === 'server-switched');
  assert.equal(swB.voiceChanged, false);
  assert.equal(swB.activeServerId !== 'main', true);
  assert.equal(swB.voiceServerId, 'main');
  assert.equal(swB.currentChannelId, 'lobby');

  // u2 (no Lobby de 'main') NÃO recebeu peer-left! u1 continua na call!
  await u2.expectNoMessage((m) => m.type === 'peer-left' && m.userId === u1Welcome.userId, 120);

  // 4. u1 agora clica na sala Lobby do novo servidor -> SÓ AGORA sai de 'main' e conecta no novo servidor!
  const bLobby = swB.state.channels.find((c) => !c.isCategory);
  u1.send({ type: 'join-channel', channelId: bLobby.id });
  const u1JoinedB = await u1.waitFor((m) => m.type === 'channel-joined' && m.channelId === bLobby.id);
  assert.equal(u1JoinedB.voiceServerId, swB.activeServerId);

  const u2SawLeave = await u2.waitFor((m) => m.type === 'peer-left' && m.userId === u1Welcome.userId);
  assert.equal(u2SawLeave.channelId, 'lobby');

  // 5. u1 pode desconectar da sala de voz sem sair do app (leave-channel)
  u1.send({ type: 'leave-channel' });
  const u1Left = await u1.waitFor((m) => m.type === 'channel-left');
  assert.equal(u1Left.previousChannelId, bLobby.id);
});

test('Open Speak v2.7: alterar nick em tempo real com persistência mantendo login original', async (t) => {
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openspeak-nick-'));
  const usersFile = path.join(tmpDir, 'users.json');

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'nick-admin',
    usersFilePath: usersFile
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(async () => app.close());

  const u1Reg = await registerUser(url, { username: 'RicardinLogin', password: '1234' });
  const u2Reg = await registerUser(url, { username: 'ColegaNick', password: '1234' });
  assert.equal(u1Reg.user.nickname, 'RicardinLogin');

  const u1 = await createClient(wsUrl);
  const u2 = await createClient(wsUrl);
  t.after(async () => {
    await u1.close();
    await u2.close();
  });

  u1.send({ type: 'hello', token: u1Reg.token, inviteCode: 'principal' });
  const w1 = await u1.waitFor((m) => m.type === 'welcome');
  assert.equal(w1.username, 'RicardinLogin');
  assert.equal(w1.nickname, 'RicardinLogin');

  u2.send({ type: 'hello', token: u2Reg.token, inviteCode: 'principal' });
  await u2.waitFor((m) => m.type === 'welcome');

  u1.send({ type: 'join-channel', channelId: 'lobby' });
  await u1.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');
  u2.send({ type: 'join-channel', channelId: 'lobby' });
  await u2.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  // 1. Nick inválido (curto demais ou caracteres proibidos) é rejeitado
  u1.send({ type: 'change-nickname', nickname: 'a' });
  const errShort = await u1.waitFor((m) => m.type === 'error' && m.code === 'INVALID_NICKNAME');
  assert.equal(errShort.code, 'INVALID_NICKNAME');

  u1.send({ type: 'change-nickname', nickname: '<script>x</script>' });
  const errChars = await u1.waitFor((m) => m.type === 'error' && m.code === 'INVALID_NICKNAME');
  assert.equal(errChars.code, 'INVALID_NICKNAME');

  // 2. Alterar nick válido atualiza em tempo real para o próprio usuário e para colegas na sala
  u1.send({ type: 'change-nickname', nickname: '[CLÃ] Ricardin' });
  const nickChanged = await u1.waitFor((m) => m.type === 'nickname-changed');
  assert.equal(nickChanged.username, 'RicardinLogin');
  assert.equal(nickChanged.nickname, '[CLÃ] Ricardin');

  const peerSawNewNick = await u2.waitFor(
    (m) =>
      m.type === 'state' &&
      m.state.channels.some((c) => c.users.some((u) => u.username === 'RicardinLogin' && u.nickname === '[CLÃ] Ricardin'))
  );
  assert.ok(peerSawNewNick);

  // 3. Mensagens no chat usam o novo nick
  u1.send({ type: 'chat', text: 'Salve galera!' });
  const chatMsg = await u2.waitFor((m) => m.type === 'chat' && m.message.text === 'Salve galera!');
  assert.equal(chatMsg.message.nickname, '[CLÃ] Ricardin');

  // 4. Novo login continua usando o username original e mantém o nick salvo!
  const loginRes = await fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'RicardinLogin', password: '1234' })
  });
  const loginData = await loginRes.json();
  assert.equal(loginData.ok, true);
  assert.equal(loginData.user.username, 'RicardinLogin');
  assert.equal(loginData.user.nickname, '[CLÃ] Ricardin');

  // 5. Reconectar no WS carrega o nick salvo automaticamente
  await u1.close();
  const u1Re = await createClient(wsUrl);
  t.after(async () => u1Re.close());
  u1Re.send({ type: 'hello', token: loginData.token });
  const wRe = await u1Re.waitFor((m) => m.type === 'welcome');
  assert.equal(wRe.username, 'RicardinLogin');
  assert.equal(wRe.nickname, '[CLÃ] Ricardin');
});

test('Open Speak v2.8: compartilhamento de tela P2P sob demanda (qualidade, FPS, watch-screen e encerramento automático)', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'screen-admin',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(async () => app.close());

  const streamerReg = await registerUser(url, { username: 'StreamerP2P', password: '1234' });
  const viewerReg = await registerUser(url, { username: 'ViewerP2P', password: '1234' });

  const streamer = await createClient(wsUrl);
  const viewer = await createClient(wsUrl);
  t.after(async () => {
    await streamer.close();
    await viewer.close();
  });

  streamer.send({ type: 'hello', token: streamerReg.token, inviteCode: 'principal' });
  const sw = await streamer.waitFor((m) => m.type === 'welcome');

  viewer.send({ type: 'hello', token: viewerReg.token, inviteCode: 'principal' });
  const vw = await viewer.waitFor((m) => m.type === 'welcome');

  // 1. Não pode iniciar live sem estar em uma sala de voz
  streamer.send({ type: 'screen-share-state', active: true, resolution: '720p', fps: 30, hasAudio: true });
  const notInChErr = await streamer.waitFor((m) => m.type === 'error' && m.code === 'NOT_IN_CHANNEL');
  assert.equal(notInChErr.code, 'NOT_IN_CHANNEL');

  // 2. Ambos entram no Lobby
  streamer.send({ type: 'join-channel', channelId: 'lobby' });
  await streamer.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');
  viewer.send({ type: 'join-channel', channelId: 'lobby' });
  await viewer.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  // 3. Streamer inicia live 1080p @ 60 FPS -> estado broadcasta AO VIVO
  streamer.send({ type: 'screen-share-state', active: true, resolution: '1080p', fps: 60, hasAudio: true });
  const stateLive = await viewer.waitFor(
    (m) =>
      m.type === 'state' &&
      m.state.channels.some((c) =>
        c.users.some((u) => u.id === sw.userId && u.screenShare?.active && u.screenShare.resolution === '1080p' && u.screenShare.fps === 60)
      )
  );
  assert.ok(stateLive);

  // 4. Viewer pede para assistir sob demanda (watch-screen: true) -> streamer recebe screen-watcher
  viewer.send({ type: 'watch-screen', streamerId: sw.userId, watching: true });
  const watcherOn = await streamer.waitFor(
    (m) => m.type === 'screen-watcher' && m.watcherId === vw.userId && m.watching === true
  );
  assert.equal(watcherOn.watching, true);

  // 5. Streamer altera qualidade ao vivo para 480p @ 15 FPS
  streamer.send({ type: 'screen-share-state', active: true, resolution: '480p', fps: 15, hasAudio: true });
  const stateDowngraded = await viewer.waitFor(
    (m) =>
      m.type === 'state' &&
      m.state.channels.some((c) =>
        c.users.some((u) => u.id === sw.userId && u.screenShare?.resolution === '480p' && u.screenShare?.fps === 15)
      )
  );
  assert.ok(stateDowngraded);

  // 6. Streamer sai da sala -> viewer recebe screen-share-stopped automaticamente!
  streamer.send({ type: 'leave-channel' });
  const stoppedEvt = await viewer.waitFor(
    (m) => m.type === 'screen-share-stopped' && m.userId === sw.userId
  );
  assert.equal(stoppedEvt.userId, sw.userId);
});

test('Ricardinho Speak v2.9: edição completa dos dados do servidor (nome, ícone, cor, descrição, boas-vindas e limite por sala)', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'profile-admin',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(async () => app.close());

  // 1. /api/health informa o novo nome Ricardinho Speak
  const healthRes = await fetch(`${url}/api/health`);
  const health = await healthRes.json();
  assert.equal(health.app, 'Ricardinho Speak');

  const ownerReg = await registerUser(url, { username: 'DonoSrv', password: '1234' });
  const memberReg = await registerUser(url, { username: 'MembroSrv', password: '1234' });
  const extraReg = await registerUser(url, { username: 'ExtraSrv', password: '1234' });

  const owner = await createClient(wsUrl);
  const member = await createClient(wsUrl);
  const extra = await createClient(wsUrl);
  t.after(async () => {
    await owner.close();
    await member.close();
    await extra.close();
  });

  owner.send({ type: 'hello', token: ownerReg.token });
  await owner.waitFor((m) => m.type === 'welcome');

  owner.send({ type: 'create-server', name: 'Clã Inicial' });
  const createdSw = await owner.waitFor((m) => m.type === 'server-switched');
  const inviteCode = createdSw.activeServer.inviteCode;
  const lobbyCh = createdSw.state.channels.find((c) => !c.isCategory);

  member.send({ type: 'hello', token: memberReg.token, inviteCode });
  await member.waitFor((m) => m.type === 'welcome' && m.activeServerId === createdSw.activeServerId);

  // 2. Dono edita nome, ícone, cor, descrição, boas-vindas e limite por sala (2 pessoas)
  owner.send({
    type: 'admin-action',
    action: 'update-server-profile',
    name: 'Squad Ricardinho',
    icon: 'RS',
    themeColor: '#a855f7',
    description: 'Clã oficial de CS2',
    welcomeMessage: 'Bem-vindo ao Squad!',
    maxUsersPerChannel: 2
  });

  const memberUpdated = await member.waitFor(
    (m) => m.type === 'servers-list' && m.activeServerName === 'Squad Ricardinho'
  );
  const updatedSrv = memberUpdated.servers.find((s) => s.id === createdSw.activeServerId);
  assert.equal(updatedSrv.name, 'Squad Ricardinho');
  assert.equal(updatedSrv.icon, 'RS');
  assert.equal(updatedSrv.themeColor, '#a855f7');
  assert.equal(updatedSrv.description, 'Clã oficial de CS2');
  assert.equal(updatedSrv.welcomeMessage, 'Bem-vindo ao Squad!');
  assert.equal(updatedSrv.maxUsersPerChannel, 2);

  // 3. Endpoint público de convite (/api/invites/:code) retorna a descrição e cor atualizadas
  const invRes = await fetch(`${url}/api/invites/${encodeURIComponent(inviteCode)}`);
  const invData = await invRes.json();
  assert.equal(invData.server.name, 'Squad Ricardinho');
  assert.equal(invData.server.description, 'Clã oficial de CS2');
  assert.equal(invData.server.themeColor, '#a855f7');

  // 4. Novo limite de 2 pessoas por sala é respeitado no RoomManager
  owner.send({ type: 'join-channel', channelId: lobbyCh.id });
  await owner.waitFor((m) => m.type === 'channel-joined' && m.channelId === lobbyCh.id);
  member.send({ type: 'join-channel', channelId: lobbyCh.id });
  await member.waitFor((m) => m.type === 'channel-joined' && m.channelId === lobbyCh.id);

  extra.send({ type: 'hello', token: extraReg.token, inviteCode });
  await extra.waitFor((m) => m.type === 'welcome' && m.activeServerId === createdSw.activeServerId);
  extra.send({ type: 'join-channel', channelId: lobbyCh.id });
  const fullErr = await extra.waitFor((m) => m.type === 'error' && m.code === 'CHANNEL_FULL');
  assert.equal(fullErr.code, 'CHANNEL_FULL');
});

test('Ricardinho Speak v3.1.2: cadastro direto com e-mail salvo (sem código), senha forte, login vs apelido#0000 e contas antigas preservadas', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ricardinho-v312-'));
  const usersFile = path.join(tmpDir, 'users.json');

  // 1. Cria uma conta legada (sem e-mail, senha curta "1234", sem código #0000) usando o modo antigo
  {
    const legacyApp = createOpenSpeakServer({
      port: 0,
      host: '127.0.0.1',
      adminToken: 'v31-admin',
      usersFilePath: usersFile
    });
    const { url } = await legacyApp.start();
    const legReg = await registerUser(url, { username: 'ContaAntiga', password: '1234' });
    assert.equal(legReg.ok, true);
    await legacyApp.close();
    const raw = JSON.parse(fs.readFileSync(usersFile, 'utf-8'));
    delete raw.users[0].discriminator;
    fs.writeFileSync(usersFile, JSON.stringify(raw, null, 2), 'utf-8');
  }

  // 2. Inicia o servidor REAL de produção (emailVerification: false, requireEmailOnRegister: true, strongPasswords: true)
  const app = createRealOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'v31-admin',
    usersFilePath: usersFile
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 3. /api/health informa cadastro direto com e-mail salvo (sem obrigatoriedade de confirmação) e senha forte
  const health = await (await fetch(`${url}/api/health`)).json();
  assert.equal(health.emailVerification, false);
  assert.equal(health.requireEmail, true);
  assert.equal(health.strongPasswords, true);

  // 4. Conta antiga continua fazendo login normalmente com "1234" e ganhou código #0000 automático
  const oldLogin = await loginUser(url, { username: 'ContaAntiga', password: '1234' });
  assert.equal(oldLogin.ok, true);
  assert.equal(oldLogin.user.username, 'ContaAntiga');
  assert.match(oldLogin.user.tag, /^\d{4}$/);

  const postJson = async (endpoint, body) => {
    const res = await fetch(`${url}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, ...(await res.json()) };
  };

  // 5. Validações de senha fraca, confirmação divergente e e-mail obrigatório/válido
  const weakRes = await postJson('/api/auth/register', {
    username: 'ricardo.login',
    nickname: 'Ricardinho',
    email: 'ricardo@exemplo.com',
    password: 'fraca',
    confirmPassword: 'fraca'
  });
  assert.equal(weakRes.ok, false);
  assert.equal(weakRes.code, 'WEAK_PASSWORD');

  const mismatchRes = await postJson('/api/auth/register', {
    username: 'ricardo.login',
    nickname: 'Ricardinho',
    email: 'ricardo@exemplo.com',
    password: 'SenhaForte!99',
    confirmPassword: 'OutraSenha!99'
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.code, 'PASSWORD_MISMATCH');

  const badEmailRes = await postJson('/api/auth/register', {
    username: 'ricardo.login',
    nickname: 'Ricardinho',
    email: 'invalido',
    password: 'SenhaForte!99',
    confirmPassword: 'SenhaForte!99'
  });
  assert.equal(badEmailRes.ok, false);
  assert.equal(badEmailRes.code, 'INVALID_EMAIL');

  // 6. Cadastro direto cria a conta na hora com e-mail salvo (sem código), apelido separado e #0000
  const created = await postJson('/api/auth/register', {
    username: 'ricardo.login',
    nickname: 'Ricardinho',
    email: 'ricardo@exemplo.com',
    password: 'SenhaForte!99',
    confirmPassword: 'SenhaForte!99'
  });
  assert.equal(created.status, 201);
  assert.equal(created.ok, true);
  assert.equal(created.user.username, 'ricardo.login');
  assert.equal(created.user.nickname, 'Ricardinho');
  assert.match(created.user.tag, /^\d{4}$/);

  // 7. E-mail duplicado é bloqueado e /register/start (clientes v3.1.0/v3.1.1 antigos) também cria direto
  const dupEmail = await postJson('/api/auth/register', {
    username: 'outro.user',
    nickname: 'Outro',
    email: 'ricardo@exemplo.com',
    password: 'SenhaForte!99',
    confirmPassword: 'SenhaForte!99'
  });
  assert.equal(dupEmail.ok, false);
  assert.equal(dupEmail.code, 'EMAIL_TAKEN');

  const compatStart = await postJson('/api/auth/register/start', {
    username: 'compat.user',
    nickname: 'Compat',
    email: 'compat@exemplo.com',
    password: 'SenhaForte!99',
    confirmPassword: 'SenhaForte!99'
  });
  assert.equal(compatStart.status, 201);
  assert.equal(compatStart.ok, true);
  assert.equal(compatStart.user.username, 'compat.user');

  // 8. Login funciona tanto pelo nome de usuário quanto pelo e-mail salvo
  const loginByEmail = await loginUser(url, { username: 'ricardo@exemplo.com', password: 'SenhaForte!99' });
  assert.equal(loginByEmail.ok, true);
  assert.equal(loginByEmail.user.username, 'ricardo.login');

  // 9. WebSocket entrega nickname resumido, tag #0000, e-mail salvo e memberSince para a minivisualização
  const c1 = await createClient(wsUrl);
  const c2 = await createClient(wsUrl);
  t.after(async () => {
    await c1.close();
    await c2.close();
  });

  c1.send({ type: 'hello', token: created.token });
  const w1 = await c1.waitFor((m) => m.type === 'welcome');
  assert.equal(w1.username, 'ricardo.login');
  assert.equal(w1.nickname, 'Ricardinho');
  assert.equal(w1.tag, created.user.tag);
  assert.equal(w1.email, 'ricardo@exemplo.com');

  c1.send({ type: 'create-server', name: 'Grupo Perfil' });
  const srvSw = await c1.waitFor((m) => m.type === 'server-switched');
  const lobby = srvSw.state.channels.find((c) => !c.isCategory);

  c1.send({ type: 'join-channel', channelId: lobby.id });
  await c1.waitFor((m) => m.type === 'channel-joined' && m.channelId === lobby.id);

  c2.send({ type: 'hello', token: oldLogin.token, inviteCode: srvSw.activeServer.inviteCode });
  const w2 = await c2.waitFor((m) => m.type === 'welcome' && m.activeServerId === srvSw.activeServerId);
  const roomInState = w2.state.channels.find((c) => c.id === lobby.id);
  const ricardoInRoom = roomInState.users.find((u) => u.nickname === 'Ricardinho');
  assert.ok(ricardoInRoom, 'Usuário deve aparecer na sala pelo apelido resumido');
  assert.equal(ricardoInRoom.tag, created.user.tag);
  assert.ok(typeof ricardoInRoom.memberSince === 'number' && ricardoInRoom.memberSince > 0);
});

test('Ricardinho Speak v3.2: bloqueio absoluto de sessão duplicada (App/Navegador/2 Navegadores/2 PCs) e transferência limpa', async (t) => {
  const app = createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'single-session-admin',
    usersFilePath: null
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  t.after(async () => {
    await app.close();
  });

  const userReg = await registerUser(url, { username: 'UnicoUser', password: '1234' });
  const amigoReg = await registerUser(url, { username: 'AmigoObservador', password: '1234' });

  // 1. Usuário entra pelo Aplicativo Desktop e entra em uma sala de voz
  const desktop1 = await createClient(wsUrl);
  const amigo = await createClient(wsUrl);
  t.after(async () => {
    await desktop1.close();
    await amigo.close();
  });

  desktop1.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'desktop',
    clientInstanceId: 'desk-inst-1',
    inviteCode: 'principal'
  });
  const deskWelcome = await desktop1.waitFor((m) => m.type === 'welcome');
  desktop1.send({ type: 'join-channel', channelId: 'lobby' });
  await desktop1.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  amigo.send({ type: 'hello', token: amigoReg.token, clientType: 'web', clientInstanceId: 'amigo-1', inviteCode: 'principal' });
  await amigo.waitFor((m) => m.type === 'welcome');
  amigo.send({ type: 'join-channel', channelId: 'lobby' });
  await amigo.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  // 2. Mesma conta tenta entrar pelo Navegador -> DEVE ser bloqueada com session-conflict
  const browser1 = await createClient(wsUrl);
  t.after(async () => browser1.close());
  browser1.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'web',
    clientInstanceId: 'web-inst-1'
  });
  const conflictDeskWeb = await browser1.waitFor((m) => m.type === 'session-conflict');
  assert.equal(conflictDeskWeb.code, 'ACCOUNT_ALREADY_CONNECTED');
  assert.equal(conflictDeskWeb.existingClientType, 'desktop');
  assert.equal(conflictDeskWeb.currentClientType, 'web');
  assert.equal(conflictDeskWeb.inVoiceChannel, true);

  // Enquanto bloqueado, o navegador NÃO pode entrar em sala nem mandar chat
  browser1.send({ type: 'join-channel', channelId: 'lobby' });
  const blockedErr = await browser1.waitFor((m) => m.type === 'error' && m.code === 'NOT_AUTHENTICATED');
  assert.equal(blockedErr.code, 'NOT_AUTHENTICATED');

  // Apenas 1 cópia do UnicoUser existe no servidor/call
  assert.equal(app.roomManager.findUsersByUsername('UnicoUser').length, 1);

  // 3. Usuário escolhe "Continuar no Navegador e fechar o Aplicativo" (forceTakeover: true)
  const deskClosePromise = new Promise((resolve) => {
    desktop1.ws.once('close', (code) => resolve(code));
  });
  browser1.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'web',
    clientInstanceId: 'web-inst-1',
    forceTakeover: true
  });

  const replacedOnDesk = await desktop1.waitFor((m) => m.type === 'session-replaced');
  assert.equal(replacedOnDesk.replacedBy, 'web');
  assert.equal(replacedOnDesk.closeDesktopApp, true);
  assert.equal(await deskClosePromise, 4009);

  // Amigo vê peer-left da sessão antiga imediatamente
  const amigoSawLeft = await amigo.waitFor((m) => m.type === 'peer-left' && m.userId === deskWelcome.userId);
  assert.equal(amigoSawLeft.userId, deskWelcome.userId);

  const webWelcome = await browser1.waitFor((m) => m.type === 'welcome');
  assert.equal(webWelcome.username, 'UnicoUser');
  assert.equal(app.roomManager.findUsersByUsername('UnicoUser').length, 1);

  // 4. Segundo navegador (ou outra aba / outro PC) tenta entrar com a mesma conta -> bloqueado!
  const browser2 = await createClient(wsUrl);
  t.after(async () => browser2.close());
  browser2.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'web',
    clientInstanceId: 'web-inst-2'
  });
  const conflictWebWeb = await browser2.waitFor((m) => m.type === 'session-conflict');
  assert.equal(conflictWebWeb.existingClientType, 'web');
  assert.equal(conflictWebWeb.currentClientType, 'web');
  assert.equal(app.roomManager.findUsersByUsername('UnicoUser').length, 1);

  // 5. Aplicativo Desktop tenta entrar enquanto Navegador está ativo -> bloqueado e depois toma posse
  const desktop2 = await createClient(wsUrl);
  t.after(async () => desktop2.close());
  desktop2.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'desktop',
    clientInstanceId: 'desk-inst-2'
  });
  const conflictWebDesk = await desktop2.waitFor((m) => m.type === 'session-conflict');
  assert.equal(conflictWebDesk.existingClientType, 'web');
  assert.equal(conflictWebDesk.currentClientType, 'desktop');

  const webClosePromise = new Promise((resolve) => {
    browser1.ws.once('close', (code) => resolve(code));
  });
  desktop2.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'desktop',
    clientInstanceId: 'desk-inst-2',
    forceTakeover: true
  });
  const replacedOnWeb = await browser1.waitFor((m) => m.type === 'session-replaced');
  assert.equal(replacedOnWeb.replacedBy, 'desktop');
  assert.equal(replacedOnWeb.closeDesktopApp, false);
  assert.equal(await webClosePromise, 4009);
  await desktop2.waitFor((m) => m.type === 'welcome');

  // 6. Segundo PC com Aplicativo Desktop -> bloqueado; takeover desconecta o 1º PC sem fechar abruptamente
  const desktopPc2 = await createClient(wsUrl);
  t.after(async () => desktopPc2.close());
  desktopPc2.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'desktop',
    clientInstanceId: 'desk-inst-pc2'
  });
  const conflictDeskDesk = await desktopPc2.waitFor((m) => m.type === 'session-conflict');
  assert.equal(conflictDeskDesk.existingClientType, 'desktop');
  assert.equal(conflictDeskDesk.currentClientType, 'desktop');

  desktopPc2.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'desktop',
    clientInstanceId: 'desk-inst-pc2',
    forceTakeover: true
  });
  const replacedOnDesk2 = await desktop2.waitFor((m) => m.type === 'session-replaced');
  assert.equal(replacedOnDesk2.replacedBy, 'desktop');
  assert.equal(replacedOnDesk2.closeDesktopApp, false);
  await desktopPc2.waitFor((m) => m.type === 'welcome');

  // 7. Mesma instância (mesmo clientInstanceId) reconectando após queda de rede entra direto sem conflito falso
  const desktopPc2Reconnect = await createClient(wsUrl);
  t.after(async () => desktopPc2Reconnect.close());
  desktopPc2Reconnect.send({
    type: 'hello',
    token: userReg.token,
    clientType: 'desktop',
    clientInstanceId: 'desk-inst-pc2'
  });
  const reWelcome = await desktopPc2Reconnect.waitFor((m) => m.type === 'welcome');
  assert.equal(reWelcome.username, 'UnicoUser');
  assert.equal(app.roomManager.findUsersByUsername('UnicoUser').length, 1);
});
