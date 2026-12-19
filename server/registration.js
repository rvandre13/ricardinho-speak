import crypto from 'node:crypto';

// Cadastros pendentes aguardando o código de confirmação enviado por e-mail.
// Ficam apenas em memória (expiram em 10 minutos), então nada é gravado no banco
// até o e-mail ser confirmado.

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;
const MAX_SENDS_PER_EMAIL = 5;

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function maskEmail(email) {
  const [user, domain] = String(email || '').split('@');
  if (!user || !domain) return email || '';
  const visible = user.length <= 2 ? user[0] : `${user.slice(0, 2)}`;
  return `${visible}${'*'.repeat(Math.max(2, user.length - visible.length))}@${domain}`;
}

export class PendingRegistrations {
  constructor({ ttlMs = CODE_TTL_MS, resendCooldownMs = RESEND_COOLDOWN_MS } = {}) {
    this.ttlMs = ttlMs;
    this.resendCooldownMs = resendCooldownMs;
    this.byEmail = new Map(); // email -> { prep, codeHash, expiresAt, attempts, sends, lastSentAt }
    this.ipHits = new Map(); // ip -> [timestamps]
    this.timer = setInterval(() => this.prune(), 60 * 1000);
    this.timer.unref?.();
  }

  prune() {
    const now = Date.now();
    for (const [email, entry] of this.byEmail.entries()) {
      if (now > entry.expiresAt) this.byEmail.delete(email);
    }
    for (const [ip, hits] of this.ipHits.entries()) {
      const recent = hits.filter((t) => now - t < 15 * 60 * 1000);
      if (recent.length) this.ipHits.set(ip, recent);
      else this.ipHits.delete(ip);
    }
  }

  // Limite simples por IP: no máximo `max` tentativas a cada 15 minutos
  hitIp(ip, max = 8) {
    const now = Date.now();
    const hits = (this.ipHits.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
    if (hits.length >= max) {
      this.ipHits.set(ip, hits);
      return false;
    }
    hits.push(now);
    this.ipHits.set(ip, hits);
    return true;
  }

  isUsernameReserved(usernameKey, exceptEmail = null) {
    const now = Date.now();
    for (const [email, entry] of this.byEmail.entries()) {
      if (email !== exceptEmail && now <= entry.expiresAt && entry.prep.key === usernameKey) return true;
    }
    return false;
  }

  // Cria (ou recria) um cadastro pendente e devolve o código em texto puro para enviar por e-mail
  create(prep) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const prev = this.byEmail.get(prep.email);
    const now = Date.now();
    this.byEmail.set(prep.email, {
      prep,
      codeHash: hashCode(code),
      expiresAt: now + this.ttlMs,
      attempts: 0,
      sends: (prev && now <= prev.expiresAt ? prev.sends : 0) + 1,
      lastSentAt: now
    });
    return code;
  }

  canSend(email) {
    const entry = this.byEmail.get(email);
    if (!entry || Date.now() > entry.expiresAt) return { ok: true };
    const wait = entry.lastSentAt + this.resendCooldownMs - Date.now();
    if (wait > 0) {
      return {
        ok: false,
        code: 'RESEND_COOLDOWN',
        error: `Aguarde ${Math.ceil(wait / 1000)}s para pedir um novo código.`,
        retryAfter: Math.ceil(wait / 1000)
      };
    }
    if (entry.sends >= MAX_SENDS_PER_EMAIL) {
      return { ok: false, code: 'TOO_MANY_CODES', error: 'Muitos códigos enviados. Tente novamente em alguns minutos.' };
    }
    return { ok: true };
  }

  resend(email) {
    const entry = this.byEmail.get(email);
    if (!entry || Date.now() > entry.expiresAt) return null;
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    entry.codeHash = hashCode(code);
    entry.attempts = 0;
    entry.sends += 1;
    entry.lastSentAt = Date.now();
    entry.expiresAt = Date.now() + this.ttlMs;
    return { code, prep: entry.prep };
  }

  verify(email, rawCode) {
    const entry = this.byEmail.get(email);
    if (!entry || Date.now() > entry.expiresAt) {
      this.byEmail.delete(email);
      return { ok: false, code: 'CODE_EXPIRED', error: 'O código expirou. Faça o cadastro novamente para receber outro.' };
    }
    const code = String(rawCode || '').replace(/\D/g, '');
    if (code.length !== 6 || !safeEqualHex(hashCode(code), entry.codeHash)) {
      entry.attempts += 1;
      if (entry.attempts >= MAX_VERIFY_ATTEMPTS) {
        this.byEmail.delete(email);
        return { ok: false, code: 'TOO_MANY_ATTEMPTS', error: 'Muitas tentativas erradas. Faça o cadastro novamente.' };
      }
      return {
        ok: false,
        code: 'INVALID_CODE',
        error: `Código incorreto. Você tem mais ${MAX_VERIFY_ATTEMPTS - entry.attempts} tentativa(s).`
      };
    }
    this.byEmail.delete(email);
    return { ok: true, prep: entry.prep };
  }

  close() {
    clearInterval(this.timer);
  }
}
