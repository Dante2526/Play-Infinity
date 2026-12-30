/**
 * Testes do meusanimesSqliteStore.ts + lookup SQLite + modo live fallback
 * + extração Blogger MP4 + wrapper HTML + registro no modal Áudio + Servidor.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const esbuild = require('esbuild');
const sqlite3 = (() => { try { return require('node:sqlite'); } catch { return null; } })();

const root = path.resolve(__dirname, '..');

async function compile() {
  const output = await esbuild.build({
    stdin: {
      contents: `
        export { openMeusAnimesSqlite, findMeusAnimesDb, isMeusAnimesSqliteAvailable, getMeusAnimesStore } from './server/services/meusanimesSqliteStore';
        export {
          resolveMeusAnimesStream,
          lookupMeusAnimesSqlite,
          mapUiSeasonToMeusAnimes,
          parseBloggerVideoHtml,
          isSafeMeusAnimesSourceUrl,
          isSafeMeusAnimesMediaUrl,
          buildMeusAnimesWrapperHtml,
        } from './server/services/meusanimesResolver';
        export { meusanimesPresenceHint } from './server/services/catalogueSources';
        export { ADDITIONAL_VOD_SERVERS } from './src/data/additionalVodServers';
        export { isMeusAnimesServerKey, isSkinSupportedServerKey, serverHonorsResumeTimeParam } from './src/utils/playerServerKeys';
        export { isExternalIframePlayer } from './src/utils/playerIntegration';
        export { buildPlayerServers } from './src/services/playerServers';
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-meusanimes.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function buildTempDb(dbPath) {
  if (!sqlite3) throw new Error('node:sqlite indisponível');
  const db = new sqlite3.DatabaseSync(dbPath);
  db.exec(`
    DROP TABLE IF EXISTS meta;
    DROP TABLE IF EXISTS movies;
    DROP TABLE IF EXISTS episodes;
    DROP TABLE IF EXISTS serie_ids;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE movies (tmdb_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, slug TEXT);
    CREATE TABLE episodes (
      tmdb_id INTEGER NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
      payload TEXT NOT NULL, slug TEXT,
      PRIMARY KEY (tmdb_id, season, episode)
    );
    CREATE TABLE serie_ids (tmdb_id INTEGER PRIMARY KEY, serie_id INTEGER NOT NULL);
  `);
  const epPayload = JSON.stringify({
    tmdb_id: 73223,
    season: 2,
    episode: 1,
    title: 'Black Clover Dublado',
    slug: 'black-clover-dublado',
    dub: { postId: 3832, siteTmdb: '732232', url: 'https://www.blogger.com/video.g?token=AD6v5dxTestTokenDub1234567890' },
    leg: { postId: 1424, siteTmdb: '73223', url: 'https://www.blogger.com/video.g?token=AD6v5dxTestTokenLeg1234567890' },
  });
  const moviePayload = JSON.stringify({
    tmdb_id: 812225,
    title: 'Black Clover Movie Dublado',
    slug: 'black-clover-movie-dublado',
    dub: { postId: 4011, siteTmdb: '812225', url: 'https://www.blogger.com/video.g?token=AD6v5dxTestMovieDub1234567890' },
  });
  db.prepare("INSERT INTO meta(key,value) VALUES('schema_version','1')").run();
  db.prepare("INSERT INTO meta(key,value) VALUES('source','meusanimes-test')").run();
  db.prepare("INSERT INTO episodes(tmdb_id,season,episode,payload,slug) VALUES(73223,2,1,?,?)").run(epPayload, 'black-clover-dublado');
  db.prepare("INSERT INTO serie_ids(tmdb_id,serie_id) VALUES(73223,3832)").run();
  db.prepare("INSERT INTO movies(tmdb_id,payload,slug) VALUES(812225,?,?)").run(moviePayload, 'black-clover-movie-dublado');
  db.close();
}

test('meusanimesSqliteStore abre DB schema_version=1 e resolve dublado prioritariamente', { skip: !sqlite3 }, async () => {
  const mod = await compile();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-sql-'));
  const dbPath = path.join(dir, 'meusanimes-catalog.db');
  buildTempDb(dbPath);
  const store = mod.openMeusAnimesSqlite(dbPath);
  assert.ok(store, 'store abriu');
  assert.equal(store.meta('schema_version'), '1');
  assert.equal(store.episodeIndex.size, 1);
  assert.equal(store.movieIndex.size, 1);

  const ep = store.episodeIndex.get('73223:2:1');
  assert.ok(ep?.dub?.url?.includes('TestTokenDub'));
  assert.ok(ep?.leg?.url?.includes('TestTokenLeg'));

  const hint = mod.meusanimesPresenceHint(ep);
  assert.deepEqual(hint, { audioPriority: 0, warm: true });

  const legOnlyHint = mod.meusanimesPresenceHint({ leg: ep.leg });
  assert.deepEqual(legOnlyHint, { audioPriority: 2, warm: true });

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseBloggerVideoHtml prioriza 720p (itag=22) sobre 360p (itag=18) e valida hosts SSRF', async () => {
  const mod = await compile();
  const fakeHtml = `
    "https://rr1---sn-abc.googlevideo.com/videoplayback?expire\\u003d1899999999\\u0026itag\\u003d18\\u0026mime\\u003dvideo/mp4\\u0026dur\\u003d1430.07"
    "https://rr2---sn-xyz.googlevideo.com/videoplayback?expire\\u003d1899999999\\u0026itag\\u003d22\\u0026mime\\u003dvideo/mp4\\u0026dur\\u003d1430.07"
  `;
  const parsed = mod.parseBloggerVideoHtml(fakeHtml);
  assert.ok(parsed);
  assert.equal(parsed.itag, '22');
  assert.equal(parsed.duration, 1430.07);
  assert.ok(parsed.mp4Url.startsWith('https://rr2---sn-xyz.googlevideo.com/videoplayback'));

  assert.equal(mod.isSafeMeusAnimesSourceUrl('https://www.blogger.com/video.g?token=AD6v5dxFc54K2U3TUxrC4LObigAvdjDB'), true);
  assert.equal(mod.isSafeMeusAnimesSourceUrl('http://127.0.0.1/video.mp4'), false);
  assert.equal(mod.isSafeMeusAnimesSourceUrl('https://superflixapi.top/video.mp4'), false);
  assert.equal(mod.isSafeMeusAnimesMediaUrl('https://rr1---sn-abc.googlevideo.com/videoplayback?itag=22'), true);
  assert.equal(mod.isSafeMeusAnimesMediaUrl('https://169.254.169.254/latest/meta-data'), false);
});

test('wrapper HTML MeusAnimes implementa protocolo WATCHPLAY completo para NetflixPlayerSkin', async () => {
  const mod = await compile();
  const html = mod.buildMeusAnimesWrapperHtml('/api/meusanimes-stream?u=abc&sig=123', 42, 'dub', '73223:2:1');
  assert.ok(html.includes('WATCHPLAY_STATUS'));
  assert.ok(html.includes('WATCHPLAY_VIDEO_PLAYING'));
  assert.ok(html.includes('WATCHPLAY_VIDEO_PAUSED'));
  assert.ok(html.includes('WATCHPLAY_ERROR'));
  assert.ok(html.includes('SEEK_ABSOLUTE'));
  assert.ok(html.includes('SEEK_RELATIVE'));
  assert.ok(html.includes('SET_PLAYBACK_RATE'));
  assert.ok(html.includes('SET_VOLUME'));
  assert.ok(html.includes('SET_MUTED'));
  assert.ok(html.includes('SKIP_INTRO'));
});

test('srv_meusanimes registrado no modal Áudio + Servidor, skin Netflix e playerServers (animes)', async () => {
  const mod = await compile();
  assert.ok(mod.ADDITIONAL_VOD_SERVERS.some((s) => s.key === 'srv_meusanimes'));
  assert.equal(mod.isMeusAnimesServerKey('srv_meusanimes'), true);
  assert.equal(mod.isSkinSupportedServerKey('srv_meusanimes'), true);
  assert.equal(mod.serverHonorsResumeTimeParam('srv_meusanimes'), true);
  assert.equal(mod.isExternalIframePlayer('/api/meusanimes-proxy-iframe?tmdb_id=73223&s=2&e=1'), false);

  const animeServers = mod.buildPlayerServers({
    isSeries: true,
    isAnimeMedia: true,
    season: 2,
    episode: 1,
    title: 'Black Clover',
    tmdbId: 73223,
    effectiveMovieId: 73223,
    mixdropFileId: null,
    streamtapeFileId: null,
    blockedServerKeys: new Set(),
    mixdropFileIdsRef: { current: {} },
    streamtapeFileIdsRef: { current: {} },
    lastKnownTimeRef: { current: 120 },
    buildBalancedMixdropUrl: () => null,
    buildMixdropFallbackUrl: () => '/api/md-stream',
  });
  const ma = animeServers.find((s) => s.key === 'srv_meusanimes');
  assert.ok(ma, 'srv_meusanimes aparece em buildPlayerServers para anime');
  const url = ma.buildUrl('73223', 2, 1);
  assert.ok(url.startsWith('/api/meusanimes-proxy-iframe?'));
  assert.ok(url.includes('tmdb_id=73223'));
  assert.ok(url.includes('s=2'));
  assert.ok(url.includes('e=1'));
  assert.ok(url.includes('t=120'));
  assert.equal(ma.isMatch(url), true);

  // Não-anime não inclui srv_meusanimes (mesma regra do srv_anidigital)
  const nonAnimeServers = mod.buildPlayerServers({
    isSeries: true,
    isAnimeMedia: false,
    season: 1,
    episode: 1,
    title: 'Breaking Bad',
    tmdbId: 1396,
    effectiveMovieId: 1396,
    mixdropFileId: null,
    streamtapeFileId: null,
    blockedServerKeys: new Set(),
    mixdropFileIdsRef: { current: {} },
    streamtapeFileIdsRef: { current: {} },
    lastKnownTimeRef: { current: 0 },
    buildBalancedMixdropUrl: () => null,
    buildMixdropFallbackUrl: () => '/api/md-stream',
  });
  assert.equal(nonAnimeServers.some((s) => s.key === 'srv_meusanimes'), false);
});

test('mapUiSeasonToMeusAnimes alinha temporadas divididas (Black Clover UI T1..T5 vs MA T1=170, T2=13) sem alterar séries 1:1', async () => {
  const mod = await compile();
  const uiBlackClover = new Map([[1, 51], [2, 51], [3, 52], [4, 16], [5, 9]]);
  const maBlackClover = new Map([[1, 170], [2, 13]]);

  // T5E10..E13 (novos episódios que só existem em MA T2) → M2E10..E13 sem cap
  const t5e10 = mod.mapUiSeasonToMeusAnimes(uiBlackClover, maBlackClover, 5, 10);
  assert.equal(t5e10.season, 2);
  assert.equal(t5e10.episode, 10);
  assert.equal(t5e10.episodeOffset, 0);
  assert.equal(t5e10.remapped, true);
  assert.equal(t5e10.uiLimit, undefined);

  const t5e11 = mod.mapUiSeasonToMeusAnimes(uiBlackClover, maBlackClover, 5, 11);
  assert.equal(t5e11.season, 2);
  assert.equal(t5e11.episode, 11);
  assert.equal(t5e11.remapped, true);

  // T1..T4 mapeiam para M1 com offsets acumulados (0, 51, 102, 154)
  const t1e1 = mod.mapUiSeasonToMeusAnimes(uiBlackClover, maBlackClover, 1, 1);
  assert.equal(t1e1.season, 1);
  assert.equal(t1e1.episode, 1);
  assert.equal(t1e1.episodeOffset, 0);
  assert.equal(t1e1.uiLimit, 51);

  const t2e1 = mod.mapUiSeasonToMeusAnimes(uiBlackClover, maBlackClover, 2, 1);
  assert.equal(t2e1.season, 1);
  assert.equal(t2e1.episode, 52);
  assert.equal(t2e1.episodeOffset, 51);
  assert.equal(t2e1.remapped, true);

  const t4e16 = mod.mapUiSeasonToMeusAnimes(uiBlackClover, maBlackClover, 4, 16);
  assert.equal(t4e16.season, 1);
  assert.equal(t4e16.episode, 170);
  assert.equal(t4e16.episodeOffset, 154);

  // Mesmo que UI T5 tenha poucos episódios (ex.: 2), última temporada não é capada
  const uiBlackCloverEarly = new Map([[1, 51], [2, 51], [3, 52], [4, 16], [5, 2]]);
  const t5Early = mod.mapUiSeasonToMeusAnimes(uiBlackCloverEarly, maBlackClover, 5, 13);
  assert.equal(t5Early.season, 2);
  assert.equal(t5Early.episode, 13);
  assert.equal(t5Early.uiLimit, undefined);

  // Mesmo que UI T5 ainda não esteja no snapshot local (só S1..S4 somando 170), projeta T5 → M2
  const uiWithoutS5 = new Map([[1, 51], [2, 51], [3, 52], [4, 16]]);
  const t5Projected = mod.mapUiSeasonToMeusAnimes(uiWithoutS5, maBlackClover, 5, 10);
  assert.equal(t5Projected.season, 2);
  assert.equal(t5Projected.episode, 10);
  assert.equal(t5Projected.remapped, true);
  assert.equal(t5Projected.uiLimit, undefined);

  // Série normal 1:1 não sofre remapeamento
  const uiNormal = new Map([[1, 24], [2, 23]]);
  const maNormal = new Map([[1, 24], [2, 23]]);
  const normalRes = mod.mapUiSeasonToMeusAnimes(uiNormal, maNormal, 2, 5);
  assert.equal(normalRes.season, 2);
  assert.equal(normalRes.episode, 5);
  assert.equal(normalRes.remapped, false);
});

test('resolveMeusAnimesStream mantém legendado quando dublado não saiu e promove automaticamente para dublado live assim que disponível', { skip: !sqlite3 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-dub-up-'));
  const dbPath = path.join(dir, 'meusanimes-catalog.db');
  const db = new sqlite3.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE movies (tmdb_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, slug TEXT);
    CREATE TABLE episodes (
      tmdb_id INTEGER NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
      payload TEXT NOT NULL, slug TEXT,
      PRIMARY KEY (tmdb_id, season, episode)
    );
    CREATE TABLE serie_ids (tmdb_id INTEGER PRIMARY KEY, serie_id INTEGER NOT NULL);
  `);
  db.prepare("INSERT INTO meta(key,value) VALUES('schema_version','1')").run();
  const legOnlyPayload1 = JSON.stringify({
    tmdb_id: 9973223,
    season: 2,
    episode: 11,
    title: 'Black Clover',
    slug: 'black-clover',
    leg: { postId: 1424, siteTmdb: '9973223', url: 'https://www.blogger.com/video.g?token=AD6v5dxOnlyLegToken1234567890' },
  });
  const legOnlyPayload2 = JSON.stringify({
    tmdb_id: 9973224,
    season: 2,
    episode: 11,
    title: 'Black Clover',
    slug: 'black-clover',
    leg: { postId: 1425, siteTmdb: '9973224', url: 'https://www.blogger.com/video.g?token=AD6v5dxOnlyLegToken2234567890' },
  });
  db.prepare("INSERT INTO episodes(tmdb_id,season,episode,payload,slug) VALUES(9973223,2,11,?,?)").run(legOnlyPayload1, 'black-clover');
  db.prepare("INSERT INTO episodes(tmdb_id,season,episode,payload,slug) VALUES(9973224,2,11,?,?)").run(legOnlyPayload2, 'black-clover');
  db.close();

  const prevEnv = process.env.MEUSANIMES_DB_PATH;
  const origFetch = global.fetch;
  process.env.MEUSANIMES_DB_PATH = dbPath;

  try {
    const mod = await compile();

    // Caso 1: live ainda não tem dublado → retorna legendado do SQLite
    global.fetch = async () => new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const legRes = await mod.resolveMeusAnimesStream({
      type: 'tv',
      tmdbId: 9973223,
      season: 2,
      episode: 11,
      name: 'Black Clover',
      audio: 'dub',
    });
    assert.equal(legRes.source, 'sqlite');
    assert.equal(legRes.dub, false);
    assert.equal(legRes.leg, true);
    assert.equal(legRes.audio, 'leg');
    assert.ok(legRes.sourceUrl?.includes('OnlyLegToken1234567890'));

    // Caso 2: live já publicou dublado → promove automaticamente para dublado
    global.fetch = async (input) => {
      const url = String(input);
      if (url.includes('/search.php')) {
        return new Response(JSON.stringify([
          { post_id: 3832, title: 'Black Clover Dublado', tmdb: '99732242', is_movie: 0 },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/posts/get-video.php')) {
        return new Response(JSON.stringify({
          success: true,
          videoUrl: 'https://www.blogger.com/video.g?token=AD6v5dxFreshDubLive1234567890',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    };
    const dubRes = await mod.resolveMeusAnimesStream({
      type: 'tv',
      tmdbId: 9973224,
      season: 2,
      episode: 11,
      name: 'Black Clover',
      audio: 'dub',
    });
    assert.equal(dubRes.source, 'live');
    assert.equal(dubRes.dub, true);
    assert.equal(dubRes.audio, 'dub');
    assert.ok(dubRes.sourceUrl?.includes('FreshDubLive1234567890'));
  } finally {
    global.fetch = origFetch;
    if (prevEnv === undefined) delete process.env.MEUSANIMES_DB_PATH;
    else process.env.MEUSANIMES_DB_PATH = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('busca de legendas (/api/subtitles) mapeia temporadas divididas via mapSourceEpisodeToTmdb (player, pré-busca, Cast e download)', () => {
  const files = [
    'src/hooks/useSubtitleLookup.ts',
    'src/pages/DetailsPage.tsx',
    'src/services/downloadService.ts',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes('mapSourceEpisodeToTmdb'), `${rel} deve mapear temporada/episódio via mapSourceEpisodeToTmdb antes de /api/subtitles`);
  }
  const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useSubtitleLookup.ts'), 'utf8');
  assert.ok((hookSrc.match(/mapSourceEpisodeToTmdb\(/g) || []).length >= 2, 'useSubtitleLookup deve mapear tanto na pré-busca quanto no lookup principal');
});


