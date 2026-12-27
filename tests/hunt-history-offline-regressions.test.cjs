/**
 * Regressões histórico/offline (hunt 2026-12-15): orçamento de bytes,
 * tombstone sem renovação, bloqueio permanente, watched diff, legado
 * não-mapa, maratona offline com buraco, download honesto, smart por
 * dono, guest/kids e scrub. Determinístico, sem bun: funções puras
 * reais via _prod-extract + asserts de fiação na fonte.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const NOW = 1_800_000_000_000;

// ---------------------------------------------------------------- item 5
const prefs = loadProduction('src/utils/playerPrefs.ts', ['nextEpisodeTarget']);

test('offline: virada de temporada com buraco vai ao primeiro baixado', () => {
  assert.deepEqual(
    prefs.nextEpisodeTarget({
      season: 1, episode: 10, episodeNumbers: [10], availableSeasons: [1, 2],
      offlineIndex: { 1: [10], 2: [3, 4] },
    }),
    { season: 2, episode: 3, isNextSeason: true },
  );
  assert.deepEqual(
    prefs.nextEpisodeTarget({
      season: 2, episode: 3, episodeNumbers: [3, 4], availableSeasons: [2],
      offlineIndex: { 2: [3, 5] },
    }),
    { season: 2, episode: 5, isNextSeason: false },
  );
  // Sem próximo baixado: null (sem countdown p/ episódio inexistente).
  assert.equal(prefs.nextEpisodeTarget({
    season: 2, episode: 5, episodeNumbers: [5, 6], availableSeasons: [2, 3],
    offlineIndex: { 2: [5] },
  }), null);
  // Sem índice offline: comportamento histórico.
  assert.deepEqual(
    prefs.nextEpisodeTarget({ season: 1, episode: 10, episodeNumbers: [10], availableSeasons: [1, 2] }),
    { season: 2, episode: 1, isNextSeason: true },
  );
});

// ---------------------------------------------------------------- itens 2/4/8/9/14
const history = loadProduction('src/services/playbackHistory.ts', [
  'MAX_HISTORY_CLOUD_BYTES',
  'MAX_HISTORY_GLOBAL_CLOUD_BYTES',
  'MIN_HISTORY_PROFILE_CLOUD_BYTES',
  'HISTORY_ENTRY_OVERHEAD_BYTES',
  'capHistoryString',
  'utf8ByteLength',
  'sanitizeForFirestore',
  'historyCloudItem',
  'estimateHistoryEntryBytes',
  'estimateDeletedStoreBytes',
  'estimateHistoryStoreBytes',
  'planGlobalHistoryByteTargets',
  'preserveTombstoneTimestamp',
  'stableStringify',
  'historyPayloadSignature',
  'shouldRetryAfterPermanentBlock',
  'completedMovieTombstones',
], {
  sanitizeProfileId: (id) => String(id || 'principal'),
  historyCloudPayload: (store) => store,
});

test('bytes: UTF-8 real + overhead, strings com teto', () => {
  assert.equal(history.utf8ByteLength('abc'), 3);
  assert.equal(history.utf8ByteLength('ação'), 6); // ç/ã = 2 bytes cada
  assert.equal(history.utf8ByteLength('🎬'), 4);
  assert.equal(history.capHistoryString('x'.repeat(500), 300).length, 300);
  assert.equal(history.capHistoryString(42, 300), undefined);
  const item = { id: 1, title: 'Título 🎬'.repeat(100), type: 'movie', playerUrl: 'u'.repeat(5000) };
  const cloud = history.historyCloudItem(item);
  assert.ok(cloud.title.length <= 300);
  assert.ok(cloud.playerUrl.length <= 2048);
  const bytes = history.estimateHistoryEntryBytes('movie:1', item);
  assert.ok(bytes > history.HISTORY_ENTRY_OVERHEAD_BYTES);
  assert.ok(bytes < 4000, `payload enxuto, não o item gigante (${bytes})`);
});

test('orçamento global: inativo encolhe primeiro, ativo protegido', () => {
  assert.deepEqual(history.planGlobalHistoryByteTargets({ a: 100, b: 100 }, 'a', 450, 30), {});
  const targets = history.planGlobalHistoryByteTargets(
    { principal: 150_000, crianca: 150_000, outro: 150_000, extra: 150_000 },
    'principal',
  );
  // Total 600k > 450k: excesso sai dos inativos, ativo intacto.
  assert.equal(targets.principal, undefined);
  const sum = 150_000 + (targets.crianca ?? 150_000) + (targets.outro ?? 150_000) + (targets.extra ?? 150_000);
  assert.ok(sum <= history.MAX_HISTORY_GLOBAL_CLOUD_BYTES, `soma ${sum}`);
  for (const pid of ['crianca', 'outro', 'extra']) {
    if (targets[pid] !== undefined) assert.ok(targets[pid] >= history.MIN_HISTORY_PROFILE_CLOUD_BYTES);
  }
});

test('tombstone: repetição preserva o primeiro, rewatch renova', () => {
  assert.equal(history.preserveTombstoneTimestamp(1000, 900, NOW), 1000);
  assert.equal(history.preserveTombstoneTimestamp(1000, 1000, NOW), 1000);
  assert.equal(history.preserveTombstoneTimestamp(undefined, 900, NOW), NOW);
  // Item mais novo que o tombstone (rewatch removido de novo): novo carimbo.
  assert.equal(history.preserveTombstoneTimestamp(1000, 2000, NOW), NOW);
  // Relógio futuro não força renovação.
  assert.equal(history.preserveTombstoneTimestamp(NOW, NOW + 999_999, NOW), NOW);
});

test('permanente: save de play não rearma; encolher/manual rearma', () => {
  const block = { profileId: 'principal', codeClass: 'failed-precondition', bytes: 1000, hash: 'a' };
  assert.equal(history.shouldRetryAfterPermanentBlock(block, { bytes: 1000, hash: 'b' }), false);
  assert.equal(history.shouldRetryAfterPermanentBlock(block, { bytes: 1200, hash: 'b' }), false);
  assert.equal(history.shouldRetryAfterPermanentBlock(block, { bytes: 999, hash: 'b' }), true);
  assert.equal(history.shouldRetryAfterPermanentBlock(block, { bytes: 1200, hash: 'b' }, true), true);
  assert.equal(history.shouldRetryAfterPermanentBlock(null, { bytes: 1200, hash: 'b' }), true);
  const sig = history.historyPayloadSignature(
    { 'movie:1': { id: 1, title: 'Ação', type: 'movie' } },
    { 'movie:2': 123 },
  );
  assert.ok(sig.bytes > 0 && typeof sig.hash === 'string');
});

test('filme concluído deriva do tombstone (legado só-número incluso)', () => {
  assert.deepEqual(
    history.completedMovieTombstones({ 'movie:7': 100, 9: 200, 'tv:7:1:1': 300, 'movie:8': 0 }),
    { 'movie:7': 100, 'movie:9': 200 },
  );
});

test('fiação histórico: legado não-mapa migra 1x, poda inativo no fetch', () => {
  const src = read('src/services/playbackHistory.ts');
  assert.match(src, /needsFullMigration/);
  assert.match(src, /playbackHistory: deleteField\(\)/);
  assert.match(src, /new FieldPath\("playbackHistory"\)/);
  assert.match(src, /planGlobalHistoryByteTargets\(remoteBytesByProfile/);
  assert.match(src, /remoteBytesByProfile/);
  assert.match(src, /preserveTombstoneTimestamp\(/);
  assert.match(src, /!shouldRetryAfterPermanentBlock\(/);
  assert.match(src, /capHistoryString\(raw\.title, 300\)/);
});

// ---------------------------------------------------------------- item 3
const watched = loadProduction('src/services/watchedEpisodes.ts', [
  'MAX_WATCHED_CLOUD_BYTES',
  'stableStringify',
  'diffWatchedCloudMaps',
  'shouldRetryAfterPermanentWatchedBlock',
  'estimateWatchedEntryBytes',
  'estimateWatchedStoreBytes',
]);

test('watched: diff apaga podado, teto de bytes, bloqueio permanente', () => {
  const diff = watched.diffWatchedCloudMaps(
    { '1_s1_e1': true, '1_s1_e2': true, '1_s1_e3': false },
    { '1_s1_e1': true, '1_s1_e2': false },
  );
  assert.deepEqual(diff.set, { '1_s1_e2': false });
  assert.deepEqual(diff.deleteKeys, ['1_s1_e3']);
  assert.ok(watched.estimateWatchedEntryBytes('123_s1_e1') > 56);
  const big = { values: {}, meta: {} };
  for (let i = 1; i <= 4000; i++) big.values[`999_s1_e${i}`] = true;
  assert.ok(watched.estimateWatchedStoreBytes(big) > watched.MAX_WATCHED_CLOUD_BYTES);
  const block = { profileId: 'principal', codeClass: 'x', bytes: 500, hash: 'a' };
  assert.equal(watched.shouldRetryAfterPermanentWatchedBlock(block, { bytes: 500, hash: 'b' }), false);
  assert.equal(watched.shouldRetryAfterPermanentWatchedBlock(block, { bytes: 400, hash: 'b' }), true);
  const src = read('src/services/watchedEpisodes.ts');
  assert.match(src, /deleteField\(\)/);
  assert.match(src, /new FieldPath\(\.\.\.basePath, key\)/);
  assert.match(src, /remoteOverCap/);
  assert.match(src, /getAllWatchedEpisodesForProfile/);
});

// ---------------------------------------------------------------- itens 6/13
const downloads = loadProduction('src/services/downloadService.ts', [
  'sanitizeDownloadFileName',
  'isValidSubtitleVtt',
  'subtitleBlobIdFor',
]);

test('download: nome honesto e VTT válido', () => {
  assert.equal(downloads.sanitizeDownloadFileName('Filme Teste'), 'Filme.Teste.mp4');
  assert.equal(
    downloads.sanitizeDownloadFileName('Série', 1, 2, { audio: 'leg' }),
    'Série.S01E02.Legendado.mp4',
  );
  assert.equal(
    downloads.sanitizeDownloadFileName('Filme', undefined, undefined, { audio: 'dub', quality: '720p' }),
    'Filme.720p.Dublado.mp4',
  );
  assert.equal(
    downloads.sanitizeDownloadFileName('Filme', undefined, undefined, { quality: '9999p' }),
    'Filme.mp4',
  );
  assert.equal(downloads.isValidSubtitleVtt('WEBVTT\n\n00:00.000 --> 00:01.000\nOi'), true);
  assert.equal(downloads.isValidSubtitleVtt('<html>erro</html>'), false);
  assert.equal(downloads.subtitleBlobIdFor('tv:1:1:2'), 'tv:1:1:2:subtitle');
});

test('fiação download: sem progresso fake, queued/external, VTT junto', () => {
  const src = read('src/services/downloadService.ts');
  assert.doesNotMatch(src, /activeDownloadTimer|totalDuration = 4200|simulação acelerada/);
  assert.match(src, /"queued" \| "retrying" \| "starting" \| "downloading" \| "external"/);
  assert.match(src, /Aguardando na fila/);
  assert.match(src, /Download iniciado no navegador/);
  assert.match(src, /getActiveDownloads/);
  assert.match(src, /saveOfflineSubtitleFor/);
  assert.match(src, /resolveOfflineSubtitleUrl/);
  assert.match(src, /isAnime\?: boolean/);
  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /Aguardando na fila/);
  assert.match(page, /!!item\.isAnime/);
  assert.doesNotMatch(page, /Transferindo via MixDrop/);
  const lookup = read('src/hooks/useSubtitleLookup.ts');
  // Lookup usa a versao com metadados (fps/versao/offset — item 29),
  // nao a que devolve so a URL.
  assert.match(lookup, /resolveOfflineSubtitle\(\{/);
  assert.doesNotMatch(lookup, /resolveOfflineSubtitleUrl/);
  assert.match(lookup, /navigator\.onLine === false/);
});

// ---------------------------------------------------------------- itens 10/14
const smart = loadProduction('src/services/smartDownloadLogic.ts', [
  'DEFAULT_OFFLINE_PREFS',
  'SMART_ATTEMPT_COOLDOWN_MS',
  'nextEpisodeCandidates',
  'normalizeOfflinePrefs',
  'planSmartDownloads',
  'normalizeTravelQueue',
]);
const prefsDelete = smart.normalizeOfflinePrefs({
  smartNextEpisode: true, deleteWatchedDownloads: true,
});
const ep = (season, episode, extra = {}) => ({
  id: `tv:42:${season}:${episode}`, tmdbId: 42, title: 'Série', type: 'series',
  season, episode, hasOfflineBlob: true, blobSize: 600 * 1024 * 1024,
  timestamp: NOW - 10_000, ...extra,
});

test('smart por dono: assistido de outro perfil não apaga nem enfileira', () => {
  const plan = smart.planSmartDownloads({
    prefs: prefsDelete,
    downloads: [ep(1, 5, { profileId: 'crianca' })],
    watchedKeys: ['42_s1_e5'],
    watchedByProfile: { principal: ['42_s1_e5'], crianca: [] },
    completedByProfile: { principal: [], crianca: [] },
    activeProfileId: 'principal',
    now: NOW,
  });
  assert.deepEqual(plan.deleteIds, []);
  assert.equal(plan.queue.length, 0);
  // Dono assistiu: apaga e enfileira o próximo dele.
  const own = smart.planSmartDownloads({
    prefs: prefsDelete,
    downloads: [ep(1, 5, { profileId: 'crianca', isAnime: true, audio: 'leg' })],
    watchedKeys: [],
    watchedByProfile: { crianca: ['42_s1_e5'] },
    completedByProfile: { crianca: [] },
    activeProfileId: 'principal',
    now: NOW,
  });
  assert.deepEqual(own.deleteIds, ['tv:42:1:5']);
  assert.equal(own.queue.length, 1);
  assert.equal(own.queue[0].profileId, 'crianca');
  assert.equal(own.queue[0].isAnime, true);
  assert.equal(own.queue[0].audio, 'leg');
});

test('smart: filme concluído (tombstone) apaga; re-download depois não', () => {
  const movie = {
    id: 'movie:7', tmdbId: 7, title: 'Filme', type: 'movie',
    hasOfflineBlob: true, timestamp: NOW - 20_000, profileId: 'principal',
  };
  const plan = smart.planSmartDownloads({
    prefs: prefsDelete,
    downloads: [movie],
    watchedKeys: [],
    watchedByProfile: { principal: [] },
    completedByProfile: { principal: ['movie:7'] },
    completedAtByProfile: { principal: { 'movie:7': NOW - 10_000 } },
    activeProfileId: 'principal',
    now: NOW,
  });
  assert.deepEqual(plan.deleteIds, ['movie:7']);
  // Baixou de novo DEPOIS de concluir (reassistir): não some na hora.
  const again = smart.planSmartDownloads({
    prefs: prefsDelete,
    downloads: [{ ...movie, timestamp: NOW - 5_000 }],
    watchedKeys: [],
    watchedByProfile: { principal: [] },
    completedByProfile: { principal: ['movie:7'] },
    completedAtByProfile: { principal: { 'movie:7': NOW - 10_000 } },
    activeProfileId: 'principal',
    now: NOW,
  });
  assert.deepEqual(again.deleteIds, []);
});

test('fiação smart: união de perfis e conclusão por tombstone', () => {
  const src = read('src/services/smartDownloads.ts');
  assert.match(src, /knownProfileIds/);
  assert.match(src, /completedMovieTombstones\(getDeletedHistoryForProfile/);
  assert.match(src, /watchedByProfile/);
  assert.match(src, /active\.status === "queued"/);
  assert.doesNotMatch(src, /getPlaybackHistory\(\)/);
});

// ---------------------------------------------------------------- itens 1/7/11/12
const scrub = loadProduction('src/hooks/useProgressScrubber.ts', ['shouldCommitScrub']);

test('scrub: só commita na mesma identidade', () => {
  assert.equal(scrub.shouldCommitScrub('1:tv:1:2', '1:tv:1:2'), true);
  assert.equal(scrub.shouldCommitScrub('1:tv:1:2', '1:tv:1:3'), false);
  assert.equal(scrub.shouldCommitScrub(null, '1:tv:1:2'), false);
});

test('fiação modal: kids no switchTitle, offline countdown/cache, guest', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /isAllowedForKids\(\{/);
  assert.match(modal, /extractTmdbCertification\(details\)/);
  assert.match(modal, /não está disponível no perfil criança/);
  assert.doesNotMatch(modal, /if \(!isOpen \|\| !isSeries \|\| error \|\| isOfflineMediaRef\.current\) return;/);
  assert.match(modal, /readEpisodeSegmentsCache\(markerQuery\)/);
  // Rodada reprodução 2026-12-15: índice offline presente mesmo vazio ({} = sem próximo baixado, nunca alvo online)
  assert.match(modal, /offlineIndex: offlineIndex \?\? \{\}/);
  assert.match(modal, /handleSeasonChange\(target\.season, target\.episode\)/);
  assert.match(modal, /onOfflineEpisode:/);
  assert.match(modal, /watchPartyGuest=\{watchParty\.role === "guest"\}/);
  assert.match(modal, /offlineNextEpisode=/);
  assert.match(modal, /srv_download/);
  assert.match(modal, /isPartyGuest/);
});

test('fiação navegação/skin: fonte Download, voz e save do guest', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /setSelectedServerKey\("srv_download"\)/);
  assert.match(nav, /onOfflineEpisode\?\.\(targetSeason, targetEpisode\)/);
  assert.match(nav, /suppressWatchedMarking/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /watchPartyGuest\?: boolean/);
  assert.match(skin, /offlineNextEpisode\?:/);
  assert.match(skin, /if \(watchPartyGuestRef\.current\) return;/);
  assert.match(skin, /'AUDIO_DUBBED', 'AUDIO_SUBTITLED', 'SET_SPEED'/);
  assert.match(skin, /onSeasonChange\(nextEpisode\.seasonNumber, nextEpisode\.episode_number, \{ autoplayIntent: true \}\)/);
});
