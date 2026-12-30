import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

export const VALID_ROLES = new Set(['user', 'mod', 'admin']);
export const DEFAULT_SERVER_ID = 'main';

export const MOD_PERMISSION_KEYS = [
  'manageChannels',
  'moveUsers',
  'serverMute',
  'banUsers',
  'deleteMessages'
];

export const DEFAULT_MOD_PERMISSIONS = {
  manageChannels: false,
  moveUsers: true,
  serverMute: true,
  banUsers: false,
  deleteMessages: true
};

export function sanitizeModPermissions(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const result = {};
  for (const key of MOD_PERMISSION_KEYS) {
    result[key] = typeof src[key] === 'boolean' ? src[key] : DEFAULT_MOD_PERMISSIONS[key];
  }
  return result;
}

export function resolvePermissions(role, customPerms = null) {
  if (role === 'admin') {
    const all = {};
    for (const key of MOD_PERMISSION_KEYS) all[key] = true;
    return all;
  }
  if (role && role !== 'user') {
    return sanitizeModPermissions(customPerms);
  }
  const none = {};
  for (const key of MOD_PERMISSION_KEYS) none[key] = false;
  return none;
}

export function canMoveOrModerate(actorRole, targetRole) {
  if (actorRole === 'admin') return true;
  if (actorRole && actorRole !== 'user') return targetRole === 'user';
  return false;
}

function sanitizeRoleColor(raw, fallback = '#38bdf8') {
  if (typeof raw === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.trim())) {
    return raw.trim().toLowerCase();
  }
  return fallback;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof password !== 'string') return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function safeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeUsername(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const COMMON_WEAK_PASSWORDS = new Set([
  '12345678',
  '123456789',
  'password',
  'password1',
  'senha123',
  'qwerty123',
  'abc12345',
  'admin123',
  'iloveyou',
  '11111111'
]);

export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().slice(0, 254);
}

export function validateEmail(raw) {
  const email = normalizeEmail(raw);
  if (!email || email.length < 6 || !EMAIL_REGEX.test(email)) {
    return { ok: false, code: 'INVALID_EMAIL', error: 'Informe um e-mail válido.' };
  }
  return { ok: true, email };
}

// Política de senha forte: 8+ caracteres, maiúscula, minúscula, número e símbolo
export function checkPasswordStrength(password, username = '') {
  const weakError = {
    ok: false,
    code: 'WEAK_PASSWORD',
    error: 'Senha fraca: use no mínimo 8 caracteres com letra maiúscula, minúscula, número e símbolo.'
  };
  if (typeof password !== 'string' || password.length < 8 || password.length > 64) return weakError;
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    return weakError;
  }
  const lower = password.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower)) return weakError;
  const user = String(username || '').trim().toLowerCase();
  if (user.length >= 3 && lower.includes(user)) {
    return { ok: false, code: 'WEAK_PASSWORD', error: 'A senha não pode conter o seu nome de usuário.' };
  }
  return { ok: true };
}

function randomDiscriminator() {
  return String(crypto.randomInt(1, 10000)).padStart(4, '0');
}

function validateUsernameAndPassword(username, password, { strong = false } = {}) {
  const cleanName = normalizeUsername(username);
  if (cleanName.length < 3 || cleanName.length > 24) {
    return { ok: false, code: 'INVALID_USERNAME', error: 'O usuário deve ter entre 3 e 24 caracteres.' };
  }
  if (!/^[a-zA-Z0-9À-ÿ._ -]+$/.test(cleanName)) {
    return { ok: false, code: 'INVALID_USERNAME', error: 'Use apenas letras, números, espaço, ".", "_" ou "-".' };
  }
  if (strong) {
    const strength = checkPasswordStrength(password, cleanName);
    if (!strength.ok) return strength;
  } else if (typeof password !== 'string' || password.length < 4 || password.length > 64) {
    return { ok: false, code: 'INVALID_PASSWORD', error: 'A senha deve ter pelo menos 4 caracteres.' };
  }
  return { ok: true, cleanName, key: cleanName.toLowerCase() };
}

function validateNickname(rawNickname) {
  const cleanNick = normalizeUsername(rawNickname);
  if (cleanNick.length < 2 || cleanNick.length > 24) {
    return { ok: false, code: 'INVALID_NICKNAME', error: 'O nick deve ter entre 2 e 24 caracteres.' };
  }
  if (!/^[a-zA-Z0-9À-ÿ._ \[\]|~-]+$/.test(cleanNick)) {
    return {
      ok: false,
      code: 'INVALID_NICKNAME',
      error: 'Use apenas letras, números, espaço ou ".", "_", "-", "[", "]", "|", "~".'
    };
  }
  return { ok: true, cleanNick };
}

