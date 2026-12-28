// Caçada de catálogo 2026-12-15: verdade na interface (nada inventado),
// paginação, CAM por fronteira de palavra, selo de áudio tipado, busca sem
// título morto, sagas/kids, calendário local e marcar temporada lançado.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let paging, hints, media, tmdb, personal;

before(async () => {
  const esbuild = require('esbuild');
  const load = async (entry, define) => {
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
      define: define || {},
      external: ['firebase', 'firebase/*', 'react', 'react-dom'],
    });
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
    return mod.exports;
  };
  paging = await load('src/services/catalogPaging');
  hints = await load('src/services/availabilityHints');
  personal = await load('src/services/personalRows');
  media = await load('src/utils/mediaUtils', {
    'import.meta.env.VITE_PROXY_URL': '""',
  });
  tmdb = await load('src/services/tmdb', {
    'import.meta.env.VITE_PROXY_URL': '""',
  });
});

test('paginação: janela contém a página atual, sem duplicar nem sair do intervalo', () => {
  assert.deepEqual(paging.paginationWindow(3, 3, 5), [1, 2, 3]);
  assert.deepEqual(paging.paginationWindow(4, 4, 5), [1, 2, 3, 4]);
  assert.deepEqual(paging.paginationWindow(1, 10, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(paging.paginationWindow(10, 10, 7), [4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(paging.paginationWindow(5, 10, 5), [3, 4, 5, 6, 7]);
  for (let total = 1; total <= 12; total++) {
    for (let current = 1; current <= total; current++) {
      const win = paging.paginationWindow(current, total, 7);
      assert.ok(win.includes(current), `${current}/${total}`);
      assert.equal(new Set(win).size, win.length, 'sem duplicata');
      assert.ok(win.every((n) => n >= 1 && n <= total));
    }
  }
  for (const page of ['src/pages/GlobalCatalogPage.tsx', 'src/pages/ProviderPage.tsx']) {
    assert.match(read(page), /paginationWindow\(currentPage, totalPages/);
  }
});

test('CAM só com marcador isolado: Caminho/Cats/Cinema Paradiso não são CAM', () => {
  assert.equal(media.checkIsCam('O Caminho de Casa'), false);
  assert.equal(media.checkIsCam('Cats'), false);
  assert.equal(media.checkIsCam('Cinema Paradiso'), false);
  assert.equal(media.checkIsCam('Cameron'), false);
  assert.equal(media.checkIsCam('Filme CAM'), true);
  assert.equal(media.checkIsCam('Filme [TS]'), true);
  assert.equal(media.checkIsCam('Filme', 'CAM'), true);
  assert.equal(media.checkIsCam('Filme', 'HD'), false);
});

test('selo de áudio sem tipo não pinta filme e série de mesmo id', () => {
  const both = hints.parsePlayableBatch(
    { playableMovieIds: [10], playableSeriesIds: [10], audioHints: { 10: 'dub' } },
    [{ id: 10, type: 'movie' }, { id: 10, type: 'tv' }],
  );
  assert.equal(both.get('movie:10').audio, null);
  assert.equal(both.get('tv:10').audio, null);
  const one = hints.parsePlayableBatch(
    { playableSeriesIds: [20], audioHints: { 20: 'legendado' } },
    [{ id: 20, type: 'tv' }],
  );
  assert.equal(one.get('tv:20').audio, 'sub');
  const snap = hints.parseRuntimeSnapshot({
    movieIds: [1], seriesIds: [1], audioHints: { 1: 'dub' },
  });
  assert.equal(snap.audio.size, 0, 'snapshot sem tipo descarta hint ambíguo');
});

test('busca: morto confirmado fora, sem nota/match inventados, tokens fora de ordem', () => {
  const src = read('src/services/catalogSearch.ts');
  assert.match(src, /isMediaConfirmedDead\(item\)/);
  assert.doesNotMatch(src, /rating:[^,\n]*'14'/);
  assert.doesNotMatch(src, /match:/);
  assert.match(src, /tokens\.every\(token => words\.some\(word => word\.startsWith\(token\)\)\)/);
  assert.match(src, /adult: item\.adult === true/);
});

test('grades: Provider filtra fonte confirmada e nenhuma grade inventa ano/nota', () => {
  const provider = read('src/pages/ProviderPage.tsx');
  assert.match(provider, /isMediaAvailable\(\{ id: m\.id/);
  assert.match(provider, /isMediaAvailable\(\{ id: s\.id/);
  for (const page of ['src/pages/ProviderPage.tsx', 'src/pages/GlobalCatalogPage.tsx']) {
    const src = read(page);
    assert.doesNotMatch(src, /'8\.0' ★|'8\.5 ★'|match: Math\.min\(99/);
    assert.doesNotMatch(src, /substring\(0, 4\) \|\| '2024'|year \|\| 2024/);
  }
  // Filtro sem resultado não mostra o catálogo sem filtro.
  assert.match(read('src/pages/GlobalCatalogPage.tsx'), /localFiltered\(\)/);
  assert.doesNotMatch(read('src/pages/GlobalCatalogPage.tsx'), /500\.000 filmes/);
});

test('detalhes: sem ano/nota/duração/relevância inventados nem episódio fantasma', () => {
  const src = read('src/pages/DetailsPage.tsx');
  assert.doesNotMatch(src, /item\.year \|\| 2024|item\.rating \|\| "14"|item\.match \|\| 94|% Relevante/);
  assert.doesNotMatch(src, /"1h 55m"|duration: "45m"|: "24m"/);
  assert.doesNotMatch(src, /episode_count \|\| 6|Math\.max\(knownSeasonCounts\[s\] \|\| 0, tmdbEpCount \|\| 0\) \|\| 6/);
  assert.match(src, /releasedEpisodeNumbers/);
  assert.match(src, /markSeasonWatched\([^)]*releasedEpisodeNumbers\)/);
});

test('sagas: kids não dá play direto, numeração original e sem N/A inventado', () => {
  const src = read('src/components/SagasPage.tsx');
  assert.match(src, /sagaIndex/);
  assert.match(src, /kidsProfile\) \{ onItemClick\(firstVisibleMovie\.id/);
  assert.match(src, /isMediaAvailable\(\{ id: movie\.id/);
  assert.doesNotMatch(src, /"N\/A"|sagaMovies\[0\]/);
});

test('calendário: data local, sem horário inventado, cache com validade/assinatura', () => {
  const cal = read('src/components/ReleaseCalendarPage.tsx');
  assert.match(cal, /localDateString/);
  assert.match(cal, /playinfinity_schedule_cache_v3/);
  assert.match(cal, /scheduleCacheMatches/);
  assert.match(read('src/services/favorites.ts'), /SCHEDULE_CACHE_TTL_MS/);
  assert.doesNotMatch(cal, /'8\.5 ★'/);
  const fav = read('src/services/favorites.ts');
  assert.doesNotMatch(fav, /airTime: "22:00"|"8\.0 ★"|match: 85|year: 2024/);
  assert.match(fav, /export function localDateString/);
  // Novos episódios da home também pela data local.
  assert.doesNotMatch(read('src/services/personalRows.ts'), /options\?\.today \|\| new Date\(\)\.toISOString/);
  const picked = personal.selectNewEpisodeCandidates(
    [{ seriesId: 1, tmdbId: 1, seasonNumber: 1, episodeNumber: 2, airDate: '2026-12-15', status: 'today', sourceConfirmed: true }],
    { today: '2026-12-15', history: [], excludeKeys: new Set() },
  );
  assert.equal(picked.length, 1);
});

test('home: hero sem estrelas fixas/nota inventada e lançamentos esvaziam no fim do ciclo', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.doesNotMatch(home, /vote_average\.toFixed\(1\)\) : 4\.8|\["Em Alta", "Destaque"\]/);
  // Rating do hero segue o contrato CatalogItem ("6.9 ★"); number cru
  // derrubava DetailsPage ao clicar em Mais Detalhes.
  assert.match(home, /heroRatingValue\.toFixed\(1\)/);
  assert.doesNotMatch(home, /rating: item\.vote_average \? Number\(item\.vote_average\.toFixed\(1\)\)/);
  assert.match(read('src/services/homeReleaseFeed.ts'), /publish\(true\)/);
  assert.doesNotMatch(read('src/pages/GlobalSearchPage.tsx'), /Mais Buscados/);
});

test('TMDB: gêneros de TV em pt-BR, trailer dub/leg por palavra, memo só 404', () => {
  assert.deepEqual(tmdb.getGenreNames([10759, 10765, 10768]), ['Ação e Aventura', 'Ficção e Fantasia', 'Guerra e Política']);
  const videos = tmdb.rankAndFormatTrailerVideos([
    { site: 'YouTube', key: 'aaaaa1', name: 'Dublin Legend Trailer', type: 'Trailer', iso_639_1: 'en' },
    { site: 'YouTube', key: 'bbbbb2', name: 'Trailer Dublado', type: 'Trailer', iso_639_1: 'pt' },
    { site: 'YouTube', key: 'ccccc3', name: 'Trailer Oficial', type: 'Trailer', iso_639_1: 'pt' },
  ]);
  const byKey = Object.fromEntries(videos.map((v) => [v.key, v]));
  assert.equal(byKey.aaaaa1.isDubbed, false);
  assert.equal(byKey.aaaaa1.isSubtitled, false);
  assert.equal(byKey.bbbbb2.isDubbed, true);
  assert.equal(byKey.ccccc3.isSubtitled, false, 'pt sem marcador não é legendado');
  const src = read('src/services/tmdb.ts');
  assert.match(src, /outcome\.status === 404\) \{\n    \/\/ Só 404 é definitivo/);
  assert.match(src, /vote_count\.gte=10&include_adult=false/);
});

test('favoritos: homônimo numérico não desfavorita em silêncio nem mostra título errado', () => {
  const fav = read('src/services/favorites.ts');
  assert.match(fav, /typeSwap/);
  assert.match(fav, /dynamicItem\.type !== staticItem\.type/);
  assert.match(read('src/pages/DetailsPage.tsx'), /isItemFavorite\(itemId, item\.tmdbId \|\| item\.id, item\.type\)/);
});

test('sino: cache v3 limpa agenda vazia, ontem não vira hoje, troca de conta limpa v3', () => {
  const notifications = read('src/services/notifications.ts');
  assert.match(notifications, /playinfinity_schedule_cache_v3/);
  assert.doesNotMatch(notifications, /playinfinity_schedule_cache_v2/);
  assert.match(notifications, /episodes: Array\.isArray\(episodes\) \? episodes : \[\]/);
  assert.match(notifications, /Diferença por DIA de calendário/);
  assert.match(read('src/utils/safeStorage.ts'), /playinfinity_schedule_cache_v3/);
  assert.match(read('src/App.tsx'), /details-\$\{viewState\.itemData\?\.type/);
});
