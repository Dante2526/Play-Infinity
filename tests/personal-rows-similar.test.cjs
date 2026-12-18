// Itens 1 e 6: fileiras pessoais da Home + "Parecido com esse".
// Lógica pura extraída da produção (strip de tipos do Node, sem bun);
// wiring de Home/Details verificado sobre o fonte real.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const personal = loadProduction('src/services/personalRows.ts', [
  'FINISH_SOON_MAX_REMAINING_SECONDS',
  'FINISH_SOON_MIN_REMAINING_SECONDS',
  'FINISH_SOON_MIN_WATCHED_SECONDS',
  'FINISH_SOON_MIN_PROGRESS_PERCENT',
  'FINISH_SOON_LIMIT',
  'NEW_EPISODES_LIMIT',
  'NEW_EPISODES_MAX_AGE_DAYS',
  'BECAUSE_YOU_WATCHED_LIMIT',
  'BECAUSE_YOU_WATCHED_MIN_SECONDS',
  'normalizePersonalType',
  'personalTitleKey',
  'personalTitleKeys',
  'isPersonalCompleted',
  'personalRemainingSeconds',
  'isMeaningfullyWatched',
  'pickBecauseYouWatchedSeeds',
  'selectFinishSoon',
  'partitionContinueAndFinish',
  'episodeOrder',
  'selectNewEpisodeCandidates',
  'filterPersonalRecommendations',
]);
const { mergeSimilarResults } = loadProduction('src/services/tmdb.ts', ['mergeSimilarResults']);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const movie = (id, currentTime, duration, extra = {}) => ({
  id, tmdbId: id, title: `Filme ${id}`, type: 'movie', currentTime, duration,
  progressPercent: duration ? (currentTime / duration) * 100 : 0, updatedAt: id, ...extra,
});
const series = (id, season, episode, currentTime, duration, extra = {}) => ({
  id, tmdbId: id, title: `Série ${id}`, type: 'series', season, episode,
  currentTime, duration, progressPercent: duration ? (currentTime / duration) * 100 : 0,
  updatedAt: id, ...extra,
});

test('sem histórico: nenhuma fileira pessoal nova', () => {
  assert.deepEqual(personal.pickBecauseYouWatchedSeeds([]), []);
  assert.deepEqual(personal.pickBecauseYouWatchedSeeds(null), []);
  assert.deepEqual(personal.selectFinishSoon([]), []);
  assert.deepEqual(personal.partitionContinueAndFinish([], new Set()), { continueItems: [], finishItems: [] });
  const home = read('src/pages/HomePage.tsx');
  // Gate explícito: favoritos sozinhos não ligam as fileiras.
  assert.match(home, /const hasPersonalHistory = personalHistory\.length > 0;/);
  assert.match(home, /if \(!hasPersonalHistory\) return \[\] as any\[\];/);
  assert.match(home, /hasPersonalHistory \? pickBecauseYouWatchedSeeds/);
});

test('terminar em ~30min: janela, avanço real, concluído fora, ordem por restante', () => {
  const history = [
    movie(1, 4800, 6000), // restam 20 min, 80% -> entra
    movie(2, 3600, 6000), // restam 40 min -> fora (> ~35)
    movie(3, 5700, 6000), // 95% concluído -> fora
    movie(4, 60, 1800), // restam 29 min mas mal começou (3%) -> fora
    series(5, 1, 2, 1500, 2700), // restam 20 min, 55% -> entra
    movie(6, 5400, 6000), // restam 10 min -> entra, primeiro
    movie(7, 5940, 6000, { completed: true }), // marcador -> fora
  ];
  const picked = personal.selectFinishSoon(history);
  // 1 e 5 empatam em 20 min restantes: desempate pelo mais recente (5).
  assert.deepEqual(picked.map((i) => i.id), [6, 5, 1]);
});

