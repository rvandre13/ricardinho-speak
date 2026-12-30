import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomManager } from '../../server/roomManager.js';

test('Unit: RoomManager — isolamento entre cargo visualizado e cargo na sala de voz (anti-escalada)', () => {
  const rm = new RoomManager({ maxUsersPerChannel: 16 });
  rm.ensureServer('srv-a');
  rm.ensureServer('srv-b');

  // Usuário comum entra em voz no Servidor A
  const joined = rm.addUser('u1', 'Jogador', {
    serverId: 'srv-a',
    username: 'jogador',
    role: 'user',
    roleName: 'Usuário',
    channelId: 'lobby-srv-a',
    clientType: 'desktop',
    clientInstanceId: 'desk-1'
  });
  assert.equal(joined.voiceServerId, 'srv-a');

  // Navega para Servidor B onde é Admin, SEM sair da sala de voz do Servidor A
  const sw = rm.switchServer('u1', 'srv-b', {
    role: 'admin',
    roleName: 'Admin',
    roleColor: '#f59e0b',
    disconnectVoice: false
  });
  assert.equal(sw.ok, true);
  assert.equal(sw.voiceChanged, false);
  assert.equal(sw.voiceServerId, 'srv-a');

  // No estado público do Servidor A, o usuário na sala de voz DEVE continuar aparecendo como 'user', NÃO 'admin'
  const srvAState = rm.getPublicState('srv-a');
  const lobbyA = srvAState.channels.find((c) => c.id === 'lobby-srv-a');
  const serializedInVoice = lobbyA.users.find((u) => u.id === 'u1');
  assert.ok(serializedInVoice);
  assert.equal(serializedInVoice.role, 'user', 'Cargo de outro servidor não pode vazar na sala de voz');
});

test('Unit: RoomManager — deleteChannel limpa screenShare e bloqueia apagar última sala', () => {
  const rm = new RoomManager({ maxUsersPerChannel: 16 });
  rm.ensureServer('srv-x');
  const lobbyId = rm.getDefaultChannelId('srv-x');

  // Tentar apagar única sala retorna LAST_ROOM
  const failLast = rm.deleteChannel(lobbyId);
  assert.equal(failLast.ok, false);
  assert.equal(failLast.code, 'LAST_ROOM');

  // Cria sala extra, entra e inicia screenShare
  const extra = rm.createChannel({ serverId: 'srv-x', name: 'Live Room', permanent: true });
  assert.equal(extra.ok, true);
  rm.addUser('streamer', 'Streamer', {
    serverId: 'srv-x',
    username: 'streamer',
    channelId: extra.channel.id
  });
  rm.setUserScreenShare('streamer', { active: true, resolution: '720p', fps: 30, hasAudio: true });
  assert.equal(rm.getUser('streamer').screenShare?.active, true);

  // Apagar a sala move usuário para fallback e limpa screenShare imediatamente
  const del = rm.deleteChannel(extra.channel.id);
  assert.equal(del.ok, true);
  assert.deepEqual(del.stoppedScreenShareUserIds, ['streamer']);
  assert.equal(rm.getUser('streamer').channelId, lobbyId);
  assert.equal(rm.getUser('streamer').screenShare, null);
});

test('Unit: RoomManager — regras de nome AFK reservado, sala mutada e speaking', () => {
  const rm = new RoomManager();
  const blocked = rm.createChannel({ serverId: 'main', name: 'AFK' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'RESERVED_AFK_NAME');

  const mutedRoom = rm.createChannel({ serverId: 'main', name: 'Silenciosa', mutedRoom: true, permanent: true });
  assert.equal(mutedRoom.ok, true);

  rm.addUser('u2', 'Falante', { serverId: 'main', channelId: mutedRoom.channel.id });
  const speakingMuted = rm.updateUserState('u2', { speaking: true });
  assert.equal(speakingMuted.speaking, false, 'Não pode marcar speaking em sala mutada');

  rm.joinChannel('u2', 'lobby');
  assert.equal(rm.updateUserState('u2', { speaking: true }).speaking, true);
  assert.equal(rm.updateUserState('u2', { deafened: true, speaking: true }).speaking, false);
});
