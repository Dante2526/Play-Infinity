// Frente A (modelo+nuvem): mapa por episódio + pointer, migração do
// formato antigo, merge/tombstone por episódio, regra única de
// concluído, guards, transação read-merge-write, dirty/retry offline
// e watchedEpisodes com timestamp/tombstone/uid/teto.
// Compila os serviços reais com esbuild e mocks de Firebase/DOM.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const storageMock = {};
const failSetKeys = new Set();
global.localStorage = {
  getItem: (key) => (key in storageMock ? storageMock[key] : null),
  setItem: (key, val) => {
    if (failSetKeys.has(key)) throw new Error('QuotaExceededError');
    storageMock[key] = String(val);
  },
  removeItem: (key) => { delete storageMock[key]; },
  clear: () => { for (const k of Object.keys(storageMock)) delete storageMock[k]; },
};
global.window = {
  dispatchEvent: () => {},
  addEventListener: () => {},
};
global.document = {
  addEventListener: () => {},
  visibilityState: 'visible',
};
global.CustomEvent = class CustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
};

global.__mockAuth = { currentUser: null };
global.__mockFs = { docs: new Map(), writes: [], failTx: 0, failTxCode: null, failUpdate: 0, failUpdateCode: null };


// Mocks JS (usados no fallback sem esbuild) espelhando os do bundle.
const mockFsApi = () => {
  const snap = (ref) => {
    const key = ref.col + '/' + ref.id;
    return {
      exists: () => global.__mockFs.docs.has(key),
      data: () => global.__mockFs.docs.get(key),
    };
  };
  const applySet = (ref, data) => {
    const key = ref.col + '/' + ref.id;
    global.__mockFs.docs.set(key, { ...(global.__mockFs.docs.get(key) || {}), ...data });
    global.__mockFs.writes.push({ key, data });
  };
  const applyUpdate = (ref, args) => {
    const key = ref.col + '/' + ref.id;
    if (!global.__mockFs.docs.has(key)) { const e = new Error('not-found'); e.code = 'not-found'; throw e; }
    const docData = global.__mockFs.docs.get(key);
    const paths = [];
    for (let i = 0; i < args.length; i += 2) {
      const segments = args[i].segments;
      paths.push(segments.join('.'));
      let node = docData;
      for (const seg of segments.slice(0, -1)) { node[seg] = node[seg] || {}; node = node[seg]; }
      if (args[i + 1] && args[i + 1].__delete) delete node[segments[segments.length - 1]];
      else node[segments[segments.length - 1]] = args[i + 1];
    }
    global.__mockFs.writes.push({ key, updatePaths: paths });
  };
  return {
    doc: (db, col, id) => ({ col, id }),
    getDoc: async (ref) => snap(ref),
    setDoc: async (ref, data) => applySet(ref, data),
    updateDoc: async (ref, ...rest) => {
      if (global.__mockFs.failUpdate > 0) {
        global.__mockFs.failUpdate--;
        const code = global.__mockFs.failUpdateCode || 'unavailable';
        const e = new Error(code); e.code = code; throw e;
      }
      if (rest.length > 1 || (rest[0] && rest[0].segments)) return applyUpdate(ref, rest);
      if (!global.__mockFs.docs.has(ref.col + '/' + ref.id)) {
        const e = new Error('not-found'); e.code = 'not-found'; throw e;
      }
      applySet(ref, rest[0]);
    },
    runTransaction: async (db, fn) => {
      if (global.__mockFs.failTx > 0) {
        global.__mockFs.failTx--;
        const code = global.__mockFs.failTxCode || 'unavailable';
        const e = new Error(code); e.code = code; throw e;
      }
      return fn({
        get: async (ref) => snap(ref),
        set: (ref, data) => applySet(ref, data),
        update: (ref, ...args) => applyUpdate(ref, args),
      });
    },
    serverTimestamp: () => 'SERVER_TS',
    deleteField: () => ({ __delete: true }),
    FieldPath: class FieldPath { constructor(...segments) { this.segments = segments; } },
  };
};