test('partição continuar/terminar: nenhum título nas duas fileiras', () => {
  const formatted = [
    { id: 1, tmdbId: 1, mediaType: 'movie', currentTime: 4800, duration: 6000 },
    { id: 2, tmdbId: 2, mediaType: 'movie', currentTime: 600, duration: 6000 },
    { id: 1, tmdbId: 1, mediaType: 'movie', currentTime: 4800, duration: 6000 }, // duplicado
    { id: 3, tmdbId: 3, mediaType: 'series', currentTime: 100, duration: 2700 },
  ];
  const { continueItems, finishItems } = personal.partitionContinueAndFinish(
    formatted, new Set(['movie:1']),
  );
  assert.deepEqual(finishItems.map((i) => i.id), [1]);
  assert.deepEqual(continueItems.map((i) => i.id), [2, 3]);
  const all = [...continueItems, ...finishItems].map((i) => personal.personalTitleKey(i));
  assert.equal(new Set(all).size, all.length);
});

test('porque você assistiu: semente exige assistência real, mais recente primeiro', () => {
  const history = [
    movie(1, 30, 6000, { updatedAt: 300 }), // só amostrou -> fora
    movie(2, 3600, 6000, { updatedAt: 100 }),
    series(3, 1, 1, 2700, 2700, { completed: true, updatedAt: 200 }),
    movie(4, 200, 300, { updatedAt: 400 }), // 66% de título curto -> entra
  ];
  assert.deepEqual(personal.pickBecauseYouWatchedSeeds(history).map((i) => i.id), [4, 3, 2]);
  assert.deepEqual(personal.pickBecauseYouWatchedSeeds(history, 1).map((i) => i.id), [4]);
});

test('novos episódios: lançado, não assistido, à frente do ponteiro, sem duplicar série', () => {
  const today = '2026-12-13';
  const history = [series(10, 2, 3, 1000, 2700), series(11, 1, 5, 2700, 2700, { completed: true })];
  const candidates = [
    { seriesId: 10, tmdbId: 10, seasonNumber: 2, episodeNumber: 4, airDate: '2026-12-12', status: 'released', sourceConfirmed: true },
    { seriesId: 10, tmdbId: 10, seasonNumber: 2, episodeNumber: 5, airDate: '2026-12-13', status: 'today', sourceConfirmed: true },
    { seriesId: 11, tmdbId: 11, seasonNumber: 1, episodeNumber: 6, airDate: '2026-12-12', status: 'released', sourceConfirmed: true }, // próximo do concluído: está no Continuar
    { seriesId: 12, tmdbId: 12, seasonNumber: 1, episodeNumber: 2, airDate: '2026-12-20', status: 'upcoming' },
    { seriesId: 13, tmdbId: 13, seasonNumber: 1, episodeNumber: 2, airDate: '2026-11-01', status: 'released', sourceConfirmed: true }, // >30 dias
    { seriesId: 14, tmdbId: 14, seasonNumber: 1, episodeNumber: 2, airDate: '2026-12-12', status: 'released', sourceConfirmed: true, isWatched: true },
    { seriesId: 15, tmdbId: 15, seasonNumber: 3, episodeNumber: 1, airDate: '2026-12-11', status: 'released', sourceConfirmed: true },
    { seriesId: 16, tmdbId: 16, seasonNumber: 1, episodeNumber: 1, airDate: '2026-12-12', status: 'season_ended' },
  ];
  const picked = personal.selectNewEpisodeCandidates(candidates, {
    history,
    excludeKeys: new Set(['series:11']),
    today,
  });
  // Série 10 uma vez só, episódio mais novo; ordem por data desc.
  assert.deepEqual(picked.map((c) => [c.seriesId, c.episodeNumber]), [[10, 5], [15, 1]]);
});

