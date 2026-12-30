import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  UserStore,
  checkPasswordStrength,
  validateEmail,
  normalizeEmail,
  sanitizeModPermissions,
  resolvePermissions,
  canMoveOrModerate,
  DEFAULT_SERVER_ID
} from '../../server/userStore.js';

test('Unit: validação de força de senha e e-mail', () => {
  assert.equal(checkPasswordStrength('1234', 'ricardo').ok, false);
  assert.equal(checkPasswordStrength('ricardoA1!', 'ricardo').ok, false); // contém username
  assert.equal(checkPasswordStrength('abcdefgh', 'user1').ok, false); // sem maiúscula/número/símbolo
  assert.equal(checkPasswordStrength('Abcdefg1', 'user1').ok, false); // sem símbolo
  assert.equal(checkPasswordStrength('Forte@2026', 'ricardo').ok, true);

  assert.equal(normalizeEmail('  Ricardo@Exemplo.COM '), 'ricardo@exemplo.com');
  assert.equal(validateEmail('ricardo@exemplo.com').ok, true);
  assert.equal(validateEmail('invalido').ok, false);
  assert.equal(validateEmail('a@b').ok, false);
});

test('Unit: hierarquia de permissões e sanitizeModPermissions', () => {
  assert.equal(canMoveOrModerate('admin', 'admin'), true);
  assert.equal(canMoveOrModerate('admin', 'mod'), true);
  assert.equal(canMoveOrModerate('mod', 'user'), true);
  assert.equal(canMoveOrModerate('mod', 'mod'), false);
  assert.equal(canMoveOrModerate('mod', 'admin'), false);
  assert.equal(canMoveOrModerate('user', 'user'), false);

  const sanitized = sanitizeModPermissions({ manageChannels: true, moveUsers: false, banUsers: 1, extraField: true });
  assert.equal(sanitized.manageChannels, true);
  assert.equal(sanitized.moveUsers, false);
  assert.equal(sanitized.banUsers, false, 'Valores não-booleanos devem cair no padrão seguro');
  assert.equal('extraField' in sanitized, false);

  const adminPerms = resolvePermissions('admin');
  assert.equal(adminPerms.manageChannels, true);
  assert.equal(adminPerms.banUsers, true);
  const userPerms = resolvePermissions('user');
  assert.equal(userPerms.moveUsers, false);
});

test('Unit: UserStore tokens HMAC — assinatura, adulteração, expiração e invalidação por troca de senha', async () => {
  const store = new UserStore({
    filePath: null,
    sessionSecret: 'segredo-unit-test-123',
    sessionTtlMs: 250,
    strongPasswords: false
  });
  await store.init();

  const reg = await store.register({
    username: 'TokenTester',
    password: 'oldPassword1!',
    requireEmail: false
  });
  assert.equal(reg.ok, true);
  assert.ok(reg.token);
  assert.ok(store.verifySessionToken(reg.token), 'Token recém-emitido deve ser válido');

  // Token adulterado é rejeitado
  const [payload, sig] = reg.token.split('.');
  const tampered = `${payload}.${sig.slice(0, -2)}XX`;
  assert.equal(store.verifySessionToken(tampered), null);
  assert.equal(store.verifySessionToken('malformed'), null);

  // Troca de senha invalida imediatamente o token antigo
  const resetRes = await store.resetPassword('TokenTester', 'newPassword2!');
  assert.equal(resetRes.ok, true);
  assert.equal(store.verifySessionToken(reg.token), null, 'Token antigo deve ser invalidado após troca de senha');

  // Novo token com a nova senha funciona e expira após sessionTtlMs
  const loginRes = store.login({ username: 'TokenTester', password: 'newPassword2!' });
  assert.equal(loginRes.ok, true);
  assert.ok(store.verifySessionToken(loginRes.token));

  await new Promise((r) => setTimeout(r, 320));
  assert.equal(store.verifySessionToken(loginRes.token), null, 'Token deve expirar após TTL');
});

test('Unit: UserStore persistência JSON de cargos, permissões herdadas e promoteGlobalAdmin', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ricardinho-unit-store-'));
  const filePath = path.join(tmpDir, 'users.json');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store1 = new UserStore({ filePath, adminToken: 'adm-tok', strongPasswords: false });
  await store1.init();

  const u1 = await store1.register({ username: 'ModInherit', password: '1234', requireEmail: false });
  assert.equal(u1.ok, true);
  await store1.addMemberToServer(DEFAULT_SERVER_ID, 'ModInherit', 'mod', null);

  // Verifica que permissions individual permanece null (herdando do cargo 'mod', sem override falso)
  const memRaw = store1.memberships.get(DEFAULT_SERVER_ID).get('modinherit');
  assert.equal(memRaw.permissions, null);

  // Promover admin global fora de 'main' persiste account.role = 'admin'
  const u2 = await store1.register({ username: 'FuturoAdmin', password: '1234', requireEmail: false });
  assert.equal(u2.ok, true);
  const prom = await store1.promoteGlobalAdmin('FuturoAdmin');
  assert.equal(prom.ok, true);
  assert.equal(prom.account.role, 'admin');

  // Reinicia store a partir do arquivo JSON e confirma integridade
  const store2 = new UserStore({ filePath, adminToken: 'adm-tok', strongPasswords: false });
  await store2.init();
  assert.equal(store2.getAccount('FuturoAdmin')?.role, 'admin');
  assert.equal(store2.memberships.get(DEFAULT_SERVER_ID)?.get('modinherit')?.permissions, null);
});
