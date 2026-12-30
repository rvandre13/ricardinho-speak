import { WebSocket } from 'ws';
import { createOpenSpeakServer } from '../../server/index.js';

export function createTestServer(overrides = {}) {
  return createOpenSpeakServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: 'audit-admin-token',
    usersFilePath: null,
    requireEmailVerification: false,
    requireEmailOnRegister: false,
    strongPasswords: false,
    sessionProbeTimeoutMs: 250,
    heartbeatIntervalMs: 60000,
    ...overrides
  });
}

export async function registerUser(baseUrl, payload) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  return { status: res.status, ...data };
}

export async function loginUser(baseUrl, payload) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  return { status: res.status, ...data };
}

/**
 * Cliente WebSocket de teste com suporte a:
 * - autoReplyProbe (default: true): responde a { type: 'session-probe' }
 * - simulateZombie(): pausa a leitura/resposta do socket TCP subjacente (sem enviar FIN/Close),
 *   reproduzindo fielmente um socket meio-aberto (app morto abruptamente, crash ou queda de rede).
 */
export function createWsClient(url, { headers = {}, autoReplyProbe = true } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue = [];
    const waiters = [];
    let closedCode = null;
    let closeResolvers = [];

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf-8'));
      } catch {
        return;
      }
      if (autoReplyProbe && msg?.type === 'session-probe' && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'session-probe-ack', ts: msg.ts }));
      }
      for (let i = 0; i < waiters.length; i++) {
        const w = waiters[i];
        if (w.predicate(msg)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      queue.push(msg);
    });

    ws.on('close', (code) => {
      closedCode = code;
      for (const r of closeResolvers) r(code);
      closeResolvers = [];
    });

    ws.once('open', () => {
      resolve({
        ws,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        waitFor(predicate, timeoutMs = 4000) {
          for (let i = 0; i < queue.length; i++) {
            if (predicate(queue[i])) {
              return Promise.resolve(queue.splice(i, 1)[0]);
            }
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === res);
              if (idx !== -1) waiters.splice(idx, 1);
              rej(new Error(`Timeout (${timeoutMs}ms) aguardando mensagem WS esperada.`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
        expectNoMessage(predicate, durationMs = 200) {
          for (const item of queue) {
            if (predicate(item)) {
              return Promise.reject(new Error(`Mensagem inesperada recebida: ${JSON.stringify(item)}`));
            }
          }
          return new Promise((res, rej) => {
            const onCheck = (msg) => {
              if (predicate(msg)) {
                clearTimeout(timer);
                rej(new Error(`Mensagem inesperada recebida: ${JSON.stringify(msg)}`));
                return true;
              }
              return false;
            };
            const waiter = { predicate: onCheck, resolve: () => {}, timer: null };
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(waiter);
              if (idx !== -1) waiters.splice(idx, 1);
              res();
            }, durationMs);
            waiter.timer = timer;
            waiters.push(waiter);
          });
        },
        simulateZombie() {
          // Interrompe leitura do socket TCP sem enviar FIN: simula perfeitamente cliente morto/rede caída
          // (o lado servidor continua vendo readyState === OPEN, mas ping/probe não recebe pong).
          autoReplyProbe = false;
          if (ws._socket) {
            ws._socket.pause();
          }
        },
        waitClose(timeoutMs = 4000) {
          if (closedCode !== null) return Promise.resolve(closedCode);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timeout aguardando close do WS')), timeoutMs);
            closeResolvers.push((code) => {
              clearTimeout(timer);
              res(code);
            });
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            try {
              ws._socket?.resume();
            } catch {}
            ws.once('close', () => res());
            ws.terminate();
          });
        }
      });
    });

    ws.once('error', reject);
  });
}
