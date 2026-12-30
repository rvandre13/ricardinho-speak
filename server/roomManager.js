import crypto from 'node:crypto';

const MAX_NICKNAME_LENGTH = 24;
const MAX_CHANNEL_NAME_LENGTH = 32;
const MAX_CHANNEL_DESC_LENGTH = 80;
const MAX_CHAT_LENGTH = 500;
const MAX_CHANNEL_HISTORY = 50;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash) return true;
  if (typeof password !== 'string' || !password.length) return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function sanitizeText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLength);
}

function isReservedAfkName(name) {
  return typeof name === 'string' && name.trim().toLowerCase() === 'afk';
}

export class RoomManager {
  constructor(config = {}) {
    this.maxUsersPerChannel = Number(config.maxUsersPerChannel) || 16;
    this.serverMaxUsers = new Map();
    this.channels = new Map();
    this.users = new Map();
    this.bans = new Map(); // ip -> { ip, nickname, reason, by, bannedAt }

    const defaults =
      Array.isArray(config.defaultChannels) && config.defaultChannels.length > 0
        ? config.defaultChannels
        : [
            { id: 'lobby', name: 'Lobby', description: 'Sala principal', permanent: true },
            { id: 'squad-1', name: 'Squad 1', description: 'Partida competitiva', permanent: true }
          ];

    defaults.forEach((ch, idx) => {
      const id = sanitizeText(ch.id, 32, `channel-${idx + 1}`);
      this.channels.set(id, {
        id,
        serverId: ch.serverId ? String(ch.serverId) : 'main',
        name: sanitizeText(ch.name, MAX_CHANNEL_NAME_LENGTH, `Canal ${idx + 1}`),
        description: sanitizeText(ch.description, MAX_CHANNEL_DESC_LENGTH, ''),
        permanent: ch.permanent !== false,
        isCategory: Boolean(ch.isCategory),
        parentId: ch.parentId ? String(ch.parentId) : null,
        passwordHash: ch.password ? hashPassword(String(ch.password)) : null,
        mutedRoom: Boolean(ch.mutedRoom || ch.isAfk),
        isAfk: Boolean(ch.isAfk),
        order: idx,
        createdAt: Date.now(),
        createdBy: 'system',
        users: new Set(),
        messages: []
      });
    });

    this.defaultChannelId =
      Array.from(this.channels.values()).find((c) => c.serverId === 'main' && !c.isCategory)?.id ||
      this.channels.keys().next().value;
  }

  setServerMaxUsers(serverId, limit) {
    const sid = serverId || 'main';
    const parsed = Math.round(Number(limit));
    if (Number.isFinite(parsed) && parsed >= 2 && parsed <= 50) {
      this.serverMaxUsers.set(sid, parsed);
    }
  }

  getServerMaxUsers(serverId) {
    const sid = serverId || 'main';
    return this.serverMaxUsers.get(sid) || this.maxUsersPerChannel;
  }

