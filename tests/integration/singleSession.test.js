import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestServer, registerUser, createWsClient } from '../helpers/harness.js';

test('Integration/SingleSession: socket zumbi (meio-aberto sem resposta) NÃO gera falso conflito ao reabrir o app', async (t) => {
  const app = createTestServer({ sessionProbeTimeoutMs: 220 });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(() => app.close());

  const reg = await registerUser(url, { username: 'ZombieReopen', password: '1234' });
  const oldApp = await createWsClient(wsUrl);
  t.after(() => oldApp.close());

  oldApp.send({
    type: 'hello',
    token: reg.token,
    clientType: 'desktop',
    clientInstanceId: 'old-app-uuid',
    inviteCode: 'principal'
  });
  await oldApp.waitFor((m) => m.type === 'welcome');
  oldApp.send({ type: 'join-channel', channelId: 'lobby' });
  await oldApp.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  // Simula fechamento abrupto / queda de rede: socket TCP fica congelado sem enviar FIN nem responder ping/probe
  oldApp.simulateZombie();

  // Usuário abre o app (ou navegador) com OUTRO clientInstanceId logo em seguida:
  // A sondagem ativa (probeSocketAlive) detecta que o socket antigo morreu e libera o login SEM falso bloqueio!
  const newApp = await createWsClient(wsUrl);
  t.after(() => newApp.close());
  newApp.send({
    type: 'hello',
    token: reg.token,
    clientType: 'desktop',
    clientInstanceId: 'brand-new-uuid'
  });

  const welcome = await newApp.waitFor((m) => m.type === 'welcome');
  assert.equal(welcome.username, 'ZombieReopen');
  assert.equal(app.roomManager.findUsersByUsername('ZombieReopen').length, 1);
});

test('Integration/SingleSession: fechar e reabrir o Desktop com ID persistido substitui com código 4000 (nunca 4009) e sem conflito', async (t) => {
  const app = createTestServer();
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(() => app.close());

  const reg = await registerUser(url, { username: 'PersistDesk', password: '1234' });
  const first = await createWsClient(wsUrl);
  const second = await createWsClient(wsUrl);
  t.after(async () => {
    await first.close();
    await second.close();
  });

  first.send({
    type: 'hello',
    token: reg.token,
    clientType: 'desktop',
    clientInstanceId: 'persisted-desktop-id-1'
  });
  await first.waitFor((m) => m.type === 'welcome');

  const firstClosePromise = first.waitClose();
  second.send({
    type: 'hello',
    token: reg.token,
    clientType: 'desktop',
    clientInstanceId: 'persisted-desktop-id-1'
  });
  const w2 = await second.waitFor((m) => m.type === 'welcome');
  assert.equal(w2.username, 'PersistDesk');
  // Deve fechar o socket residual da mesma instância com 4000 (não 4009!), evitando overlay falso de expulsão
  assert.equal(await firstClosePromise, 4000);
  assert.equal(app.roomManager.findUsersByUsername('PersistDesk').length, 1);
});

test('Integration/SingleSession: corrida simultânea (Promise.all) de 2 logins concorrentes autoriza estritamente 1 sessão', async (t) => {
  const app = createTestServer({ sessionProbeTimeoutMs: 250 });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(() => app.close());

  const reg = await registerUser(url, { username: 'RaceUser', password: '1234' });
  const c1 = await createWsClient(wsUrl);
  const c2 = await createWsClient(wsUrl);
  t.after(async () => {
    await c1.close();
    await c2.close();
  });

  // Dispara ambos no mesmo tick (inclusive com inviteCode que faz await assíncrono no UserStore!)
  c1.send({ type: 'hello', token: reg.token, clientType: 'desktop', clientInstanceId: 'race-desk', inviteCode: 'principal' });
  c2.send({ type: 'hello', token: reg.token, clientType: 'web', clientInstanceId: 'race-web', inviteCode: 'principal' });

  const [r1, r2] = await Promise.all([
    c1.waitFor((m) => m.type === 'welcome' || m.type === 'session-conflict'),
    c2.waitFor((m) => m.type === 'welcome' || m.type === 'session-conflict')
  ]);

  const types = [r1.type, r2.type].sort();
  assert.deepEqual(types, ['session-conflict', 'welcome'], 'Exatamente 1 deve entrar e 1 deve receber session-conflict');
  assert.equal(app.roomManager.findUsersByUsername('RaceUser').length, 1);
});

