import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MEDIA_TTL_MS = 24 * 60 * 60 * 1000; // 1 dia (24 horas)
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_TOTAL_MEDIA_BYTES = 200 * 1024 * 1024; // 200 MB teto total no disco

const ALLOWED_TYPES = new Map([
  ['image/png', { kind: 'image', ext: '.png', maxBytes: MAX_IMAGE_BYTES }],
  ['image/jpeg', { kind: 'image', ext: '.jpg', maxBytes: MAX_IMAGE_BYTES }],
  ['image/webp', { kind: 'image', ext: '.webp', maxBytes: MAX_IMAGE_BYTES }],
  ['image/gif', { kind: 'image', ext: '.gif', maxBytes: MAX_IMAGE_BYTES }],
  ['video/mp4', { kind: 'video', ext: '.mp4', maxBytes: MAX_VIDEO_BYTES }],
  ['video/webm', { kind: 'video', ext: '.webm', maxBytes: MAX_VIDEO_BYTES }]
]);

function sanitizeFilename(raw, fallbackExt) {
  const base = typeof raw === 'string' ? path.basename(raw) : '';
  const cleaned = base
    .replace(/[\u0000-\u001F\u007F<>:"/\\|?*]+/g, '_')
    .trim()
    .slice(0, 80);
  return cleaned || `arquivo${fallbackExt}`;
}

export class MediaStore {
  constructor({ dirPath, ttlMs = MEDIA_TTL_MS, onExpire = null } = {}) {
    this.dirPath = dirPath;
    this.ttlMs = Number(ttlMs) || MEDIA_TTL_MS;
    this.onExpire = typeof onExpire === 'function' ? onExpire : () => {};
    this.items = new Map(); // id -> { id, filePath, kind, mime, filename, size, createdAt, expiresAt }
    this.totalBytes = 0;
    this.cleanupTimer = null;

    if (this.dirPath) {
      fs.mkdirSync(this.dirPath, { recursive: true });
      this.cleanupOrphansOnStartup();
    }

    this.cleanupTimer = setInterval(() => {
      this.cleanupExpired();
    }, 15 * 60 * 1000);
    this.cleanupTimer.unref();
  }

  cleanupOrphansOnStartup() {
    if (!this.dirPath || !fs.existsSync(this.dirPath)) return;
    const now = Date.now();
    try {
      for (const name of fs.readdirSync(this.dirPath)) {
        const full = path.join(this.dirPath, name);
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile()) continue;
          // Mensagens de chat ficam em memória; arquivos antigos no disco não têm índice ativo após restart
          if (now - stat.mtimeMs > this.ttlMs) {
            fs.unlinkSync(full);
          } else {
            const orphanId = `orphan-${crypto.randomBytes(6).toString('hex')}`;
            this.items.set(orphanId, {
              id: orphanId,
              filePath: full,
              kind: 'image',
              mime: 'application/octet-stream',
              filename: name,
              size: stat.size,
              createdAt: stat.mtimeMs,
              expiresAt: stat.mtimeMs + this.ttlMs
            });
            this.totalBytes += stat.size;
          }
        } catch {}
      }
      this.enforceStorageCap();
    } catch {}
  }

  getTypeInfo(rawMime) {
    if (typeof rawMime !== 'string') return null;
    const normalized = rawMime.split(';')[0].trim().toLowerCase();
    const info = ALLOWED_TYPES.get(normalized);
    if (!info) return null;
    return { mime: normalized, ...info };
  }

  saveFromStream(req, { contentType, filename }) {
    const typeInfo = this.getTypeInfo(contentType);
    if (!typeInfo) {
      return Promise.resolve({
        ok: false,
        status: 415,
        code: 'UNSUPPORTED_MEDIA',
        error: 'Formato não suportado. Envie PNG, JPG, WEBP, GIF, MP4 ou WEBM.'
      });
    }

    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > typeInfo.maxBytes) {
      const limitMb = Math.round(typeInfo.maxBytes / (1024 * 1024));
      return Promise.resolve({
        ok: false,
        status: 413,
        code: 'FILE_TOO_LARGE',
        error: `Arquivo muito grande. Limite: ${limitMb} MB.`
      });
    }

    fs.mkdirSync(this.dirPath, { recursive: true });
    const id = crypto.randomBytes(10).toString('hex');
    const filePath = path.join(this.dirPath, `${id}${typeInfo.ext}`);
    const cleanFilename = sanitizeFilename(filename, typeInfo.ext);

    return new Promise((resolve) => {
      const writeStream = fs.createWriteStream(filePath);
      let written = 0;
      let settled = false;

      const fail = (status, code, error) => {
        if (settled) return;
        settled = true;
        try {
          writeStream.destroy();
        } catch {}
        fs.unlink(filePath, () => {});
        resolve({ ok: false, status, code, error });
      };

      req.on('data', (chunk) => {
        if (settled) return;
        written += chunk.length;
        if (written > typeInfo.maxBytes) {
          const limitMb = Math.round(typeInfo.maxBytes / (1024 * 1024));
          req.resume();
          fail(413, 'FILE_TOO_LARGE', `Arquivo muito grande. Limite: ${limitMb} MB.`);
          return;
        }
        if (!writeStream.write(chunk)) {
          req.pause();
          writeStream.once('drain', () => {
            if (!settled) req.resume();
          });
        }
      });

      req.on('aborted', () => fail(400, 'UPLOAD_ABORTED', 'Upload cancelado.'));
      req.on('error', () => fail(500, 'UPLOAD_ERROR', 'Erro ao receber arquivo.'));
      writeStream.on('error', () => fail(500, 'STORAGE_ERROR', 'Erro ao gravar arquivo temporário.'));

      req.on('end', () => {
        if (settled) return;
        if (written === 0) {
          fail(400, 'EMPTY_FILE', 'Arquivo vazio.');
          return;
        }
        writeStream.end(() => {
          if (settled) return;
          settled = true;
          const now = Date.now();
          const entry = {
            id,
            filePath,
            kind: typeInfo.kind,
            mime: typeInfo.mime,
            filename: cleanFilename,
            size: written,
            createdAt: now,
            expiresAt: now + this.ttlMs
          };
          this.items.set(id, entry);
          this.totalBytes += written;
          this.enforceStorageCap();

          resolve({
            ok: true,
            media: this.serialize(entry)
          });
        });
      });
    });
  }

  enforceStorageCap() {
    if (this.totalBytes <= MAX_TOTAL_MEDIA_BYTES) return;
    const sorted = Array.from(this.items.values()).sort((a, b) => a.createdAt - b.createdAt);
    for (const entry of sorted) {
      if (this.totalBytes <= MAX_TOTAL_MEDIA_BYTES) break;
      this.removeItem(entry.id);
    }
  }

  removeItem(id) {
    const entry = this.items.get(id);
    if (!entry) return false;
    this.items.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - entry.size);
    fs.unlink(entry.filePath, () => {});
    this.onExpire(id);
    return true;
  }

  get(id) {
    if (typeof id !== 'string' || !id) return null;
    const entry = this.items.get(id);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.removeItem(id);
      return null;
    }
    if (!fs.existsSync(entry.filePath)) {
      this.removeItem(id);
      return null;
    }
    return entry;
  }

  serialize(entry) {
    return {
      id: entry.id,
      url: `/api/media/${entry.id}`,
      kind: entry.kind,
      mime: entry.mime,
      filename: entry.filename,
      size: entry.size,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt
    };
  }

  cleanupExpired() {
    const now = Date.now();
    for (const [id, entry] of this.items.entries()) {
      if (now >= entry.expiresAt) {
        this.removeItem(id);
      }
    }
  }

  close() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}
