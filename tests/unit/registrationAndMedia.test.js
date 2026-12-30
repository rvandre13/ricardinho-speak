import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { PendingRegistrations, maskEmail } from '../../server/registration.js';
import { MediaStore } from '../../server/mediaStore.js';

test('Unit: PendingRegistrations — máscara de e-mail, cooldown, tentativas e expiração', () => {
  assert.equal(maskEmail('ricardo@exemplo.com'), 'ri*****@exemplo.com');

  const pending = new PendingRegistrations({
    ttlMs: 1000,
    resendCooldownMs: 5000
  });

  const code = pending.create({
    key: 'teste',
    username: 'Teste',
    nickname: 'TesteNick',
    email: 'teste@exemplo.com',
    passwordHash: 'hash',
    role: 'user'
  });
  assert.match(code, /^\d{6}$/);
  assert.equal(pending.isUsernameReserved('teste'), true);

  // Reenvio imediato bloqueado por cooldown
  const resendBlocked = pending.canSend('teste@exemplo.com');
  assert.equal(resendBlocked.ok, false);
  assert.equal(resendBlocked.code, 'RESEND_COOLDOWN');
  assert.ok(resendBlocked.retryAfter >= 1);

  // 5 erros esgotam tentativas (MAX_VERIFY_ATTEMPTS = 5)
  const wrongCode = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) {
    const err = pending.verify('teste@exemplo.com', wrongCode);
    assert.equal(err.ok, false);
    assert.equal(err.code, 'INVALID_CODE');
  }
  const exhausted = pending.verify('teste@exemplo.com', wrongCode);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, 'TOO_MANY_ATTEMPTS');

  // Novo código válido confirma com sucesso
  const code2 = pending.create({
    key: 'teste2',
    username: 'Teste2',
    nickname: 'Teste2',
    email: 'teste2@exemplo.com',
    passwordHash: 'hash',
    role: 'user'
  });
  const ok = pending.verify('teste2@exemplo.com', code2);
  assert.equal(ok.ok, true);
  assert.equal(ok.prep.username, 'Teste2');

  pending.close();
});

test('Unit: MediaStore — tipos suportados e rastreamento/limpeza de órfãos no startup', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ricardinho-unit-media-'));
  const oldFile = path.join(tmpDir, 'expired-orphan.png');
  const recentFile = path.join(tmpDir, 'recent-orphan.png');
  fs.writeFileSync(oldFile, Buffer.from('old'));
  fs.writeFileSync(recentFile, Buffer.from('recent'));
  const pastTime = new Date(Date.now() - 10_000);
  fs.utimesSync(oldFile, pastTime, pastTime);

  const store = new MediaStore({ dirPath: tmpDir, ttlMs: 1000 });
  try {
    assert.equal(store.getTypeInfo('image/png')?.kind, 'image');
    assert.equal(store.getTypeInfo('video/mp4; codecs="avc1"')?.kind, 'video');
    assert.equal(store.getTypeInfo('application/x-msdownload'), null);

    // Arquivo vencido já foi removido no startup
    assert.equal(fs.existsSync(oldFile), false);
    // Arquivo recente foi indexado para limpeza automática após TTL (sem ficar órfão eterno)
    assert.equal(store.items.size, 1);
    assert.ok(store.totalBytes > 0);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