test('Integration/SingleSession: takeover derruba live ativa (screen-share-stopped) e heartbeat limpa socket zumbi automaticamente', async (t) => {
  const app = createTestServer({
    sessionProbeTimeoutMs: 200,
    heartbeatIntervalMs: 80,
    maxMissedHeartbeats: 2
  });
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(() => app.close());

  const uReg = await registerUser(url, { username: 'LiveSingle', password: '1234' });
  const viewerReg = await registerUser(url, { username: 'ViewerSingle', password: '1234' });

  const desk = await createWsClient(wsUrl);
  const viewer = await createWsClient(wsUrl);
  const web = await createWsClient(wsUrl);
  t.after(async () => {
    await desk.close();
    await viewer.close();
    await web.close();
  });

  desk.send({ type: 'hello', token: uReg.token, clientType: 'desktop', clientInstanceId: 'd-live', inviteCode: 'principal' });
  const deskW = await desk.waitFor((m) => m.type === 'welcome');
  desk.send({ type: 'join-channel', channelId: 'lobby' });
  await desk.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  viewer.send({ type: 'hello', token: viewerReg.token, clientType: 'web', clientInstanceId: 'v-live', inviteCode: 'principal' });
  await viewer.waitFor((m) => m.type === 'welcome');
  viewer.send({ type: 'join-channel', channelId: 'lobby' });
  await viewer.waitFor((m) => m.type === 'channel-joined' && m.channelId === 'lobby');

  // Inicia compartilhamento de tela no Desktop
  desk.send({ type: 'screen-share-state', active: true, resolution: '720p', fps: 30, hasAudio: true });
  await viewer.waitFor((m) => m.type === 'state' && m.state.channels.some((c) => c.users.some((u) => u.id === deskW.userId && u.screenShare?.active)));

  // Web assume a sessão com forceTakeover: true -> viewer recebe screen-share-stopped + peer-left
  web.send({ type: 'hello', token: uReg.token, clientType: 'web', clientInstanceId: 'w-live', forceTakeover: true });
  const stoppedMsg = await viewer.waitFor((m) => m.type === 'screen-share-stopped' && m.userId === deskW.userId);
  assert.equal(stoppedMsg.userId, deskW.userId);
  const leftMsg = await viewer.waitFor((m) => m.type === 'peer-left' && m.userId === deskW.userId);
  assert.equal(leftMsg.userId, deskW.userId);
  await web.waitFor((m) => m.type === 'welcome');

  // Agora pausa o socket do web (zumbi) e verifica que o heartbeat do servidor remove automaticamente
  web.simulateZombie();
  const deadline = Date.now() + 2000;
  while (app.roomManager.findUsersByUsername('LiveSingle').length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(app.roomManager.findUsersByUsername('LiveSingle').length, 0, 'Heartbeat deve remover socket zumbi rapidamente');
});

test('Integration/SingleSession: troca de senha atualiza token do dono e invalida tokens antigos; reset de admin derruba sessão online', async (t) => {
  const app = createTestServer();
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(() => app.close());

  const adminReg = await registerUser(url, { username: 'AdmPass', password: 'old-admin-pass', adminToken: 'audit-admin-token' });
  const userReg = await registerUser(url, { username: 'UserPass', password: 'old-user-pass' });

  const uWs = await createWsClient(wsUrl);
  t.after(() => uWs.close());
  uWs.send({ type: 'hello', token: userReg.token, clientType: 'web', clientInstanceId: 'upass-1' });
  await uWs.waitFor((m) => m.type === 'welcome');

  // Usuário altera a própria senha -> recebe novo token e o antigo é imediatamente rejeitado
  uWs.send({ type: 'change-password', currentPassword: 'old-user-pass', newPassword: 'new-user-pass' });
  const changed = await uWs.waitFor((m) => m.type === 'password-changed');
  assert.equal(changed.ok, true);
  assert.ok(changed.token && changed.token !== userReg.token);

  const oldMe = await fetch(`${url}/api/auth/me`, { headers: { Authorization: `Bearer ${userReg.token}` } });
  assert.equal(oldMe.status, 401);
  const newMe = await fetch(`${url}/api/auth/me`, { headers: { Authorization: `Bearer ${changed.token}` } });
  assert.equal(newMe.status, 200);

  // Admin redefine senha do UserPass -> sessão online do UserPass é desconectada imediatamente (4001)
  const aWs = await createWsClient(wsUrl);
  t.after(() => aWs.close());
  aWs.send({ type: 'hello', token: adminReg.token, clientType: 'desktop', clientInstanceId: 'apass-1' });
  await aWs.waitFor((m) => m.type === 'welcome');

  const uClosed = uWs.waitClose();
  aWs.send({ type: 'admin-action', action: 'reset-password', username: 'UserPass', newPassword: 'admin-reset-pass' });
  const kicked = await uWs.waitFor((m) => m.type === 'kicked');
  assert.match(kicked.reason, /redefinida/i);
  assert.equal(await uClosed, 4001);
});