export class UserStore {
  constructor({
    databaseUrl = '',
    filePath = null,
    sessionSecret = '',
    sessionTtlMs = 1000 * 60 * 60 * 24 * 30,
    adminToken = '',
    inviteCode = '',
    bootstrapAdmin = null,
    defaultServerName = 'Ricardinho Speak Server',
    strongPasswords = false
  } = {}) {
    this.strongPasswords = Boolean(strongPasswords);
    this.sessionTtlMs = Math.max(100, Number(sessionTtlMs) || 1000 * 60 * 60 * 24 * 30);
    this.databaseUrl = typeof databaseUrl === 'string' ? databaseUrl.trim() : '';
    this.filePath = filePath;
    this.adminToken = typeof adminToken === 'string' ? adminToken.trim() : '';
    this.inviteCode = typeof inviteCode === 'string' ? inviteCode.trim() : '';
    this.bootstrapAdmin = bootstrapAdmin;
    this.defaultServerName = normalizeUsername(defaultServerName).slice(0, 32) || 'Ricardinho Speak Server';
    this.sessionSecret =
      sessionSecret ||
      crypto
        .createHash('sha256')
        .update(`openspeak-session:${this.adminToken || crypto.randomBytes(16).toString('hex')}`)
        .digest('hex');

    this.pool = null;
    this.storageType = this.databaseUrl ? 'postgresql' : this.filePath ? 'json' : 'memory';
    this.accounts = new Map(); // usernameLower -> { username, passwordHash, role, permissions, createdAt }
    this.servers = new Map(); // serverId -> { id, name, icon, ownerUsername, inviteCode, createdAt }
    this.serverRoles = new Map(); // serverId -> Map<roleId, { id, serverId, name, color, permissions, isSystem, createdAt }>
    this.memberships = new Map(); // serverId -> Map<usernameLower, { serverId, usernameLower, role, permissions, joinedAt }>
    this.serverBans = new Map(); // serverId -> Map<ip, { serverId, ip, nickname, reason, by, bannedAt }>
    this.channels = new Map(); // channelId -> { id, serverId, name, description, isCategory, parentId, passwordHash, order, createdAt }
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;

    if (this.databaseUrl) {
      const isLocalPg = /@(localhost|127\.0\.0\.1)(:|\/)/i.test(this.databaseUrl) && !/sslmode=require/i.test(this.databaseUrl);
      this.pool = new Pool({
        connectionString: this.databaseUrl,
        ssl: isLocalPg ? false : { rejectUnauthorized: false },
        max: 5,
        idleTimeoutMillis: 30000
      });
      this.pool.on('error', (err) => {
        console.error('[UserStore] PostgreSQL pool error:', err?.message || err);
      });

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_users (
          username_lower TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          nickname TEXT,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          permissions TEXT,
          created_at BIGINT NOT NULL
        );
      `);

      await this.pool.query(`
        ALTER TABLE openspeak_users ADD COLUMN IF NOT EXISTS permissions TEXT;
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_users ADD COLUMN IF NOT EXISTS nickname TEXT;
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_users ADD COLUMN IF NOT EXISTS email TEXT;
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_users ADD COLUMN IF NOT EXISTS discriminator TEXT;
      `);
      await this.pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS openspeak_users_email_key
          ON openspeak_users (email) WHERE email IS NOT NULL AND email <> '';
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_bans (
          ip TEXT PRIMARY KEY,
          nickname TEXT NOT NULL,
          reason TEXT NOT NULL,
          banned_by TEXT NOT NULL,
          banned_at BIGINT NOT NULL
        );
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_servers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          icon TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          theme_color TEXT NOT NULL DEFAULT '',
          welcome_message TEXT NOT NULL DEFAULT '',
          max_users_per_channel INT NOT NULL DEFAULT 16,
          owner_username TEXT NOT NULL DEFAULT 'system',
          invite_code TEXT UNIQUE NOT NULL,
          afk_enabled BOOLEAN NOT NULL DEFAULT FALSE,
          afk_timeout_minutes INT NOT NULL DEFAULT 10,
          afk_channel_id TEXT,
          created_at BIGINT NOT NULL
        );
      `);

      await this.pool.query(`
        ALTER TABLE openspeak_servers ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_servers ADD COLUMN IF NOT EXISTS theme_color TEXT NOT NULL DEFAULT '';
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_servers ADD COLUMN IF NOT EXISTS welcome_message TEXT NOT NULL DEFAULT '';
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_servers ADD COLUMN IF NOT EXISTS max_users_per_channel INT NOT NULL DEFAULT 16;
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_servers ADD COLUMN IF NOT EXISTS afk_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_servers ADD COLUMN IF NOT EXISTS afk_timeout_minutes INT NOT NULL DEFAULT 10;
      `);
      await this.pool.query(`
        ALTER TABLE openspeak_servers ADD COLUMN IF NOT EXISTS afk_channel_id TEXT;
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_server_members (
          server_id TEXT NOT NULL,
          username_lower TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          permissions TEXT,
          joined_at BIGINT NOT NULL,
          PRIMARY KEY (server_id, username_lower)
        );
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_server_roles (
          server_id TEXT NOT NULL,
          role_id TEXT NOT NULL,
          name TEXT NOT NULL,
          color TEXT NOT NULL DEFAULT '#38bdf8',
          permissions TEXT NOT NULL,
          is_system BOOLEAN NOT NULL DEFAULT FALSE,
          created_at BIGINT NOT NULL,
          PRIMARY KEY (server_id, role_id)
        );
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_server_bans (
          server_id TEXT NOT NULL,
          ip TEXT NOT NULL,
          nickname TEXT NOT NULL,
          reason TEXT NOT NULL,
          banned_by TEXT NOT NULL,
          banned_at BIGINT NOT NULL,
          PRIMARY KEY (server_id, ip)
        );
      `);

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS openspeak_channels (
          id TEXT PRIMARY KEY,
          server_id TEXT NOT NULL DEFAULT 'main',
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          is_category BOOLEAN NOT NULL DEFAULT FALSE,
          parent_id TEXT,
          password_hash TEXT,
          muted_room BOOLEAN NOT NULL DEFAULT FALSE,
          sort_order INT NOT NULL DEFAULT 0,
          created_at BIGINT NOT NULL
        );
      `);

      await this.pool.query(`
        ALTER TABLE openspeak_channels ADD COLUMN IF NOT EXISTS server_id TEXT NOT NULL DEFAULT 'main';
      `);

      await this.pool.query(`
        ALTER TABLE openspeak_channels ADD COLUMN IF NOT EXISTS muted_room BOOLEAN NOT NULL DEFAULT FALSE;
      `);

      await this.pool.query(`
        ALTER TABLE openspeak_channels ADD COLUMN IF NOT EXISTS is_afk BOOLEAN NOT NULL DEFAULT FALSE;
      `);

      // Migra banimentos legados (se existirem) para o servidor principal
      await this.pool.query(`
        INSERT INTO openspeak_server_bans (server_id, ip, nickname, reason, banned_by, banned_at)
        SELECT 'main', ip, nickname, reason, banned_by, banned_at FROM openspeak_bans
        ON CONFLICT (server_id, ip) DO NOTHING;
      `);

      const usersRes = await this.pool.query(
        'SELECT username_lower, username, nickname, email, email_verified, discriminator, password_hash, role, permissions, created_at FROM openspeak_users'
      );
      for (const row of usersRes.rows) {
        let parsedPerms = null;
        if (row.permissions) {
          try {
            parsedPerms = JSON.parse(row.permissions);
          } catch {}
        }
        const role = VALID_ROLES.has(row.role) ? row.role : 'user';
        const cleanNick = row.nickname ? normalizeUsername(String(row.nickname)).slice(0, 24) : '';
        this.accounts.set(row.username_lower, {
          username: row.username,
          nickname: cleanNick || row.username,
          email: row.email ? normalizeEmail(String(row.email)) : '',
          emailVerified: Boolean(row.email_verified),
          discriminator: /^\d{4}$/.test(String(row.discriminator || '')) ? String(row.discriminator) : '',
          passwordHash: row.password_hash,
          role,
          permissions: role === 'mod' ? sanitizeModPermissions(parsedPerms) : null,
          createdAt: Number(row.created_at) || Date.now()
        });
      }

      const srvRes = await this.pool.query(
        'SELECT id, name, icon, description, theme_color, welcome_message, max_users_per_channel, owner_username, invite_code, afk_enabled, afk_timeout_minutes, afk_channel_id, created_at FROM openspeak_servers ORDER BY created_at ASC'
      );
      for (const row of srvRes.rows) {
        this.servers.set(row.id, {
          id: row.id,
          name: row.name,
          icon: row.icon || '',
          description: row.description || '',
          themeColor: row.theme_color || '',
          welcomeMessage: row.welcome_message || '',
          maxUsersPerChannel: Math.max(2, Math.min(50, Number(row.max_users_per_channel) || 16)),
          ownerUsername: row.owner_username || 'system',
          inviteCode: row.invite_code,
          afkEnabled: Boolean(row.afk_enabled),
          afkTimeoutMinutes: Math.max(1, Math.min(240, Number(row.afk_timeout_minutes) || 10)),
          afkChannelId: row.afk_channel_id || null,
          createdAt: Number(row.created_at) || Date.now()
        });
      }

      const rolesRes = await this.pool.query(
        'SELECT server_id, role_id, name, color, permissions, is_system, created_at FROM openspeak_server_roles ORDER BY created_at ASC'
      );
      for (const row of rolesRes.rows) {
        let parsedPerms = null;
        if (row.permissions) {
          try {
            parsedPerms = JSON.parse(row.permissions);
          } catch {}
        }
        this._setRoleLocal(row.server_id, {
          id: row.role_id,
          serverId: row.server_id,
          name: row.name,
          color: sanitizeRoleColor(row.color),
          permissions: sanitizeModPermissions(parsedPerms),
          isSystem: Boolean(row.is_system) || row.role_id === 'mod',
          createdAt: Number(row.created_at) || Date.now()
        });
      }

      const memRes = await this.pool.query(
        'SELECT server_id, username_lower, role, permissions, joined_at FROM openspeak_server_members'
      );
      for (const row of memRes.rows) {
        let parsedPerms = null;
        if (row.permissions) {
          try {
            parsedPerms = JSON.parse(row.permissions);
          } catch {}
        }
        const rawRole = typeof row.role === 'string' && row.role.trim() ? row.role.trim() : 'user';
        const role =
          VALID_ROLES.has(rawRole) || this.serverRoles.get(row.server_id)?.has(rawRole)
            ? rawRole
            : 'user';
        this._setMemberLocal(row.server_id, row.username_lower, {
          serverId: row.server_id,
          usernameLower: row.username_lower,
          role,
          permissions: role !== 'user' && role !== 'admin' && parsedPerms ? sanitizeModPermissions(parsedPerms) : null,
          joinedAt: Number(row.joined_at) || Date.now()
        });
      }

      const bansRes = await this.pool.query(
        'SELECT server_id, ip, nickname, reason, banned_by, banned_at FROM openspeak_server_bans'
      );
      for (const row of bansRes.rows) {
        this._setBanLocal(row.server_id, {
          serverId: row.server_id,
          ip: row.ip,
          nickname: row.nickname,
          reason: row.reason,
          by: row.banned_by,
          bannedAt: Number(row.banned_at) || Date.now()
        });
      }

      const chRes = await this.pool.query(
        'SELECT id, server_id, name, description, is_category, parent_id, password_hash, muted_room, is_afk, sort_order, created_at FROM openspeak_channels ORDER BY sort_order ASC, created_at ASC'
      );
      for (const row of chRes.rows) {
        this.channels.set(row.id, {
          id: row.id,
          serverId: row.server_id || DEFAULT_SERVER_ID,
          name: row.name,
          description: row.description || '',
          isCategory: Boolean(row.is_category),
          parentId: row.parent_id || null,
          passwordHash: row.password_hash || null,
          mutedRoom: Boolean(row.muted_room),
          isAfk: Boolean(row.is_afk),
          order: Number(row.sort_order) || 0,
          createdAt: Number(row.created_at) || Date.now()
        });
      }

      this.storageType = 'postgresql';
    } else {
      this.loadJson();
      this.storageType = this.filePath ? 'json' : 'memory';
    }

    if (this.bootstrapAdmin?.username && this.bootstrapAdmin?.password) {
      const clean = normalizeUsername(this.bootstrapAdmin.username);
      const key = clean.toLowerCase();
      if (key && !this.accounts.has(key)) {
        const acc = {
          username: clean.slice(0, 24),
          nickname: clean.slice(0, 24),
          email: '',
          emailVerified: false,
          discriminator: this._pickDiscriminator(clean.slice(0, 24)),
          passwordHash: hashPassword(String(this.bootstrapAdmin.password)),
          role: 'admin',
          permissions: null,
          createdAt: Date.now()
        };
        this.accounts.set(key, acc);
        await this.persistAccount(key, acc);
      }
    }

    // Gera o código #0000 (estilo Discord) para contas antigas que ainda não têm
    const missingTags = [];
    for (const [key, acc] of this.accounts.entries()) {
      if (!acc.discriminator) {
        acc.discriminator = this._pickDiscriminator(acc.nickname || acc.username, key);
        missingTags.push([key, acc]);
      }
    }
    if (missingTags.length) {
      if (this.pool) {
        for (const [key, acc] of missingTags) {
          await this.persistAccount(key, acc);
        }
      } else {
        this.saveJson();
      }
    }

    // Garante que o servidor principal ('main') sempre exista
    if (!this.servers.has(DEFAULT_SERVER_ID)) {
      const mainSrv = {
        id: DEFAULT_SERVER_ID,
        name: this.defaultServerName,
        icon: '',
        description: '',
        themeColor: '',
        welcomeMessage: '',
        maxUsersPerChannel: 16,
        ownerUsername: 'system',
        inviteCode: 'principal',
        afkEnabled: false,
        afkTimeoutMinutes: 10,
        afkChannelId: null,
        createdAt: Date.now()
      };
      this.servers.set(DEFAULT_SERVER_ID, mainSrv);
      await this.persistServer(mainSrv);
    }

    // Garante que todos os servidores existentes tenham o cargo pré-existente "Moderador"
    for (const srvId of this.servers.keys()) {
      await this.ensureDefaultServerRoles(srvId);
    }

    // Garante que apenas contas Admin do aplicativo façam parte do servidor principal ('main') automaticamente
    for (const [key, acc] of this.accounts.entries()) {
      if (acc.role !== 'admin') continue;
      const mainMembers = this.memberships.get(DEFAULT_SERVER_ID);
      if (!mainMembers || !mainMembers.has(key)) {
        const mem = {
          serverId: DEFAULT_SERVER_ID,
          usernameLower: key,
          role: 'admin',
          permissions: null,
          joinedAt: acc.createdAt || Date.now()
        };
        this._setMemberLocal(DEFAULT_SERVER_ID, key, mem);
        await this.persistMember(mem);
      }
    }

    this.initialized = true;
  }

  _setMemberLocal(serverId, usernameLower, member) {
    if (!this.memberships.has(serverId)) {
      this.memberships.set(serverId, new Map());
    }
    this.memberships.get(serverId).set(usernameLower, member);
  }

  _setRoleLocal(serverId, roleObj) {
    if (!this.serverRoles.has(serverId)) {
      this.serverRoles.set(serverId, new Map());
    }
    this.serverRoles.get(serverId).set(roleObj.id, roleObj);
  }

  async ensureDefaultServerRoles(serverId) {
    const sid = serverId || DEFAULT_SERVER_ID;
    let map = this.serverRoles.get(sid);
    if (!map) {
      map = new Map();
      this.serverRoles.set(sid, map);
    }
    if (!map.has('mod')) {
      const modRole = {
        id: 'mod',
        serverId: sid,
        name: 'Moderador',
        color: '#38bdf8',
        permissions: sanitizeModPermissions(),
        isSystem: true,
        createdAt: Date.now()
      };
      map.set('mod', modRole);
      await this.persistRole(modRole);
    }
    return map;
  }

  _ensureDefaultServerRolesSync(serverId) {
    const sid = serverId || DEFAULT_SERVER_ID;
    let map = this.serverRoles.get(sid);
    if (!map) {
      map = new Map();
      this.serverRoles.set(sid, map);
    }
    if (!map.has('mod')) {
      map.set('mod', {
        id: 'mod',
        serverId: sid,
        name: 'Moderador',
        color: '#38bdf8',
        permissions: sanitizeModPermissions(),
        isSystem: true,
        createdAt: Date.now()
      });
    }
    return map;
  }

  getServerRole(serverId, roleId) {
    const map = this._ensureDefaultServerRolesSync(serverId);
    return map.get(roleId) || null;
  }

  isValidServerRole(serverId, roleId) {
    if (typeof roleId !== 'string' || !roleId.trim()) return false;
    if (roleId === 'user' || roleId === 'admin' || roleId === 'mod') return true;
    const map = this._ensureDefaultServerRolesSync(serverId);
    return map.has(roleId);
  }

  listServerRoles(serverId) {
    const map = this._ensureDefaultServerRolesSync(serverId);
    return Array.from(map.values())
      .map((r) => ({
        id: r.id,
        serverId: r.serverId,
        name: r.name,
        color: r.color,
        permissions: sanitizeModPermissions(r.permissions),
        isSystem: Boolean(r.isSystem),
        createdAt: r.createdAt
      }))
      .sort((a, b) => {
        if (a.id === 'mod' && b.id !== 'mod') return -1;
        if (b.id === 'mod' && a.id !== 'mod') return 1;
        return a.createdAt - b.createdAt;
      });
  }

  resolveMemberRoleDetails(serverId, mem) {
    const rawRole = mem?.role || 'user';
    if (rawRole === 'admin') {
      return {
        role: 'admin',
        roleName: 'Admin',
        roleColor: '#f59e0b',
        permissions: resolvePermissions('admin')
      };
    }
    if (rawRole === 'user') {
      return {
        role: 'user',
        roleName: 'Usuário',
        roleColor: '',
        permissions: resolvePermissions('user')
      };
    }
    const roleDef = this.getServerRole(serverId, rawRole);
    if (!roleDef) {
      return {
        role: 'user',
        roleName: 'Usuário',
        roleColor: '',
        permissions: resolvePermissions('user')
      };
    }
    const perms = mem?.permissions
      ? sanitizeModPermissions(mem.permissions)
      : sanitizeModPermissions(roleDef.permissions);
    return {
      role: roleDef.id,
      roleName: roleDef.name,
      roleColor: roleDef.color,
      permissions: perms
    };
  }

  async createServerRole(serverId, { name, color = '#a855f7', permissions = {} } = {}) {
    if (!this.servers.has(serverId)) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    const cleanName = normalizeUsername(name).slice(0, 24);
    if (cleanName.length < 2) {
      return { ok: false, code: 'INVALID_ROLE_NAME', error: 'O nome do cargo deve ter entre 2 e 24 caracteres.' };
    }
    const map = await this.ensureDefaultServerRoles(serverId);
    for (const existing of map.values()) {
      if (existing.name.toLowerCase() === cleanName.toLowerCase()) {
        return { ok: false, code: 'ROLE_EXISTS', error: 'Já existe um cargo com esse nome neste servidor.' };
      }
    }
    const slug =
      cleanName
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 14) || 'cargo';
    const id = `role-${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const roleObj = {
      id,
      serverId,
      name: cleanName,
      color: sanitizeRoleColor(color, '#a855f7'),
      permissions: sanitizeModPermissions({
        manageChannels: false,
        moveUsers: false,
        serverMute: false,
        banUsers: false,
        deleteMessages: false,
        ...(permissions || {})
      }),
      isSystem: false,
      createdAt: Date.now()
    };
    map.set(id, roleObj);
    await this.persistRole(roleObj);
    return { ok: true, role: roleObj };
  }

  async updateServerRole(serverId, roleId, { name, color, permissions } = {}) {
    if (!this.servers.has(serverId)) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    const map = await this.ensureDefaultServerRoles(serverId);
    const roleObj = map.get(roleId);
    if (!roleObj) {
      return { ok: false, code: 'ROLE_NOT_FOUND', error: 'Cargo não encontrado.' };
    }
    if (typeof name === 'string' && !roleObj.isSystem) {
      const cleanName = normalizeUsername(name).slice(0, 24);
      if (cleanName.length < 2) {
        return { ok: false, code: 'INVALID_ROLE_NAME', error: 'O nome do cargo deve ter entre 2 e 24 caracteres.' };
      }
      roleObj.name = cleanName;
    }
    if (typeof color === 'string') {
      roleObj.color = sanitizeRoleColor(color, roleObj.color);
    }
    if (permissions && typeof permissions === 'object') {
      roleObj.permissions = sanitizeModPermissions({
        ...roleObj.permissions,
        ...permissions
      });
    }
    await this.persistRole(roleObj);

    // Atualiza todos os membros que possuem esse cargo (removendo override antigo para herdar as novas permissões do cargo)
    const affectedUsernames = [];
    const memMap = this.memberships.get(serverId);
    if (memMap) {
      for (const [key, mem] of memMap.entries()) {
        if (mem.role === roleId) {
          if (mem.permissions) {
            mem.permissions = null;
            await this.persistMember(mem);
          }
          const acc = this.accounts.get(key);
          if (acc) {
            if (serverId === DEFAULT_SERVER_ID && acc.role === roleId) {
              acc.permissions = roleObj.permissions;
              await this.persistAccount(key, acc);
            }
            affectedUsernames.push(acc.username);
          }
        }
      }
    }

    return { ok: true, role: roleObj, affectedUsernames };
  }

  async deleteServerRole(serverId, roleId) {
    if (!this.servers.has(serverId)) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    const map = await this.ensureDefaultServerRoles(serverId);
    const roleObj = map.get(roleId);
    if (!roleObj) {
      return { ok: false, code: 'ROLE_NOT_FOUND', error: 'Cargo não encontrado.' };
    }
    if (roleObj.isSystem || roleId === 'mod') {
      return { ok: false, code: 'CANNOT_DELETE_SYSTEM_ROLE', error: 'O cargo Moderador padrão não pode ser excluído.' };
    }

    map.delete(roleId);
    await this.persistDeleteRole(serverId, roleId);

    const affectedUsernames = [];
    const memMap = this.memberships.get(serverId);
    if (memMap) {
      for (const [key, mem] of memMap.entries()) {
        if (mem.role === roleId) {
          mem.role = 'user';
          mem.permissions = null;
          await this.persistMember(mem);
          const acc = this.accounts.get(key);
          if (acc) affectedUsernames.push(acc.username);
        }
      }
    }

    return { ok: true, deletedRoleName: roleObj.name, affectedUsernames };
  }

  async persistRole(roleObj) {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_server_roles (server_id, role_id, name, color, permissions, is_system, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (server_id, role_id)
         DO UPDATE SET name = EXCLUDED.name, color = EXCLUDED.color, permissions = EXCLUDED.permissions`,
        [
          roleObj.serverId,
          roleObj.id,
          roleObj.name,
          roleObj.color,
          JSON.stringify(roleObj.permissions),
          Boolean(roleObj.isSystem),
          roleObj.createdAt
        ]
      );
    } else {
      this.saveJson();
    }
  }

  async persistDeleteRole(serverId, roleId) {
    if (this.pool) {
      await this.pool.query(
        'DELETE FROM openspeak_server_roles WHERE server_id = $1 AND role_id = $2',
        [serverId, roleId]
      );
    } else {
      this.saveJson();
    }
  }

  _setBanLocal(serverId, entry) {
    if (!this.serverBans.has(serverId)) {
      this.serverBans.set(serverId, new Map());
    }
    this.serverBans.get(serverId).set(entry.ip, entry);
  }

  async close() {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }

  loadJson() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
      const list = Array.isArray(parsed?.users) ? parsed.users : [];
      for (const item of list) {
        if (!item?.username || !item?.passwordHash) continue;
        const key = String(item.username).toLowerCase();
        const role = VALID_ROLES.has(item.role) ? item.role : 'user';
        const cleanNick = item.nickname ? normalizeUsername(String(item.nickname)).slice(0, 24) : '';
        this.accounts.set(key, {
          username: String(item.username),
          nickname: cleanNick || String(item.username),
          email: item.email ? normalizeEmail(String(item.email)) : '',
          emailVerified: Boolean(item.emailVerified),
          discriminator: /^\d{4}$/.test(String(item.discriminator || '')) ? String(item.discriminator) : '',
          passwordHash: String(item.passwordHash),
          role,
          permissions: role === 'mod' ? sanitizeModPermissions(item.permissions) : null,
          createdAt: Number(item.createdAt) || Date.now()
        });
      }
      const bans = Array.isArray(parsed?.bans) ? parsed.bans : [];
      for (const b of bans) {
        if (!b?.ip) continue;
        const sid = b.serverId ? String(b.serverId) : DEFAULT_SERVER_ID;
        this._setBanLocal(sid, {
          serverId: sid,
          ip: String(b.ip),
          nickname: String(b.nickname || 'Desconhecido'),
          reason: String(b.reason || 'Banido'),
          by: String(b.by || 'Admin'),
          bannedAt: Number(b.bannedAt) || Date.now()
        });
      }
      const servers = Array.isArray(parsed?.servers) ? parsed.servers : [];
      for (const srv of servers) {
        if (!srv?.id || !srv?.name) continue;
        this.servers.set(String(srv.id), {
          id: String(srv.id),
          name: String(srv.name),
          icon: String(srv.icon || ''),
          description: String(srv.description || ''),
          themeColor: String(srv.themeColor || ''),
          welcomeMessage: String(srv.welcomeMessage || ''),
          maxUsersPerChannel: Math.max(2, Math.min(50, Number(srv.maxUsersPerChannel) || 16)),
          ownerUsername: String(srv.ownerUsername || 'system'),
          inviteCode: String(srv.inviteCode || srv.id),
          afkEnabled: Boolean(srv.afkEnabled),
          afkTimeoutMinutes: Math.max(1, Math.min(240, Number(srv.afkTimeoutMinutes) || 10)),
          afkChannelId: srv.afkChannelId ? String(srv.afkChannelId) : null,
          createdAt: Number(srv.createdAt) || Date.now()
        });
      }
      const roles = Array.isArray(parsed?.roles) ? parsed.roles : [];
      for (const r of roles) {
        if (!r?.serverId || !r?.id || !r?.name) continue;
        this._setRoleLocal(String(r.serverId), {
          id: String(r.id),
          serverId: String(r.serverId),
          name: String(r.name),
          color: sanitizeRoleColor(r.color),
          permissions: sanitizeModPermissions(r.permissions),
          isSystem: Boolean(r.isSystem) || r.id === 'mod',
          createdAt: Number(r.createdAt) || Date.now()
        });
      }
      const members = Array.isArray(parsed?.members) ? parsed.members : [];
      for (const m of members) {
        if (!m?.serverId || !m?.usernameLower) continue;
        const rawRole = typeof m.role === 'string' && m.role.trim() ? m.role.trim() : 'user';
        const role =
          VALID_ROLES.has(rawRole) || this.serverRoles.get(String(m.serverId))?.has(rawRole)
            ? rawRole
            : 'user';
        this._setMemberLocal(String(m.serverId), String(m.usernameLower).toLowerCase(), {
          serverId: String(m.serverId),
          usernameLower: String(m.usernameLower).toLowerCase(),
          role,
          permissions: role !== 'user' && role !== 'admin' && m.permissions ? sanitizeModPermissions(m.permissions) : null,
          joinedAt: Number(m.joinedAt) || Date.now()
        });
      }
      const channels = Array.isArray(parsed?.channels) ? parsed.channels : [];
      for (const ch of channels) {
        if (!ch?.id || !ch?.name) continue;
        this.channels.set(String(ch.id), {
          id: String(ch.id),
          serverId: ch.serverId ? String(ch.serverId) : DEFAULT_SERVER_ID,
          name: String(ch.name),
          description: String(ch.description || ''),
          isCategory: Boolean(ch.isCategory),
          parentId: ch.parentId ? String(ch.parentId) : null,
          passwordHash: ch.passwordHash ? String(ch.passwordHash) : null,
          mutedRoom: Boolean(ch.mutedRoom),
          isAfk: Boolean(ch.isAfk),
          order: Number(ch.order) || 0,
          createdAt: Number(ch.createdAt) || Date.now()
        });
      }
    } catch (err) {
      console.warn('Aviso ao ler arquivo de contas:', err.message);
    }
  }

  saveJson() {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const flatMembers = [];
    for (const map of this.memberships.values()) {
      for (const m of map.values()) flatMembers.push(m);
    }
    const flatBans = [];
    for (const map of this.serverBans.values()) {
      for (const b of map.values()) flatBans.push(b);
    }
    const flatRoles = [];
    for (const map of this.serverRoles.values()) {
      for (const r of map.values()) flatRoles.push(r);
    }
    const payload = {
      users: Array.from(this.accounts.values()),
      servers: Array.from(this.servers.values()),
      roles: flatRoles,
      members: flatMembers,
      bans: flatBans,
      channels: Array.from(this.channels.values())
    };
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmpPath, this.filePath);
  }

  async persistServer(srv) {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_servers (id, name, icon, description, theme_color, welcome_message, max_users_per_channel, owner_username, invite_code, afk_enabled, afk_timeout_minutes, afk_channel_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (id)
         DO UPDATE SET name = EXCLUDED.name, icon = EXCLUDED.icon, description = EXCLUDED.description,
                       theme_color = EXCLUDED.theme_color, welcome_message = EXCLUDED.welcome_message,
                       max_users_per_channel = EXCLUDED.max_users_per_channel, invite_code = EXCLUDED.invite_code,
                       afk_enabled = EXCLUDED.afk_enabled, afk_timeout_minutes = EXCLUDED.afk_timeout_minutes,
                       afk_channel_id = EXCLUDED.afk_channel_id`,
        [
          srv.id,
          srv.name,
          srv.icon || '',
          srv.description || '',
          srv.themeColor || '',
          srv.welcomeMessage || '',
          Math.max(2, Math.min(50, Number(srv.maxUsersPerChannel) || 16)),
          srv.ownerUsername,
          srv.inviteCode,
          Boolean(srv.afkEnabled),
          Math.max(1, Math.min(240, Number(srv.afkTimeoutMinutes) || 10)),
          srv.afkChannelId || null,
          srv.createdAt
        ]
      );
    } else {
      this.saveJson();
    }
  }

