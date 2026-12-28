// Catálogo/favoritos/notificações 2026-12-17: batch estrito por
// episódio, fileira novos episódios com fonte, tombstone de favorito,
// audiência push por perfil/homônimo/backfill, Continue sem episódio
// fantasma, seletor com inconclusivo marcado, Saimo por variante,
// perfil semana local/kids, sino por perfil, corrida de favoritos,
// probe de temporadas completo E1+E2.
// Lógica pura extraída da produção; wiring sobre o fonte real.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const seasonMapping = loadProduction('src/utils/tmdbSourceSeasonMapping.ts', [
  'SEASON_MAPPING_SPECS',
  'buildMapping',
  'mappingFor',
  'SEASON_MAPPINGS',
  'mapTmdbEpisodeToSource',
  'mapTmdbSeasonsToSource',
]);

const personal = loadProduction('src/services/personalRows.ts', [
  'NEW_EPISODES_LIMIT',
  'NEW_EPISODES_MAX_AGE_DAYS',
  'normalizePersonalType',
  'personalTitleKey',
  'episodeOrder',
  'selectNewEpisodeCandidates',
  'resolveConfirmedNextEpisode',
], seasonMapping);

const favorites = loadProduction('src/services/favorites.ts', [
  'FAVORITE_TOMBSTONE_MAX_AGE_MS',
  'FAVORITE_TOMBSTONE_MAX_ENTRIES',
  'mergeFavoriteTimestampMaps',
  'mergeFavoriteIdsWithTombstones',
]);

const audience = loadProduction('server/services/newEpisodeAudience.ts', [
  'extractFcmTokens',
  'idListContains',
  'favoriteTypesFor',
  'isFavoriteInAnyProfile',
  'wantsNewEpisodePush',
  'userWatchesSeries',
  'selectNewEpisodeRecipients',
]);

const watcher = loadProduction('server/services/catalogWatcher.ts', [
  'catalogEpisodeOrder',
  'countEpisodesWithOverlay',
  'parseCatalogWatcherState',
  'detectUpdatedSeries',
]);

const catalogueSources = loadProduction('server/services/catalogueSources.ts', [
  'saimoVariantAudioPriorities',
]);

const integration = loadProduction('src/utils/playerIntegration.ts', [
  'isServerHealthExpired',
  'serverContentEvidence',
  'hasAnyServerContentEvidence',
  'fallbackEligibleServerKeys',
  'inconclusiveFallbackServerKeys',
  'filterVisibleServers',
  'filterServersWithContent',
]);

// ---------------------------------------------------------------- (1) estrito
test('batch estrito: temporada listada não confirma, sonda VIP é do episódio exato', () => {
  const route = read('server/routes/encontreiLookup.ts');
  assert.match(route, /const exactEpisode = req\.body\?\.exactEpisode === true/);
  assert.match(route, /if \(exactEpisode\) return false;/);
  assert.match(route, /checkVipEpisodeState\(item\.id, item\.season \?\? 1, item\.episode \?\? 1\)/);
  assert.match(route, /exactEpisode \? ":exact" : ""/);
  assert.match(route, /\.\.\.\(exactEpisode && type === "tv" \? \{ season, episode \} : \{\}\)/);
  // Cliente de notificação pede estrito e casa S/E na resposta.
  const fav = read('src/services/favorites.ts');
  assert.match(fav, /exactEpisode: true,/);
  assert.match(fav, /Number\(i\.season\) === ep\.seasonNumber/);
  assert.match(fav, /Number\(i\.episode\) === ep\.episodeNumber/);
});

// ---------------------------------------------------------------- (2) fileira
test('novos episódios: sem sourceConfirmed true não entra (via histórico inclusa)', () => {
  const today = '2026-12-17';
  const base = { seriesId: 10, tmdbId: 10, seasonNumber: 2, episodeNumber: 5, airDate: today, status: 'today' };
  const picked = personal.selectNewEpisodeCandidates([
    { ...base },
    { ...base, seriesId: 11, tmdbId: 11, sourceConfirmed: false },
    { ...base, seriesId: 12, tmdbId: 12, sourceConfirmed: true },
  ], { today, history: [], excludeKeys: new Set() });
  assert.deepEqual(picked.map((c) => c.seriesId), [12]);
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /sourceConfirmed: ep\.sourceConfirmed === true,/);
  assert.match(home, /sourceConfirmed: true,\n    \}\)\);/);
});

