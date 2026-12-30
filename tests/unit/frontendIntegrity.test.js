import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

test('Unit/Static: integridade DOM HTML <-> app.js (zero IDs órfãos ou duplicados, modais e olhinhos válidos)', () => {
  const html = readText('public/index.html');
  const appJs = readText('public/js/app.js');

  // 1. Zero IDs duplicados em index.html
  const idCounts = new Map();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    const id = m[1];
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }
  const duplicates = Array.from(idCounts.entries()).filter(([, count]) => count > 1);
  assert.deepEqual(duplicates, [], `IDs duplicados encontrados em public/index.html: ${JSON.stringify(duplicates)}`);

  // 2. Todo getElementById('...') estático em app.js deve existir no HTML (ou ser criado dinamicamente)
  const dynamicIds = new Set(['root-drop-zone']);
  const missingIds = [];
  for (const m of appJs.matchAll(/document\.getElementById\(['"]([^'"]+)['"]\)/g)) {
    const id = m[1];
    if (!idCounts.has(id) && !dynamicIds.has(id)) {
      missingIds.push(id);
    }
  }
  assert.deepEqual(missingIds, [], `IDs referenciados em app.js mas ausentes no HTML: ${JSON.stringify(missingIds)}`);

  // 3. Todo data-close-modal e data-toggle-password aponta para um ID existente
  for (const m of html.matchAll(/data-close-modal="([^"]+)"/g)) {
    assert.ok(idCounts.has(m[1]), `data-close-modal="${m[1]}" aponta para ID inexistente`);
  }
  for (const m of html.matchAll(/data-toggle-password="([^"]+)"/g)) {
    assert.ok(idCounts.has(m[1]), `data-toggle-password="${m[1]}" aponta para ID inexistente`);
  }
});

test('Unit/Static: sincronização de versão entre package.json, tauri.conf.json, Cargo.toml, AppxManifest.xml e index.html', () => {
  const pkg = JSON.parse(readText('package.json'));
  const tauriConf = JSON.parse(readText('src-tauri/tauri.conf.json'));
  const cargoToml = readText('src-tauri/Cargo.toml');
  const manifest = readText('src-tauri/msix/AppxManifest.xml');
  const html = readText('public/index.html');

  const ver = pkg.version;
  assert.match(ver, /^\d+\.\d+\.\d+$/);
  assert.equal(tauriConf.version, ver, 'tauri.conf.json deve bater com package.json');

  const cargoMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
  assert.equal(cargoMatch?.[1], ver, 'Cargo.toml deve bater com package.json');

  const identityMatch = manifest.match(/<Identity[\s\S]*?Version="([^"]+)"/);
  assert.equal(identityMatch?.[1], `${ver}.0`, 'AppxManifest.xml Identity Version deve ser X.Y.Z.0');

  const minVerMatch = manifest.match(/MinVersion="([^"]+)"/);
  assert.equal(minVerMatch?.[1], '10.0.19041.0', 'AppxManifest.xml MinVersion deve ser 10.0.19041.0 (exigência Partner Center)');

  assert.ok(html.includes(`Ricardinho Speak v${ver}`), `Rodapé do index.html deve exibir v${ver}`);
  assert.ok(html.includes(`>v${ver}<`), `Modal de perfil do index.html deve exibir v${ver}`);
});

test('Unit/Static: todos os assets visuais referenciados no AppxManifest.xml existem no disco', () => {
  const manifest = readText('src-tauri/msix/AppxManifest.xml');
  const referenced = new Set();
  for (const m of manifest.matchAll(/Assets\\([^"<\s]+\.png)/g)) {
    referenced.add(m[1]);
  }
  assert.ok(referenced.size >= 6, 'Manifesto deve referenciar os ícones oficiais da Microsoft Store');
  for (const file of referenced) {
    const full = path.join(ROOT, 'src-tauri', 'msix', 'Assets', file);
    assert.ok(fs.existsSync(full), `Asset obrigatório do MSIX ausente: ${file}`);
  }
});
