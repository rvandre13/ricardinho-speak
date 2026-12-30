#!/usr/bin/env node
/**
 * Script permanente de auditoria pré-release do Ricardinho Speak (`npm run audit:release`).
 * Executa:
 *  1. Checagem estática de sintaxe (`node --check`) em todo o backend e frontend JS.
 *  2. Validação do manifesto MSIX, assets obrigatórios e sincronização de versão entre todos os arquivos.
 *  3. Suítes permanentes: Unit -> Integration -> E2E -> Regression -> Legacy Full Server Suite.
 *  4. Verificação de encerramento limpo / vazamento de handles abertos.
 *  5. Relatório consolidado com veredito final e código de saída (0 = aprovado, 1 = reprovado).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const results = [];

function runStep(name, fn) {
  const start = Date.now();
  try {
    const detail = fn();
    results.push({ name, ok: true, ms: Date.now() - start, detail: detail || 'OK' });
    console.log(`✅ [PASS] ${name} (${Date.now() - start}ms)${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - start, detail: err?.message || String(err) });
    console.error(`❌ [FAIL] ${name} (${Date.now() - start}ms)\n   ${err?.message || err}`);
  }
}

function collectJsFiles(relDir) {
  const full = path.join(ROOT, relDir);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full)
    .filter((f) => f.endsWith('.js') || f.endsWith('.mjs'))
    .map((f) => path.join(full, f));
}

function runNodeTestSuite(globLabel, files) {
  const res = spawnSync(process.execPath, ['--test', ...files], {
    cwd: ROOT,
    encoding: 'utf-8',
    stdio: 'pipe'
  });
  if (res.status !== 0) {
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    throw new Error(`Falha na suíte ${globLabel} (exit ${res.status}):\n${combined.slice(-1500)}`);
  }
  const passMatch = (res.stdout || '').match(/ℹ pass (\d+)/);
  const count = passMatch ? `${passMatch[1]} testes aprovados` : 'aprovado';
  return count;
}

console.log('==============================================================');
console.log('  RICARDINHO SPEAK — AUDITORIA AUTOMATIZADA DE RELEASE');
console.log('==============================================================\n');

// 1. Análise estática de sintaxe JS
runStep('1. Análise estática (node --check em server/, public/js/, scripts/)', () => {
  const files = [...collectJsFiles('server'), ...collectJsFiles('public/js'), ...collectJsFiles('scripts')];
  for (const file of files) {
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf-8' });
    if (check.status !== 0) {
      throw new Error(`Erro de sintaxe em ${path.relative(ROOT, file)}: ${check.stderr}`);
    }
  }
  return `${files.length} arquivos JS verificados`;
});

// 2. Integridade de versão & Manifesto MSIX
runStep('2. Integridade de versão & Manifesto MSIX (Partner Center)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  const tauriConf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf-8'));
  const cargoToml = fs.readFileSync(path.join(ROOT, 'src-tauri/Cargo.toml'), 'utf-8');
  const manifest = fs.readFileSync(path.join(ROOT, 'src-tauri/msix/AppxManifest.xml'), 'utf-8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf-8');

  const v = pkg.version;
  if (tauriConf.version !== v) throw new Error(`tauri.conf.json (${tauriConf.version}) != package.json (${v})`);
  const cargoV = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  if (cargoV !== v) throw new Error(`Cargo.toml (${cargoV}) != package.json (${v})`);
  const msixV = manifest.match(/<Identity[\s\S]*?Version="([^"]+)"/)?.[1];
  if (msixV !== `${v}.0`) throw new Error(`AppxManifest Identity Version (${msixV}) != ${v}.0`);
  const minV = manifest.match(/MinVersion="([^"]+)"/)?.[1];
  if (minV !== '10.0.19041.0') throw new Error(`AppxManifest MinVersion (${minV}) != 10.0.19041.0`);
  if (!indexHtml.includes(`Ricardinho Speak v${v}`)) throw new Error(`public/index.html não exibe v${v}`);

  // Checa arquivos de assets obrigatórios no disco
  for (const m of manifest.matchAll(/Assets\\([^"<\s]+\.png)/g)) {
    const assetPath = path.join(ROOT, 'src-tauri', 'msix', 'Assets', m[1]);
    if (!fs.existsSync(assetPath)) throw new Error(`Asset MSIX ausente: ${m[1]}`);
  }
  return `v${v} sincronizada em 5 arquivos + MSIX válido`;
});

// 3. Suíte Unitária
runStep('3. Testes Unitários (tests/unit/)', () =>
  runNodeTestSuite('unit', collectJsFiles('tests/unit'))
);

// 4. Suíte de Integração (inclui Sessão Única, Zombies, Corridas, HTTP Segurança)
runStep('4. Testes de Integração (tests/integration/)', () =>
  runNodeTestSuite('integration', collectJsFiles('tests/integration'))
);

// 5. Suíte End-to-End
runStep('5. Testes End-to-End (tests/e2e/)', () =>
  runNodeTestSuite('e2e', collectJsFiles('tests/e2e'))
);

// 6. Suíte de Regressão
runStep('6. Testes de Regressão (tests/regression/)', () =>
  runNodeTestSuite('regression', collectJsFiles('tests/regression'))
);

// 7. Suíte Completa Histórica (tests/server.test.js)
runStep('7. Suíte Histórica Completa (tests/server.test.js)', () =>
  runNodeTestSuite('server.test.js', [path.join(ROOT, 'tests', 'server.test.js')])
);

// 8. Verificação de Vazamento de Recursos / Handles após ciclo completo do servidor
runStep('8. Verificação de vazamento de timers/handles no servidor', () => {
  const probeScript = `
    import { createOpenSpeakServer } from './server/index.js';
    const app = createOpenSpeakServer({ port: 0, host: '127.0.0.1', adminToken: 'leak-check', usersFilePath: null });
    const { url } = await app.start();
    const res = await fetch(url + '/api/health');
    if (res.status !== 200) throw new Error('Health failed');
    await app.close();
  `;
  const check = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 8000
  });
  if (check.error) throw new Error(`Servidor travou com handles abertos após close(): ${check.error.message}`);
  if (check.status !== 0) throw new Error(`Erro no teste de ciclo de vida: ${check.stderr}`);
  return 'Processo encerrou limpo sem handles pendentes';
});

const failed = results.filter((r) => !r.ok);
const totalMs = results.reduce((acc, r) => acc + r.ms, 0);

console.log('\n==============================================================');
console.log(`  RESULTADO: ${results.length - failed.length}/${results.length} etapas aprovadas (${totalMs}ms)`);
console.log(`  STATUS AUTOMATIZADO: ${failed.length === 0 ? 'APROVADO (pronto para QA manual de hardware/Windows)' : 'REPROVADO'}`);
console.log('==============================================================');

process.exit(failed.length === 0 ? 0 : 1);
