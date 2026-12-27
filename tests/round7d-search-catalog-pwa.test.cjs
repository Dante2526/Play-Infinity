const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// Node >=22 remove tipos TS nativamente: sem esbuild/bun neste teste.
const loadHints = () => import(pathToFileURL(path.join(root, 'src/services/availabilityHints.ts')).href);

test('batch playableIds (união sem tipo) não confirma o lado errado do mesmo id', async () => {
  const { parsePlayableBatch } = await loadHints();
  const data = { playableIds: [5], playableMovieIds: [5], playableSeriesIds: [] };
  const parsed = parsePlayableBatch(data, [{ id: 5, type: 'movie' }, { id: 5, type: 'tv' }]);
  assert.equal(parsed.get('movie:5').playable, true);
  assert.equal(parsed.get('tv:5').playable, false);
});

test('busca confirma qualquer servidor homologado e anexa selo', async () => {
  const { lookupResponseHasSource, normalizeAudioHint } = await loadHints();
  assert.equal(lookupResponseHasSource({ saimo: 'https://example.invalid/s' }), true);
  assert.equal(lookupResponseHasSource({ vip: 'x' }), true);
  assert.equal(lookupResponseHasSource({ error: 'no', saimo: 'x' }), false);
  assert.equal(normalizeAudioHint('Dublado'), 'dub');
  const search = read('src/services/catalogSearch.ts');
  assert.match(search, /lookupResponseHasSource\(data\)/);
  assert.match(search, /item\.audioHint = hint/);
  assert.match(search, /slice\(0, 60\)/);
  assert.match(search, /title === wanted/);
});

test('snapshot embutido tipado: gerador emite movieIds/seriesIds e consulta usa o lado certo', () => {
  const script = read('scripts/extract-available-tmdb-ids.cjs');
  assert.match(script, /movieIds: sortedMovieIds/);
  assert.match(script, /seriesIds: sortedSeriesIds/);
  const media = read('src/utils/mediaUtils.ts');
  assert.match(media, /embeddedAvailability\(itemMediaKind\(item\), id\)/);
  assert.match(media, /Promise<Set<string>>/);
  // selo sem tipo não cruza filme/série
  assert.match(media, /Sem tipo não há como atribuir o hint/);
});

test('catálogo: faixa de anos real e paginação visível em página vazia', () => {
  const page = read('src/pages/GlobalCatalogPage.tsx');
  // Faixas relativas ao ano corrente (caçada catálogo 2026-12-15):
  // anos fixos envelheciam e a virada de ano deixava ano sem chip.
  assert.match(page, /range: \{ from: CURRENT_YEAR - 6, to: CURRENT_YEAR - 4 \}/);
  assert.match(page, /range: \{ from: CURRENT_YEAR - 16, to: CURRENT_YEAR - 7 \}/);
  assert.match(page, /totalPages > 1 && \(/);
  const tmdb = read('src/services/tmdb.ts');
  assert.match(tmdb, /primary_release_date\.gte=/);
  assert.match(tmdb, /first_air_date\.gte=/);
});

test('home sem fileira Kids duplicada e morto confirmado fora do catálogo', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.equal((home.match(/title="Animações & Família"/g) || []).length, 1);
  assert.match(home, /catalogFilter\(heroItems\)/);
  // Observer das seções em efeito próprio: cleanups coletados e todos
  // executados no teardown (sem empilhar observer a cada snapshot).
  assert.match(home, /const cleanups: Array<\(\) => void> = \[\];/);
  assert.match(home, /if \(cleanup\) cleanups\.push\(cleanup\);/);
  assert.match(home, /return \(\) => \{ for \(const cleanup of cleanups\) cleanup\(\); \};/);
});

test('update banner não recarrega com iframe do player nem após dispensar', () => {
  const banner = read('src/components/WebUpdateBanner.tsx');
  assert.match(banner, /querySelector\("iframe"\)/);
  // Decisão pura: dispensado não recarrega e player aberto (pausado
  // inclusive) nunca recarrega junto com a outra aba (2026-12-26).
  assert.match(banner, /shouldSilentReloadForUpdate\(\{/);
  assert.match(banner, /dismissed: dismissedRef\.current/);
  assert.match(banner, /playerOpen: hasOpenPlayer\(\)/);
  assert.match(banner, /checkingRef/);
});

test('voz: geração impede finally antigo de derrubar escuta nova', () => {
  const hook = read('src/hooks/useVoiceSearch.ts');
  assert.match(hook, /generationRef/);
  assert.match(hook, /if \(isCurrent\(\)\) \{/);
});

test('ETag do snapshot usa hash dos mortos e fallback SPA não serve HTML p/ asset/api', () => {
  assert.match(read('server/routes/encontreiLookup.ts'), /buildSnapshotVersion\(dead\.deadMovieIds/);
  const server = read('server.ts');
  assert.match(server, /req\.path\.startsWith\("\/assets\/"\)/);
  assert.match(server, /status\(404\)\.json/);
});
