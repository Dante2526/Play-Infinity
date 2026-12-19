// Tags de áudio nas capas: selo só com evidência explícita.
// Dublado = fonte dublada confirmada; Legendado = fonte legendada
// confirmada; português/pt-br/nacional/original/inglês genérico =
// desconhecido, sem tag (nunca selo inventado).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let hints;
before(async () => {
  hints = await import(pathToFileURL(path.join(ROOT, 'src/services/availabilityHints.ts')).href);
});
const sync = loadProduction('server/services/catalogueSync.ts', ['audioHintFromLabel', 'audioHintFromEntry']);
const batch = loadProduction('server/services/playableBatch.ts', ['audioFromLabel']);

test('cliente: genérico português não vira Dublado', () => {
  assert.equal(hints.normalizeAudioHint('Dublado'), 'dub');
  assert.equal(hints.normalizeAudioHint('Legendado'), 'sub');
  for (const v of ['Português', 'pt-BR', 'ptbr', 'Nacional', 'Original', 'Inglês', 'unknown', '']) {
    assert.equal(hints.normalizeAudioHint(v), null, v);
    assert.equal(hints.audioBadgeLabel(hints.normalizeAudioHint(v)), null, v);
  }
  assert.equal(hints.audioBadgeLabel('dub'), 'Dublado');
  assert.equal(hints.audioBadgeLabel('sub'), 'Legendado');
  assert.equal(hints.audioBadgeLabel(null), null);
});

test('servidor snapshot/batch: mesma régua', () => {
  for (const v of ['Português', 'PT-BR', 'Nacional', 'Original', 'Inglês']) {
    assert.equal(sync.audioHintFromLabel(v), null, v);
    assert.equal(batch.audioFromLabel(v), null, v);
  }
  assert.equal(sync.audioHintFromLabel('Dublado'), 'dub');
  assert.equal(batch.audioFromLabel('Legendado'), 'sub');
  // Dub explícito em qualquer servidor vence; genérico não mascara leg.
  assert.equal(sync.audioHintFromEntry({ audio: 'Português', server_audio: { a: 'Legendado' } }), 'sub');
  assert.equal(sync.audioHintFromEntry({ audio: 'Português', server_audio: {} }), null);
});

test('presença que alimenta selo: rótulo qualquer não vira legendado/dublado', () => {
  const sources = read('server/services/catalogueSources.ts');
  assert.doesNotMatch(sources, /dublad\|nacional\|portugu/);
  assert.match(sources, /\/legendad\/i\.test\(e\.server_audio/);
  const health = read('server/routes/playbackHealth.ts');
  assert.doesNotMatch(health, /legendad\|original\|ingl/);
});

test('superfícies de capa usam o mesmo selo', () => {
  for (const rel of [
    'src/components/ContentRow.tsx', 'src/components/SagasPage.tsx',
    'src/pages/ProviderPage.tsx', 'src/pages/GlobalCatalogPage.tsx',
    'src/pages/GlobalSearchPage.tsx', 'src/pages/FavoritesPage.tsx',
    'src/pages/DetailsPage.tsx',
  ]) {
    assert.match(read(rel), /audioBadgeLabel\(/, rel);
  }
});


test('listagens encontreiLookup: ausência/genérico não vira Dublado', () => {
  const listing = loadProduction(
    'server/routes/encontreiLookup.ts',
    ['explicitCatalogAudioLabel', 'mergeCatalogAudioLabel'],
    { audioHintFromEntry: sync.audioHintFromEntry },
  );
  for (const entry of [{}, { audio: '' }, { audio: 'Português' }, { audio: 'Original' }]) {
    assert.equal(listing.explicitCatalogAudioLabel(entry), '');
  }
  assert.equal(listing.explicitCatalogAudioLabel({ server_audio: { mixdrop: 'Legendado' } }), 'Legendado');
  assert.equal(listing.mergeCatalogAudioLabel('', { audio: 'Português' }), '');
  assert.equal(listing.mergeCatalogAudioLabel('Legendado', { audio: 'Dublado' }), 'Dublado');
  assert.equal(listing.mergeCatalogAudioLabel('Dublado', { audio: 'Legendado' }), 'Dublado');
  const route = read('server/routes/encontreiLookup.ts');
  assert.doesNotMatch(route, /\.audio \|\| ["']Dublado["']/);
  assert.doesNotMatch(read('server/routes/byseRoutes.ts'), /audio: 'Dublado', source: 'direct'/);
});
