import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestServer, registerUser, createWsClient } from '../helpers/harness.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

test('Regression: app.js não salva senhas em texto puro no localStorage e persiste CLIENT_INSTANCE_ID', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf-8');
  assert.equal(
    /prefs\.credentialsByServer\[[^\]]+\]\s*=\s*\{[^}]*password/.test(appJs),
    false,
    'Não pode voltar a gravar senhas em texto puro no localStorage'
  );
  assert.ok(appJs.includes('openspeak_desktop_instance_id'), 'Desktop deve persistir clientInstanceId em localStorage');
  assert.ok(appJs.includes('openspeak_tab_instance_id'), 'Web deve persistir clientInstanceId em sessionStorage');
  assert.ok(appJs.includes("if (state.ws !== ws) return;"), 'ws.onclose deve usar guarda estrita state.ws !== ws');
  assert.ok(appJs.includes("case 'session-probe':"), 'Cliente deve responder ao session-probe do servidor');
  assert.ok(appJs.includes('/api/auth/disconnect'), 'Cliente deve notificar /api/auth/disconnect ao fechar');
});

test('Regression: endereço do servidor oculto no modal de login/cadastro e olhinho presente no criar conta do admin', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf-8');
  assert.ok(html.includes('id="server-url-group" class="field hidden"'), 'Campo de endereço do servidor deve permanecer oculto');
  assert.ok(html.includes('data-toggle-password="admin-new-password"'), 'Olhinho de senha deve existir no painel admin');
});

test('Regression: servidor fecha limpamente sem vazar recursos ou rejeições após conexões ativas', async () => {
  const app = createTestServer();
  const { port, url } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const reg = await registerUser(url, { username: 'CleanCloseUser', password: '1234' });
  const c = await createWsClient(wsUrl);
  c.send({ type: 'hello', token: reg.token, clientType: 'web', clientInstanceId: 'clean-1', inviteCode: 'principal' });
  await c.waitFor((m) => m.type === 'welcome');

  await c.close();
  await app.close();
  assert.equal(app.roomManager.users.size, 0);
});
