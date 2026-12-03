const test = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const path = require('node:path');

// Carrega apenas findSavedEpisodeResume de playbackHistory.ts (sem depender de Firebase/DOM)
function loadPlaybackHistoryHelper() {
  const entry = path.resolve(__dirname, '..', 'src', 'services', 'playbackHistory.ts');
  const out = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['firebase/*', './firebase', './tmdb', './favorites'],
  });
  const code = out.outputFiles[0].text;
  const mod = { exports: {} };
  const stubRequire = (id) => {
    if (id.includes('firebase')) return { db: null, auth: null, doc: () => {}, getDoc: async () => ({}), setDoc: async () => {}, updateDoc: async () => {} };
    if (id.includes('tmdb')) return { getDetails: async () => null };
    if (id.includes('favorites')) return { getAllCatalogItems: () => [] };
    return require(id);
  };
  new Function('require', 'module', 'exports', code)(stubRequire, mod, mod.exports);
  return mod.exports;
}

const { findSavedEpisodeResume } = loadPlaybackHistoryHelper();

test('retoma de onde parou quando o episódio clicado na grade é o mesmo do Continue Assistindo', () => {
  const history = [
    {
      id: '94605',
      tmdbId: 94605,
      title: 'Arcane',
      type: 'series',
      mediaType: 'series',
      season: 1,
      episode: 3,
      currentTime: 842.7,
      duration: 2400,
      progressPercent: 35,
      serverKey: 'srv_mixdrop',
      updatedAt: Date.now(),
    },
  ];

  const resume = findSavedEpisodeResume(history, { id: 94605, tmdbId: 94605 }, 1, 3);
  assert.deepEqual(resume, { currentTime: 842, serverKey: 'srv_mixdrop' });
});

test('não retoma se o usuário clicou em outro episódio ou outra temporada', () => {
  const history = [
    {
      id: '94605',
      tmdbId: 94605,
      title: 'Arcane',
      type: 'series',
      mediaType: 'series',
      season: 1,
      episode: 3,
      currentTime: 842,
      duration: 2400,
      progressPercent: 35,
      updatedAt: Date.now(),
    },
  ];

  assert.equal(findSavedEpisodeResume(history, { id: 94605, tmdbId: 94605 }, 1, 4), null);
  assert.equal(findSavedEpisodeResume(history, { id: 94605, tmdbId: 94605 }, 2, 3), null);
});

test('não retoma se o episódio já foi concluído (>= 95%) ou se tem <= 5s', () => {
  const history = [
    {
      id: '100',
      tmdbId: 100,
      title: 'Série A',
      type: 'series',
      season: 1,
      episode: 2,
      currentTime: 2350,
      duration: 2400,
      progressPercent: 98,
      updatedAt: Date.now(),
    },
    {
      id: '200',
      tmdbId: 200,
      title: 'Série B',
      type: 'series',
      season: 1,
      episode: 1,
      currentTime: 4,
      duration: 2400,
      progressPercent: 0,
      updatedAt: Date.now(),
    },
  ];

  assert.equal(findSavedEpisodeResume(history, { tmdbId: 100 }, 1, 2), null);
  assert.equal(findSavedEpisodeResume(history, { tmdbId: 200 }, 1, 1), null);
});