// ---------------------------------------------------------------- (3) tombstone
test('tombstone: removido não ressuscita; re-favoritado depois volta; legado intacto', () => {
  const removedAt = 1_000_000;
  // Lista velha da nuvem ainda tem o id; tombstone vence sem timestamp novo.
  assert.deepEqual(
    favorites.mergeFavoriteIdsWithTombstones([], [42, 7], { 42: removedAt }, {}),
    [7],
  );
  // Re-favoritou depois da remoção: timestamp maior vence.
  assert.deepEqual(
    favorites.mergeFavoriteIdsWithTombstones([42], [42], { 42: removedAt }, { 42: removedAt + 1 }),
    [42],
  );
  // Sem tombstone: união legada.
  assert.deepEqual(
    favorites.mergeFavoriteIdsWithTombstones([1], [2, 2, '3'], {}, {}).sort(),
    [1, 2, 3],
  );
  // Merge de mapas: maior vence, futuro absurdo é clampado.
  const now = 2_000_000;
  const merged = favorites.mergeFavoriteTimestampMaps({ 1: 100 }, { 1: 200, 2: now + 10 * 86400000 }, now);
  assert.equal(merged[1], 200);
  assert.ok(merged[2] <= now + 86400000);
  const fav = read('src/services/favorites.ts');
  assert.match(fav, /favoritosRemovidosPorPerfil/);
  assert.match(fav, /tombstones\[itemId\] = Date\.now\(\);/);
  assert.match(fav, /mergeFavoriteIdsWithTombstones\(local, remoteFavorites, tombstones, timestamps\)/);
});

// ---------------------------------------------------------------- (4) push
test('audiência: favorito em qualquer perfil recebe; filme homônimo não', () => {
  assert.equal(audience.userWatchesSeries({ favoritosPorPerfil: { kids1: [42] } }, 42), true);
  assert.equal(audience.userWatchesSeries({ favoritosTodosPerfis: [42] }, 42), true);
  // Filme homônimo conhecido, sem evidência de série: fora.
  assert.equal(
    audience.userWatchesSeries({ favoritos: [42], favoritosTipos: { 42: 'movie' } }, 42),
    false,
  );
  assert.equal(
    audience.userWatchesSeries({
      favoritosPorPerfil: { p2: [42] },
      favoritosTiposPorPerfil: { p2: { 42: 'movie' } },
    }, 42),
    false,
  );
  // Série num perfil + filme noutro: recebe.
  assert.equal(
    audience.userWatchesSeries({
      favoritos: [42],
      favoritosTipos: { 42: 'movie' },
      favoritosPorPerfil: { p2: [42] },
      favoritosTiposPorPerfil: { p2: { 42: 'series' } },
    }, 42),
    true,
  );
  // Homônimo mas assiste a série de verdade: recebe.
  assert.equal(
    audience.userWatchesSeries({
      favoritos: [42],
      favoritosTipos: { 42: 'movie' },
      historicoReproducao: { 'series:42:s1e2': {} },
    }, 42),
    true,
  );
  // Legado sem tipo: comportamento histórico.
  assert.equal(audience.userWatchesSeries({ favoritos: [42] }, 42), true);
  const watch = read('server/services/catalogWatcher.ts');
  assert.match(watch, /audienceFields = \["favoritos", "favoritosTodosPerfis", "seriesAssistindo"\]/);
  assert.match(watch, /where\(field, "array-contains", tmdbId\)/);
  const fav = read('src/services/favorites.ts');
  assert.match(fav, /favoritosTodosPerfis: allProfiles/);
  assert.match(fav, /favoritosTiposPorPerfil/);
});