test('recomendações pessoais: exclui histórico/favoritos e deduplica por tipo+id', () => {
  const items = [
    { id: 1, tmdbId: 1, type: 'movie' },
    { id: 2, tmdbId: 2, type: 'series' },
    { id: 2, tmdbId: 2, type: 'movie' }, // mesmo id, outro tipo: título distinto
    { id: 3, tmdbId: 3, type: 'movie' },
    { id: 3, tmdbId: 3, type: 'movie' },
  ];
  const picked = personal.filterPersonalRecommendations(items, new Set(['movie:1', 'series:2']));
  assert.deepEqual(picked.map((i) => `${i.type}:${i.id}`), ['movie:2', 'movie:3']);
});

test('mergeSimilarResults: recommendations primeiro, sem self/duplicado, com teto', () => {
  const recs = [{ id: 9 }, { id: 2 }, { id: 3 }];
  const similar = [{ id: 3 }, { id: 4 }, { id: 9 }, { id: 5 }];
  assert.deepEqual(mergeSimilarResults(recs, similar, 9).map((i) => i.id), [2, 3, 4, 5]);
  assert.deepEqual(mergeSimilarResults(recs, similar, 9, 2).map((i) => i.id), [2, 3]);
  assert.deepEqual(mergeSimilarResults(null, null, 9), []);
});

test('wiring Home: fileiras, ordem e dedup entre pessoais', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.doesNotMatch(home, /Pra terminar em ~30 min/);
  assert.match(home, /title="Novos episódios das suas séries"/);
  assert.match(home, /Porque você assistiu \$\{becauseRow\.seedTitle\}/);
  assert.doesNotMatch(home, /partitionContinueAndFinish|finishSoonItems/);
  assert.match(home, /excludeKeys: displayedPersonalKeys/);
  assert.match(home, /getFavoriteEpisodeNotifications\(personalFavoriteIds\)/);
  assert.match(home, /fetchDynamicScheduleForFavorites\(historySeriesIds\)/);
  assert.match(home, /getSimilarRecommendations\(seedId, tmdbType\)/);
  assert.match(home, /getSimilarTitles\(seedId, tmdbType\)/);
  // Continuar com tudo em andamento (sem fileira de terminar); no perfil
  // kids a fileira passa pelo kidsFilter (fora dele, lista integral).
  assert.match(home, /items=\{catalogFilter\(personalContinueItems\)\}/);
  // kidsFilter atual: fora do kids devolve a lista integral; dentro,
  // enriquece classificação e aplica o filtro estrito.
  assert.match(home, /if \(!kidsProfile\) return list;/);
  assert.match(home, /\.filter\(\(item: any\) => item && isAllowedForKids\(item\) && isKidsSafe\(item\)\)/);
});

test('wiring Details: Parecido com esse só TMDB, clique abre detalhes', () => {
  const details = read('src/pages/DetailsPage.tsx');
  const tmdb = read('src/services/tmdb.ts');
  assert.match(details, />Parecido com esse</);
  assert.match(details, /getSimilarTitles\(identity\.id, identity\.type\)/);
  // Complemento /similar decidido pós-filtro de fonte, sem corte de 20
  // pré-filtro; desconhecido confirma em lote como a busca.
  assert.match(details, /mergeSimilarResults\(recResults, similar\?\.results, identity\.id, 100\)/);
  assert.match(details, /checkLiveAvailabilityBatch\(\s*chunk\.map/);
  assert.match(details, /getSimilarTitles\(identity\.id, identity\.type, 2\)/);
  assert.match(details, /onClick=\{\(\) => handleSimilarClick\(sim\)\}/);
  assert.match(details, /onItemClick\(sim\.id, sim\)/);
  // Sem preenchimento genérico do catálogo nem ano/nota inventados.
  assert.doesNotMatch(details, /Fallback com outros itens disponíveis/);
  assert.doesNotMatch(details, /'8\.5 ★'/);
  assert.match(tmdb, /\/\$\{type\}\/\$\{id\}\/similar\?language=pt-BR/);
  assert.match(tmdb, /\/\$\{type\}\/\$\{id\}\/recommendations\?language=pt-BR/);
});
