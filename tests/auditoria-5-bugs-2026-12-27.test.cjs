// Auditoria externa 2026-12-27 (snapshot c08a7c3): itens menores do
// bug 5 — corpo HTTP cancelado, backoff cold-start do HQ e linha
// duplicada do cofre. Os bugs 1-4 têm regressão nos testes próprios
// (download-server-gate, skip-marker-fontes, hq-modo-balao).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('skipMarkerSources cancela corpo de 404/erro/dataset fora', () => {
  const src = read('server/services/skipMarkerSources.ts');
  assert.match(src, /async function cancelBody/);
  assert.equal((src.match(/await cancelBody\(res\)/g) || []).length, 9,
    'dataset + 404/erro das 4 fontes (AniSkip/PublicMetaDB/IntroHater/IntroDB)');
  assert.match(src, /parsed\.version !== 2/, 'índice antigo em disco não serve');
  assert.match(src, /version: 2,/, 'índice novo gravado versionado');
});

test('hqTrial: cold start registra erro e arma backoff de quota', () => {
  const src = read('server/services/hqTrial.ts');
  assert.match(src, /hqPlanCache\.set\(user\.uid, \{ data: null, collection: "usuarios", at: 0, errorAt: now \}\)/);
  assert.match(src, /if \(!entry\.data\) return null;/, 'entrada só-erro nunca libera');
});

test('passwordVault: nextMigrationAt sem linha duplicada', () => {
  const src = read('server/routes/passwordVaultRoutes.ts');
  assert.equal((src.match(/result\.skippedNoKey \? 60 \* 60 \* 1000 : 24 \* 60 \* 60 \* 1000/g) || []).length, 1);
});