// Fallback sem bun/esbuild (sem node_modules): strip de tipos do Node
// sobre o fonte real, imports trocados pelos mocks acima.
function loadViaStripTypes() {
  const { stripTypeScriptTypes } = require('node:module');
  const root = path.resolve(__dirname, '..');
  const mocks = mockFsApi();
  // Fonte única de concluído (módulo puro importado por playbackHistory):
  // carrega de verdade e injeta, já que os imports são removidos aqui.
  const guardsSrc = stripTypeScriptTypes(
    fs.readFileSync(path.join(root, 'src/hooks/playerProgressGuards.ts'), 'utf8'),
  );
  const guardsNames = [...guardsSrc.matchAll(/export\s+(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)/g)]
    .map((m) => m[1] || m[2]);
  const guards = new Function(
    `${guardsSrc.replace(/^export\s+/gm, '')}\nreturn { ${guardsNames.join(', ')} };`,
  )();
  // Escopo de perfil (módulo puro importado pelos serviços): idem.
  const scopeSrc = stripTypeScriptTypes(
    fs.readFileSync(path.join(root, 'src/services/profileScope.ts'), 'utf8'),
  );
  const scopeNames = [...scopeSrc.matchAll(/export\s+(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)/g)]
    .map((m) => m[1] || m[2]);
  const scope = new Function(
    `${scopeSrc.replace(/^export\s+/gm, '')}\nreturn { ${scopeNames.join(', ')} };`,
  )();
  const load = (rel) => {
    const src = stripTypeScriptTypes(fs.readFileSync(path.join(root, rel), 'utf8'));
    const names = [...src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)/g)]
      .map((m) => m[1] || m[2]);
    const code = src
      .replace(/^import\s+.*$/gm, '')
      .replace(/^export\s+\{[^}]*\}.*$/gm, '')
      .replace(/^export\s+/gm, '');
    const factory = new Function(
      'getAllCatalogItems', 'getDetails', 'db', 'auth',
      'doc', 'getDoc', 'setDoc', 'updateDoc', 'runTransaction', 'serverTimestamp', 'deleteField', 'FieldPath',
      'isCompletedPosition',
      'DEFAULT_PROFILE_ID', 'readActiveProfileId', 'sanitizeProfileId', 'scopedStorageKey',
      `${code}\nreturn { ${names.join(', ')} };`,
    );
    const loaded = factory(
      () => [], async () => null, {}, global.__mockAuth,
      mocks.doc, mocks.getDoc, mocks.setDoc, mocks.updateDoc,
      mocks.runTransaction, mocks.serverTimestamp, mocks.deleteField, mocks.FieldPath,
      guards.isCompletedPosition,
      scope.DEFAULT_PROFILE_ID, scope.readActiveProfileId,
      scope.sanitizeProfileId, scope.scopedStorageKey,
    );
    // Reexport de playbackHistory (removido acima junto dos imports).
    if (rel.includes('playbackHistory')) loaded.isCompletedPosition = guards.isCompletedPosition;
    return loaded;
  };
  return {
    ...load('src/services/playbackHistory.ts'),
    ...load('src/services/watchedEpisodes.ts'),
  };
}