test('watcher: backfill antigo não vira novo; máximo avançando anuncia episódio exato', () => {
  const prev = { counts: { 42: 10 }, maxEpisodes: { 42: { season: 2, episode: 5, order: 200005 } } };
  // Backfill: contagem sobe, máximo igual.
  assert.deepEqual(
    watcher.detectUpdatedSeries(
      { counts: { 42: 14 }, maxEpisodes: { 42: { season: 2, episode: 5, order: 200005 } } },
      prev,
    ),
    [],
  );
  // Episódio novo de verdade.
  assert.deepEqual(
    watcher.detectUpdatedSeries(
      { counts: { 42: 11 }, maxEpisodes: { 42: { season: 2, episode: 6, order: 200006 } } },
      prev,
    ),
    [{ tmdbId: 42, season: 2, episode: 6 }],
  );
  // Série nova sem baseline e legado sem máximo: sem push.
  assert.deepEqual(
    watcher.detectUpdatedSeries(
      { counts: { 9: 3 }, maxEpisodes: { 9: { season: 1, episode: 3, order: 100003 } } },
      { counts: {}, maxEpisodes: {} },
    ),
    [],
  );
  assert.deepEqual(
    watcher.detectUpdatedSeries(
      { counts: { 42: 11 }, maxEpisodes: { 42: { season: 2, episode: 6, order: 200006 } } },
      { counts: { 42: 10 }, maxEpisodes: {} },
    ),
    [],
  );
  // Estado legado (só contagens) e v2 parseiam.
  assert.deepEqual(watcher.parseCatalogWatcherState({ 42: 10 }), { counts: { 42: 10 }, maxEpisodes: {} });
  const v2 = watcher.parseCatalogWatcherState({
    counts: { 42: 11 },
    maxEpisodes: { 42: { season: 2, episode: 6 } },
  });
  assert.equal(v2.maxEpisodes[42].order, 200006);
  // Contagem com máximo a partir de base+overlay, sem dupla contagem.
  const { counts, maxEpisodes } = watcher.countEpisodesWithOverlay(
    [
      { tmdb_id: 42, season: 2, episode: 5, serie_id: 1 },
      { tmdb_id: 42, season: 2, episode: 5, serie_id: 1 },
    ],
    [{ tmdb_id: 42, season: 2, episode: 6, serie_id: 1 }],
  );
  assert.equal(counts[42], 2);
  assert.deepEqual(maxEpisodes[42], { season: 2, episode: 6, order: 200006 });
});

