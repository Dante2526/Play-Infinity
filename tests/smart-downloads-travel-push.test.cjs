/**
 * Itens 5/7/8 — download inteligente, modo viagem, push direcionado.
 * Determinístico e sem bun/esbuild: extrai as funções PURAS reais de
 * produção via _prod-extract (se a lógica mudar, o teste quebra).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const logic = loadProduction('src/services/smartDownloadLogic.ts', [
  'DEFAULT_OFFLINE_PREFS',
  'TRAVEL_WARN_BEFORE_MS',
  'SMART_ATTEMPT_COOLDOWN_MS',
  'DEFAULT_EPISODE_BYTES',
  'STORAGE_RESERVE_BYTES',
  'OFFLINE_TELEMETRY_EVENTS',
  'normalizeOfflinePrefs',
  'evaluateAutoDownloadGate',
  'nextEpisodeCandidates',
  'planSmartDownloads',
  'travelExpiryFrom',
  'travelItemStatus',
  'planTravelQueue',
  'normalizeTravelQueue',
  'seriesIdsFromWatching',
  'bumpAggregateCounter',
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

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

// ---------------------------------------------------------------- (5) prefs
test('prefs: estado antigo/ausente cai nos defaults retrocompatíveis', () => {
  assert.deepEqual(logic.normalizeOfflinePrefs(null), {
    smartNextEpisode: true,
    deleteWatchedDownloads: false,
    newEpisodePush: true,
    travelValidityDays: 30,
  });
  assert.deepEqual(logic.normalizeOfflinePrefs({ newEpisodePush: false }), {
    smartNextEpisode: true,
    deleteWatchedDownloads: false,
    newEpisodePush: false,
    travelValidityDays: 30,
  });
  assert.equal(logic.normalizeOfflinePrefs({ travelValidityDays: 999 }).travelValidityDays, 30);
  assert.equal(logic.normalizeOfflinePrefs({ travelValidityDays: 15 }).travelValidityDays, 15);
});

// ---------------------------------------------------------------- (5) portão
test('portão: só Wi-Fi/ethernet comprovado libera download automático', () => {
  const base = { online: true, isNative: true, connectionType: 'wifi' };
  assert.deepEqual(logic.evaluateAutoDownloadGate(base), { allowed: true, reason: 'ok' });
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, connectionType: 'ethernet' }).allowed, true);
  // 4G rápido continua sendo rede móvel: nunca gasta o plano do cliente.
  assert.deepEqual(
    logic.evaluateAutoDownloadGate({ ...base, connectionType: 'cellular', effectiveType: '4g' }),
    { allowed: false, reason: 'not-wifi' },
  );
  // Tipo desconhecido não prova Wi-Fi.
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, connectionType: null }).reason, 'not-wifi');
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, connectionType: undefined }).reason, 'not-wifi');
});

test('portão: saveData, offline, web e conexão lenta bloqueiam', () => {
  const base = { online: true, isNative: true, connectionType: 'wifi' };
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, saveData: true }).reason, 'save-data');
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, online: false }).reason, 'offline');
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, isNative: false }).reason, 'not-native');
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, effectiveType: '2g' }).reason, 'slow-connection');
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, downloadInProgress: true }).reason, 'busy');
});

test('portão: espaço livre precisa caber episódio + reserva', () => {
  const base = { online: true, isNative: true, connectionType: 'wifi' };
  const ep = 700 * 1024 * 1024;
  assert.equal(
    logic.evaluateAutoDownloadGate({ ...base, estimatedBytes: ep, storageFreeBytes: ep }).reason,
    'no-space',
  );
  assert.equal(
    logic.evaluateAutoDownloadGate({
      ...base,
      estimatedBytes: ep,
      storageFreeBytes: ep + logic.STORAGE_RESERVE_BYTES,
    }).allowed,
    true,
  );
  // Estimativa desconhecida não bloqueia (download existente já falha seguro).
  assert.equal(logic.evaluateAutoDownloadGate({ ...base, storageFreeBytes: null }).allowed, true);
});

// ---------------------------------------------------------------- (5) plano
const prefsOn = logic.normalizeOfflinePrefs({ smartNextEpisode: true, deleteWatchedDownloads: false });
const epDownload = (season, episode, extra = {}) => ({
  id: `tv:42:${season}:${episode}`,
  tmdbId: 42,
  title: 'Série Teste',
  type: 'series',
  season,
  episode,
  hasOfflineBlob: true,
  blobSize: 600 * 1024 * 1024,
  ...extra,
});

test('plano: episódio baixado e assistido enfileira o próximo (E+1, depois S+1E1)', () => {
  const plan = logic.planSmartDownloads({
    prefs: prefsOn,
    downloads: [epDownload(1, 5)],
    watchedKeys: ['42_s1_e5'],
    now: NOW,
  });
  assert.equal(plan.queue.length, 1);
  assert.deepEqual(plan.queue[0].candidates, [
    { season: 1, episode: 6 },
    { season: 2, episode: 1 },
  ]);
  assert.equal(plan.deleteIds.length, 0);
});

test('plano: não enfileira se não assistiu, se já baixou o próximo ou se já assistiu o próximo', () => {
  const naoAssistiu = logic.planSmartDownloads({
    prefs: prefsOn, downloads: [epDownload(1, 5)], watchedKeys: [], now: NOW,
  });
  assert.equal(naoAssistiu.queue.length, 0);

  const jaBaixou = logic.planSmartDownloads({
    prefs: prefsOn,
    downloads: [epDownload(1, 5), epDownload(1, 6)],
    watchedKeys: ['42_s1_e5'],
    now: NOW,
  });
  assert.equal(jaBaixou.queue.length, 0); // semente avança p/ E6, que não foi assistido

  const jaAssistiuProximo = logic.planSmartDownloads({
    prefs: prefsOn,
    downloads: [epDownload(1, 5)],
    watchedKeys: ['42_s1_e5', '42_s1_e6'],
    now: NOW,
  });
  assert.deepEqual(jaAssistiuProximo.queue[0].candidates, [{ season: 2, episode: 1 }]);
});

test('plano: preferência desligada não enfileira; cooldown segura nova tentativa', () => {
  const desligado = logic.planSmartDownloads({
    prefs: logic.normalizeOfflinePrefs({ smartNextEpisode: false }),
    downloads: [epDownload(1, 5)],
    watchedKeys: ['42_s1_e5'],
    now: NOW,
  });
  assert.equal(desligado.queue.length, 0);

  const cooldown = logic.planSmartDownloads({
    prefs: prefsOn,
    downloads: [epDownload(1, 5)],
    watchedKeys: ['42_s1_e5'],
    attempts: { 'tv:42:1:6': NOW - 60 * 1000 },
    now: NOW,
  });
  assert.equal(cooldown.queue.length, 0);

  const aposCooldown = logic.planSmartDownloads({
    prefs: prefsOn,
    downloads: [epDownload(1, 5)],
    watchedKeys: ['42_s1_e5'],
    attempts: { 'tv:42:1:6': NOW - logic.SMART_ATTEMPT_COOLDOWN_MS - 1 },
    now: NOW,
  });
  assert.equal(aposCooldown.queue.length, 1);
});

test('plano: apagar assistido só com opt-in, e a semente sobrevive ao apagar', () => {
  const prefsDelete = logic.normalizeOfflinePrefs({
    smartNextEpisode: true,
    deleteWatchedDownloads: true,
  });
  const plan = logic.planSmartDownloads({
    prefs: prefsDelete,
    downloads: [
      epDownload(1, 5),
      { id: 'movie:7', tmdbId: 7, title: 'Filme', type: 'movie', hasOfflineBlob: true },
      epDownload(1, 4),
    ],
    watchedKeys: ['42_s1_e5', '42_s1_e4'],
    completedKeys: ['movie:7'],
    now: NOW,
  });
  assert.deepEqual(plan.deleteIds.sort(), ['movie:7', 'tv:42:1:4', 'tv:42:1:5']);
  // Sem o download (apagado), a semente salva continua gerando o próximo.
  const depois = logic.planSmartDownloads({
    prefs: prefsDelete,
    downloads: [],
    watchedKeys: ['42_s1_e5'],
    seeds: plan.seeds,
    now: NOW,
  });
  assert.equal(depois.queue.length, 1);
  assert.equal(depois.queue[0].episode, 6);
});

test('nextEpisodeCandidates: entrada inválida não gera candidato', () => {
  assert.deepEqual(logic.nextEpisodeCandidates(0, 1), []);
  assert.deepEqual(logic.nextEpisodeCandidates(1, 0), []);
  assert.deepEqual(logic.nextEpisodeCandidates(3, 10), [
    { season: 3, episode: 11 },
    { season: 4, episode: 1 },
  ]);
});

// ---------------------------------------------------------------- (7) viagem
const travelItem = (extra = {}) => ({
  id: 'tv:42:1:5',
  tmdbId: 42,
  title: 'Série Teste',
  type: 'series',
  season: 1,
  episode: 5,
  addedAt: NOW - 40 * DAY,
  validityDays: 30,
  readyAt: NOW - 40 * DAY,
  expiresAt: NOW - 10 * DAY,
  ...extra,
});

test('viagem: status por validade (pronto, vencendo, expirado, fila)', () => {
  assert.equal(logic.travelItemStatus(travelItem({ expiresAt: NOW + 20 * DAY }), NOW, true, false), 'ready');
  assert.equal(logic.travelItemStatus(travelItem({ expiresAt: NOW + 2 * DAY }), NOW, true, false), 'expiring');
  assert.equal(logic.travelItemStatus(travelItem({ expiresAt: NOW - DAY }), NOW, true, false), 'expired');
  assert.equal(logic.travelItemStatus(travelItem({ expiresAt: undefined, readyAt: undefined }), NOW, false, false), 'queued');
  assert.equal(logic.travelItemStatus(travelItem(), NOW, false, true), 'downloading');
  assert.equal(logic.travelExpiryFrom(NOW, 15), NOW + 15 * DAY);
  assert.equal(logic.travelExpiryFrom(NOW, 0), NOW + 30 * DAY);
});

test('viagem: plano expira com blob, avisa 1x/dia, renova e enfileira pendente', () => {
  const items = [
    travelItem({ id: 'tv:1:1:1', tmdbId: 1, expiresAt: NOW - DAY }), // expirado c/ blob
    travelItem({ id: 'tv:2:1:1', tmdbId: 2, expiresAt: NOW + 2 * DAY }), // vencendo, sem aviso
    travelItem({ id: 'tv:3:1:1', tmdbId: 3, expiresAt: NOW + 2 * DAY, warnedAt: NOW - 3600e3 }), // já avisado hoje
    travelItem({ id: 'tv:4:1:1', tmdbId: 4, expiresAt: undefined, readyAt: undefined }), // fila
    travelItem({ id: 'tv:5:1:1', tmdbId: 5, expiresAt: NOW + 20 * DAY }), // pronto
  ];
  const plan = logic.planTravelQueue({
    items,
    offlineReady: { 'tv:1:1:1': true, 'tv:2:1:1': true, 'tv:3:1:1': true, 'tv:5:1:1': true },
    now: NOW,
  });
  assert.deepEqual(plan.expireIds, ['tv:1:1:1']);
  assert.deepEqual(plan.warnIds, ['tv:2:1:1']);
  assert.deepEqual(plan.renewIds.sort(), ['tv:1:1:1', 'tv:2:1:1', 'tv:3:1:1']);
  assert.deepEqual(plan.pendingIds, ['tv:4:1:1']);
});

test('viagem: fila antiga/corrompida normaliza sem quebrar', () => {
  assert.deepEqual(logic.normalizeTravelQueue(null), []);
  assert.deepEqual(logic.normalizeTravelQueue('lixo'), []);
  const normalized = logic.normalizeTravelQueue([
    { id: 'movie:9', tmdbId: 9, title: 'Filme', type: 'movie', addedAt: NOW },
    { id: 'movie:9', tmdbId: 9, title: 'Duplicado', type: 'movie' },
    { sem: 'id' },
    null,
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].validityDays, 30);
});

// ---------------------------------------------------------------- (8) audiência
test('audiência: seriesIdsFromWatching só séries do histórico/assistidos', () => {
  const ids = logic.seriesIdsFromWatching({
    historyItems: [
      { id: 42, type: 'series' },
      { id: 7, tmdbId: 8, type: 'movie' },
      { tmdbId: 99, mediaType: 'tv' },
    ],
    watchedKeys: ['42_s1_e5', '123_s2_e1', 'lixo'],
  });
  assert.deepEqual(ids, [42, 99, 123]);
});

test('audiência: assiste/favorita por qualquer fonte existente do doc', () => {
  assert.equal(audience.userWatchesSeries({ favoritos: [42] }, 42), true);
  assert.equal(audience.userWatchesSeries({ seriesAssistindo: [42] }, 42), true);
  assert.equal(audience.userWatchesSeries({ historicoReproducao: { 'series:42': {} } }, 42), true);
  assert.equal(audience.userWatchesSeries({ historicoReproducao: { 'series:42:s1e5': {} } }, 42), true);
  assert.equal(
    audience.userWatchesSeries({ historicoReproducao: { x: { type: 'series', tmdbId: 42 } } }, 42),
    true,
  );
  assert.equal(audience.userWatchesSeries({ episodiosAssistidos: { '42_s1_e5': true } }, 42), true);
  // Tombstone (desmarcou) e filme com mesmo id não contam.
  assert.equal(audience.userWatchesSeries({ episodiosAssistidos: { '42_s1_e5': false } }, 42), false);
  assert.equal(audience.userWatchesSeries({ historicoReproducao: { 'movie:42': {} } }, 42), false);
  assert.equal(audience.userWatchesSeries({ favoritos: [7] }, 42), false);
  assert.equal(audience.userWatchesSeries(null, 42), false);
});

test('audiência: preferência ausente = ligado; false explícito desliga', () => {
  assert.equal(audience.wantsNewEpisodePush({}), true);
  assert.equal(audience.wantsNewEpisodePush({ notifNovoEpisodio: true }), true);
  assert.equal(audience.wantsNewEpisodePush({ notifNovoEpisodio: false }), false);
  assert.equal(audience.wantsNewEpisodePush({ offlinePrefs: { newEpisodePush: false } }), false);
});

test('audiência: seleção deduplica usuário/token e respeita preferência (sem broadcast)', () => {
  const docs = [
    { id: 'a', data: { favoritos: [42], fcmToken: 'tok-a', fcmTokens: ['tok-a', 'tok-a2'] } },
    { id: 'a', data: { seriesAssistindo: [42], fcmTokens: ['tok-a'] } }, // mesmo usuário, 2ª consulta
    { id: 'b', data: { seriesAssistindo: [42], notifNovoEpisodio: false, fcmTokens: ['tok-b'] } },
    { id: 'c', data: { favoritos: [7], fcmTokens: ['tok-c'] } }, // não assiste: nunca recebe
    { id: 'd', data: { episodiosAssistidos: { '42_s1_e1': true } } }, // sem token
  ];
  const result = audience.selectNewEpisodeRecipients(docs, 42);
  assert.deepEqual(result.tokens.sort(), ['tok-a', 'tok-a2']);
  assert.equal(result.eligibleUsers, 1);
  assert.equal(result.skippedByPref, 1);
  assert.equal(result.skippedNotWatching, 1);
});

// ---------------------------------------------------------------- telemetria
test('telemetria: só contadores agregados da whitelist, sem dado pessoal', () => {
  let counters = {};
  counters = logic.bumpAggregateCounter(counters, 'smart_queued');
  counters = logic.bumpAggregateCounter(counters, 'smart_queued');
  counters = logic.bumpAggregateCounter(counters, 'titulo:Serie Secreta');
  assert.deepEqual(counters, { smart_queued: 2 });
});

// ---------------------------------------------------------------- fiação
test('fiação: watcher consulta favoritos+seriesAssistindo, sem broadcast', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/services/catalogWatcher.ts'), 'utf8');
  assert.match(src, /audienceFields = \["favoritos", "favoritosTodosPerfis", "seriesAssistindo"\]/);
  assert.match(src, /where\(field, "array-contains", tmdbId\)/);
  assert.match(src, /db\.collection\("users"\)\.where\(field, "array-contains", tmdbId\)/);
  assert.match(src, /selectNewEpisodeRecipients/);
  assert.doesNotMatch(src, /collection\("usuarios"\)\s*\.get\(\)/);
  assert.doesNotMatch(src, /sendToTopic|topic:/);
});

test('fiação: motor reaproveita downloads/push existentes e App inicia o motor', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'src/services/smartDownloads.ts'), 'utf8');
  assert.match(engine, /triggerDirectDownload/);
  assert.match(engine, /checkEpisodeDownloadAvailability/);
  assert.match(engine, /seriesAssistindo/);
  assert.match(engine, /notifNovoEpisodio/);
  const app = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  assert.match(app, /startSmartDownloads\(\)/);
  assert.match(app, /TravelExpiryBanner/);
});