async function compileServices() {
  let esbuild;
  try { esbuild = require('esbuild'); } catch { return loadViaStripTypes(); }
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: {
      contents: `
        export * from './src/services/playbackHistory.ts';
        export * from './src/services/watchedEpisodes.ts';
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
    plugins: [{
      name: 'mocks',
      setup(build) {
        build.onResolve({ filter: /firebase|tmdb|favorites/ }, (args) => ({
          path: args.path,
          namespace: 'mock',
        }));
        build.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => {
          if (args.path.includes('firestore')) {
            return {
              contents: `
                const fs = () => globalThis.__mockFs;
                const snap = (ref) => {
                  const key = ref.col + '/' + ref.id;
                  return {
                    exists: () => fs().docs.has(key),
                    data: () => fs().docs.get(key),
                  };
                };
                const applySet = (ref, data) => {
                  const key = ref.col + '/' + ref.id;
                  fs().docs.set(key, { ...(fs().docs.get(key) || {}), ...data });
                  fs().writes.push({ key, data });
                };
                const applyUpdate = (ref, args) => {
                  const key = ref.col + '/' + ref.id;
                  if (!fs().docs.has(key)) { const e = new Error('not-found'); e.code = 'not-found'; throw e; }
                  const docData = fs().docs.get(key);
                  const paths = [];
                  for (let i = 0; i < args.length; i += 2) {
                    const segments = args[i].segments;
                    paths.push(segments.join('.'));
                    let node = docData;
                    for (const seg of segments.slice(0, -1)) { node[seg] = node[seg] || {}; node = node[seg]; }
                    if (args[i + 1] && args[i + 1].__delete) delete node[segments[segments.length - 1]];
                    else node[segments[segments.length - 1]] = args[i + 1];
                  }
                  fs().writes.push({ key, updatePaths: paths });
                };
                export const doc = (db, col, id) => ({ col, id });
                export const getDoc = async (ref) => snap(ref);
                export const setDoc = async (ref, data) => applySet(ref, data);
                export const updateDoc = async (ref, ...rest) => {
                  if (fs().failUpdate > 0) {
                    fs().failUpdate--;
                    const code = fs().failUpdateCode || 'unavailable';
                    const e = new Error(code); e.code = code; throw e;
                  }
                  if (rest.length > 1 || (rest[0] && rest[0].segments)) return applyUpdate(ref, rest);
                  if (!fs().docs.has(ref.col + '/' + ref.id)) {
                    const e = new Error('not-found'); e.code = 'not-found'; throw e;
                  }
                  applySet(ref, rest[0]);
                };
                export const runTransaction = async (db, fn) => {
                  if (fs().failTx > 0) {
                    fs().failTx--;
                    const code = fs().failTxCode || 'unavailable';
                    const e = new Error(code); e.code = code; throw e;
                  }
                  return fn({
                    get: async (ref) => snap(ref),
                    set: (ref, data) => applySet(ref, data),
                    update: (ref, ...args) => applyUpdate(ref, args),
                  });
                };
                export const serverTimestamp = () => 'SERVER_TS';
                export const deleteField = () => ({ __delete: true });
                export class FieldPath { constructor(...segments) { this.segments = segments; } }
              `,
            };
          }
          if (args.path.includes('tmdb')) {
            return { contents: 'export const getDetails = async () => null;' };
          }
          if (args.path.includes('favorites')) {
            return { contents: 'export const getAllCatalogItems = () => [];' };
          }
          return {
            contents: `
              export const db = {};
              export const auth = globalThis.__mockAuth;
              export const app = {};
              export const storage = {};
              export const firebaseConfig = {};
            `,
          };
        });
      },
    }],
  });
  const filename = path.join(root, 'tests/virtual-episode-model.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let api;
beforeEach(async () => {
  if (!api) api = await compileServices();
  global.localStorage.clear();
  failSetKeys.clear();
  global.__mockAuth.currentUser = null;
  global.__mockFs.docs.clear();
  // Conta real tem doc (cadastro cria em usuarios/); sync não cria sombra.
  global.__mockFs.docs.set('usuarios/u1', {});
  global.__mockFs.writes = [];
  global.__mockFs.failTx = 0;
  global.__mockFs.failTxCode = null;
  global.__mockFs.failUpdate = 0;
  global.__mockFs.failUpdateCode = null;
  api.clearLocalPlaybackHistoryState();
  api.clearLocalWatchedEpisodesState();
});

const seriesSave = (over = {}) => api.savePlaybackProgress({
  id: 100, tmdbId: 100, title: 'Série A', type: 'series',
  season: 1, episode: 1, currentTime: 600, duration: 2400,
  imageUrl: 'https://img.example/a.jpg', ...over,
});
const item = (over = {}) => ({
  id: 100, tmdbId: 100, title: 'Série A', type: 'series', mediaType: 'series',
  season: 1, episode: 1, currentTime: 600, duration: 2400,
  progressPercent: 25, updatedAt: 1000, ...over,
});

test('isCompletedPosition: regra única >=95% / restam<60s / créditos', () => {
  assert.equal(api.isCompletedPosition(2280, 2400), true); // 95%
  assert.equal(api.isCompletedPosition(2279, 2400), false);
  assert.equal(api.isCompletedPosition(450, 500), true); // restam 50s
  assert.equal(api.isCompletedPosition(10, 60), false); // clipe curto não nasce concluído
  assert.equal(api.isCompletedPosition(1800, 2400, { creditsStartSeconds: 1750 }), true);
  assert.equal(api.isCompletedPosition(1700, 2400, { creditsStartSeconds: 1750 }), false);
  assert.equal(api.isCompletedPosition(NaN, 2400), false);
  assert.equal(api.isCompletedPosition(100, 0), false);
  assert.equal(api.isCompletedPosition(0, 2400), false);
});

test('migração: formato antigo só-pointer ganha entrada de episódio sem perda', () => {
  const legacy = { 'series:100': item() };
  const migrated = api.migratePlaybackHistoryStore(legacy);
  assert.equal(migrated['series:100'].currentTime, 600);
  assert.equal(migrated['series:100:s1e1'].currentTime, 600);
  // Array legado também migra.
  const fromArray = api.migratePlaybackHistoryStore([item({ episode: 2, currentTime: 300 })]);
  assert.equal(fromArray['series:100:s1e2'].currentTime, 300);
  assert.equal(fromArray['series:100'].episode, 2);
});

test('mapa por episódio: resume exato sobrevive a assistir outro episódio', () => {
  seriesSave({ episode: 1, currentTime: 600 });
  seriesSave({ episode: 2, currentTime: 300 });
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1).currentTime, 600);
  assert.equal(api.getEpisodeResume(100, 'series', 1, 2).currentTime, 300);
  assert.equal(api.getEpisodeResume(100, 'series', 1, 3), null);
  assert.equal(api.getLatestResume(100, 'series').episode, 2);
  const row = api.listContinueWatching();
  assert.equal(row.length, 1);
  assert.equal(row[0].episode, 2);
  assert.deepEqual(api.getSavedEpisodeResume({ tmdbId: 100 }, 1, 1).currentTime, 600);
});

test('autoplay: E2 concluído -> E3 a 7s mantém a série estabelecida na fileira', () => {
  // Fluxo exato do dono: E2 termina (completed), autoplay inicia o
  // E3, toca ~5-10s, pausa e fecha no X. Pointer = E3 a 7s.
  seriesSave({ episode: 2, currentTime: 2400, duration: 2400 });
  seriesSave({ episode: 3, currentTime: 7, duration: 2400 });
  const row = api.listContinueWatching();
  assert.equal(row.length, 1);
  assert.equal(row[0].episode, 3);
  assert.equal(row[0].currentTime, 7);
  assert.equal(row[0].completed, false);
  assert.equal(row[0].continueWatchingEstablished, true,
    'episódio anterior concluído estabelece a série p/ o filtro da fileira');
  // Retomada aponta o E3 (nunca volta ao E2 concluído).
  assert.equal(api.getLatestResume(100, 'series').episode, 3);
  assert.equal(api.getEpisodeResume(100, 'series', 1, 3).currentTime, 7);
});

test('troca manual/card/voz: episódio anterior >=30s também estabelece a série', () => {
  seriesSave({ episode: 2, currentTime: 600, duration: 2400 });
  seriesSave({ episode: 3, currentTime: 5, duration: 2400 });
  const row = api.listContinueWatching();
  assert.equal(row[0].episode, 3);
  assert.equal(row[0].continueWatchingEstablished, true);
});

test('título novo nos primeiros segundos não nasce estabelecido', () => {
  seriesSave({ episode: 1, currentTime: 7, duration: 2400 });
  const row = api.listContinueWatching();
  assert.equal(row[0].episode, 1);
  assert.notEqual(row[0].continueWatchingEstablished, true);
  // Filme amostrado idem: sem episódio anterior, regra dos 30s manda.
  api.savePlaybackProgress({
    id: 200, tmdbId: 200, title: 'Filme B', type: 'movie',
    currentTime: 7, duration: 5400, imageUrl: 'https://img.example/b.jpg',
  });
  const movie = api.listContinueWatching().find((entry) => entry.id === 200);
  assert.notEqual(movie.continueWatchingEstablished, true);
});

test('merge por episódio: lados diferentes se combinam, pointer é o mais recente', () => {
  const local = { 'series:100': item({ episode: 1, currentTime: 900, updatedAt: 2000 }) };
  const remote = { 'series:100': item({ episode: 2, currentTime: 300, updatedAt: 3000 }) };
  const merged = api.mergePlaybackHistoryStores(local, remote, {});
  assert.equal(merged.store['series:100:s1e1'].currentTime, 900);
  assert.equal(merged.store['series:100:s1e2'].currentTime, 300);
  assert.equal(merged.store['series:100'].episode, 2);
});

test('tombstone de episódio remove só ele e pointer recua; tombstone de título remove tudo', () => {
  const store = {
    'series:100': item({ episode: 2, currentTime: 300, updatedAt: 3000 }),
    'series:100:s1e1': item({ episode: 1, currentTime: 900, updatedAt: 2000 }),
    'series:100:s1e2': item({ episode: 2, currentTime: 300, updatedAt: 3000 }),
  };
  const epRemoved = api.mergePlaybackHistoryStores(store, {}, { 'series:100:s1e2': 4000 });
  assert.equal(epRemoved.store['series:100:s1e2'], undefined);
  assert.equal(epRemoved.store['series:100'].episode, 1);

  const titleRemoved = api.mergePlaybackHistoryStores(store, {}, { 'series:100': 4000 });
  assert.deepEqual(Object.keys(titleRemoved.store), []);

  // Reassistir depois do tombstone de título: só o episódio novo volta.
  const rewatched = api.mergePlaybackHistoryStores(
    { 'series:100': item({ episode: 3, currentTime: 120, updatedAt: 5000 }) },
    store,
    { 'series:100': 4000 },
  );
  assert.equal(rewatched.store['series:100'].episode, 3);
  assert.equal(rewatched.store['series:100:s1e1'], undefined);
});

test('guards: NaN e currentTime>duration são rejeitados', () => {
  seriesSave({ currentTime: NaN });
  seriesSave({ currentTime: 9999, duration: 2400 });
  seriesSave({ currentTime: 100, duration: Infinity });
  assert.equal(api.getLatestResume(100, 'series'), null);
  seriesSave({ currentTime: 600 });
  assert.equal(api.getLatestResume(100, 'series').currentTime, 600);
});

test('anti-regressão: abertura zerada não sobrescreve; seek explícito e rewind persistente liberam', () => {
  seriesSave({ currentTime: 1800 });
  seriesSave({ currentTime: 10 }); // resume não aplicou
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1).currentTime, 1800);
  seriesSave({ currentTime: 10, explicitSeek: true });
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1).currentTime, 10);

  // Rewind intencional sem flag: persiste ~30s de saves e libera.
  api.clearLocalPlaybackHistoryState();
  global.localStorage.clear();
  seriesSave({ currentTime: 1800 });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    for (let i = 0; i < 6; i++) {
      seriesSave({ currentTime: 20 + i * 4 });
      now += 6000;
    }
  } finally {
    Date.now = realNow;
  }
  assert.ok(api.getEpisodeResume(100, 'series', 1, 1).currentTime < 100);
});

test('concluído: filme sai com tombstone; série vira marcador sem resume', () => {
  api.savePlaybackProgress({
    id: 200, tmdbId: 200, title: 'Filme', type: 'movie',
    currentTime: 1000, duration: 7200, imageUrl: 'https://img.example/f.jpg',
  });
  assert.equal(api.listContinueWatching().length, 1);
  api.savePlaybackProgress({
    id: 200, tmdbId: 200, title: 'Filme', type: 'movie',
    currentTime: 7000, duration: 7200, imageUrl: 'https://img.example/f.jpg',
  });
  assert.equal(api.listContinueWatching().length, 0);
  assert.equal(api.getLatestResume(200, 'movie'), null);

  seriesSave({ currentTime: 2350 }); // >=95%
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1), null);
  const row = api.listContinueWatching();
  assert.equal(row.length, 1);
  assert.equal(row[0].completed, true);
});

test('removePlaybackItem por episódio: pointer recua para o sobrevivente', () => {
  seriesSave({ episode: 1, currentTime: 900 });
  seriesSave({ episode: 2, currentTime: 300 });
  api.removePlaybackItem(100, 'series', 1, 2);
  assert.equal(api.getEpisodeResume(100, 'series', 1, 2), null);
  assert.equal(api.getLatestResume(100, 'series').episode, 1);
  api.removePlaybackItem(100, 'series');
  assert.equal(api.listContinueWatching().length, 0);
});

test('nuvem: throttle não escreve na hora; flush transaciona e mescla com a nuvem', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  global.__mockFs.docs.set('usuarios/u1', {
    historicoReproducao: { 'series:300': item({ id: 300, tmdbId: 300, title: 'Outra', updatedAt: 500 }) },
    historicoRemovido: {},
  });
  seriesSave({ currentTime: 600 });
  assert.equal(api.isPlaybackHistoryCloudDirty(), true);
  assert.equal(global.__mockFs.writes.length, 0); // throttle max-wait, sem escrita imediata
  await api.flushPlaybackHistoryCloud();
  assert.equal(api.isPlaybackHistoryCloudDirty(), false);
  const docData = global.__mockFs.docs.get('usuarios/u1');
  assert.equal(docData.historicoReproducao['series:100'].currentTime, 600);
  assert.equal(docData.historicoReproducao['series:100:s1e1'].currentTime, 600);
  assert.equal(docData.historicoReproducao['series:300'].title, 'Outra'); // outro dispositivo preservado
  assert.equal(docData.historicoAtualizadoEm, 'SERVER_TS');
  assert.equal(docData.historicoReproducao['series:100'].uid, 'u1');
});

test('offline: falha mantém sujo, retry/flush seguinte entrega', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  global.__mockFs.failTx = 1;
  seriesSave({ currentTime: 600 });
  await api.flushPlaybackHistoryCloud();
  assert.equal(api.isPlaybackHistoryCloudDirty(), true);
  await api.flushPlaybackHistoryCloud();
  assert.equal(api.isPlaybackHistoryCloudDirty(), false);
  assert.equal(global.__mockFs.docs.get('usuarios/u1').historicoReproducao['series:100'].currentTime, 600);
});

test('localStorage falhando não bloqueia a nuvem', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  failSetKeys.add('playinfinity_playback_history');
  seriesSave({ currentTime: 600 });
  assert.equal(api.getLatestResume(100, 'series').currentTime, 600); // memória
  await api.flushPlaybackHistoryCloud();
  assert.equal(global.__mockFs.docs.get('usuarios/u1').historicoReproducao['series:100'].currentTime, 600);
});

test('fetch mescla e empurra progresso local mais novo (offline) sem loop', async () => {
  seriesSave({ currentTime: 900 }); // sem login: só local
  global.__mockAuth.currentUser = { uid: 'u1' };
  global.__mockFs.docs.set('usuarios/u1', {
    historicoReproducao: { 'series:100': item({ currentTime: 100, updatedAt: 1 }) },
    historicoRemovido: {},
  });
  await api.fetchHistoryFromCloud();
  await api.flushPlaybackHistoryCloud();
  assert.equal(global.__mockFs.docs.get('usuarios/u1').historicoReproducao['series:100'].currentTime, 900);
  assert.equal(api.isPlaybackHistoryCloudDirty(), false);
});

test('watched: tombstone com timestamp vence true antigo e legado', () => {
  const merged = api.mergeWatchedStores(
    { values: { '100_s1_e1': false }, meta: { '100_s1_e1': { watched: false, updatedAt: 5000, uid: 'u1' } } },
    { values: { '100_s1_e1': true }, meta: { '100_s1_e1': { watched: true, updatedAt: 1000, uid: 'u1' } } },
    'u1',
  );
  assert.equal(merged.values['100_s1_e1'], false);
  const legacy = api.mergeWatchedStores(
    { values: { '100_s1_e1': false }, meta: { '100_s1_e1': { watched: false, updatedAt: 5000 } } },
    { values: { '100_s1_e1': true }, meta: {} },
    'u1',
  );
  assert.equal(legacy.values['100_s1_e1'], false);
  // uid de outra conta no local é descartado.
  const other = api.mergeWatchedStores(
    { values: { '100_s1_e1': true }, meta: { '100_s1_e1': { watched: true, updatedAt: 9000, uid: 'outra' } } },
    { values: {}, meta: {} },
    'u1',
  );
  assert.equal(other.values['100_s1_e1'], undefined);
});

test('watched: marcar/desmarcar grava meta, getAll só true, flush transaciona', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  api.markEpisodeWatched(100, 1, 1, true);
  api.markEpisodeWatched(100, 1, 2, true);
  api.markEpisodeWatched(100, 1, 2, false);
  assert.equal(api.isEpisodeWatched(100, 1, 1), true);
  assert.equal(api.isEpisodeWatched(100, 1, 2), false);
  assert.deepEqual(api.getAllWatchedEpisodes(), { '100_s1_e1': true });
  assert.equal(api.isWatchedEpisodesCloudDirty(), true);
  await api.flushWatchedEpisodesCloud();
  assert.equal(api.isWatchedEpisodesCloudDirty(), false);
  const docData = global.__mockFs.docs.get('usuarios/u1');
  assert.equal(docData.episodiosAssistidos['100_s1_e1'], true);
  assert.equal(docData.episodiosAssistidos['100_s1_e2'], false); // tombstone booleano compatível
  assert.equal(docData.episodiosAssistidosMeta['100_s1_e2'].watched, false);
  // UID não sobe p/ nuvem (doc já é do dono; repetir em até 3000
  // entradas comia o orçamento de bytes) — meta é só watched+updatedAt.
  assert.equal(docData.episodiosAssistidosMeta['100_s1_e2'].uid, undefined);
  assert.deepEqual(Object.keys(docData.episodiosAssistidosMeta['100_s1_e2']).sort(), ['updatedAt', 'watched']);
  assert.ok(docData.episodiosAssistidosMeta['100_s1_e2'].updatedAt > 0);
  assert.equal(docData.episodiosAssistidosAtualizadoEm, 'SERVER_TS');
});

test('watched: teto poda tombstones antigos primeiro', () => {
  const values = {};
  const meta = {};
  for (let i = 0; i < 3010; i++) {
    const key = `100_s1_e${i + 1}`;
    values[key] = i >= 20; // 20 tombstones mais antigos
    meta[key] = { watched: values[key], updatedAt: i + 1 };
  }
  const merged = api.mergeWatchedStores({ values, meta }, { values: {}, meta: {} }, 'u1');
  assert.ok(Object.keys(merged.values).length <= api.MAX_WATCHED_EPISODE_ENTRIES);
  assert.equal(merged.values['100_s1_e1'], undefined); // tombstone antigo podado
  assert.equal(merged.values['100_s1_e3010'], true);
});

test('limpeza de conta: storage + estado em memória não ressuscitam histórico', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  seriesSave({ currentTime: 600 });
  api.markEpisodeWatched(100, 1, 1, true);
  // Simula clearLocalUserData + resets do AuthModal antes do cadastro.
  global.localStorage.clear();
  api.clearLocalPlaybackHistoryState();
  api.clearLocalWatchedEpisodesState();
  assert.deepEqual(api.listContinueWatching(), []);
  assert.deepEqual(api.getAllWatchedEpisodes(), {});
  assert.equal(api.isPlaybackHistoryCloudDirty(), false);
  assert.equal(api.isWatchedEpisodesCloudDirty(), false);
});

test('integração: episodeTitle salvo, preservado e sem vazar p/ outro episódio', () => {
  seriesSave({ episodeTitle: 'O Começo' });
  assert.equal(api.listContinueWatching()[0].episodeTitle, 'O Começo');
  seriesSave({ currentTime: 700 }); // sem título: preserva o do mesmo episódio
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1).episodeTitle, 'O Começo');
  seriesSave({ episode: 2, currentTime: 300 }); // outro episódio: não herda
  assert.equal(api.getEpisodeResume(100, 'series', 1, 2).episodeTitle, undefined);
  assert.equal(api.listContinueWatching()[0].episodeTitle, undefined);
});

test('integração: teto do store é 50 títulos (poda só além disso)', () => {
  assert.equal(api.MAX_CONTINUE_WATCHING_ITEMS, 50);
  const remote = {};
  for (let i = 0; i < 51; i++) {
    remote[`movie:${1000 + i}`] = item({
      id: 1000 + i, tmdbId: 1000 + i, type: 'movie', mediaType: 'movie',
      season: undefined, episode: undefined, updatedAt: 1000 + i,
    });
  }
  const merged = api.mergePlaybackHistoryStores({}, remote, {}, { currentUid: 'u1' });
  assert.equal(Object.keys(merged.store).length, 50);
  assert.equal(merged.prunedTitleKeys.length, 1);
});

test('integração: marcar assistido avança sem tombstone do título', () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  seriesSave({ currentTime: 600, episodeTitle: 'Piloto' });
  assert.equal(api.markPlaybackEpisodeCompleted(100, 1, 1, { tmdbId: 100 }), true);
  const row = api.listContinueWatching();
  assert.equal(row.length, 1, 'título continua na fileira (card vira próximo)');
  assert.equal(row[0].completed, true);
  assert.equal(row[0].episode, 1);
  assert.equal(row[0].episodeTitle, 'Piloto');
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1), null);
  const deleted = JSON.parse(storageMock['playinfinity_deleted_history'] || '{}');
  assert.equal(deleted['series:100'], undefined, 'sem tombstone do título');
  assert.equal(deleted['series:100:s1e1'], undefined, 'sem tombstone do episódio');
  assert.equal(api.markPlaybackEpisodeCompleted(999, 1, 1), false);
});

test('integração: applyRemoteHistory mescla snapshot direto e respeita a conta', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  const remote = { 'series:100': item({ currentTime: 900, updatedAt: Date.now() }) };
  assert.equal(api.applyRemoteHistory(remote, {}, 'outra-conta'), false);
  assert.deepEqual(api.listContinueWatching(), []);
  assert.equal(api.applyRemoteHistory(remote, {}, 'u1'), true);
  assert.equal(api.getEpisodeResume(100, 'series', 1, 1).currentTime, 900);
  await api.flushPlaybackHistoryCloud();
});

test('nuvem incremental: commit só com chaves alteradas, sem mapa inteiro', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  const remoteItem = api.historyCloudItem(item({ id: 300, tmdbId: 300, title: 'Outra', updatedAt: 500, uid: 'u1', profileId: 'principal' }));
  global.__mockFs.docs.set('usuarios/u1', {
    historicoReproducao: { 'series:300': remoteItem, 'series:300:s1e1': remoteItem },
    historicoRemovido: {},
  });
  seriesSave({ currentTime: 600 });
  await api.flushPlaybackHistoryCloud();
  const writes = global.__mockFs.writes.filter((w) => w.key === 'usuarios/u1');
  assert.equal(writes.length, 1);
  assert.ok(writes[0].updatePaths, 'escrita incremental via FieldPath');
  assert.ok(writes[0].updatePaths.includes('historicoReproducao.series:100'));
  assert.ok(!writes[0].updatePaths.some((p) => p.includes('series:300')), 'chave inalterada fora do commit');
  assert.equal(global.__mockFs.docs.get('usuarios/u1').historicoReproducao['series:300'].title, 'Outra');
});

test('nuvem incremental: remoção vira deleteField da chave, resto intacto', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  // Conta real tem doc (cadastro cria); sync não cria doc sombra.
  global.__mockFs.docs.set('usuarios/u1', { historicoReproducao: {}, historicoRemovido: {} });
  seriesSave({ currentTime: 600 });
  await api.flushPlaybackHistoryCloud();
  global.__mockFs.writes = [];
  api.removePlaybackItem(100, 'series');
  await api.flushPlaybackHistoryCloud();
  const docData = global.__mockFs.docs.get('usuarios/u1');
  assert.equal(docData.historicoReproducao['series:100'], undefined);
  assert.equal(docData.historicoReproducao['series:100:s1e1'], undefined);
  assert.ok(docData.historicoRemovido['series:100'] > 0);
});

test('payload enxuto: duplicatas deriváveis caem, essencial fica', () => {
  const fat = item({
    uid: 'u1', profileId: 'principal',
    imageUrl: 'https://img.example/back.jpg',
    backdropUrl: 'https://img.example/back.jpg',
    posterUrl: 'https://img.example/poster.jpg',
    playerUrl: 'https://v1.watchplay.shop/tvshow/100/1/1',
    campoDesconhecido: 'x'.repeat(500),
  });
  const slim = api.historyCloudItem(fat);
  assert.equal(slim.mediaType, undefined);
  assert.equal(slim.imageUrl, undefined);
  assert.equal(slim.playerUrl, undefined);
  assert.equal(slim.backdropUrl, 'https://img.example/back.jpg');
  assert.equal(slim.currentTime, 600);
  // Whitelist na leitura: campo desconhecido não é perpetuado.
  const migrated = api.migratePlaybackHistoryStore({ 'series:100': fat });
  assert.equal(migrated['series:100'].campoDesconhecido, undefined);
});

test('poda por bytes: teto respeitado, recente e pointer sobrevivem', () => {
  const store = {};
  for (let i = 0; i < 50; i++) {
    const it = item({
      id: 1000 + i, tmdbId: 1000 + i, title: 'T'.repeat(600) + i,
      episode: 1, updatedAt: 1000 + i,
      backdropUrl: 'https://img.example/' + 'b'.repeat(600) + i + '.jpg',
      posterUrl: 'https://img.example/' + 'p'.repeat(600) + i + '.jpg',
    });
    store[`series:${1000 + i}`] = it;
    store[`series:${1000 + i}:s1e1`] = it;
  }
  const { store: prunedStore, pruned } = api.pruneHistoryStore(store, 50, 100000);
  assert.ok(api.estimateHistoryStoreBytes(prunedStore) <= api.MAX_HISTORY_CLOUD_BYTES + 2000);
  assert.ok(pruned.length > 0);
  assert.ok(prunedStore['series:1049'], 'título mais recente nunca cai');
});

test('contenção da transação (failed-precondition) cai pra escrita direta e sincroniza', async () => {
  // Log 2026-12-27: commit da transação perde a precondição de
  // updateTime pra outro sync/aba no mesmo doc. Não é payload morto:
  // a escrita direta incremental (sem precondição) tem que passar.
  global.__mockAuth.currentUser = { uid: 'u1' };
  global.__mockFs.docs.set('usuarios/u1', { historicoReproducao: {}, historicoRemovido: {} });
  global.__mockFs.failTx = 1;
  global.__mockFs.failTxCode = 'failed-precondition';
  seriesSave({ currentTime: 600 });
  await api.flushPlaybackHistoryCloud();
  assert.equal(api.isPlaybackHistoryCloudDirty(), false);
  assert.equal(global.__mockFs.docs.get('usuarios/u1').historicoReproducao['series:100'].currentTime, 600);
});

test('erro permanente: sem retry do mesmo payload nem save de play; manual desbloqueia', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  global.__mockFs.docs.set('usuarios/u1', { historicoReproducao: {}, historicoRemovido: {} });
  // Permanente de verdade: transação (3 tentativas de contenção,
  // v213) E escrita direta recusam (ex.: documento no limite 1 MiB).
  global.__mockFs.failTx = 3;
  global.__mockFs.failTxCode = 'failed-precondition';
  global.__mockFs.failUpdate = 1;
  global.__mockFs.failUpdateCode = 'failed-precondition';
  seriesSave({ currentTime: 600 });
  await api.flushPlaybackHistoryCloud();
  assert.equal(api.isPlaybackHistoryCloudDirty(), true);
  const writesAfterFail = global.__mockFs.writes.length;
  await api.flushPlaybackHistoryCloud(); // mesmo payload: não martela
  assert.equal(global.__mockFs.writes.length, writesAfterFail);
  assert.equal(api.isPlaybackHistoryCloudDirty(), true);
  seriesSave({ currentTime: 700 }); // save de play NÃO rearma (era o 400 a cada ~30s)
  await api.flushPlaybackHistoryCloud();
  assert.equal(global.__mockFs.writes.length, writesAfterFail, 'save novo do mesmo tamanho continua bloqueado');
  assert.equal(api.isPlaybackHistoryCloudDirty(), true);
  // Rearme só payload menor ou flush manual explícito.
  assert.equal(api.shouldRetryAfterPermanentBlock({ bytes: 100 }, { bytes: 100, hash: 'x' }), false);
  assert.equal(api.shouldRetryAfterPermanentBlock({ bytes: 100 }, { bytes: 99, hash: 'y' }), true);
  assert.equal(api.shouldRetryAfterPermanentBlock({ bytes: 100 }, { bytes: 100, hash: 'x' }, true), true);
  await api.flushPlaybackHistoryCloud({ manual: true });
  assert.equal(api.isPlaybackHistoryCloudDirty(), false);
  assert.equal(global.__mockFs.docs.get('usuarios/u1').historicoReproducao['series:100'].currentTime, 700);
  assert.equal(api.isPermanentHistorySyncError({ code: 'failed-precondition' }), true);
  assert.equal(api.isPermanentHistorySyncError({ code: 'unavailable' }), false);
});

test('episódios: contenção da transação cai pra escrita direta e sincroniza', async () => {
  global.__mockAuth.currentUser = { uid: 'u1' };
  global.__mockFs.docs.set('usuarios/u1', { episodiosAssistidos: {}, episodiosAssistidosMeta: {} });
  global.__mockFs.failTx = 1;
  global.__mockFs.failTxCode = 'failed-precondition';
  api.markEpisodeWatched(259909, 2, 9, true);
  await api.flushWatchedEpisodesCloud();
  assert.equal(api.isWatchedEpisodesCloudDirty(), false);
  assert.equal(global.__mockFs.docs.get('usuarios/u1').episodiosAssistidos['259909_s2_e9'], true);
});