  getDefaultChannelId(serverId = 'main') {
    const sid = serverId || 'main';
    if (sid === 'main' && this.channels.has(this.defaultChannelId)) {
      return this.defaultChannelId;
    }
    const existing =
      Array.from(this.channels.values())
        .filter((c) => c.serverId === sid && !c.isCategory && !c.isAfk)
        .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)[0] ||
      Array.from(this.channels.values())
        .filter((c) => c.serverId === sid && !c.isCategory)
        .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)[0];
    if (existing) return existing.id;

    // Cria automaticamente a categoria Lobby + sala Lobby permanente padrão para servidores novos
    const now = Date.now();
    let parentId = null;
    if (sid !== 'main') {
      const catLobbyId = `cat-lobby-${sid}`;
      if (!this.channels.has(catLobbyId)) {
        this.channels.set(catLobbyId, {
          id: catLobbyId,
          serverId: sid,
          name: 'Lobby',
          description: 'Categoria inicial',
          permanent: true,
          isCategory: true,
          parentId: null,
          passwordHash: null,
          mutedRoom: false,
          order: 0,
          createdAt: now,
          createdBy: 'system',
          users: new Set(),
          messages: []
        });
      }
      parentId = catLobbyId;
    }

    const lobbyId = sid === 'main' ? 'lobby' : `lobby-${sid}`;
    this.channels.set(lobbyId, {
      id: lobbyId,
      serverId: sid,
      name: 'Lobby',
      description: 'Sala principal',
      permanent: true,
      isCategory: false,
      parentId,
      passwordHash: null,
      mutedRoom: false,
      isAfk: false,
      order: 10,
      createdAt: now,
      createdBy: 'system',
      users: new Set(),
      messages: []
    });
    return lobbyId;
  }

  ensureServer(serverId) {
    return this.getDefaultChannelId(serverId);
  }

  ensureAfkChannel(serverId = 'main') {
    const sid = serverId || 'main';
    const existing = Array.from(this.channels.values()).find(
      (c) => (c.serverId || 'main') === sid && !c.isCategory && c.isAfk
    );
    if (existing) {
      existing.mutedRoom = true;
      existing.permanent = true;
      existing.isAfk = true;
      return existing;
    }
    const id = sid === 'main' ? 'afk-auto-main' : `afk-${sid}`;
    const channel = {
      id,
      serverId: sid,
      name: 'AFK',
      description: 'Sala AFK automática (microfone e áudio bloqueados)',
      permanent: true,
      isCategory: false,
      parentId: null,
      passwordHash: null,
      mutedRoom: true,
      isAfk: true,
      order: 900,
      createdAt: Date.now(),
      createdBy: 'system',
      users: new Set(),
      messages: []
    };
    this.channels.set(id, channel);
    return channel;
  }

  loadPersistedChannels(records = []) {
    if (!Array.isArray(records) || records.length === 0) return;

    // Se o servidor principal ('main') já possui canais persistidos no banco,
    // remove os canais padrão iniciais do config.json para que salas apagadas pelo Admin nunca voltem após reiniciar.
    const mainRecords = records.filter((r) => r && (r.serverId || 'main') === 'main');
    if (mainRecords.length > 0) {
      const mainPersistedIds = new Set(mainRecords.map((r) => r.id));
      for (const [chId, ch] of Array.from(this.channels.entries())) {
        if ((ch.serverId || 'main') !== 'main') continue;
        if (mainPersistedIds.has(chId) || chId === this.defaultChannelId) continue;
        this.channels.delete(chId);
      }
    }

    // Primeiro carrega categorias, depois salas para garantir parentId válido
    const categories = records.filter((r) => r && r.isCategory);
    const rooms = records.filter((r) => r && !r.isCategory);

    for (const rec of [...categories, ...rooms]) {
      const id = sanitizeText(rec.id, 64, '');
      const name = sanitizeText(rec.name, MAX_CHANNEL_NAME_LENGTH, '');
      if (!id || !name) continue;
      const sid = rec.serverId ? String(rec.serverId) : 'main';
      const parentCand = rec.parentId ? this.channels.get(rec.parentId) : null;
      const parentId =
        !rec.isCategory && parentCand && parentCand.isCategory && parentCand.serverId === sid
          ? rec.parentId
          : null;

      const existing = this.channels.get(id);
      if (existing) {
        existing.serverId = sid;
        existing.name = name;
        existing.description = sanitizeText(rec.description, MAX_CHANNEL_DESC_LENGTH, existing.description);
        existing.isCategory = Boolean(rec.isCategory);
        existing.parentId = parentId;
        existing.isAfk = Boolean(rec.isAfk);
        existing.mutedRoom = Boolean(rec.mutedRoom || rec.isAfk);
        existing.order = Number.isFinite(Number(rec.order)) ? Number(rec.order) : existing.order;
        if (rec.passwordHash !== undefined) existing.passwordHash = rec.passwordHash || null;
      } else {
        this.channels.set(id, {
          id,
          serverId: sid,
          name,
          description: sanitizeText(rec.description, MAX_CHANNEL_DESC_LENGTH, ''),
          permanent: true,
          isCategory: Boolean(rec.isCategory),
          parentId,
          passwordHash: rec.passwordHash || null,
          mutedRoom: Boolean(rec.mutedRoom || rec.isAfk),
          isAfk: Boolean(rec.isAfk),
          order: Number.isFinite(Number(rec.order)) ? Number(rec.order) : 100 + this.channels.size,
          createdAt: Number(rec.createdAt) || Date.now(),
          createdBy: 'admin',
          users: new Set(),
          messages: []
        });
      }
    }

    // Atualiza defaultChannelId de 'main' caso 'lobby' não exista mais nos persistidos
    if (!this.channels.has(this.defaultChannelId)) {
      const firstMainRoom = Array.from(this.channels.values())
        .filter((c) => (c.serverId || 'main') === 'main' && !c.isCategory)
        .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)[0];
      if (firstMainRoom) {
        this.defaultChannelId = firstMainRoom.id;
      }
    }
  }

  addUser(
    id,
    rawNickname,
    {
      ip = 'unknown',
      serverId = 'main',
      role = 'user',
      roleName = '',
      roleColor = '',
      permissions = null,
      username = null,
      tag = '',
      memberSince = null,
      channelId = null,
      password = '',
      clientType = 'web',
      clientInstanceId = ''
    } = {}
  ) {
    const sid = serverId ? String(serverId) : null;
    const nickname = sanitizeText(rawNickname, MAX_NICKNAME_LENGTH, `Jogador-${id.slice(0, 4)}`);
    let targetChannelId = null;
    let passwordRequiredChannel = null;

    if (sid && channelId && this.channels.has(channelId)) {
      const requested = this.channels.get(channelId);
      if (requested.serverId === sid && !requested.isCategory && requested.users.size < this.getServerMaxUsers(sid)) {
        if (!requested.passwordHash || verifyPassword(password, requested.passwordHash)) {
          targetChannelId = channelId;
        } else {
          passwordRequiredChannel = this.serializeChannel(requested);
        }
      }
    }

    const validRole = typeof role === 'string' && role.trim() ? role.trim() : 'user';
    const validClientType = clientType === 'desktop' ? 'desktop' : 'web';
    const cleanInstanceId = typeof clientInstanceId === 'string' ? clientInstanceId.trim().slice(0, 64) : '';
    const resolvedRoleName = roleName || (validRole === 'admin' ? 'Admin' : validRole === 'mod' ? 'Moderador' : 'Usuário');
    const resolvedRoleColor = roleColor || (validRole === 'admin' ? '#f59e0b' : validRole === 'mod' ? '#38bdf8' : '');
    const user = {
      id,
      username: username || nickname,
      nickname,
      tag: /^\d{4}$/.test(String(tag || '')) ? String(tag) : '',
      memberSince: Number(memberSince) || Date.now(),
      ip,
      clientType: validClientType,
      clientInstanceId: cleanInstanceId,
      serverId: sid, // servidor sendo visualizado atualmente
      voiceServerId: targetChannelId ? sid : null, // servidor onde está conectado em voz (ou null)
      role: validRole,
      roleName: resolvedRoleName,
      roleColor: resolvedRoleColor,
      voiceRole: targetChannelId ? validRole : null,
      voiceRoleName: targetChannelId ? resolvedRoleName : '',
      voiceRoleColor: targetChannelId ? resolvedRoleColor : '',
      permissions: permissions || null,
      channelId: targetChannelId,
      muted: false,
      serverMuted: false,
      deafened: false,
      speaking: false,
      screenShare: null,
      afkSince: null,
      joinedAt: Date.now()
    };

    this.users.set(id, user);
    const channel = targetChannelId ? this.channels.get(targetChannelId) : null;
    if (channel) {
      channel.users.add(id);
    }

    return {
      user: this.serializeUser(user),
      serverId: sid,
      voiceServerId: user.voiceServerId,
      channelId: user.channelId,
      channelName: channel?.name || null,
      channelMuted: Boolean(channel?.mutedRoom || channel?.isAfk),
      channelAfk: Boolean(channel?.isAfk),
      peers: targetChannelId ? this.getChannelPeers(targetChannelId, id) : [],
      messages: channel ? this.getChannelMessages(channel) : [],
      passwordRequiredChannel
    };
  }

  switchServer(
    userId,
    targetServerId,
    {
      role = 'user',
      roleName = '',
      roleColor = '',
      permissions = null,
      channelId = null,
      password = '',
      disconnectVoice = false
    } = {}
  ) {
    const user = this.users.get(userId);
    if (!user) {
      return { ok: false, code: 'USER_NOT_FOUND', error: 'Usuário não conectado.' };
    }

    const sid = targetServerId ? String(targetServerId) : null;
    const previousServerId = user.serverId;
    const previousVoiceServerId = user.voiceServerId;
    const previousChannelId = user.channelId;
    let removedChannelId = null;
    let voiceChanged = false;
    let passwordRequiredChannel = null;

    // Só desconecta da call atual se explicitamente solicitado (ex: kick/ban/server excluído)
    // ou se o usuário clicou em um link direto para uma sala específica (?canal=...)
    let explicitChannelId = null;
    if (sid && channelId && this.channels.has(channelId)) {
      const requested = this.channels.get(channelId);
      if (requested.serverId === sid && !requested.isCategory && requested.users.size < this.getServerMaxUsers(sid)) {
        if (!requested.passwordHash || verifyPassword(password, requested.passwordHash)) {
          explicitChannelId = channelId;
        } else {
          passwordRequiredChannel = this.serializeChannel(requested);
        }
      }
    }

    if (disconnectVoice || explicitChannelId) {
      const prevChannel = previousChannelId ? this.channels.get(previousChannelId) : null;
      if (prevChannel && (!explicitChannelId || previousChannelId !== explicitChannelId)) {
        prevChannel.users.delete(userId);
        if (!prevChannel.permanent && prevChannel.users.size === 0) {
          this.channels.delete(prevChannel.id);
          removedChannelId = prevChannel.id;
        }
        voiceChanged = true;
      }

      if (explicitChannelId) {
        const nextRole = typeof role === 'string' && role.trim() ? role.trim() : 'user';
        user.voiceServerId = sid;
        user.voiceRole = nextRole;
        user.voiceRoleName = roleName || (nextRole === 'admin' ? 'Admin' : nextRole === 'mod' ? 'Moderador' : 'Usuário');
        user.voiceRoleColor = roleColor || (nextRole === 'admin' ? '#f59e0b' : nextRole === 'mod' ? '#38bdf8' : '');
        user.channelId = explicitChannelId;
        user.serverMuted = false;
        user.speaking = false;
        user.screenShare = null;
        const targetCh = this.channels.get(explicitChannelId);
        targetCh?.users.add(userId);
        user.afkSince = !targetCh?.isAfk && (user.muted || user.deafened) ? Date.now() : null;
        voiceChanged = true;
      } else {
        user.voiceServerId = null;
        user.voiceRole = null;
        user.voiceRoleName = '';
        user.voiceRoleColor = '';
        user.channelId = null;
        user.serverMuted = false;
        user.speaking = false;
        user.screenShare = null;
        user.afkSince = null;
      }
    }

    const validRole = typeof role === 'string' && role.trim() ? role.trim() : 'user';
    user.serverId = sid;
    user.role = validRole;
    user.roleName = roleName || (validRole === 'admin' ? 'Admin' : validRole === 'mod' ? 'Moderador' : 'Usuário');
    user.roleColor = roleColor || (validRole === 'admin' ? '#f59e0b' : validRole === 'mod' ? '#38bdf8' : '');
    user.permissions = permissions || null;

    const activeVoiceCh = user.channelId ? this.channels.get(user.channelId) : null;

    return {
      ok: true,
      previousServerId,
      previousVoiceServerId,
      previousChannelId,
      voiceChanged,
      removedChannelId,
      serverId: sid,
      voiceServerId: user.voiceServerId,
      channelId: user.channelId,
      channelName: activeVoiceCh?.name || null,
      channelMuted: Boolean(activeVoiceCh?.mutedRoom || activeVoiceCh?.isAfk),
      channelAfk: Boolean(activeVoiceCh?.isAfk),
      peers: user.channelId ? this.getChannelPeers(user.channelId, userId) : [],
      messages: activeVoiceCh ? this.getChannelMessages(activeVoiceCh) : [],
      passwordRequiredChannel,
      user: this.serializeUser(user)
    };
  }

  banIp(ip, { nickname = 'Desconhecido', reason = 'Banido por um administrador.', by = 'Admin' } = {}) {
    if (!ip || ip === 'unknown') return null;
    const entry = {
      ip,
      nickname: sanitizeText(nickname, MAX_NICKNAME_LENGTH, 'Desconhecido'),
      reason: sanitizeText(reason, 120, 'Banido por um administrador.'),
      by: sanitizeText(by, MAX_NICKNAME_LENGTH, 'Admin'),
      bannedAt: Date.now()
    };
    this.bans.set(ip, entry);
    return entry;
  }

  unbanIp(ip) {
    return this.bans.delete(ip);
  }

  getBan(ip) {
    return this.bans.get(ip) || null;
  }

  listBans() {
    return Array.from(this.bans.values()).sort((a, b) => b.bannedAt - a.bannedAt);
  }

  getUserIp(userId) {
    return this.users.get(userId)?.ip || null;
  }

  getUserConnectionMeta(userId) {
    const u = this.users.get(userId);
    if (!u) return null;
    return {
      ip: u.ip || null,
      clientType: u.clientType === 'desktop' ? 'desktop' : 'web',
      clientInstanceId: u.clientInstanceId || '',
      channelId: u.channelId || null,
      serverId: u.serverId || null
    };
  }

  removeUser(userId) {
    const user = this.users.get(userId);
    if (!user) return null;

    const previousChannelId = user.channelId;
    const previousVoiceServerId = user.voiceServerId;
    const hadScreenShare = Boolean(user.screenShare?.active);
    const channel = previousChannelId ? this.channels.get(previousChannelId) : null;
    let removedChannelId = null;

    if (channel) {
      channel.users.delete(userId);
      if (!channel.permanent && channel.users.size === 0) {
        this.channels.delete(channel.id);
        removedChannelId = channel.id;
      }
    }

    this.users.delete(userId);
    return {
      user: this.serializeUser(user),
      serverId: user.serverId || null,
      voiceServerId: previousVoiceServerId || null,
      previousChannelId,
      removedChannelId,
      hadScreenShare
    };
  }

  leaveChannel(userId) {
    const user = this.users.get(userId);
    if (!user) return { ok: false, code: 'USER_NOT_FOUND', error: 'Usuário não conectado.' };

    const previousChannelId = user.channelId;
    const previousVoiceServerId = user.voiceServerId;
    const hadScreenShare = Boolean(user.screenShare?.active);
    let removedChannelId = null;

    if (previousChannelId) {
      const prevChannel = this.channels.get(previousChannelId);
      if (prevChannel) {
        prevChannel.users.delete(userId);
        if (!prevChannel.permanent && prevChannel.users.size === 0) {
          this.channels.delete(prevChannel.id);
          removedChannelId = prevChannel.id;
        }
      }
    }

    user.channelId = null;
    user.voiceServerId = null;
    user.voiceRole = null;
    user.voiceRoleName = '';
    user.voiceRoleColor = '';
    user.serverMuted = false;
    user.speaking = false;
    user.screenShare = null;
    user.afkSince = null;

    return {
      ok: true,
      previousChannelId,
      previousVoiceServerId,
      removedChannelId,
      hadScreenShare,
      user: this.serializeUser(user)
    };
  }

  createCategory({ serverId = 'main', name, description = '', createdBy = null }) {
    const cleanName = sanitizeText(name, MAX_CHANNEL_NAME_LENGTH, '');
    if (!cleanName) {
      return { ok: false, code: 'INVALID_CHANNEL_NAME', error: 'Informe um nome válido para a categoria.' };
    }
    const sid = serverId || 'main';
    const cleanDesc = sanitizeText(description, MAX_CHANNEL_DESC_LENGTH, '');
    const slug =
      cleanName
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 18) || 'cat';

    const id = `cat-${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const channel = {
      id,
      serverId: sid,
      name: cleanName,
      description: cleanDesc,
      permanent: true,
      isCategory: true,
      parentId: null,
      passwordHash: null,
      order: 100 + this.channels.size,
      createdAt: Date.now(),
      createdBy,
      users: new Set(),
      messages: []
    };

    this.channels.set(id, channel);
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  createChannel({
    serverId = 'main',
    name,
    description = '',
    password = '',
    createdBy = null,
    permanent = false,
    parentId = null,
    mutedRoom = false,
    isAfk = false
  }) {
    const cleanName = sanitizeText(name, MAX_CHANNEL_NAME_LENGTH, '');
    if (!cleanName) {
      return { ok: false, code: 'INVALID_CHANNEL_NAME', error: 'Informe um nome válido para a sala.' };
    }
    if (!isAfk && isReservedAfkName(cleanName)) {
      return {
        ok: false,
        code: 'RESERVED_AFK_NAME',
        error: 'O nome "AFK" é reservado. Ative a Sala AFK automática nas Configurações do Grupo.'
      };
    }

    const sid = serverId || 'main';
    let validParentId = null;
    if (parentId) {
      const parent = this.channels.get(parentId);
      if (!parent || !parent.isCategory || parent.serverId !== sid) {
        return { ok: false, code: 'INVALID_CATEGORY', error: 'Categoria selecionada não existe neste servidor.' };
      }
      validParentId = parent.id;
    }

    const cleanDesc = sanitizeText(description, MAX_CHANNEL_DESC_LENGTH, '');
    const cleanPassword = typeof password === 'string' ? password.trim() : '';

    const slug = cleanName
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 18) || 'sala';

    const id = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const isPermanent = Boolean(permanent);
    const channel = {
      id,
      serverId: sid,
      name: cleanName,
      description: cleanDesc,
      permanent: isPermanent,
      isCategory: false,
      parentId: validParentId,
      passwordHash: cleanPassword ? hashPassword(cleanPassword) : null,
      mutedRoom: Boolean(mutedRoom || isAfk),
      isAfk: Boolean(isAfk),
      order: isPermanent ? 200 + this.channels.size : 1000 + this.channels.size,
      createdAt: Date.now(),
      createdBy,
      users: new Set(),
      messages: []
    };

    this.channels.set(id, channel);
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  renameChannel(channelId, { name, description } = {}) {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }
    const cleanName = sanitizeText(name, MAX_CHANNEL_NAME_LENGTH, '');
    if (!cleanName) {
      return { ok: false, code: 'INVALID_CHANNEL_NAME', error: 'Informe um nome válido.' };
    }
    if (!channel.isCategory && !channel.isAfk && isReservedAfkName(cleanName)) {
      return {
        ok: false,
        code: 'RESERVED_AFK_NAME',
        error: 'O nome "AFK" é reservado. Ative a Sala AFK automática nas Configurações do Grupo.'
      };
    }
    channel.name = channel.isAfk ? 'AFK' : cleanName;
    if (typeof description === 'string') {
      channel.description = sanitizeText(description, MAX_CHANNEL_DESC_LENGTH, '');
    }
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  updateChannel(channelId, { name, description, parentId, password, clearPassword = false, mutedRoom } = {}) {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }
    if (typeof name === 'string') {
      const cleanName = sanitizeText(name, MAX_CHANNEL_NAME_LENGTH, '');
      if (!cleanName) {
        return { ok: false, code: 'INVALID_CHANNEL_NAME', error: 'Informe um nome válido para a sala.' };
      }
      if (!channel.isCategory && !channel.isAfk && isReservedAfkName(cleanName)) {
        return {
          ok: false,
          code: 'RESERVED_AFK_NAME',
          error: 'O nome "AFK" é reservado. Ative a Sala AFK automática nas Configurações do Grupo.'
        };
      }
      channel.name = channel.isAfk ? 'AFK' : cleanName;
    }
    if (typeof description === 'string') {
      channel.description = sanitizeText(description, MAX_CHANNEL_DESC_LENGTH, '');
    }
    if (!channel.isCategory && parentId !== undefined) {
      if (!parentId) {
        channel.parentId = null;
      } else {
        const parent = this.channels.get(String(parentId));
        if (!parent || !parent.isCategory || parent.serverId !== channel.serverId) {
          return { ok: false, code: 'INVALID_CATEGORY', error: 'Categoria inválida.' };
        }
        channel.parentId = parent.id;
      }
    }
    if (!channel.isCategory) {
      if (channel.isAfk) {
        channel.passwordHash = null;
        channel.mutedRoom = true;
      } else {
        if (clearPassword) {
          channel.passwordHash = null;
        } else if (typeof password === 'string' && password.trim()) {
          channel.passwordHash = hashPassword(password.trim());
        }
        if (typeof mutedRoom === 'boolean') {
          channel.mutedRoom = mutedRoom;
          if (channel.mutedRoom) {
            for (const uid of channel.users) {
              const u = this.users.get(uid);
              if (u) u.speaking = false;
            }
          }
        }
      }
    }
    return {
      ok: true,
      rawChannel: channel,
      channel: this.serializeChannel(channel),
      affectedUserIds: Array.from(channel.users)
    };
  }

  moveChannelToCategory(channelId, parentId = null) {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }
    if (channel.isCategory) {
      return { ok: false, code: 'IS_CATEGORY', error: 'Categorias ficam sempre na raiz da árvore.' };
    }
    if (parentId) {
      const parent = this.channels.get(parentId);
      if (!parent || !parent.isCategory || parent.serverId !== channel.serverId) {
        return { ok: false, code: 'INVALID_CATEGORY', error: 'Categoria inválida.' };
      }
      channel.parentId = parent.id;
    } else {
      channel.parentId = null;
    }
    return { ok: true, rawChannel: channel, channel: this.serializeChannel(channel) };
  }

  reorderChannels(serverId, updates = []) {
    if (!Array.isArray(updates) || updates.length === 0) {
      return { ok: false, code: 'INVALID_UPDATES', error: 'Nenhuma atualização de ordem enviada.' };
    }
    const sid = serverId || 'main';
    const updatedRaw = [];

    for (const item of updates) {
      if (!item || typeof item.id !== 'string') continue;
      const ch = this.channels.get(item.id);
      if (!ch || (ch.serverId || 'main') !== sid) continue;

      if (typeof item.order === 'number' && Number.isFinite(item.order)) {
        ch.order = Math.max(0, Math.round(item.order));
      }

      if (!ch.isCategory && item.parentId !== undefined) {
        if (!item.parentId) {
          ch.parentId = null;
        } else {
          const parent = this.channels.get(String(item.parentId));
          if (parent && parent.isCategory && (parent.serverId || 'main') === sid) {
            ch.parentId = parent.id;
          }
        }
      }

      updatedRaw.push(ch);
    }

    return { ok: true, updatedChannels: updatedRaw };
  }

  joinChannel(
    userId,
    targetChannelId,
    password = '',
    { bypassPassword = false, allowedServerId = null, voiceRole = null, voiceRoleName = '', voiceRoleColor = '' } = {}
  ) {
    const user = this.users.get(userId);
    if (!user) {
      return { ok: false, code: 'USER_NOT_FOUND', error: 'Usuário não conectado.' };
    }

    const targetChannel = this.channels.get(targetChannelId);
    const validServerMatch =
      targetChannel &&
      (targetChannel.serverId === user.serverId ||
        targetChannel.serverId === user.voiceServerId ||
        (allowedServerId && targetChannel.serverId === allowedServerId));
    if (!targetChannel || !validServerMatch) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }

    if (targetChannel.isCategory) {
      return {
        ok: false,
        code: 'IS_CATEGORY',
        error: 'Esta é uma categoria de organização, não uma sala de voz.'
      };
    }

    if (user.channelId === targetChannelId) {
      return {
        ok: true,
        alreadyInChannel: true,
        previousVoiceServerId: user.voiceServerId,
        voiceServerId: targetChannel.serverId,
        previousChannelId: targetChannelId,
        channelId: targetChannelId,
        channelMuted: Boolean(targetChannel.mutedRoom || targetChannel.isAfk),
        channelAfk: Boolean(targetChannel.isAfk),
        peers: this.getChannelPeers(targetChannelId, userId),
        messages: this.getChannelMessages(targetChannel),
        removedChannelId: null
      };
    }

    if (targetChannel.users.size >= this.getServerMaxUsers(targetChannel.serverId)) {
      return { ok: false, code: 'CHANNEL_FULL', error: 'Este canal atingiu o limite de usuários.' };
    }

    if (!bypassPassword && targetChannel.passwordHash && !verifyPassword(password, targetChannel.passwordHash)) {
      return { ok: false, code: 'WRONG_PASSWORD', error: 'Senha incorreta para este canal.' };
    }

    const previousChannelId = user.channelId;
    const previousVoiceServerId = user.voiceServerId;
    const previousChannel = previousChannelId ? this.channels.get(previousChannelId) : null;
    let removedChannelId = null;

    if (previousChannel) {
      previousChannel.users.delete(userId);
      if (!previousChannel.permanent && previousChannel.users.size === 0) {
        this.channels.delete(previousChannel.id);
        removedChannelId = previousChannel.id;
      }
    }

    if (previousVoiceServerId && previousVoiceServerId !== targetChannel.serverId) {
      user.serverMuted = false;
    }
    user.voiceServerId = targetChannel.serverId;
    if (voiceRole) {
      user.voiceRole = voiceRole;
      user.voiceRoleName = voiceRoleName || (voiceRole === 'admin' ? 'Admin' : voiceRole === 'mod' ? 'Moderador' : 'Usuário');
      user.voiceRoleColor = voiceRoleColor || (voiceRole === 'admin' ? '#f59e0b' : voiceRole === 'mod' ? '#38bdf8' : '');
    } else if (targetChannel.serverId === user.serverId) {
      user.voiceRole = user.role;
      user.voiceRoleName = user.roleName;
      user.voiceRoleColor = user.roleColor;
    }
    user.channelId = targetChannelId;
    user.speaking = false;
    const hadScreenShare = Boolean(user.screenShare?.active);
    user.screenShare = null;
    targetChannel.users.add(userId);
    if (targetChannel.isAfk) {
      user.afkSince = null;
    } else if ((previousChannel?.isAfk || !user.afkSince) && (user.muted || user.deafened)) {
      user.afkSince = Date.now();
    } else if (!user.muted && !user.deafened) {
      user.afkSince = null;
    }

    return {
      ok: true,
      alreadyInChannel: false,
      previousVoiceServerId,
      voiceServerId: targetChannel.serverId,
      previousChannelId,
      hadScreenShare,
      channelId: targetChannelId,
      channelMuted: Boolean(targetChannel.mutedRoom || targetChannel.isAfk),
      channelAfk: Boolean(targetChannel.isAfk),
      peers: this.getChannelPeers(targetChannelId, userId),
      messages: this.getChannelMessages(targetChannel),
      removedChannelId
    };
  }

  updateUserState(userId, patch = {}) {
    const user = this.users.get(userId);
    if (!user) return null;

    if (typeof patch.muted === 'boolean') {
      user.muted = patch.muted;
      if (user.muted) user.speaking = false;
    }
    if (typeof patch.deafened === 'boolean') {
      user.deafened = patch.deafened;
      if (user.deafened) user.speaking = false;
    }
    const curCh = user.channelId ? this.channels.get(user.channelId) : null;
    if (user.channelId && (user.muted || user.deafened)) {
      if (!curCh?.isAfk && !user.afkSince) {
        user.afkSince = Date.now();
      }
    } else {
      user.afkSince = null;
    }
    if (typeof patch.speaking === 'boolean') {
      const isMutedRoom = Boolean(curCh?.mutedRoom || curCh?.isAfk);
      user.speaking = Boolean(user.channelId) && !user.muted && !user.serverMuted && !isMutedRoom && !user.deafened && patch.speaking;
    }

    return this.serializeUser(user);
  }

  setUserScreenShare(userId, rawState = null) {
    const user = this.users.get(userId);
    if (!user) return null;
    if (!rawState || !rawState.active || !user.channelId) {
      user.screenShare = null;
      return this.serializeUser(user);
    }
    const allowedRes = new Set(['480p', '720p', '1080p']);
    const allowedFps = new Set([15, 30, 60]);
    const resolution = allowedRes.has(String(rawState.resolution)) ? String(rawState.resolution) : '720p';
    const parsedFps = Number(rawState.fps);
    const fps = allowedFps.has(parsedFps) ? parsedFps : 30;
    user.screenShare = {
      active: true,
      resolution,
      fps,
      hasAudio: Boolean(rawState.hasAudio),
      startedAt: user.screenShare?.startedAt || Date.now()
    };
    return this.serializeUser(user);
  }

  setUserRole(userId, role, permissions = null, roleName = '', roleColor = '', { serverId = null } = {}) {
    const user = this.users.get(userId);
    if (!user) return null;
    const validRole = typeof role === 'string' && role.trim() ? role.trim() : 'user';
    const nextRoleName = roleName || (validRole === 'admin' ? 'Admin' : validRole === 'mod' ? 'Moderador' : 'Usuário');
    const nextRoleColor = roleColor || (validRole === 'admin' ? '#f59e0b' : validRole === 'mod' ? '#38bdf8' : '');
    if (!serverId || user.serverId === serverId) {
      user.role = validRole;
      user.roleName = nextRoleName;
      user.roleColor = nextRoleColor;
      if (permissions !== null) {
        user.permissions = permissions;
      }
    }
    if (user.voiceServerId && (!serverId || user.voiceServerId === serverId)) {
      user.voiceRole = validRole;
      user.voiceRoleName = nextRoleName;
      user.voiceRoleColor = nextRoleColor;
    }
    return this.serializeUser(user);
  }

  setUserPermissions(userId, permissions) {
    const user = this.users.get(userId);
    if (!user) return null;
    user.permissions = permissions;
    return this.serializeUser(user);
  }

  findUsersByUsername(username, serverId = null) {
    const key = String(username || '').toLowerCase();
    const matches = [];
    for (const user of this.users.values()) {
      if (serverId && user.serverId !== serverId) continue;
      if (String(user.username || user.nickname).toLowerCase() === key) {
        matches.push(this.serializeUser(user));
      }
    }
    return matches;
  }

  getServerViewingUserIds(serverId = 'main') {
    const ids = [];
    for (const user of this.users.values()) {
      if (user.serverId === serverId) ids.push(user.id);
    }
    return ids;
  }

  getServerVoiceUserIds(serverId = 'main') {
    const ids = [];
    for (const user of this.users.values()) {
      if (user.voiceServerId === serverId) ids.push(user.id);
    }
    return ids;
  }

  getServerUserIds(serverId = 'main') {
    const ids = [];
    for (const user of this.users.values()) {
      if (user.serverId === serverId || user.voiceServerId === serverId) ids.push(user.id);
    }
    return ids;
  }

  getServerOnlineCount(serverId = 'main') {
    let count = 0;
    for (const user of this.users.values()) {
      if (user.serverId === serverId || user.voiceServerId === serverId) count++;
    }
    return count;
  }

  removeServer(serverId) {
    const affectedUserIds = this.getServerUserIds(serverId);
    for (const [chId, ch] of this.channels.entries()) {
      if (ch.serverId === serverId) {
        this.channels.delete(chId);
      }
    }
    return affectedUserIds;
  }

  setServerMuted(userId, serverMuted) {
    const user = this.users.get(userId);
    if (!user) return null;
    user.serverMuted = Boolean(serverMuted);
    if (user.serverMuted) user.speaking = false;
    return this.serializeUser(user);
  }

  deleteChannel(channelId, { allowDeleteAfk = false } = {}) {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }
    if (channel.isAfk && !allowDeleteAfk) {
      return {
        ok: false,
        code: 'CANNOT_DELETE_AFK_DIRECTLY',
        error: 'Para remover a sala AFK, desative a opção nas Configurações do Grupo.'
      };
    }
    const sid = channel.serverId || 'main';
    if (sid === 'main' && channelId === this.defaultChannelId) {
      return { ok: false, code: 'CANNOT_DELETE_DEFAULT', error: 'Não é possível remover o Lobby principal.' };
    }

    let fallbackChannel = null;
    if (!channel.isCategory) {
      fallbackChannel = Array.from(this.channels.values())
        .filter((c) => (c.serverId || 'main') === sid && !c.isCategory && c.id !== channelId)
        .sort((a, b) => {
          if (Boolean(a.isAfk) !== Boolean(b.isAfk)) return a.isAfk ? 1 : -1;
          if (a.permanent !== b.permanent) return a.permanent ? -1 : 1;
          if (a.order !== b.order) return a.order - b.order;
          return a.createdAt - b.createdAt;
        })[0];

      if (!fallbackChannel) {
        return {
          ok: false,
          code: 'LAST_ROOM',
          error: 'Crie outra sala antes de apagar a última sala deste servidor.'
        };
      }
    }

    const fallbackChannelId = fallbackChannel?.id || null;
    const movedUserIds = Array.from(channel.users);
    const stoppedScreenShareUserIds = [];

    for (const uid of movedUserIds) {
      const user = this.users.get(uid);
      if (user && fallbackChannel) {
        if (user.screenShare?.active) {
          stoppedScreenShareUserIds.push(uid);
        }
        user.channelId = fallbackChannelId;
        user.speaking = false;
        user.screenShare = null;
        user.afkSince = !fallbackChannel.isAfk && (user.muted || user.deafened) ? Date.now() : null;
        fallbackChannel.users.add(uid);
      }
    }

    const detachedChildren = [];
    if (channel.isCategory) {
      for (const ch of this.channels.values()) {
        if (ch.parentId === channelId && (ch.serverId || 'main') === sid) {
          ch.parentId = null;
          detachedChildren.push(ch);
        }
      }
    }

    this.channels.delete(channelId);
    return {
      ok: true,
      serverId: sid,
      deletedChannelName: channel.name,
      wasPermanent: Boolean(channel.permanent),
      wasCategory: Boolean(channel.isCategory),
      detachedChildren,
      fallbackChannelId,
      fallbackChannelName: fallbackChannel?.name || 'Lobby',
      fallbackChannelMuted: Boolean(fallbackChannel?.mutedRoom || fallbackChannel?.isAfk),
      fallbackChannelAfk: Boolean(fallbackChannel?.isAfk),
      movedUserIds,
      stoppedScreenShareUserIds
    };
  }

  updateNickname(userId, rawNickname, tag = null) {
    const user = this.users.get(userId);
    if (!user) return null;
    const cleaned = sanitizeText(rawNickname, MAX_NICKNAME_LENGTH, '');
    if (!cleaned) return null;
    user.nickname = cleaned;
    if (tag !== null && /^\d{4}$/.test(String(tag))) {
      user.tag = String(tag);
    }
    return this.serializeUser(user);
  }

  getChannelMessages(channel) {
    if (!channel) return [];
    const now = Date.now();
    channel.messages = channel.messages.filter((m) => {
      if (m.attachment && m.attachment.expiresAt && now >= m.attachment.expiresAt) {
        return Boolean(m.text);
      }
      return true;
    });
    return channel.messages.map((m) => {
      if (m.attachment && m.attachment.expiresAt && now >= m.attachment.expiresAt) {
        return { ...m, attachment: null };
      }
      return m;
    });
  }

  pruneExpiredMedia(mediaId = null) {
    const now = Date.now();
    for (const ch of this.channels.values()) {
      ch.messages = ch.messages
        .map((m) => {
          if (!m.attachment) return m;
          const expired =
            (mediaId && m.attachment.id === mediaId) ||
            (m.attachment.expiresAt && now >= m.attachment.expiresAt);
          if (expired) {
            return m.text ? { ...m, attachment: null } : null;
          }
          return m;
        })
        .filter(Boolean);
    }
  }

  addMessage(userId, rawText, attachment = null) {
    const user = this.users.get(userId);
    if (!user) return { ok: false, code: 'USER_NOT_FOUND', error: 'Usuário não conectado.' };

    const text = sanitizeText(rawText, MAX_CHAT_LENGTH, '');
    if (!text && !attachment) return { ok: false, code: 'EMPTY_MESSAGE', error: 'Mensagem vazia.' };

    const channel = user.channelId ? this.channels.get(user.channelId) : null;
    if (!channel) return { ok: false, code: 'NOT_IN_CHANNEL', error: 'Entre em uma sala para enviar mensagens.' };

    const message = {
      id: crypto.randomBytes(6).toString('hex'),
      channelId: channel.id,
      userId: user.id,
      nickname: user.nickname,
      text,
      attachment: attachment || null,
      timestamp: Date.now()
    };

    channel.messages.push(message);
    if (channel.messages.length > MAX_CHANNEL_HISTORY) {
      channel.messages.shift();
    }

    return { ok: true, channelId: channel.id, message };
  }

  deleteMessage(channelId, messageId) {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { ok: false, code: 'CHANNEL_NOT_FOUND', error: 'Canal não encontrado.' };
    }
    const idx = channel.messages.findIndex((m) => m.id === messageId);
    if (idx === -1) {
      return { ok: false, code: 'MESSAGE_NOT_FOUND', error: 'Mensagem não encontrada.' };
    }
    channel.messages.splice(idx, 1);
    return { ok: true, channelId: channel.id, messageId };
  }

  areUsersInSameChannel(userAId, userBId) {
    const a = this.users.get(userAId);
    const b = this.users.get(userBId);
    return Boolean(a && b && a.channelId && a.channelId === b.channelId);
  }

  getChannelPeers(channelId, excludeUserId = null) {
    const channel = this.channels.get(channelId);
    if (!channel) return [];
    const peers = [];
    for (const uid of channel.users) {
      if (uid !== excludeUserId) peers.push(uid);
    }
    return peers;
  }

  getUser(userId) {
    const user = this.users.get(userId);
    return user ? this.serializeUser(user) : null;
  }

  serializeUser(user, { forVoiceChannel = false } = {}) {
    const effectiveRole = forVoiceChannel && user.voiceRole ? user.voiceRole : user.role;
    const effectiveRoleName =
      forVoiceChannel && user.voiceRole
        ? user.voiceRoleName || (effectiveRole === 'admin' ? 'Admin' : effectiveRole === 'mod' ? 'Moderador' : 'Usuário')
        : user.roleName || (effectiveRole === 'admin' ? 'Admin' : effectiveRole === 'mod' ? 'Moderador' : 'Usuário');
    const effectiveRoleColor =
      forVoiceChannel && user.voiceRole
        ? user.voiceRoleColor || (effectiveRole === 'admin' ? '#f59e0b' : effectiveRole === 'mod' ? '#38bdf8' : '')
        : user.roleColor || (effectiveRole === 'admin' ? '#f59e0b' : effectiveRole === 'mod' ? '#38bdf8' : '');
    return {
      id: user.id,
      username: user.username || user.nickname,
      nickname: user.nickname,
      tag: user.tag || '',
      memberSince: user.memberSince || user.joinedAt || Date.now(),
      joinedAt: user.joinedAt || Date.now(),
      serverId: user.serverId || null,
      voiceServerId: user.voiceServerId || null,
      role: effectiveRole,
      roleName: effectiveRoleName,
      roleColor: effectiveRoleColor,
      permissions: user.permissions || null,
      channelId: user.channelId,
      muted: user.muted,
      serverMuted: user.serverMuted,
      deafened: user.deafened,
      speaking: user.speaking,
      clientType: user.clientType === 'desktop' ? 'desktop' : 'web',
      screenShare: user.screenShare ? { ...user.screenShare } : null
    };
  }

  serializeChannel(channel) {
    const users = [];
    for (const uid of channel.users) {
      const u = this.users.get(uid);
      if (u) users.push(this.serializeUser(u, { forVoiceChannel: true }));
    }
    return {
      id: channel.id,
      serverId: channel.serverId || 'main',
      name: channel.name,
      description: channel.description,
      permanent: channel.permanent,
      isCategory: Boolean(channel.isCategory),
      parentId: channel.parentId || null,
      order: channel.order,
      hasPassword: Boolean(channel.passwordHash),
      mutedRoom: Boolean(channel.mutedRoom || channel.isAfk),
      isAfk: Boolean(channel.isAfk),
      userCount: users.length,
      maxUsers: this.getServerMaxUsers(channel.serverId),
      users
    };
  }

  getPublicState(serverId = 'main') {
    if (!serverId) {
      return { serverId: null, channels: [], totalUsers: 0 };
    }
    const sid = String(serverId);
    this.ensureServer(sid);
    const sortedChannels = Array.from(this.channels.values())
      .filter((ch) => (ch.serverId || 'main') === sid)
      .sort((a, b) => {
        if (a.permanent !== b.permanent) return a.permanent ? -1 : 1;
        if (a.order !== b.order) return a.order - b.order;
        return a.createdAt - b.createdAt;
      });

    return {
      serverId: sid,
      channels: sortedChannels.map((ch) => this.serializeChannel(ch)),
      totalUsers: this.getServerOnlineCount(sid)
    };
  }
}
