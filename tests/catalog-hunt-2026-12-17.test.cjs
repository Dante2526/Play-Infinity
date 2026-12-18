// Caçada de catálogo 2026-12-17 (Home/Provider/Global/Sagas):
// paginação que pulava título, página 1 vazia descartando o lote,
// chips de gênero duplicados em séries, Romance em Todos, provider
// desconhecido caindo em Netflix, kids dinâmico sem classificação,
// fetchReleases nunca chamada e ordem de Lançamentos/hero.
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
  'TV_GENRE_REMAP', 'resolveProviderTmdbIds', 'tvGenreForMovieGenre', 'catalogGenreChips',
  'normalizeGenreForType', 'hasGenreName', 'normalizeGenreName',
]);
const feed = loadProduction('src/services/homeReleaseFeed.ts', [
  'homeReleaseDateValue', 'sortHomeReleases',
]);

test('pager não pula título: sobra do lote entra na página seguinte', async () => {
  // 3 páginas TMDB x 15 filtrados = 45; página UI = 20.
  const pager = new paging.CatalogPager(
    async (pg) => ({
      items: Array.from({ length: 15 }, (_, i) => ({ id: (pg - 1) * 15 + i + 1 })),
      totalPages: 4, totalResults: 60,
    }),
    (i) => `movie-${i.id}`,
  );
  const p1 = await pager.getPage(1);
  const p2 = await pager.getPage(2);
  const p3 = await pager.getPage(3);
  assert.deepEqual(p1.items.map(i => i.id), Array.from({ length: 20 }, (_, i) => i + 1));
  // 21-45 estavam no excedente que o corte antigo descartava.
  assert.deepEqual(p2.items.map(i => i.id), Array.from({ length: 20 }, (_, i) => i + 21));
  assert.deepEqual(p3.items.map(i => i.id), Array.from({ length: 20 }, (_, i) => i + 41));
  assert.equal(p3.exhausted, true);
  assert.equal(p3.totalPages, 3);
});

test('pager deduplica união provider+network entre páginas', async () => {
  // Título 7 aparece na página 1 (provider) e na 2 (network).
  const pages = {
    1: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    2: [7, 11, 12, 13, 14, 15, 16, 17, 18, 19],
    3: [20, 21, 22, 23, 24, 25],
  };
  const pager = new paging.CatalogPager(
    async (pg) => ({ items: (pages[pg] || []).map(id => ({ id })), totalPages: 3, totalResults: 25 }),
    (i) => `series-${i.id}`,
  );
  const p1 = await pager.getPage(1);
  const p2 = await pager.getPage(2);
  const all = [...p1.items, ...p2.items].map(i => i.id);
  assert.equal(new Set(all).size, all.length, 'sem duplicar entre páginas');
  assert.deepEqual(all, Array.from({ length: 25 }, (_, i) => i + 1));
});

test('página 1 vazia/429 não descarta páginas 2-3 nem o total', async () => {
  const pager = new paging.CatalogPager(
    async (pg) => pg === 1
      ? { items: [], totalPages: 0, totalResults: 0 }
      : { items: Array.from({ length: 12 }, (_, i) => ({ id: (pg - 2) * 12 + i + 1 })), totalPages: 3, totalResults: 24 },
    (i) => `movie-${i.id}`,
  );
  const p1 = await pager.getPage(1);
  assert.equal(p1.items.length, 20);
  assert.equal(p1.totalResults, 24);
  assert.ok(p1.totalPages >= 1);
  assert.deepEqual(
    paging.bestCatalogTotals([{ items: [], totalPages: 0 }, { items: [1], totalPages: 9, totalResults: 90 }]),
    { totalPages: 9, totalResults: 90 },
  );
});

test('mergeCatalogPage não corta mais em 20', () => {
  const block = Array.from({ length: 30 }, (_, i) => ({ id: i + 1 }));
  assert.equal(paging.mergeCatalogPage([block, block], i => `m${i.id}`).length, 30);
});

test('chips de séries sem duplicar 10759/10765 e sem Romance/Terror/Thriller', () => {
  const series = tmdb.catalogGenreChips('series');
  assert.ok(series.includes('Ação e Aventura'));
  assert.ok(series.includes('Ficção e Fantasia'));
  for (const dup of ['Ação', 'Aventura', 'Fantasia', 'Ficção científica', 'Romance', 'Terror', 'Thriller']) {
    assert.ok(!series.includes(dup), dup);
  }
  assert.equal(tmdb.normalizeGenreForType('Aventura', 'series'), 'Ação e Aventura');
  assert.equal(tmdb.normalizeGenreForType('Romance', 'series'), 'all');
  assert.equal(tmdb.normalizeGenreForType('Ação e Aventura', 'movie'), 'Ação');
  // Romance não tem gênero de TV: null, nunca Drama disfarçado.
  assert.equal(tmdb.tvGenreForMovieGenre(10749), null);
  assert.equal(tmdb.tvGenreForMovieGenre(28), '10759');
  assert.equal(tmdb.tvGenreForMovieGenre(12), '10759');
});

