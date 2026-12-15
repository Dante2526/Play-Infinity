const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

async function loadWatchedEpisodes() {
  const store = new Map();
  global.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  global.window = {
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  global.document = {
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: 'visible',
  };
  global.CustomEvent = class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  };

  const root = path.resolve(__dirname, '..');
  const out = await esbuild.build({
    entryPoints: [path.join(root, 'src/services/watchedEpisodes.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    plugins: [{
      name: 'stub-firebase',
      setup(b) {
        b.onResolve({ filter: /firebase/ }, (args) => ({ path: args.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const auth = { currentUser: null }; export const db = {}; export const doc = () => ({}); export const getDoc = async () => ({ exists: () => false }); export const setDoc = async () => {}; export const updateDoc = async () => {}; export const runTransaction = async (db, fn) => fn({ get: async () => ({ exists: () => false, data: () => ({}) }), set: () => {}, update: () => {}, delete: () => {} }); export const serverTimestamp = () => Date.now(); export const deleteField = () => ({ __delete: true }); export class FieldPath { constructor(...parts) { this.parts = parts; } }',
        }));
      },
    }],
  });

  const m = new Module(path.join(root, 'tests/virtual-watched.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-watched.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  return m.exports;
}

test('getInitialUnwatchedSeason pula temporadas concluídas em sequência (T1 -> T2 -> T3)', async () => {
  const { markSeasonWatched, getInitialUnwatchedSeason } = await loadWatchedEpisodes();
  const seriesId = 90001;
  const counts = { 1: 8, 2: 10, 3: 6 };
  const getCount = (s) => counts[s] || 0;

  // Nenhuma concluída -> abre na T1
  assert.equal(getInitialUnwatchedSeason(seriesId, [1, 2, 3], getCount), 1);

  // T1 concluída -> abre direto na T2
  markSeasonWatched(seriesId, 1, 8, true);
  assert.equal(getInitialUnwatchedSeason(seriesId, [1, 2, 3], getCount), 2);

  // T1 e T2 concluídas -> abre direto na T3
  markSeasonWatched(seriesId, 2, 10, true);
  assert.equal(getInitialUnwatchedSeason(seriesId, [1, 2, 3], getCount), 3);

  // Todas concluídas -> mantém na última temporada disponível (T3)
  markSeasonWatched(seriesId, 3, 6, true);
  assert.equal(getInitialUnwatchedSeason(seriesId, [1, 2, 3], getCount), 3);

  // Se T2 for desmarcada -> volta a abrir na primeira pendente (T2)
  markSeasonWatched(seriesId, 2, 10, false);
  assert.equal(getInitialUnwatchedSeason(seriesId, [1, 2, 3], getCount), 2);
});

test('getInitialUnwatchedSeason não pula temporada quando episodeCount ainda é 0 ou só há 1 temporada', async () => {
  const { markSeasonWatched, getInitialUnwatchedSeason } = await loadWatchedEpisodes();
  const seriesId = 90002;
  markSeasonWatched(seriesId, 1, 8, true);

  assert.equal(getInitialUnwatchedSeason(seriesId, [1], () => 8), 1);
  assert.equal(getInitialUnwatchedSeason(seriesId, [1, 2], () => 0), 1);
});
