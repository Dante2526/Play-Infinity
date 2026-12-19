// Página da plataforma (2026-12-17): séries só buscavam por network
// (originais), sem o catálogo licenciado do watch provider BR.
// Abertura em "2026 Lançamentos + séries" é o comportamento pedido
// pelo Near e confirmado por ele — não é bug.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');
const root = ROOT;
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const tmdb = loadProduction('src/services/tmdb.ts', ['mergeProviderSeriesResponses']);

const item = (id, popularity, first_air_date = '2020-01-01', vote_average = 7) =>
  ({ id, name: `S${id}`, popularity, first_air_date, vote_average });
const resp = (results, total_pages = 10, total_results = 200) =>
  ({ page: 1, results, total_pages, total_results });

test('união provider+network deduplica e ordena por popularidade', () => {
  const merged = tmdb.mergeProviderSeriesResponses([
    resp([item(1, 50), item(2, 90)]),
    resp([item(2, 90), item(3, 70)], 4, 80),
  ], 'popularity.desc');
  assert.deepEqual(merged.results.map(i => i.id), [2, 3, 1]);
  assert.equal(merged.total_pages, 10);
});

test('união respeita ordenação por data e por nota', () => {
  const byDate = tmdb.mergeProviderSeriesResponses([
    resp([item(1, 99, '2019-05-01')]),
    resp([item(2, 1, '2026-12-01')]),
  ], 'first_air_date.desc');
  assert.deepEqual(byDate.results.map(i => i.id), [2, 1]);

  const byVote = tmdb.mergeProviderSeriesResponses([
    resp([item(1, 99, '2019-05-01', 6.5)]),
    resp([item(2, 1, '2026-12-01', 9.1)]),
  ], 'vote_average.desc');
  assert.deepEqual(byVote.results.map(i => i.id), [2, 1]);
});

test('todas as plataformas têm network e watch provider mapeados', () => {
  const src = read('src/services/tmdb.ts');
  for (const fragment of [
    'networkId: 213, providerId: 8',       // Netflix
    'networkId: 2739, providerId: 337',    // Disney+
    "networkId: '49|3186', providerId: '1899|384'", // Max/HBO
    'networkId: 1024, providerId: 119',    // Prime Video
    'networkId: 2552, providerId: 350',    // Apple TV+
    'networkId: 4330, providerId: 531',    // Paramount+
    "networkId: '60|3290', providerId: 307", // Globoplay
    'with_watch_providers=${ids.providerId}',
    'with_networks=${ids.networkId}',
  ]) {
    assert.ok(src.includes(fragment), fragment);
  }
});

test('provider abre em lançamentos/séries (pedido do Near), catálogo completo nos chips', () => {
  const page = read('src/pages/ProviderPage.tsx');
  assert.match(page, /useState<'all' \| 'movie' \| 'series'>\('series'\)/);
  assert.match(page, /useState<'popularity\.desc'[^>]*>\('first_air_date\.desc'\)/);
  assert.match(page, /Lançamentos ✨/);
  assert.match(page, /isMediaAvailable\(\{ id: s\.id/);
  assert.match(page, /isMediaAvailable\(\{ id: m\.id/);
  // Skeleton de grade, sem spinner solto.
  assert.match(page, /pi-site-skeleton/);
});

test('busca lê três páginas do TMDB e fileiras da home duas', () => {
  const search = read('src/services/catalogSearch.ts');
  assert.match(search, /\[1, 2, 3\]\.map\(page =>\s*searchMultiOutcome\(queryYear \? titleQuery : query, page\)\)/);
  const src = read('src/services/tmdb.ts');
  assert.match(src, /searchMulti = async \(query: string, page: number = 1\)/);
  for (const fn of ['getAnimes', 'getDoramas', 'getKidsContent', 'getKidsSeries']) {
    const block = src.slice(src.indexOf(`export const ${fn}`), src.indexOf(`export const ${fn}`) + 400);
    assert.match(block, /fetchTwoTmdbPages/, fn);
  }
});