test('fallback de gênero sem caixa/acento e chip composto casa estático', () => {
  assert.equal(tmdb.hasGenreName(['Ficção Científica'], 'Ficção científica'), true);
  assert.equal(tmdb.hasGenreName(['ACAO'], 'Ação'), true);
  assert.equal(tmdb.hasGenreName(['Aventura'], 'Ação e Aventura'), true);
  assert.equal(tmdb.hasGenreName(['Fantasia'], 'Ficção e Fantasia'), true);
  assert.equal(tmdb.hasGenreName(['Drama'], 'Romance'), false);
});

test('provider desconhecido não cai em Netflix; Max filme inclui legado 384', () => {
  assert.equal(tmdb.resolveProviderTmdbIds('Plataforma Inventada'), null);
  assert.equal(tmdb.resolveProviderTmdbIds('Max').providerId, '1899|384');
  assert.equal(tmdb.resolveProviderTmdbIds('NETFLIX').providerId, 8);
  const src = read('src/services/tmdb.ts');
  assert.match(src, /getProviderMovies[\s\S]{0,900}with_watch_providers=\$\{ids\.providerId\}/);
  assert.ok(!/let networkId[^=]*= 213; \/\/ default Netflix/.test(src));
});

test('discover sem piso de votos fora da nota e ano corrente sem futuro', () => {
  const src = read('src/services/tmdb.ts');
  for (const line of src.split('\n')) {
    if (line.includes('vote_count.gte') && !line.includes('vote_average') && !line.trim().startsWith('//')) {
      assert.fail(`piso de votos fora da ordenação por nota: ${line.trim()}`);
    }
  }
  assert.match(src, /year >= new Date\(\)\.getFullYear\(\)\) url \+= `&primary_release_date\.lte=/);
  assert.match(src, /year >= new Date\(\)\.getFullYear\(\)\) url \+= `&first_air_date\.lte=/);
});

test('Lançamentos ordena por data, popularidade só desempata', () => {
  const now = Date.parse('2026-12-17');
  const items = [
    { id: 1, release_date: '2026-06-01', popularity: 999 },
    { id: 2, release_date: '2026-12-16', popularity: 1 },
    { id: 3, release_date: '2026-12-16', popularity: 50 },
  ];
  assert.deepEqual(feed.sortHomeReleases(items, 'movie', new Map(), -1, now).map(i => i.id), [3, 2, 1]);
  // Temporada nova de série antiga entra pela janela do episódio recente.
  const series = [
    { id: 4, first_air_date: '2020-01-01', popularity: 10 },
    { id: 5, first_air_date: '2026-08-01', popularity: 10 },
  ];
  const sourceById = new Map([[4, 4], [5, 0]]);
  assert.deepEqual(
    feed.sortHomeReleases(series, 'tv', sourceById, 4, now).map(i => i.id),
    [4, 5],
  );
});

test('Home liga fetchReleases com observer e fileira sempre montada', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /void fetchReleases\(\)/);
  assert.match(home, /pendingAnime = showAnimeSection/);
  assert.ok(!/\{showAnimeSection && \(/.test(home), 'ref do observer não pode nascer só quando visível');
  assert.ok(!/\{showLgbtSection && \(/.test(home));
  assert.match(home, /enrichItemsCertification\(tmdbKidsMovies\)/);
  assert.match(home, /enrichItemsCertification\(candidates\)/);
  // Hero preserva ranking do trending.
  assert.match(home, /confirmedKeys/);
  assert.ok(!/\[\.\.\.definitelyAvailable, \.\.\.liveConfirmed\]/.test(home));
});

test('Provider/Global/Sagas: pager, skeleton na troca e assinatura snapshot/áudio', () => {
  const provider = read('src/pages/ProviderPage.tsx');
  assert.match(provider, /new CatalogPager/);
  assert.match(provider, /recorteChanged && !isInitialMount\.current\) setItems\(\[\]\)/);
  assert.match(provider, /romanceOnlyMovies/);
  assert.match(provider, /Number\(c\.year\) === new Date\(\)\.getFullYear\(\)/);
  assert.match(provider, /enrichItemsCertification/);

  const global = read('src/pages/GlobalCatalogPage.tsx');
  assert.match(global, /new CatalogPager/);
  assert.match(global, /subscribeAvailabilitySnapshot/);
  assert.match(global, /subscribeAudioHints/);
  assert.match(global, /useState<boolean>\(true\)/);

  const sagas = read('src/components/SagasPage.tsx');
  assert.match(sagas, /subscribeAvailabilitySnapshot/);
  assert.match(sagas, /subscribeAudioHints/);
});

test('data.ts sem Bridgerton duplicado e releases com type movie', () => {
  const data = read('src/data.ts');
  assert.ok(!data.includes('BRIDGERTON'), 'id/arte 108978 são do Reacher');
  assert.equal((data.match(/108978/g) || []).length, 3);
  const releases = data.slice(data.indexOf('export const releases'), data.indexOf('export const newest'));
  const entries = (releases.match(/id: \d+,/g) || []).length;
  const typed = (releases.match(/type: "movie" as const/g) || []).length;
  assert.equal(typed, entries);
});

test('selo de áudio com TTL e assinatura do snapshot com hash do áudio', () => {
  const media = read('src/utils/mediaUtils.ts');
  assert.match(media, /AUDIO_HINT_TTL_MS/);
  assert.match(media, /expiresAt: Date\.now\(\) \+ AUDIO_HINT_TTL_MS/);
  assert.match(media, /for \(const \[key, hint\] of snapshot\.audio\)/);
});
