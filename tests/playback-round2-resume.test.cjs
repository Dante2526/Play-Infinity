// Rodada 2, Frente C (resume + extras): tombstone de concluído não
// renova a cada save nos créditos (6a), remoção de série finalizada
// não apaga rewatch novo (6b), save com marcador de créditos marca
// concluído (6c) e download offline corrompido/ausente é detectado.
// Determinístico: strip de tipos do Node sobre o fonte real, mocks de
// Firebase/TMDB/DOM, relógio controlado. Sem bun/esbuild/rede.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');

const root = path.resolve(__dirname, '..');
const storageMock = {};
global.localStorage = {
  getItem: (key) => (key in storageMock ? storageMock[key] : null),
  setItem: (key, val) => { storageMock[key] = String(val); },
  removeItem: (key) => { delete storageMock[key]; },
  clear: () => { for (const k of Object.keys(storageMock)) delete storageMock[k]; },
  key: (i) => Object.keys(storageMock)[i] ?? null,
  get length() { return Object.keys(storageMock).length; },
};
global.window = { dispatchEvent: () => {}, addEventListener: () => {} };
global.document = { addEventListener: () => {}, visibilityState: 'visible' };
global.CustomEvent = class CustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
};
global.__mockAuth = { currentUser: null };
global.__mockDetails = null; // resposta do getDetails (TMDB) ou Promise

function loadPure(rel) {
  const src = stripTypeScriptTypes(fs.readFileSync(path.join(root, rel), 'utf8'));
  const names = [...src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)/g)]
    .map((m) => m[1] || m[2]);
  const code = src
    .replace(/^import\s+.*$/gm, '')
    .replace(/^export\s+\{[^}]*\}.*$/gm, '')
    .replace(/^export\s+/gm, '');
  return { code, names };
}

const guardsParts = loadPure('src/hooks/playerProgressGuards.ts');
const guards = new Function(
  `${guardsParts.code}\nreturn { ${guardsParts.names.join(', ')} };`,
)();
const scopeParts = loadPure('src/services/profileScope.ts');
const scope = new Function(
  `${scopeParts.code}\nreturn { ${scopeParts.names.join(', ')} };`,
)();

const historyParts = loadPure('src/services/playbackHistory.ts');
const historyFactory = new Function(
  'getAllCatalogItems', 'getDetails', 'db', 'auth',
  'doc', 'getDoc', 'setDoc', 'updateDoc', 'runTransaction', 'serverTimestamp',
  'isCompletedPosition',
  'DEFAULT_PROFILE_ID', 'readActiveProfileId', 'sanitizeProfileId', 'scopedStorageKey',
  `${historyParts.code}\nreturn { ${historyParts.names.join(', ')} };`,
);
const api = historyFactory(
  () => [],
  async () => global.__mockDetails,
  {}, global.__mockAuth,
  () => ({}), async () => ({ exists: () => false, data: () => ({}) }),
  async () => {}, async () => {}, async () => {}, () => 'SERVER_TS',
  guards.isCompletedPosition,
  scope.DEFAULT_PROFILE_ID, scope.readActiveProfileId,
  scope.sanitizeProfileId, scope.scopedStorageKey,
);

const offlineParts = loadPure('src/services/offlineStorage.ts');
const offline = new Function(
  'Capacitor', 'Filesystem', 'Directory', 'Encoding',
  `${offlineParts.code}\nreturn { ${offlineParts.names.join(', ')} };`,
)(
  { isNativePlatform: () => false, convertFileSrc: (u) => u },
  {}, { Data: 'DATA' }, { UTF8: 'utf8' },
);

const realNow = Date.now;
let now = 1_700_000_000_000;
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const deletedStore = () => JSON.parse(storageMock.playinfinity_deleted_history || '{}');
const historyStore = () => JSON.parse(storageMock.playinfinity_playback_history || '{}');

beforeEach(() => {
  global.localStorage.clear();
  global.__mockAuth.currentUser = null;
  global.__mockDetails = null;
  now = 1_700_000_000_000;
  Date.now = () => now;
  api.clearLocalPlaybackHistoryState();
});

