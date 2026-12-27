const { test } = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const vm = require('node:vm');

// Reprodução do caso real: Lupin (tmdb 96677) no Play-Infinity.
// A fonte (encontrei) numera por "partes" da Netflix (S4E1 = Parte 4),
// mas o TMDB funde Parte 1+2 na Temporada 1 → /tv/96677/season/4 = 404.
const SHOW_DETAILS = {
  id: 96677,
  name: 'Lupin',
  seasons: [
    { id: 1, name: 'Parte 1', season_number: 1, episode_count: 10 },
    { id: 2, name: 'Parte 3', season_number: 2, episode_count: 7 },
    { id: 3, name: 'Parte 4', season_number: 3, episode_count: 8 },
  ],
};

const SEASON_3 = {
  id: 3,
  name: 'Parte 4',
  season_number: 3,
  episode_count: 8,
  episodes: [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({
    id: 100 + n,
    name: `Chapter ${24 + n}`,
    episode_number: n,
    season_number: 3,
    still_path: `/s3e${n}.jpg`,
    overview: '',
    air_date: '2026-10-01',
  })),
};

const SEASON_2 = {
  id: 2,
  name: 'Parte 3',
  season_number: 2,
  episode_count: 7,
  episodes: [],
};

function makeEnv(catalogEpisodes) {
  const calls = [];
  const fetchMock = async (url) => {
    calls.push(String(url));
    if (url.includes('/api/catalog-season?') && catalogEpisodes) {
      return { ok: true, status: 200, json: async () => ({ episodes: [...catalogEpisodes], source: 'encontrei-live' }) };
    }
    // Production snapshot: TMDB groups the original 170 episodes in T1,
    // while the content catalogue advertises five separate seasons.
    if (url.includes('/tv/73223?')) {
      return { ok: true, status: 200, json: async () => ({
        id: 73223, name: 'Black Clover', seasons: [
          { season_number: 1, episode_count: 170 },
          { season_number: 2, episode_count: 26 },
        ],
      }) };
    }
    if (url.includes('/tv/73223/season/2')) {
      return { ok: true, status: 200, json: async () => ({
        season_number: 2, episodes: [{ episode_number: 1, name: 'Começa a Guerra', overview: '', still_path: '/bc5e1.jpg', air_date: '2026-10-03', runtime: 24 }],
      }) };
    }
    if (url.includes('/tv/73223/season/1')) {
      return { ok: true, status: 200, json: async () => ({
        season_number: 1,
        episodes: Array.from({ length: 170 }, (_, i) => ({
          id: 1000 + i + 1, name: `Episódio geral ${i + 1}`, episode_number: i + 1,
          season_number: 1, overview: '', still_path: `/bc${i + 1}.jpg`,
          air_date: i + 1 === 155 ? '2021-01-05' : '2020-01-01', runtime: 23,
        })),
      }) };
    }
    if (url.includes('/tv/96677/season/1')) {
      return { ok: true, status: 200, json: async () => ({
        id: 1, name: 'Parte 1', season_number: 1, episode_count: 10,
        episodes: Array.from({ length: 10 }, (_, i) => ({
          id: 200 + i + 1, name: `Chapter ${i + 1}`, episode_number: i + 1,
          season_number: 1, overview: '', still_path: '', air_date: '2021-01-08',
        })),
      }) };
    }
    if (url.includes('/tv/96677/season/4')) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ success: false, status_code: 34, status_message: 'The resource you requested could not be found.' }),
      };
    }
    if (url.includes('/tv/96677/season/3/episode/1/images')) {
      return { ok: true, status: 200, json: async () => ({ stills: [{ file_path: '/still-ep1.jpg' }] }) };
    }
    if (url.includes('/tv/96677/season/3')) {
      return { ok: true, status: 200, json: async () => SEASON_3 };
    }
    if (url.includes('/tv/96677/season/2')) {
      return { ok: true, status: 200, json: async () => SEASON_2 };
    }
    if (url.includes('/tv/96677?')) {
      return { ok: true, status: 200, json: async () => SHOW_DETAILS };
    }
    if (url.includes('/tv/96677/images')) {
      return { ok: true, status: 200, json: async () => ({ backdrops: [{ file_path: '/bd1.jpg' }] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const exportsObj = {};
  const mod = { exports: exportsObj };
  const ctx = {
    module: mod,
    exports: exportsObj,
    window: { Capacitor: { isNativePlatform: () => false }, location: { protocol: 'https:' } },
    console,
    Date,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
  };
  return { calls, mod, ctx };
}

async function buildService() {
  const build = await esbuild.build({
    entryPoints: ['src/services/tmdb.ts'],
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    write: false,
  });
  return build.outputFiles[0].text;
}

const BUNDLE_PROMISE = buildService();

test('Black Clover uses source episode numbers instead of the differently divided TMDB season', async () => {
  const { calls, mod, ctx } = makeEnv([1, 2, 52]);
  vm.runInNewContext(await BUNDLE_PROMISE, ctx);
  const season = await mod.exports.getSeasonDetails(73223, 2);
  assert.deepEqual(Array.from(season.episodes, ep => ep.episode_number), [1, 2, 52]);
  assert.equal(season.season_number, 2);
  assert.equal(season.catalogEpisodes, true);
  assert.ok(!calls.some(url => url.includes('/tv/73223/season/2')));
  // Metadado enriquecido do TMDB T1 (fonte T2E1 = geral 52): nome e
  // data de lançamento reais na grade, sem trocar a numeração.
  assert.equal(season.episodes[0].name, 'Episódio geral 52');
  assert.equal(season.episodes[0].air_date, '2020-01-01');
  // Pré-imagem (quadrado da grade): still do episódio geral 52.
  assert.equal(season.episodes[0].still_path, '/bc52.jpg');
  assert.equal(season.episodes[0].season_number, 2);
});

test('Black Clover T4 (print do dono) ganha nome/data do TMDB T1 E155+', async () => {
  const { mod, ctx } = makeEnv([1, 2, 3]);
  vm.runInNewContext(await BUNDLE_PROMISE, ctx);
  const season = await mod.exports.getSeasonDetails(73223, 4);
  assert.equal(season.episodes[0].name, 'Episódio geral 155');
  assert.equal(season.episodes[0].air_date, '2021-01-05');
  assert.equal(season.episodes[0].still_path, '/bc155.jpg');
  assert.equal(season.episodes[0].episode_number, 1);
  assert.equal(season.episodes[0].season_number, 4);
});

test('Black Clover T5 with one episode never creates extra playable entries', async () => {
  const { mod, ctx } = makeEnv([1]);
  vm.runInNewContext(await BUNDLE_PROMISE, ctx);
  const season = await mod.exports.getSeasonDetails(73223, 5);
  assert.equal(season.episodes.length, 1);
  assert.equal(season.episodes[0].season_number, 5);
  // Fonte T5 = TMDB T2: nome/data da temporada pós-hiato.
  assert.equal(season.episodes[0].name, 'Começa a Guerra');
  assert.equal(season.episodes[0].air_date, '2026-10-03');
  assert.equal(season.episodes[0].still_path, '/bc5e1.jpg');
});

test('an unavailable Black Clover listing does not fabricate TMDB episodes', async () => {
  const { calls, mod, ctx } = makeEnv();
  vm.runInNewContext(await BUNDLE_PROMISE, ctx);
  const season = await mod.exports.getSeasonDetails(73223, 2);
  assert.equal(season.episodes.length, 0);
  assert.equal(season.season_number, 2);
  assert.ok(!calls.some(url => url.includes('/tv/73223/season/2')));
});

test('an empty catalogue response can recover on the next season load', async () => {
  const episodes = [];
  const { mod, ctx } = makeEnv(episodes);
  vm.runInNewContext(await BUNDLE_PROMISE, ctx);
  assert.equal((await mod.exports.getSeasonDetails(73223, 5)).episodes.length, 0);
  episodes.push(1);
  assert.equal((await mod.exports.getSeasonDetails(73223, 5)).episodes.length, 1);
});

test('Black Clover resolve partes p/ TMDB exato (T3/T4→T1, T5→T2) sem substituir', async () => {
  const { calls, mod, ctx } = makeEnv();
  vm.runInNewContext(await BUNDLE_PROMISE, ctx);
  assert.equal(await mod.exports.resolveTmdbSeasonNumber(73223, 3), 1);
  assert.equal(await mod.exports.resolveTmdbSeasonNumber(73223, 4), 1);
  assert.equal(await mod.exports.resolveTmdbSeasonNumber(73223, 5), 2);
  for (const n of [3, 4, 5]) {
    await mod.exports.getSeasonDetails(73223, n);
    await mod.exports.getTimelinePreviewImages(73223, 'tv', n, 1);
  }
  // Stills com offset: fonte T3E1 = TMDB T1E103, T4E1 = T1E155, T5E1 = T2E1.
  assert.ok(calls.some(url => url.includes('/tv/73223/season/1/episode/103/images')));
  assert.ok(calls.some(url => url.includes('/tv/73223/season/1/episode/155/images')));
  assert.ok(calls.some(url => url.includes('/tv/73223/season/2/episode/1/images')));
  assert.ok(!calls.some(url => /\/tv\/73223\/season\/[345]\//.test(url)));
});

test('getSeasonDetails remapeia temporada inexistente (Lupin fonte S4 → TMDB T3) e devolve episódios reais', async () => {
  const bundle = await BUNDLE_PROMISE;
  const { calls, mod, ctx } = makeEnv();
  vm.runInNewContext(bundle, ctx);

  const season = await mod.exports.getSeasonDetails(96677, 4);

  assert.equal(season.name, 'Parte 4');
  assert.equal(season.season_number, 4);
  assert.equal(season.episodes?.length, 8);
  assert.equal(season.episodes?.[0]?.name, 'Chapter 25');
  assert.equal(season.episodes?.[0]?.air_date, '2026-10-01');
  assert.ok(calls.some(u => u.includes('/tv/96677/season/3?')), 'fonte S4 mora na T3 do TMDB');
  assert.ok(!calls.some(u => u.includes('/tv/96677/season/4')), 'não tenta temporada inexistente');
});

test('Lupin fonte S2 (Parte 2) é a fatia E6–E10 da T1 do TMDB, com data', async () => {
  const bundle = await BUNDLE_PROMISE;
  const { calls, mod, ctx } = makeEnv();
  vm.runInNewContext(bundle, ctx);

  const season = await mod.exports.getSeasonDetails(96677, 2);

  assert.equal(season.season_number, 2);
  assert.deepEqual(Array.from(season.episodes, ep => ep.episode_number), [1, 2, 3, 4, 5]);
  assert.equal(season.episodes[0].name, 'Chapter 6');
  assert.equal(season.episodes[0].air_date, '2021-01-08');
  assert.ok(calls.some(u => u.includes('/tv/96677/season/1?')));
  assert.ok(!calls.some(u => u.includes('/tv/96677/season/2?')), 'T2 do TMDB é a Parte 3, não a Parte 2');
});

test('resolveTmdbSeasonNumber mapeia partes do Lupin (S2→T1, S3→T2, S4→T3)', async () => {
  const bundle = await BUNDLE_PROMISE;
  const { mod, ctx } = makeEnv();
  vm.runInNewContext(bundle, ctx);

  assert.equal(await mod.exports.resolveTmdbSeasonNumber(96677, 4), 3);
  assert.equal(await mod.exports.resolveTmdbSeasonNumber(96677, 3), 2);
  assert.equal(await mod.exports.resolveTmdbSeasonNumber(96677, 2), 1);
  assert.equal(await mod.exports.resolveTmdbSeasonNumber(96677, 1), 1);
});

test('getTimelinePreviewImages busca stills da temporada remapeada, não da inexistente', async () => {
  const bundle = await BUNDLE_PROMISE;
  const { calls, mod, ctx } = makeEnv();
  vm.runInNewContext(bundle, ctx);

  const imgs = await mod.exports.getTimelinePreviewImages(96677, 'tv', 4, 1);

  assert.ok(imgs.length > 0, 'deve retornar stills reais da Parte 4');
  assert.ok(calls.some(u => u.includes('/tv/96677/season/3/episode/1/images')), 'deve buscar stills do episódio na T3');
  assert.ok(!calls.some(u => u.includes('/tv/96677/season/4/episode/1/images')), 'não deve insistir na T4 inexistente');
  assert.ok(!calls.some(u => u.includes('/tv/96677/season/4?')), 'não deve buscar dados da temporada 4');
});
