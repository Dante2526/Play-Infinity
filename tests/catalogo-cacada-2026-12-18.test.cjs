// Caçada de catálogo 2026-12-18: total de páginas inalcançável além
// da estimativa, revalidate anexando recém-confirmado no fim, falha
// parcial provider+network mascarada, data UTC liberando estreia de
// amanhã, fileira estática sem fonte e CAM/áudio faltando em
// Favoritos/Continue Assistindo.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let paging;
before(async () => {
  paging = await import(pathToFileURL(path.join(ROOT, 'src/services/catalogPaging.ts')).href);
});

const tmdb = loadProduction('src/services/tmdb.ts', [
  'mergeProviderSeriesResponses', 'localDateString',
]);

const pageOf = (ids, totalPages = 10) => ({
  items: ids.map((id) => ({ id })),
  totalPages,
  totalResults: totalPages * 20,
});

test('pager: página cheia não esgotada sempre oferece a próxima (total é piso)', async () => {
  // Sobrevivência alta: 20/página TMDB, estimativa ceil(6/3)=2
  // desabilitava o Próxima na página 2 com 4 páginas TMDB atrás.
  const pager = new paging.CatalogPager(
    async (pg) => pageOf(Array.from({ length: 20 }, (_, i) => (pg - 1) * 20 + i + 1), 6),
    (i) => `movie-${i.id}`,
  );
  const p2 = await pager.getPage(2);
  assert.equal(p2.items.length, 20);
  assert.equal(p2.exhausted, false);
  assert.ok(p2.totalPages > 2, `total ${p2.totalPages} precisa permitir avançar`);
  const p3 = await pager.getPage(3);
  assert.equal(p3.items[0].id, 41, 'título além da estimativa alcançável');
});

test('pager: revalidate reconstrói na ordem — recém-confirmado entra na posição', async () => {
  let confirmed = false;
  const fetchPage = async (pg) => {
    if (pg === 1) return pageOf(confirmed ? [99, ...Array.from({ length: 19 }, (_, i) => i + 1)] : Array.from({ length: 20 }, (_, i) => i + 1), 3);
    return pageOf(Array.from({ length: 20 }, (_, i) => (pg - 1) * 20 + i + 1), 3);
  };
  const pager = new paging.CatalogPager(fetchPage, (i) => `series-${i.id}`);
  await pager.getPage(1);
  confirmed = true; // snapshot novo confirma o 99 (lançamento de hoje)
  pager.revalidate(fetchPage, () => true);
  const p1 = await pager.getPage(1);
  assert.equal(p1.items[0].id, 99, 'não anexa no fim do buffer antigo');
  const ids = p1.items.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, 'sem duplicar');
});

test('pager: revalidate com falha na re-varredura mantém a grade antiga', async () => {
  let fail = false;
  const fetchPage = async (pg) => {
    if (fail) return { items: [], totalPages: 0, totalResults: 0, failed: true };
    return pageOf(Array.from({ length: 20 }, (_, i) => (pg - 1) * 20 + i + 1), 3);
  };
  const pager = new paging.CatalogPager(fetchPage, (i) => `series-${i.id}`);
  const before2 = await pager.getPage(2);
  assert.equal(before2.items[0].id, 21);
  fail = true;
  pager.revalidate(fetchPage, (item) => item.id !== 25);
  const during = await pager.getPage(2);
  assert.equal(during.items.length, 20, 'página 2 não esvazia na falha');
  assert.ok(!during.items.some((i) => i.id === 25), 'morto podado mesmo na reserva');
  fail = false;
  const after = await pager.getPage(2);
  assert.equal(after.items.length, 20);
  assert.ok(!after.items.some((i) => i.id === 25), 'morto não volta na reconstrução');
});

test('união provider+network: falha de uma metade não some atrás do total', () => {
  const merged = tmdb.mergeProviderSeriesResponses([
    { page: 1, results: [{ id: 1, popularity: 5 }], total_pages: 0, total_results: 0, failed: true },
    { page: 1, results: [{ id: 2, popularity: 9 }], total_pages: 7, total_results: 130 },
  ], 'popularity.desc');
  assert.equal(merged.failed, true, 'cursor não avança sobre a metade que falhou');
  assert.equal(merged.total_pages, 7);
  const ok = tmdb.mergeProviderSeriesResponses([
    { page: 1, results: [], total_pages: 0, total_results: 0 },
    { page: 1, results: [{ id: 2, popularity: 9 }], total_pages: 7, total_results: 130 },
  ], 'popularity.desc');
  assert.ok(!ok.failed, 'vazio legítimo de uma metade não trava a grade');
});

test('provider: getProviderSeries distingue falha de vazio e a grade respeita', () => {
  const src = read('src/services/tmdb.ts');
  assert.match(src, /fetchTmdbRaw<TMDBResponse>\(`\$\{base\}&with_watch_providers=/);
  assert.match(src, /fetchTmdbRaw<TMDBResponse>\(`\$\{base\}&with_networks=/);
  const provider = read('src/pages/ProviderPage.tsx');
  assert.match(provider, /failed: res\.failed \|\| !res\.total_pages/);
  assert.match(provider, /failed: seriesRes\?\.failed \|\|/);
});

test('data de lançamento é local, não UTC (estreia de amanhã não entra hoje)', () => {
  // 2026-12-18 22h em UTC-3 = 2026-12-19 UTC.
  const evening = new Date(2026, 11, 18, 22, 0, 0);
  assert.equal(tmdb.localDateString(evening), '2026-12-18');
  assert.equal(tmdb.localDateString(new Date(2026, 0, 5, 1, 0, 0)), '2026-01-05');
  const src = read('src/services/tmdb.ts');
  const discover = src.slice(src.indexOf('export const discoverMovies'), src.indexOf('export const getAnimes'));
  assert.ok(!discover.includes('toISOString'), 'discover/lançamentos sem data UTC');
  assert.match(read('src/pages/ProviderPage.tsx'), /const today = localDateString\(\)/);
});

test('home: fileira de catálogo só com fonte confirmada; pessoal/hero intactos', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /const catalogRowFilter = <T,>\(list: T\[\]\): T\[\] =>\s+kidsFilter\(list\)\.filter\(\(item: any\) => item && isMediaAvailable\(item\)\)/);
  for (const row of ['displayedKidsItems', 'movieReleases', 'seriesReleases', 'animeReleases', 'doramaReleases', 'displayedLgbtItems']) {
    assert.match(home, new RegExp(`items=\\{catalogRowFilter\\(${row}\\)\\}`), row);
  }
  // Continue é histórico do usuário: morto confirmado sai, desconhecido fica.
  assert.match(home, /items=\{catalogFilter\(personalContinueItems\)\}/);
});

test('badge CAM/áudio: Favoritos e Continue Assistindo como as outras grades', () => {
  const fav = read('src/pages/FavoritesPage.tsx');
  assert.match(fav, /\{isCamForItem\(item\) && \(/);
  const cw = read('src/components/ContinueWatchingRow.tsx');
  assert.match(cw, /\{item\.isCam && \(/);
  assert.match(cw, /audioBadgeLabel\(resolveAudioHint\(getAudioHint\(/);
});
