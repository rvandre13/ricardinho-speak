import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestServer, registerUser, createWsClient } from '../helpers/harness.js';

test('E2E: fluxo completo multi-usuário — voz, sinalização isolada, anti-escalada de cargo entre servidores e exclusão de sala com live', async (t) => {
  const app = createTestServer();
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  t.after(() => app.close());

  const ownerReg = await registerUser(url, { username: 'E2EOwner', password: '1234' });
  const modReg = await registerUser(url, { username: 'E2EMod', password: '1234' });
  const playerReg = await registerUser(url, { username: 'E2EPlayer', password: '1234' });

  const owner = await createWsClient(wsUrl);
  const mod = await createWsClient(wsUrl);
  const player = await createWsClient(wsUrl);
  t.after(async () => {
    await owner.close();
    await mod.close();
    await player.close();
  });

  // 1. Owner cria Servidor A e convida Mod e Player
  owner.send({ type: 'hello', token: ownerReg.token, clientType: 'desktop', clientInstanceId: 'e2e-owner' });
  await owner.waitFor((m) => m.type === 'welcome');
  owner.send({ type: 'create-server', name: 'Clã Alfa' });
  const srvA = await owner.waitFor((m) => m.type === 'server-switched');
  const lobbyA = srvA.state.channels.find((c) => !c.isCategory);

  mod.send({ type: 'hello', token: modReg.token, clientType: 'web', clientInstanceId: 'e2e-mod', inviteCode: srvA.activeServer.inviteCode });
  await mod.waitFor((m) => m.type === 'welcome');
  player.send({ type: 'hello', token: playerReg.token, clientType: 'web', clientInstanceId: 'e2e-player', inviteCode: srvA.activeServer.inviteCode });
  const playerW = await player.waitFor((m) => m.type === 'welcome');

  // Owner promove E2EMod a moderador no Clã Alfa e cria sala extra "Live Room"
  owner.send({ type: 'admin-action', action: 'set-role', username: 'E2EMod', value: 'mod' });
  await mod.waitFor((m) => m.type === 'admin-auth' && m.role === 'mod');
  owner.send({ type: 'create-channel', name: 'Live Room', permanent: true, autoJoin: false });
  const stateWithLive = await owner.waitFor((m) => m.type === 'state' && m.state.channels.some((c) => c.name === 'Live Room'));
  const liveRoom = stateWithLive.state.channels.find((c) => c.name === 'Live Room');

  // 2. Mod e Player entram em canais diferentes -> sinalização WebRTC deve ser bloqueada entre salas diferentes
  mod.send({ type: 'join-channel', channelId: lobbyA.id });
  await mod.waitFor((m) => m.type === 'channel-joined' && m.channelId === lobbyA.id);
  player.send({ type: 'join-channel', channelId: liveRoom.id });
  await player.waitFor((m) => m.type === 'channel-joined' && m.channelId === liveRoom.id);

  mod.send({ type: 'signal', targetId: playerW.userId, data: { kind: 'offer', sdp: { type: 'offer', sdp: 'x' } } });
  await player.expectNoMessage((m) => m.type === 'signal', 120);

  // 3. Player cria seu próprio Servidor B (onde é ADMIN) e navega nele SEM sair da call do Clã Alfa
  player.send({ type: 'create-server', name: 'Grupo Privado Player' });
  const srvB = await player.waitFor((m) => m.type === 'server-switched');
  assert.equal(srvB.role, 'admin');
  assert.equal(srvB.voiceChanged, false);
  assert.equal(srvB.voiceServerId, srvA.activeServerId);

  // No Clã Alfa, Player NÃO pode ganhar badge ADMIN nem imunidade contra o Moderador do Clã Alfa!
  const publicA = app.roomManager.getPublicState(srvA.activeServerId);
  const playerInRoomA = publicA.channels.find((c) => c.id === liveRoom.id).users.find((u) => u.id === playerW.userId);
  assert.equal(playerInRoomA.role, 'user', 'Player deve continuar como user na call do Clã Alfa');

  mod.send({ type: 'admin-action', action: 'server-mute', targetUserId: playerW.userId, value: true });
  const mutedNotice = await player.waitFor((m) => m.type === 'server-muted' && m.serverMuted === true);
  assert.equal(mutedNotice.serverMuted, true);

  // 4. Player inicia live na Live Room; Owner exclui a sala -> live é encerrada e channel-joined traz voiceServerId correto
  player.send({ type: 'screen-share-state', active: true, resolution: '720p', fps: 30, hasAudio: false });
  await owner.waitFor((m) => m.type === 'state' && m.state.channels.some((c) => c.id === liveRoom.id && c.users.some((u) => u.screenShare?.active)));

  owner.send({ type: 'admin-action', action: 'delete-channel', targetChannelId: liveRoom.id });
  const movedFallback = await player.waitFor((m) => m.type === 'channel-joined' && m.channelId === lobbyA.id);
  assert.equal(movedFallback.voiceServerId, srvA.activeServerId, 'Fallback após delete-channel deve informar voiceServerId');
  assert.equal(app.roomManager.getUser(playerW.userId)?.screenShare, null, 'Live deve ser encerrada ao deletar sala');

  // 5. auth-admin autenticado dentro de um servidor secundário promove Global Admin de verdade
  player.send({ type: 'auth-admin', token: 'audit-admin-token' });
  const authRes = await player.waitFor((m) => m.type === 'admin-auth' && m.isGlobalAdmin === true);
  assert.equal(authRes.isGlobalAdmin, true);
  player.send({ type: 'admin-action', action: 'list-all-servers' });
  const allSrvs = await player.waitFor((m) => m.type === 'all-servers-list');
  assert.ok(allSrvs.servers.length >= 3, 'Global Admin promovido via auth-admin deve ter acesso real às ações globais');
});