const movieSave = (over = {}) => api.savePlaybackProgress({
  id: 55, tmdbId: 55, title: 'Filme A', type: 'movie',
  currentTime: 1800, duration: 3600,
  imageUrl: 'https://img.example/a.jpg', ...over,
});
const seriesSave = (over = {}) => api.savePlaybackProgress({
  id: 100, tmdbId: 100, title: 'Série A', type: 'series',
  season: 1, episode: 1, currentTime: 600, duration: 2400,
  imageUrl: 'https://img.example/a.jpg', ...over,
});

// --- 6a: tombstone de concluído não renova nos créditos -------------

test('6a filme: saves repetidos nos créditos não renovam o tombstone', () => {
  movieSave();
  now += 10_000;
  movieSave({ currentTime: 3550 }); // >=95%: concluído, sai + tombstone
  const tombstoneAt = deletedStore()['movie:55'];
  assert.equal(tombstoneAt, now);
  assert.equal(historyStore()['movie:55'], undefined);

  // Créditos longos: save a cada ~4s por minutos.
  for (let i = 0; i < 30; i++) {
    now += 4_000;
    movieSave({ currentTime: 3560 + i });
  }
  assert.equal(deletedStore()['movie:55'], tombstoneAt, 'timestamp original preservado');
  assert.equal(historyStore()['movie:55'], undefined);
});

test('6a filme: concluído sem progresso prévio tombstona uma vez só', () => {
  movieSave({ currentTime: 3590 });
  const tombstoneAt = deletedStore()['movie:55'];
  now += 60_000;
  movieSave({ currentTime: 3595 });
  assert.equal(deletedStore()['movie:55'], tombstoneAt);
});

test('6a/6b filme: rewatch mais novo que o tombstone sobrevive a save atrasado nos créditos', () => {
  movieSave();
  now += 10_000;
  movieSave({ currentTime: 3550 });
  const tombstoneAt = deletedStore()['movie:55'];

  // Rewatch começado noutro aparelho depois da conclusão, já mesclado.
  const rewatch = {
    id: 55, tmdbId: 55, title: 'Filme A', type: 'movie', mediaType: 'movie',
    currentTime: 300, duration: 3600, progressPercent: 8,
    completed: false, updatedAt: tombstoneAt + 5_000,
  };
  storageMock.playinfinity_playback_history = JSON.stringify({ 'movie:55': rewatch });
  api.clearLocalPlaybackHistoryState();

  now = tombstoneAt + 120_000; // este aparelho ainda nos créditos
  movieSave({ currentTime: 3580 });
  assert.equal(historyStore()['movie:55'].currentTime, 300, 'rewatch preservado');
  assert.equal(deletedStore()['movie:55'], tombstoneAt, 'tombstone não renovado');
});

// --- 6b: série finalizada x rewatch novo ----------------------------

test('6a/6b série: finale removido não ressuscita nem renova tombstone nos créditos', async () => {
  global.__mockDetails = { id: 100, seasons: [{ season_number: 1, episode_count: 2 }] };
  seriesSave({ episode: 2 });
  now += 10_000;
  seriesSave({ episode: 2, currentTime: 2350 }); // finale concluído
  await tick(); // maybeRemoveFinishedSeries resolve
  assert.equal(historyStore()['series:100'], undefined, 'série finalizada sai da fileira');
  const tombstoneAt = deletedStore()['series:100'];
  assert.ok(tombstoneAt > 0);

  for (let i = 0; i < 20; i++) {
    now += 4_000;
    seriesSave({ episode: 2, currentTime: 2360 + i });
    await tick();
  }
  assert.equal(historyStore()['series:100'], undefined, 'não ressuscita');
  assert.equal(historyStore()['series:100:s1e2'], undefined);
  assert.equal(deletedStore()['series:100'], tombstoneAt, 'tombstone não renovado');
});