  async persistDeleteServer(serverId) {
    if (this.pool) {
      await this.pool.query('DELETE FROM openspeak_server_roles WHERE server_id = $1', [serverId]);
      await this.pool.query('DELETE FROM openspeak_server_members WHERE server_id = $1', [serverId]);
      await this.pool.query('DELETE FROM openspeak_server_bans WHERE server_id = $1', [serverId]);
      await this.pool.query('DELETE FROM openspeak_channels WHERE server_id = $1', [serverId]);
      await this.pool.query('DELETE FROM openspeak_servers WHERE id = $1', [serverId]);
    } else {
      this.saveJson();
    }
  }

  async persistMember(mem) {
    const permsJson =
      mem.role && mem.role !== 'user' && mem.role !== 'admin' && mem.permissions
        ? JSON.stringify(sanitizeModPermissions(mem.permissions))
        : null;
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_server_members (server_id, username_lower, role, permissions, joined_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (server_id, username_lower)
         DO UPDATE SET role = EXCLUDED.role, permissions = EXCLUDED.permissions`,
        [mem.serverId, mem.usernameLower, mem.role, permsJson, mem.joinedAt]
      );
    } else {
      this.saveJson();
    }
  }

  async persistDeleteMember(serverId, usernameLower) {
    if (this.pool) {
      await this.pool.query(
        'DELETE FROM openspeak_server_members WHERE server_id = $1 AND username_lower = $2',
        [serverId, usernameLower]
      );
    } else {
      this.saveJson();
    }
  }

  async persistAccount(key, acc) {
    const permsJson = acc.role === 'mod' ? JSON.stringify(sanitizeModPermissions(acc.permissions)) : null;
    const nickVal = (acc.nickname && String(acc.nickname).trim()) || acc.username;
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_users (username_lower, username, nickname, email, email_verified, discriminator, password_hash, role, permissions, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (username_lower)
         DO UPDATE SET username = EXCLUDED.username, nickname = EXCLUDED.nickname, email = EXCLUDED.email,
                       email_verified = EXCLUDED.email_verified, discriminator = EXCLUDED.discriminator,
                       password_hash = EXCLUDED.password_hash, role = EXCLUDED.role, permissions = EXCLUDED.permissions`,
        [
          key,
          acc.username,
          nickVal,
          acc.email || null,
          Boolean(acc.emailVerified),
          acc.discriminator || null,
          acc.passwordHash,
          acc.role,
          permsJson,
          acc.createdAt
        ]
      );
    } else {
      this.saveJson();
    }
  }

  async persistDeleteAccount(key) {
    for (const memMap of this.memberships.values()) {
      memMap.delete(key);
    }
    if (this.pool) {
      await this.pool.query('DELETE FROM openspeak_server_members WHERE username_lower = $1', [key]);
      await this.pool.query('DELETE FROM openspeak_users WHERE username_lower = $1', [key]);
    } else {
      this.saveJson();
    }
  }

  async persistBan(entry) {
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_server_bans (server_id, ip, nickname, reason, banned_by, banned_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (server_id, ip)
         DO UPDATE SET nickname = EXCLUDED.nickname, reason = EXCLUDED.reason, banned_by = EXCLUDED.banned_by, banned_at = EXCLUDED.banned_at`,
        [entry.serverId, entry.ip, entry.nickname, entry.reason, entry.by, entry.bannedAt]
      );
    } else {
      this.saveJson();
    }
  }

  async persistDeleteBan(serverId, ip) {
    if (this.pool) {
      await this.pool.query('DELETE FROM openspeak_server_bans WHERE server_id = $1 AND ip = $2', [serverId, ip]);
    } else {
      this.saveJson();
    }
  }

  _passwordDigest(passwordHash) {
    return crypto
      .createHmac('sha256', this.sessionSecret)
      .update(`pwd:${String(passwordHash || '')}`)
      .digest('base64url')
      .slice(0, 12);
  }

  signSessionToken(usernameLower) {
    const key = String(usernameLower || '').toLowerCase();
    const acc = this.accounts.get(key);
    const payload = Buffer.from(
      JSON.stringify({
        u: key,
        ph: acc ? this._passwordDigest(acc.passwordHash) : '',
        exp: Date.now() + this.sessionTtlMs
      })
    ).toString('base64url');

    const sig = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payload)
      .digest('base64url');

    return `${payload}.${sig}`;
  }

  verifySessionToken(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payload)
      .digest('base64url');

    if (!safeEquals(sig, expectedSig)) return null;

    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
      if (!data?.u || typeof data.exp !== 'number' || Date.now() > data.exp) return null;
      const account = this.accounts.get(String(data.u).toLowerCase());
      if (!account) return null;
      if (data.ph && !safeEquals(String(data.ph), this._passwordDigest(account.passwordHash))) {
        return null;
      }
      return this.serializeAccount(account);
    } catch {
      return null;
    }
  }

  // --- E-mail e código #0000 (discriminador estilo Discord) ---

  isEmailTaken(email, excludeKey = null) {
    const clean = normalizeEmail(email);
    if (!clean) return false;
    for (const [key, acc] of this.accounts.entries()) {
      if (key !== excludeKey && acc.email && acc.email === clean) return true;
    }
    return false;
  }

  _isTagTaken(nickname, tag, excludeKey = null) {
    const nickLower = String(nickname || '').toLowerCase();
    for (const [key, acc] of this.accounts.entries()) {
      if (key === excludeKey) continue;
      if (String(acc.nickname || acc.username || '').toLowerCase() === nickLower && acc.discriminator === tag) {
        return true;
      }
    }
    return false;
  }

  _pickDiscriminator(nickname, excludeKey = null, preferred = '') {
    if (preferred && /^\d{4}$/.test(preferred) && !this._isTagTaken(nickname, preferred, excludeKey)) {
      return preferred;
    }
    for (let i = 0; i < 80; i++) {
      const tag = randomDiscriminator();
      if (!this._isTagTaken(nickname, tag, excludeKey)) return tag;
    }
    for (let n = 1; n < 10000; n++) {
      const tag = String(n).padStart(4, '0');
      if (!this._isTagTaken(nickname, tag, excludeKey)) return tag;
    }
    return randomDiscriminator();
  }

  getAccountPrivate(username) {
    if (!username) return null;
    const acc = this.accounts.get(String(username).toLowerCase());
    if (!acc) return null;
    return { email: acc.email || '', emailVerified: Boolean(acc.emailVerified) };
  }

  // Valida todos os dados do cadastro SEM criar a conta (usado antes de enviar o código por e-mail)
  prepareRegistration({ username, nickname = '', email = '', password, confirmPassword, adminToken = '', inviteCode = '', requireEmail = false }) {
    const check = validateUsernameAndPassword(username, password, { strong: this.strongPasswords });
    if (!check.ok) return check;
    if (confirmPassword !== undefined && confirmPassword !== password) {
      return { ok: false, code: 'PASSWORD_MISMATCH', error: 'As senhas digitadas não conferem.' };
    }

    const rawNick = typeof nickname === 'string' && nickname.trim() ? nickname : check.cleanName;
    const nickCheck = validateNickname(rawNick);
    if (!nickCheck.ok) return nickCheck;

    if (this.accounts.has(check.key)) {
      return { ok: false, code: 'USERNAME_TAKEN', error: 'Este nome de usuário já está cadastrado.' };
    }

    let cleanEmail = '';
    if (requireEmail || (typeof email === 'string' && email.trim())) {
      const emailCheck = validateEmail(email);
      if (!emailCheck.ok) return emailCheck;
      cleanEmail = emailCheck.email;
      if (this.isEmailTaken(cleanEmail)) {
        return { ok: false, code: 'EMAIL_TAKEN', error: 'Este e-mail já está vinculado a outra conta.' };
      }
    }

    const validAdminToken = Boolean(adminToken && this.adminToken && safeEquals(String(adminToken).trim(), this.adminToken));
    if (adminToken && String(adminToken).trim() && !validAdminToken) {
      return { ok: false, code: 'INVALID_ADMIN_TOKEN', error: 'Código de Administrador inválido.' };
    }

    if (this.inviteCode && !validAdminToken) {
      if (!inviteCode || !safeEquals(String(inviteCode).trim(), this.inviteCode)) {
        return { ok: false, code: 'INVALID_INVITE_CODE', error: 'Código de convite inválido para este servidor.' };
      }
    }

    return {
      ok: true,
      key: check.key,
      username: check.cleanName,
      nickname: nickCheck.cleanNick,
      email: cleanEmail,
      passwordHash: hashPassword(password),
      role: validAdminToken ? 'admin' : 'user'
    };
  }

  async createAccountFromRegistration(prep, { emailVerified = false } = {}) {
    if (!prep?.key) return { ok: false, code: 'BAD_REQUEST', error: 'Cadastro inválido.' };
    if (this.accounts.has(prep.key)) {
      return { ok: false, code: 'USERNAME_TAKEN', error: 'Este nome de usuário já está cadastrado.' };
    }
    if (prep.email && this.isEmailTaken(prep.email)) {
      return { ok: false, code: 'EMAIL_TAKEN', error: 'Este e-mail já está vinculado a outra conta.' };
    }

    const account = {
      username: prep.username,
      nickname: prep.nickname || prep.username,
      email: prep.email || '',
      emailVerified: Boolean(emailVerified && prep.email),
      discriminator: this._pickDiscriminator(prep.nickname || prep.username),
      passwordHash: prep.passwordHash,
      role: prep.role === 'admin' ? 'admin' : 'user',
      permissions: null,
      createdAt: Date.now()
    };

    this.accounts.set(prep.key, account);
    await this.persistAccount(prep.key, account);

    // Apenas o Admin do app entra automaticamente no servidor principal ('main').
    // Usuários comuns entram sem servidor e escolhem manualmente pelo botão "+" (convite ou criar grupo).
    if (account.role === 'admin') {
      await this.addMemberToServer(DEFAULT_SERVER_ID, account.username, account.role, null);
    }

    return {
      ok: true,
      token: this.signSessionToken(prep.key),
      user: this.serializeAccount(account)
    };
  }

  async register({
    username,
    nickname = '',
    email = '',
    password,
    confirmPassword,
    adminToken = '',
    inviteCode = '',
    requireEmail = false
  }) {
    const prep = this.prepareRegistration({
      username,
      nickname,
      email,
      password,
      confirmPassword,
      adminToken,
      inviteCode,
      requireEmail
    });
    if (!prep.ok) return prep;
    return this.createAccountFromRegistration(prep, { emailVerified: false });
  }

  async adminCreateAccount({ username, password, role = 'user' }) {
    const check = validateUsernameAndPassword(username, password, { strong: this.strongPasswords });
    if (!check.ok) return check;

    if (!VALID_ROLES.has(role)) {
      return { ok: false, code: 'INVALID_ROLE', error: 'Cargo inválido.' };
    }
    if (this.accounts.has(check.key)) {
      return { ok: false, code: 'USERNAME_TAKEN', error: 'Este nome de usuário já está cadastrado.' };
    }

    const account = {
      username: check.cleanName,
      nickname: check.cleanName,
      email: '',
      emailVerified: false,
      discriminator: this._pickDiscriminator(check.cleanName),
      passwordHash: hashPassword(password),
      role,
      permissions: role === 'mod' ? sanitizeModPermissions() : null,
      createdAt: Date.now()
    };

    this.accounts.set(check.key, account);
    await this.persistAccount(check.key, account);
    await this.addMemberToServer(DEFAULT_SERVER_ID, account.username, role, account.permissions);
    return { ok: true, account: this.serializeAccount(account) };
  }

  login({ username, password }) {
    const cleanName = normalizeUsername(username);
    let key = cleanName.toLowerCase();
    let account = this.accounts.get(key);
    // Permite entrar também com o e-mail cadastrado
    if (!account && cleanName.includes('@')) {
      const email = normalizeEmail(cleanName);
      for (const [k, acc] of this.accounts.entries()) {
        if (acc.email && acc.email === email) {
          key = k;
          account = acc;
          break;
        }
      }
    }
    if (!account || !verifyPassword(password, account.passwordHash)) {
      return { ok: false, code: 'INVALID_CREDENTIALS', error: 'Usuário ou senha incorretos.' };
    }

    return {
      ok: true,
      token: this.signSessionToken(key),
      user: this.serializeAccount(account)
    };
  }

  getAccount(username) {
    if (!username) return null;
    const acc = this.accounts.get(String(username).toLowerCase());
    return acc ? this.serializeAccount(acc) : null;
  }

  // --- Multi-Servidor (Servidores Individuais estilo Discord) ---

  _makeInviteCode(baseName) {
    const slug =
      String(baseName || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 10) || 'srv';
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
      if (!this.getServerByInvite(code)) return code;
    }
    return crypto.randomBytes(4).toString('hex');
  }

  getServer(serverId) {
    return this.servers.get(serverId) || null;
  }

  getServerByInvite(rawCode) {
    if (typeof rawCode !== 'string') return null;
    const cleaned = rawCode.trim().toLowerCase();
    if (!cleaned) return null;
    for (const srv of this.servers.values()) {
      if (srv.inviteCode.toLowerCase() === cleaned || srv.id.toLowerCase() === cleaned) {
        return srv;
      }
    }
    return null;
  }

  listAllServers() {
    return Array.from(this.servers.values()).sort((a, b) => {
      if (a.id === DEFAULT_SERVER_ID) return -1;
      if (b.id === DEFAULT_SERVER_ID) return 1;
      return a.createdAt - b.createdAt;
    });
  }

  getServerMemberUsernames(serverId) {
    const memMap = this.memberships.get(serverId);
    if (!memMap) return [];
    return Array.from(memMap.keys());
  }

  listAllServersDetailed(getOnlineCount = () => 0, getChannelCount = () => 0) {
    return this.listAllServers().map((srv) => ({
      id: srv.id,
      name: srv.name,
      icon: srv.icon || '',
      ownerUsername: srv.ownerUsername,
      inviteCode: srv.inviteCode,
      isMain: srv.id === DEFAULT_SERVER_ID,
      memberCount: this.memberships.get(srv.id)?.size || 0,
      onlineCount: Number(getOnlineCount(srv.id)) || 0,
      channelCount: Number(getChannelCount(srv.id)) || 0,
      createdAt: srv.createdAt
    }));
  }

  async createServer({ name, ownerUsername, icon = '' }) {
    const cleanName = normalizeUsername(name).slice(0, 32);
    if (cleanName.length < 2) {
      return { ok: false, code: 'INVALID_SERVER_NAME', error: 'O nome do servidor deve ter pelo menos 2 caracteres.' };
    }
    const ownerKey = String(ownerUsername || '').toLowerCase();
    const ownerAcc = this.accounts.get(ownerKey);
    if (!ownerAcc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }

    const slug =
      cleanName
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 16) || 'srv';
    const id = `srv-${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const inviteCode = this._makeInviteCode(cleanName);

    const server = {
      id,
      name: cleanName,
      icon: normalizeUsername(icon).slice(0, 4),
      description: '',
      themeColor: '',
      welcomeMessage: '',
      maxUsersPerChannel: 16,
      ownerUsername: ownerAcc.username,
      inviteCode,
      afkEnabled: false,
      afkTimeoutMinutes: 10,
      afkChannelId: null,
      createdAt: Date.now()
    };

    this.servers.set(id, server);
    await this.persistServer(server);
    await this.ensureDefaultServerRoles(id);
    await this.addMemberToServer(id, ownerAcc.username, 'admin', null);

    return { ok: true, server };
  }

  async renameServer(serverId, newName) {
    const srv = this.servers.get(serverId);
    if (!srv) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    const clean = normalizeUsername(newName).slice(0, 32);
    if (clean.length < 2) {
      return { ok: false, code: 'INVALID_SERVER_NAME', error: 'Informe um nome válido (mín. 2 caracteres).' };
    }
    srv.name = clean;
    await this.persistServer(srv);
    return { ok: true, server: srv };
  }

  async updateServerProfile(
    serverId,
    { name, description, icon, themeColor, welcomeMessage, maxUsersPerChannel } = {}
  ) {
    const srv = this.servers.get(serverId);
    if (!srv) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    if (typeof name === 'string') {
      const cleanName = normalizeUsername(name).slice(0, 32);
      if (cleanName.length < 2) {
        return { ok: false, code: 'INVALID_SERVER_NAME', error: 'O nome do servidor deve ter entre 2 e 32 caracteres.' };
      }
      srv.name = cleanName;
    }
    if (typeof description === 'string') {
      srv.description = normalizeUsername(description).slice(0, 140);
    }
    if (typeof icon === 'string') {
      srv.icon = normalizeUsername(icon).slice(0, 4);
    }
    if (typeof themeColor === 'string') {
      const trimmed = themeColor.trim();
      srv.themeColor = /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : '';
    }
    if (typeof welcomeMessage === 'string') {
      srv.welcomeMessage = normalizeUsername(welcomeMessage).slice(0, 200);
    }
    if (maxUsersPerChannel !== undefined) {
      const parsed = Math.round(Number(maxUsersPerChannel));
      if (!Number.isFinite(parsed) || parsed < 2 || parsed > 50) {
        return {
          ok: false,
          code: 'INVALID_MAX_USERS',
          error: 'O limite de pessoas por sala deve estar entre 2 e 50.'
        };
      }
      srv.maxUsersPerChannel = parsed;
    }
    await this.persistServer(srv);
    return { ok: true, server: srv };
  }

  async updateServerAfkConfig(serverId, { afkEnabled, afkTimeoutMinutes, afkChannelId } = {}) {
    const srv = this.servers.get(serverId);
    if (!srv) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    if (typeof afkEnabled === 'boolean') {
      srv.afkEnabled = afkEnabled;
    }
    if (afkTimeoutMinutes !== undefined) {
      const parsed = Math.round(Number(afkTimeoutMinutes));
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 240) {
        return { ok: false, code: 'INVALID_AFK_TIMEOUT', error: 'O tempo AFK deve estar entre 1 e 240 minutos.' };
      }
      srv.afkTimeoutMinutes = parsed;
    }
    if (afkChannelId !== undefined) {
      srv.afkChannelId = afkChannelId ? String(afkChannelId) : null;
    }
    await this.persistServer(srv);
    return { ok: true, server: srv };
  }

  async regenerateInviteCode(serverId) {
    const srv = this.servers.get(serverId);
    if (!srv) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    srv.inviteCode = this._makeInviteCode(srv.name);
    await this.persistServer(srv);
    return { ok: true, server: srv };
  }

  async deleteServer(serverId) {
    if (serverId === DEFAULT_SERVER_ID) {
      return { ok: false, code: 'CANNOT_DELETE_MAIN', error: 'Não é possível excluir o servidor principal.' };
    }
    if (!this.servers.has(serverId)) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    this.servers.delete(serverId);
    this.serverRoles.delete(serverId);
    this.memberships.delete(serverId);
    this.serverBans.delete(serverId);
    for (const [chId, ch] of this.channels.entries()) {
      if (ch.serverId === serverId) this.channels.delete(chId);
    }
    await this.persistDeleteServer(serverId);
    return { ok: true };
  }

  async addMemberToServer(serverId, username, role = 'user', permissions = null) {
    if (!this.servers.has(serverId)) return null;
    const key = String(username || '').toLowerCase();
    if (!key) return null;
    const validRole = VALID_ROLES.has(role) ? role : 'user';
    const mem = {
      serverId,
      usernameLower: key,
      role: validRole,
      permissions: validRole !== 'user' && validRole !== 'admin' && permissions ? sanitizeModPermissions(permissions) : null,
      joinedAt: Date.now()
    };
    this._setMemberLocal(serverId, key, mem);
    await this.persistMember(mem);
    return mem;
  }

  async promoteGlobalAdmin(username) {
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    acc.role = 'admin';
    acc.permissions = null;
    await this.persistAccount(key, acc);
    if (this.servers.has(DEFAULT_SERVER_ID)) {
      await this.addMemberToServer(DEFAULT_SERVER_ID, acc.username, 'admin', null);
    }
    return { ok: true, account: this.serializeAccount(acc) };
  }

  async joinServerByInvite(username, rawCode) {
    const srv = this.getServerByInvite(rawCode);
    if (!srv) {
      return { ok: false, code: 'INVALID_INVITE', error: 'Link ou código de convite não encontrado.' };
    }
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    const existing = this.memberships.get(srv.id)?.get(key);
    if (!existing) {
      const defaultRole = srv.id === DEFAULT_SERVER_ID ? acc.role : 'user';
      await this.addMemberToServer(srv.id, acc.username, defaultRole, null);
    }
    return { ok: true, server: srv, alreadyMember: Boolean(existing) };
  }

  async leaveServer(username, serverId) {
    if (serverId === DEFAULT_SERVER_ID) {
      return { ok: false, code: 'CANNOT_LEAVE_MAIN', error: 'Você não pode sair do servidor principal.' };
    }
    const srv = this.servers.get(serverId);
    if (!srv) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    const key = String(username || '').toLowerCase();
    if (srv.ownerUsername.toLowerCase() === key) {
      return {
        ok: false,
        code: 'OWNER_CANNOT_LEAVE',
        error: 'Você é o dono deste servidor. Use "Excluir servidor" se quiser removê-lo.'
      };
    }
    this.memberships.get(serverId)?.delete(key);
    await this.persistDeleteMember(serverId, key);
    return { ok: true };
  }

  getServerMember(serverId, username) {
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) return null;
    const mem = this.memberships.get(serverId)?.get(key);
    if (!mem) return null;
    const details = this.resolveMemberRoleDetails(serverId, mem);
    return {
      username: acc.username,
      nickname: acc.nickname || acc.username,
      role: details.role,
      roleName: details.roleName,
      roleColor: details.roleColor,
      permissions: details.permissions,
      joinedAt: mem.joinedAt,
      createdAt: acc.createdAt
    };
  }

  getUserServers(username) {
    const key = String(username || '').toLowerCase();
    const result = [];
    for (const srv of this.listAllServers()) {
      const memMap = this.memberships.get(srv.id);
      const mem = memMap?.get(key);
      if (!mem) continue;
      const details = this.resolveMemberRoleDetails(srv.id, mem);
      result.push({
        id: srv.id,
        name: srv.name,
        icon: srv.icon || '',
        description: srv.description || '',
        themeColor: srv.themeColor || '',
        welcomeMessage: srv.welcomeMessage || '',
        maxUsersPerChannel: Math.max(2, Math.min(50, Number(srv.maxUsersPerChannel) || 16)),
        ownerUsername: srv.ownerUsername,
        inviteCode: srv.inviteCode,
        afkEnabled: Boolean(srv.afkEnabled),
        afkTimeoutMinutes: Math.max(1, Math.min(240, Number(srv.afkTimeoutMinutes) || 10)),
        afkChannelId: srv.afkChannelId || null,
        isMain: srv.id === DEFAULT_SERVER_ID,
        isOwner: srv.ownerUsername.toLowerCase() === key,
        role: details.role,
        roleName: details.roleName,
        roleColor: details.roleColor,
        permissions: details.permissions,
        memberCount: memMap ? memMap.size : 0,
        createdAt: srv.createdAt
      });
    }
    return result;
  }

  listServerMembers(serverId) {
    const memMap = this.memberships.get(serverId);
    if (!memMap) return [];
    const rankOf = (role) => (role === 'admin' ? 0 : role === 'user' ? 2 : 1);
    const list = [];
    for (const [key, mem] of memMap.entries()) {
      const acc = this.accounts.get(key);
      if (!acc) continue;
      const details = this.resolveMemberRoleDetails(serverId, mem);
      list.push({
        username: acc.username,
        nickname: acc.nickname || acc.username,
        tag: acc.discriminator || '',
        role: details.role,
        roleName: details.roleName,
        roleColor: details.roleColor,
        permissions: details.permissions,
        createdAt: acc.createdAt,
        joinedAt: mem.joinedAt
      });
    }
    return list.sort((a, b) => {
      if (rankOf(a.role) !== rankOf(b.role)) return rankOf(a.role) - rankOf(b.role);
      return a.username.localeCompare(b.username, 'pt-BR');
    });
  }

  async setMemberRole(serverId, username, nextRole) {
    if (!this.isValidServerRole(serverId, nextRole)) {
      return { ok: false, code: 'INVALID_ROLE', error: 'Cargo inválido.' };
    }
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    const srv = this.servers.get(serverId);
    if (!srv) {
      return { ok: false, code: 'SERVER_NOT_FOUND', error: 'Servidor não encontrado.' };
    }
    if (srv.ownerUsername.toLowerCase() === key && nextRole !== 'admin') {
      return { ok: false, code: 'CANNOT_DEMOTE_OWNER', error: 'Não é possível remover o Admin do dono do servidor.' };
    }

    let mem = this.memberships.get(serverId)?.get(key);
    if (!mem) {
      mem = {
        serverId,
        usernameLower: key,
        role: nextRole,
        permissions: null,
        joinedAt: Date.now()
      };
      this._setMemberLocal(serverId, key, mem);
    } else {
      mem.role = nextRole;
      mem.permissions = null;
    }
    await this.persistMember(mem);

    if (serverId === DEFAULT_SERVER_ID && VALID_ROLES.has(nextRole)) {
      acc.role = nextRole;
      acc.permissions = null;
      await this.persistAccount(key, acc);
    }

    const details = this.resolveMemberRoleDetails(serverId, mem);
    return {
      ok: true,
      account: {
        username: acc.username,
        role: details.role,
        roleName: details.roleName,
        roleColor: details.roleColor,
        permissions: details.permissions,
        createdAt: acc.createdAt
      }
    };
  }

  async setMemberPermissions(serverId, username, rawPermissions) {
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    const mem = this.memberships.get(serverId)?.get(key);
    if (!acc || !mem) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Membro não encontrado neste servidor.' };
    }
    if (mem.role === 'admin' || mem.role === 'user') {
      return { ok: false, code: 'NOT_A_MOD', error: 'Permissões personalizadas aplicam-se apenas a Moderadores ou cargos personalizados.' };
    }
    mem.permissions = sanitizeModPermissions(rawPermissions);
    await this.persistMember(mem);

    if (serverId === DEFAULT_SERVER_ID) {
      acc.permissions = mem.permissions;
      await this.persistAccount(key, acc);
    }

    const details = this.resolveMemberRoleDetails(serverId, mem);
    return {
      ok: true,
      account: {
        username: acc.username,
        role: details.role,
        roleName: details.roleName,
        roleColor: details.roleColor,
        permissions: details.permissions,
        createdAt: acc.createdAt
      }
    };
  }

  async setRole(username, nextRole) {
    return this.setMemberRole(DEFAULT_SERVER_ID, username, nextRole);
  }

  async setPermissions(username, rawPermissions) {
    return this.setMemberPermissions(DEFAULT_SERVER_ID, username, rawPermissions);
  }

  async saveChannel(channel) {
    if (!channel?.id) return;
    const record = {
      id: String(channel.id),
      serverId: channel.serverId ? String(channel.serverId) : DEFAULT_SERVER_ID,
      name: String(channel.name),
      description: String(channel.description || ''),
      isCategory: Boolean(channel.isCategory),
      parentId: channel.parentId ? String(channel.parentId) : null,
      passwordHash: channel.passwordHash ? String(channel.passwordHash) : null,
      mutedRoom: Boolean(channel.mutedRoom || channel.isAfk),
      isAfk: Boolean(channel.isAfk),
      order: Number(channel.order) || 0,
      createdAt: Number(channel.createdAt) || Date.now()
    };
    this.channels.set(record.id, record);
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO openspeak_channels (id, server_id, name, description, is_category, parent_id, password_hash, muted_room, is_afk, sort_order, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id)
         DO UPDATE SET server_id = EXCLUDED.server_id, name = EXCLUDED.name, description = EXCLUDED.description,
                       is_category = EXCLUDED.is_category, parent_id = EXCLUDED.parent_id,
                       password_hash = EXCLUDED.password_hash, muted_room = EXCLUDED.muted_room,
                       is_afk = EXCLUDED.is_afk, sort_order = EXCLUDED.sort_order`,
        [
          record.id,
          record.serverId,
          record.name,
          record.description,
          record.isCategory,
          record.parentId,
          record.passwordHash,
          record.mutedRoom,
          record.isAfk,
          record.order,
          record.createdAt
        ]
      );
    } else {
      this.saveJson();
    }
  }

  async deletePersistedChannel(channelId) {
    this.channels.delete(channelId);
    if (this.pool) {
      await this.pool.query('DELETE FROM openspeak_channels WHERE id = $1', [channelId]);
    } else {
      this.saveJson();
    }
  }

  listChannels(serverId = null) {
    return Array.from(this.channels.values())
      .filter((c) => !serverId || (c.serverId || DEFAULT_SERVER_ID) === serverId)
      .sort((a, b) => {
        if (a.order !== b.order) return a.order - b.order;
        return a.createdAt - b.createdAt;
      });
  }

  async updateNickname(username, rawNickname) {
    const check = validateNickname(rawNickname);
    if (!check.ok) return check;
    const key = String(username || '').toLowerCase();
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    acc.nickname = check.cleanNick;
    // Mantém o mesmo #0000 sempre que possível; só troca se outra pessoa já usa esse nick com esse código
    acc.discriminator = this._pickDiscriminator(check.cleanNick, key, acc.discriminator);
    await this.persistAccount(key, acc);
    return { ok: true, account: this.serializeAccount(acc) };
  }

  async resetPassword(username, newPassword) {
    const key = String(username || '').toLowerCase();
    if (this.strongPasswords) {
      const strength = checkPasswordStrength(newPassword, this.accounts.get(key)?.username || username);
      if (!strength.ok) return strength;
    } else if (typeof newPassword !== 'string' || newPassword.length < 4 || newPassword.length > 64) {
      return { ok: false, code: 'INVALID_PASSWORD', error: 'A nova senha deve ter pelo menos 4 caracteres.' };
    }
    const acc = this.accounts.get(key);
    if (!acc) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    acc.passwordHash = hashPassword(newPassword);
    await this.persistAccount(key, acc);
    return { ok: true, account: this.serializeAccount(acc) };
  }

  async deleteAccount(username) {
    const key = String(username || '').toLowerCase();
    if (!this.accounts.has(key)) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: 'Conta não encontrada.' };
    }
    this.accounts.delete(key);
    await this.persistDeleteAccount(key);
    return { ok: true };
  }

  listAccounts() {
    const order = { admin: 0, mod: 1, user: 2 };
    return Array.from(this.accounts.values())
      .map((a) => this.serializeAccount(a))
      .sort((a, b) => {
        if (order[a.role] !== order[b.role]) return order[a.role] - order[b.role];
        return a.username.localeCompare(b.username, 'pt-BR');
      });
  }

  async addServerBan(serverId, ip, { nickname = 'Desconhecido', reason = 'Banido por um administrador.', by = 'Admin' } = {}) {
    if (!ip || ip === 'unknown') return null;
    const sid = serverId || DEFAULT_SERVER_ID;
    const entry = {
      serverId: sid,
      ip: String(ip).trim(),
      nickname: normalizeUsername(nickname).slice(0, 24) || 'Desconhecido',
      reason: normalizeUsername(reason).slice(0, 120) || 'Banido por um administrador.',
      by: normalizeUsername(by).slice(0, 24) || 'Admin',
      bannedAt: Date.now()
    };
    this._setBanLocal(sid, entry);
    await this.persistBan(entry);
    return entry;
  }

  async removeServerBan(serverId, ip) {
    const sid = serverId || DEFAULT_SERVER_ID;
    const existed = Boolean(this.serverBans.get(sid)?.delete(ip));
    if (existed) {
      await this.persistDeleteBan(sid, ip);
    }
    return existed;
  }

  getServerBan(serverId, ip) {
    return this.serverBans.get(serverId || DEFAULT_SERVER_ID)?.get(ip) || null;
  }

  listServerBans(serverId) {
    const map = this.serverBans.get(serverId || DEFAULT_SERVER_ID);
    if (!map) return [];
    return Array.from(map.values()).sort((a, b) => b.bannedAt - a.bannedAt);
  }

  async addBan(ip, opts) {
    return this.addServerBan(DEFAULT_SERVER_ID, ip, opts);
  }

  async removeBan(ip) {
    return this.removeServerBan(DEFAULT_SERVER_ID, ip);
  }

  getBan(ip) {
    return this.getServerBan(DEFAULT_SERVER_ID, ip);
  }

  listBans() {
    return this.listServerBans(DEFAULT_SERVER_ID);
  }

  serializeAccount(account) {
    const key = String(account.username || '').toLowerCase();
    const nick = account.nickname || account.username;
    const mainMem = this.memberships.get(DEFAULT_SERVER_ID)?.get(key);
    if (mainMem) {
      const details = this.resolveMemberRoleDetails(DEFAULT_SERVER_ID, mainMem);
      return {
        username: account.username,
        nickname: nick,
        tag: account.discriminator || '',
        role: details.role,
        roleName: details.roleName,
        roleColor: details.roleColor,
        permissions: details.permissions,
        createdAt: account.createdAt
      };
    }
    return {
      username: account.username,
      nickname: nick,
      tag: account.discriminator || '',
      role: account.role,
      roleName: account.role === 'admin' ? 'Admin' : account.role === 'mod' ? 'Moderador' : 'Usuário',
      roleColor: account.role === 'admin' ? '#f59e0b' : account.role === 'mod' ? '#38bdf8' : '',
      permissions: resolvePermissions(account.role, account.permissions),
      createdAt: account.createdAt
    };
  }
}
