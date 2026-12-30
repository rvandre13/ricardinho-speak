import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestServer, registerUser, loginUser, createWsClient } from '../helpers/harness.js';

test('Integration: HTTP auth, rate-limiting (429), /api/auth/me, URI malformada (400 sem crash) e path traversal (403)', async (t) => {
  const app = createTestServer();
  const { url } = await app.start();
  t.after(() => app.close());

  // 1. Health endpoint completo
  const healthRes = await fetch(`${url}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.app, 'Ricardinho Speak');

  // 2. Requisições com % malformado NÃO podem derrubar o servidor (devem retornar 400)
  const badStatic = await fetch(`${url}/%c0`);
  assert.equal(badStatic.status, 400);
  const badInvite = await fetch(`${url}/api/invites/%FF`);
  assert.equal(badInvite.status, 400);

  // Servidor continua respondendo normalmente após tentativas de URIError
  const stillAlive = await fetch(`${url}/api/health`);
  assert.equal(stillAlive.status, 200);

  // 3. Path traversal bloqueado (403 ou 404 fora de public/)
  const trav = await fetch(`${url}/..%2fpackage.json`);
  assert.ok(trav.status === 403 || trav.status === 404);

  // 4. Cadastro + /api/auth/me válido e inválido
  const reg = await registerUser(url, { username: 'HttpUser', password: 'secret-pass' });
  assert.equal(reg.status, 201);
  assert.equal(reg.ok, true);

  const meOk = await fetch(`${url}/api/auth/me`, {
    headers: { Authorization: `Bearer ${reg.token}` }
  });
  assert.equal(meOk.status, 200);
  const meData = await meOk.json();
  assert.equal(meData.user.username, 'HttpUser');

  const meBad = await fetch(`${url}/api/auth/me`, {
    headers: { Authorization: 'Bearer token.invalido' }
  });
  assert.equal(meBad.status, 401);

  // 5. Rate-limit de login (10 falhas -> 11ª retorna 429)
  const bruteIp = '203.0.113.99';
  for (let i = 0; i < 10; i++) {
    const r = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': bruteIp },
      body: JSON.stringify({ username: 'HttpUser', password: 'wrong' })
    });
    assert.equal(r.status, 401);
  }
  const throttled = await fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': bruteIp },
    body: JSON.stringify({ username: 'HttpUser', password: 'secret-pass' })
  });
  assert.equal(throttled.status, 429);

  // 6. Media upload sem autenticação retorna 401; tipo inválido retorna 415; corpo vazio retorna 400
  const unauthUpload = await fetch(`${url}/api/media/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: Buffer.from([1, 2, 3])
  });
  assert.equal(unauthUpload.status, 401);

  const badMime = await fetch(`${url}/api/media/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/x-msdownload' },
    body: Buffer.from([1, 2, 3])
  });
  assert.equal(badMime.status, 415);

  const emptyUpload = await fetch(`${url}/api/media/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'image/png' },
    body: Buffer.alloc(0)
  });
  assert.equal(emptyUpload.status, 400);

  // 7. TTS com texto vazio retorna 400
  const emptyTts = await fetch(`${url}/api/tts?text=`);
  assert.equal(emptyTts.status, 400);
});

test('Integration: /api/auth/disconnect encerra apenas a instância correspondente e libera login imediato', async (t) => {
  const app = createTestServer();
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(() => app.close());

  const reg = await registerUser(url, { username: 'BeaconUser', password: '1234' });
  const c1 = await createWsClient(wsUrl);
  t.after(() => c1.close());

  c1.send({
    type: 'hello',
    token: reg.token,
    clientType: 'desktop',
    clientInstanceId: 'inst-desktop-A'
  });
  await c1.waitFor((m) => m.type === 'welcome');
  assert.equal(app.roomManager.findUsersByUsername('BeaconUser').length, 1);

  // Disconnect com instanceId diferente NÃO derruba a sessão ativa
  const wrongRes = await fetch(`${url}/api/auth/disconnect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
    body: JSON.stringify({ clientInstanceId: 'inst-other-tab' })
  });
  const wrongJson = await wrongRes.json();
  assert.equal(wrongJson.disconnected, 0);
  assert.equal(app.roomManager.findUsersByUsername('BeaconUser').length, 1);

  // Disconnect com o instanceId correto limpa a sessão imediatamente (código 1000)
  const c1Closed = c1.waitClose();
  const okRes = await fetch(`${url}/api/auth/disconnect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: reg.token, clientInstanceId: 'inst-desktop-A' })
  });
  const okJson = await okRes.json();
  assert.equal(okJson.disconnected, 1);
  assert.equal(await c1Closed, 1000);
  assert.equal(app.roomManager.findUsersByUsername('BeaconUser').length, 0);

  // Nova sessão (mesmo com outro instanceId) conecta direto sem conflito
  const c2 = await createWsClient(wsUrl);
  t.after(() => c2.close());
  c2.send({ type: 'hello', token: reg.token, clientType: 'web', clientInstanceId: 'inst-web-B' });
  const w2 = await c2.waitFor((m) => m.type === 'welcome');
  assert.equal(w2.username, 'BeaconUser');
});