test('6b série: remoção assíncrona do finale não apaga rewatch começado depois', async () => {
  let resolveDetails;
  global.__mockDetails = new Promise((resolve) => { resolveDetails = resolve; });
  seriesSave({ episode: 2 });
  now += 10_000;
  seriesSave({ episode: 2, currentTime: 2350 }); // finale concluído, checagem pendente

  // Antes da resposta do TMDB, usuário recomeça a série do S1E1.
  now += 5_000;
  seriesSave({ episode: 1, currentTime: 300, explicitSeek: true });
  assert.equal(api.getLatestResume(100, 'series').episode, 1);

  resolveDetails({ id: 100, seasons: [{ season_number: 1, episode_count: 2 }] });
  await tick();
  const pointer = api.listContinueWatching().find((i) => String(i.id) === '100');
  assert.ok(pointer, 'rewatch continua na fileira');
  assert.equal(pointer.episode, 1);
  assert.equal(pointer.currentTime, 300);
  assert.equal(deletedStore()['series:100'], undefined, 'sem tombstone apagando o rewatch');
});

test('6b série: save atrasado nos créditos não sobrescreve pointer de rewatch/próximo', () => {
  seriesSave({ episode: 1, currentTime: 2350 }); // E1 concluído
  now += 5_000;
  seriesSave({ episode: 2, currentTime: 300 }); // já está no E2
  now += 5_000;
  seriesSave({ episode: 1, currentTime: 2380 }); // save atrasado dos créditos do E1
  const pointer = api.listContinueWatching().find((i) => String(i.id) === '100');
  assert.equal(pointer.episode, 2, 'pointer continua no episódio novo');
  assert.equal(pointer.currentTime, 300);
});

// --- 6c: marcador de créditos no save -------------------------------

test('6c: save dentro dos créditos (marcador) marca concluído mesmo longe dos 95%', () => {
  // 1800/2400 = 75%, restam 600s: sem marcador NÃO é concluído.
  seriesSave({ currentTime: 1800 });
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1).currentTime, 1800);

  now += 4_000;
  seriesSave({ currentTime: 1800, creditsStartSeconds: 1750 });
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1), null, 'concluído não retoma nos créditos');
  const pointer = api.listContinueWatching().find((i) => String(i.id) === '100');
  assert.equal(pointer.completed, true, 'pointer concluído avança p/ o próximo episódio');
});

test('6c: completedSaveTime respeita o marcador de créditos', () => {
  assert.equal(guards.completedSaveTime(1800, 2400), 1800);
  assert.equal(guards.completedSaveTime(1800, 2400, { creditsStartSeconds: 1750 }), 2400);
  assert.equal(guards.completedSaveTime(1700, 2400, { creditsStartSeconds: 1750 }), 1700);
});

test('6c: skin passa creditsStartSec do snapshot p/ o save (periódico e ended)', () => {
  const skin = fs.readFileSync(path.join(root, 'src/components/NetflixPlayerSkin.tsx'), 'utf8');
  const passes = skin.match(/creditsStartSeconds: snap\.creditsStartSec/g) || [];
  assert.ok(passes.length >= 2, `save periódico + ended passam o marcador (${passes.length})`);
  assert.ok(skin.includes('creditsStartSeconds: snap.creditsStartSec,\n    });') ||
    skin.includes('creditsStartSeconds: snap.creditsStartSec'), 'completedSaveTime/nearEnd com marcador');
});

// --- Extra: download offline corrompido/ausente ---------------------

test('extra download: blob web truncado e arquivo nativo ausente/truncado são inválidos', () => {
  const webOk = { id: 'a', blob: { size: 5_000_000 }, size: 5_000_000, type: 'video/mp4', fileName: 'a.mp4', timestamp: 1 };
  assert.equal(offline.isStoredBlobIntact(webOk), true);
  assert.equal(offline.isStoredBlobIntact({ ...webOk, blob: { size: 2_000_000 } }), false, 'truncado');
  assert.equal(offline.isStoredBlobIntact({ ...webOk, blob: { size: 0 } }), false, 'vazio');
  assert.equal(offline.isStoredBlobIntact(null), false);

  const native = { ...webOk, blob: { size: 0 }, fileUri: 'file:///data/a.mp4', webviewUrl: 'https://localhost/_capacitor_file_/data/a.mp4' };
  assert.equal(offline.isStoredBlobIntact(native, 5_000_000), true);
  assert.equal(offline.isStoredBlobIntact(native, null), false, 'arquivo sumiu');
  assert.equal(offline.isStoredBlobIntact(native, 123_456), false, 'arquivo truncado');
});

test.after(() => { Date.now = realNow; });
