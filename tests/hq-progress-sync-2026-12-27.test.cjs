/**
 * Sync do Continuar lendo HQ/mangá com o Firestore (pedido do Near
 * 2026-12-27): merge por updatedAt + tombstone simulados de verdade
 * no helper puro; fiação (ComicsPage/App), quota e regras travados
 * estaticamente no contrato combinado.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');

async function loadProgress() {
  const output = await esbuild.build({
    stdin: {
      contents: "export * from './src/services/hqProgress';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-hq-progress-sync.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

const entry = (seriesId, page, updatedAt, extra = {}) => ({
  seriesId,
  kind: 'comics',
  seriesName: `Série ${seriesId}`,
  chapterId: 'c1',
  chapterName: 'Capítulo 1',
  page,
  pageCount: 30,
  updatedAt,
  completed: false,
  ...extra,
});

test('merge: por série vence o updatedAt maior, séries distintas somam', async () => {
  const p = await loadProgress();
  const local = { a: entry('a', 10, 200), b: entry('b', 3, 100) };
  const remote = { a: entry('a', 5, 150), c: entry('c', 7, 120) };
  const { store, tombstones } = p.mergeHqProgress(local, remote, {}, {});
  assert.equal(store.a.page, 10, 'local mais novo vence');
  assert.equal(store.b.page, 3, 'só local fica');
  assert.equal(store.c.page, 7, 'só nuvem entra (outro aparelho)');
  assert.deepEqual(tombstones, {});

  const inverse = p.mergeHqProgress(remote, local, {}, {});
  assert.equal(inverse.store.a.page, 10, 'nuvem mais nova vence igual');
});

test('merge: tombstone remove e não ressuscita; reler depois volta', async () => {
  const p = await loadProgress();
  const remote = { a: entry('a', 5, 100) };
  const removed = p.mergeHqProgress({}, remote, { a: 200 }, {});
  assert.equal(removed.store.a, undefined, 'removido não volta da nuvem velha');
  assert.equal(removed.tombstones.a, 200);

  const reread = p.mergeHqProgress({ a: entry('a', 1, 300) }, remote, { a: 200 }, {});
  assert.equal(reread.store.a.page, 1, 'releitura depois da remoção volta');
  assert.equal(reread.tombstones.a, undefined, 'tombstone velho aposentado');

  const tie = p.mergeHqProgress({ a: entry('a', 5, 200) }, {}, {}, { a: 200 });
  assert.equal(tie.store.a, undefined, 'empate remove (remoção manda)');
});

test('remove/clear gravam tombstone só do removido; upsert aposenta', async () => {
  const p = await loadProgress();
  const storage = fakeStorage();
  p.upsertHqProgress(storage, 'u', 'principal', entry('a', 4, 100));
  p.upsertHqProgress(storage, 'u', 'principal', entry('m', 2, 100, { kind: 'manga' }));
  let store = p.removeHqProgress(storage, 'u', 'principal', 'a', 500);
  assert.equal(store.a, undefined);
  assert.equal(p.readHqProgressTombstones(storage, 'u', 'principal').a, 500);
  assert.ok(store.m, 'outra série intacta');

  store = p.clearHqProgress(storage, 'u', 'principal', (e) => e.kind === 'manga', 600);
  assert.deepEqual(store, {});
  const tombstones = p.readHqProgressTombstones(storage, 'u', 'principal');
  assert.equal(tombstones.a, 500);
  assert.equal(tombstones.m, 600, 'limpar seção tombstona só ela');

  p.upsertHqProgress(storage, 'u', 'principal', entry('a', 0, 700));
  assert.equal(
    p.readHqProgressTombstones(storage, 'u', 'principal').a,
    undefined,
    'reler aposenta o tombstone local',
  );
  assert.deepEqual(p.readHqProgress(storage, 'u', 'outro'), {}, 'outro perfil não vê');
  assert.deepEqual(p.readHqProgressTombstones(storage, 'outra-conta', 'principal'), {});
});

test('tetos: store e tombstones limitados, mais recentes ficam', async () => {
  const p = await loadProgress();
  const many = {};
  for (let i = 0; i < p.HQ_PROGRESS_MAX_ENTRIES + 50; i++) {
    many[`s${i}`] = entry(`s${i}`, 1, i);
  }
  const store = p.normalizeHqProgressStore(many);
  assert.equal(Object.keys(store).length, p.HQ_PROGRESS_MAX_ENTRIES);
  assert.ok(store[`s${p.HQ_PROGRESS_MAX_ENTRIES + 49}`], 'mais recente fica');
  assert.equal(store.s0, undefined, 'mais antigo sai');

  const removed = {};
  for (let i = 0; i < p.HQ_PROGRESS_MAX_TOMBSTONES + 10; i++) removed[`s${i}`] = i + 1;
  assert.equal(
    Object.keys(p.normalizeHqProgressTombstones(removed)).length,
    p.HQ_PROGRESS_MAX_TOMBSTONES,
  );
  // Payload sujo da nuvem não derruba nem entra gigante.
  assert.deepEqual(p.normalizeHqProgressStore('lixo'), {});
  assert.deepEqual(p.normalizeHqProgressTombstones([1, 2]), {});
  const dirty = p.normalizeHqProgressStore({
    x: entry('x', 1, 1, { seriesName: 'n'.repeat(500), coverUrl: 'u'.repeat(5000) }),
  });
  assert.ok(dirty.x.seriesName.length <= 200);
  assert.ok(dirty.x.coverUrl.length <= 1000);
});

test('assinatura: merge igual à nuvem não agenda push (sem loop)', async () => {
  const p = await loadProgress();
  const remote = { a: entry('a', 5, 100) };
  const merged = p.mergeHqProgress(remote, remote, {}, {});
  assert.equal(
    p.hqProgressSignature(merged.store, merged.tombstones),
    p.hqProgressSignature(p.normalizeHqProgressStore(remote), {}),
  );
  const withLocal = p.mergeHqProgress({ b: entry('b', 1, 50) }, remote, {}, {});
  assert.notEqual(
    p.hqProgressSignature(withLocal.store, withLocal.tombstones),
    p.hqProgressSignature(p.normalizeHqProgressStore(remote), {}),
    'local pré-sync difere da nuvem: sobe na migração',
  );
});

test('fiação: ComicsPage baixa, marca dirty e ouve outro aparelho', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /fetchHqProgressFromCloud\(uid, profileId\)/);
  assert.match(page, /HQ_PROGRESS_UPDATED_EVENT/);
  assert.match(page, /markHqProgressDirty\(reader\.uid, reader\.profileId\)/);
  assert.match(page, /markHqProgressDirty\(uid, profileId, \{ immediate: true \}\)/);
  assert.match(page, /flushHqProgressCloud\(uid, profileId\)/);
});

test('fiação: App aplica do snapshot, baixa no login/perfil e limpa na troca', () => {
  const app = read('src/App.tsx');
  assert.match(app, /applyRemoteHqProgress\(data, currentUser\.uid\)/);
  assert.match(app, /handleUserDocData\(snap\.data\(\), !!snap\.metadata\?\.hasPendingWrites\)/);
  assert.match(app, /if \(isSubscribed && !hasPendingWrites\) \{\s*applyRemoteHqProgress\(data, currentUser\.uid\);/);
  assert.match(app, /fetchHqProgressFromCloud\(\)/);
  assert.match(app, /fetchHqProgressFromCloud\(auth\.currentUser\.uid, activeProfile\.id\)/);
  assert.ok(
    (app.match(/clearLocalHqProgressSyncState\(\)/g) || []).length >= 3,
    'troca de conta/logout/revogação limpam o sync',
  );
});

test('sync: transação, quota, dirty persistido e backoff de erro', () => {
  const sync = read('src/services/hqProgressSync.ts');
  assert.match(sync, /runTransaction\(db/);
  assert.match(sync, /hqProgressoPorPerfil/);
  assert.match(sync, /hqProgressoRemovidoPorPerfil/);
  assert.match(sync, /firestoreQuotaBackoffRemainingMs\(\) > 0/);
  assert.match(sync, /noteFirestoreError\(error\)/);
  assert.match(sync, /noteFirestoreSuccess\(\)/);
  assert.match(sync, /pi:hq-progress-dirty:v1:/);
  assert.match(sync, /FAILURE_BACKOFF_MS/);
  assert.match(sync, /pagehide/);
  // Conta capturada: push de conta anterior não grava na nova.
  assert.match(sync, /auth\.currentUser\?\.uid !== uid/);
});

test('regras: campos HQ liberados p/ dono com teto; limpeza pi:hq-*', () => {
  const rules = read('firestore.rules');
  const occurrences = (rules.match(/"hqProgressoPorPerfil", "hqProgressoRemovidoPorPerfil"/g) || []).length;
  assert.equal(occurrences, 2, 'create + update liberam os campos HQ');
  assert.match(rules, /hqProgressoPorPerfil\.size\(\) <= 50/);
  assert.match(rules, /hqProgressoRemovidoPorPerfil\.size\(\) <= 50/);
  // system_settings/credenciais preservados (regra publicada).
  assert.match(rules, /match \/system_settings\/\{docId\}/);
  assert.match(rules, /match \/credenciais\/\{userId\}/);

  const safe = read('src/utils/safeStorage.ts');
  assert.match(safe, /key\.startsWith\("pi:hq-"\)/);
  assert.match(safe, /key\.startsWith\("local:pi:hq-"\)/);
});