// ---------------------------------------------------------------- (5) Continue
test('próximo episódio confirmado: fim de temporada/série não inventa, rollover certo', () => {
  const seasons = [
    { season_number: 1, episode_count: 10 },
    { season_number: 2, episode_count: 8 },
  ];
  // Meio da temporada com próximo exibido.
  assert.deepEqual(
    personal.resolveConfirmedNextEpisode({
      season: 1, episode: 5, seasons,
      lastEpisodeToAir: { season_number: 1, episode_number: 6 },
    }),
    { season: 1, episode: 6 },
  );
  // Fim da T1 com T2 exibida: rollover rotula T2E1.
  assert.deepEqual(
    personal.resolveConfirmedNextEpisode({
      season: 1, episode: 10, seasons,
      lastEpisodeToAir: { season_number: 2, episode_number: 3 },
    }),
    { season: 2, episode: 1 },
  );
  // Fim da série: sem próximo.
  assert.equal(
    personal.resolveConfirmedNextEpisode({
      season: 2, episode: 8, seasons,
      lastEpisodeToAir: { season_number: 2, episode_number: 8 },
    }),
    null,
  );
  // Próximo anunciado mas não exibido: sem próximo confirmado.
  assert.equal(
    personal.resolveConfirmedNextEpisode({
      season: 1, episode: 6, seasons,
      lastEpisodeToAir: { season_number: 1, episode_number: 6 },
    }),
    null,
  );
  // Sem dados: inconclusivo (card fica concluído, não inventa).
  assert.equal(
    personal.resolveConfirmedNextEpisode({ season: 1, episode: 6, seasons: [] }),
    undefined,
  );
  assert.equal(
    personal.resolveConfirmedNextEpisode({ season: 1, episode: 6, seasons, seriesStatus: 'Returning Series' }),
    undefined,
  );
  // Série encerrada usa contagens finais.
  assert.deepEqual(
    personal.resolveConfirmedNextEpisode({ season: 1, episode: 10, seasons, seriesStatus: 'Ended' }),
    { season: 2, episode: 1 },
  );
  const home = read('src/pages/HomePage.tsx');
  assert.doesNotMatch(home, /completed && item\.episode \? item\.episode \+ 1/);
  assert.match(home, /resolveConfirmedNextEpisode\(/);
  assert.match(home, /- Concluído`/);
});

// ---------------------------------------------------------------- (6) seletor
test('seletor: só confirmado; inconclusivo fora do seletor e da cascata normal', () => {
  const servers = [
    { key: 'srv_byse', badge: 'HLS' },
    { key: 'srv_vidara', badge: 'Vidara 1080p' },
    { key: 'srv_lulu', badge: 'Lulu 1080p' },
    { key: 'srv_watchplay', badge: 'WatchPlayer Oficial' },
  ];
  const hints = { srv_byse: { listed: true }, srv_lulu: { listed: false } };
  const health = { srv_vidara: { state: 'unknown' } };
  const visible = integration.filterServersWithContent(servers, 'srv_byse', hints, health);
  assert.deepEqual(visible.map((s) => s.key), ['srv_byse'], 'inconclusivo não é item de seletor');
  // Cascata normal idem; inconclusivo só como último recurso interno.
  assert.deepEqual(
    integration.fallbackEligibleServerKeys(servers.map((s) => s.key), hints, health),
    ['srv_byse'],
  );
  assert.deepEqual(
    integration.inconclusiveFallbackServerKeys(servers.map((s) => s.key), hints, health),
    ['srv_vidara'],
  );
  // Sem evidência nenhuma: seletor só com o ativo, sem lista cega.
  const blind = integration.filterServersWithContent(servers, 'srv_byse', {}, {});
  assert.deepEqual(blind.map((s) => s.key), ['srv_byse']);
});

// ---------------------------------------------------------------- (7) Saimo
test('Saimo: áudio por variante HLS/MP4, não pelo título', () => {
  // Dublado só MP4, legendado só HLS.
  assert.deepEqual(
    catalogueSources.saimoVariantAudioPriorities(
      ['https://cdn.exemplo/dub.mp4'],
      ['https://cdn.exemplo/leg.m3u8'],
    ),
    { hls: 2, mp4: 0 },
  );
  assert.deepEqual(
    catalogueSources.saimoVariantAudioPriorities(['https://embedplayer2.xyz/x'], []),
    { hls: 0, mp4: null },
  );
  assert.deepEqual(catalogueSources.saimoVariantAudioPriorities([], []), { hls: null, mp4: null });
});

// ---------------------------------------------------------------- (8)(9)(10) wiring
test('perfil: semana em data local com filtro kids; corrida com token', () => {
  const profile = read('src/pages/UserProfilePage.tsx');
  assert.match(profile, /const todayStr = localDateString\(\);/);
  assert.doesNotMatch(profile, /toISOString\(\)\.split\('T'\)\[0\]/);
  assert.match(profile, /kidsVisibleSeriesIds/);
  assert.match(profile, /favoriteResolveTokenRef/);
  const favPage = read('src/pages/FavoritesPage.tsx');
  assert.match(favPage, /favoriteResolveTokenRef/);
  assert.match(favPage, /resolveFavoritesGuarded/);
});

test('sino: badge kids, lidas por perfil, throttle por escopo', () => {
  const notif = read('src/services/notifications.ts');
  assert.match(notif, /filterKidsVisibleNotifications/);
  assert.match(notif, /scopedStorageKey\(READ_NOTIFICATIONS_STORAGE_KEY, profileId\)/);
  assert.match(notif, /readNotificationsPorPerfil/);
  assert.match(notif, /dynamicSyncInFlight = new Set/);
  assert.match(notif, /dynamicSyncLastTime\.get\(scope\)/);
  assert.doesNotMatch(notif, /let isSyncingDynamicSchedule/);
  const app = read('src/App.tsx');
  assert.match(app, /filterKidsVisibleNotifications\(notifs, getAllCatalogItems\(\)\)/);
  assert.match(app, /applyRemoteReadNotifications\(data\)/);
  assert.match(app, /getVisibleEpisodeNotifications\(favIds\)/);
  const modal = read('src/components/NotificationModal.tsx');
  assert.match(modal, /filterKidsVisibleNotifications\(list, getAllCatalogItems\(\)\)/);
});

// ---------------------------------------------------------------- (11) probe temporadas
test('probe de temporadas: todas as candidatas, concorrência/deadline, E1+E2', () => {
  const route = read('server/routes/encontreiLookup.ts');
  assert.doesNotMatch(route, /seasonsToProbe = candidateSeasons\.filter\([\s\S]{0,120}?\)\.slice\(0, 4\)/);
  assert.match(route, /mapWithConcurrency\(seasonsToProbe, 4/);
  assert.match(route, /deadlineMs/);
  assert.match(route, /probeEpisode\(season, 2\)/);
  assert.match(route, /completed\.size === seasonsToProbe\.length/);
});
