// Fontes extras de marcador via servidor (AniSkip c/ mapeamento
// TMDB->MAL do Fribb/anime-lists + PublicMetaDB c/ chave só no servidor)
// e o cliente skipMarkerExtraSources — tudo com fetch mockado, sem rede.
// Contrato: sempre segmentos normalizados ou vazio, nunca erro.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let server;
let client;

before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({
        stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false,
      });
      const mod = { exports: {} };
      new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
      return mod.exports;
    } catch {
      try {
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
        execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
        delete require.cache[tmp];
        return require(tmp);
      } catch {
        return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
      }
    }
  };
  server = await load('server/services/skipMarkerSources');
  client = await load('src/services/skipMarkerExtraSources');
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Dataset Fribb sintético: S1 sem season (default 1), S2 com offset,
// filme (sem tv) e entrada sem mal_id — os dois últimos fora do índice.
const DATASET = [
  { mal_id: 164, themoviedb_id: { tv: 30991 } },
  { mal_id: 999, themoviedb_id: { tv: 30991 }, season: { tmdb: 2 }, episode_offset: { tmdb: 12 } },
  { mal_id: 555, themoviedb_id: { movie: [128] } },
  { themoviedb_id: { tv: 777 } },
  { mal_id: 42, themoviedb_id: 12345 },
];

function makeSources(handler, env = {}) {
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    return handler(String(url), opts);
  };
  const sources = server.createSkipMarkerSources({
    fetchFn, env, animeListsCacheFile: null, now: () => 1_000_000,
  });
  return { sources, calls };
}

const aniskipOk = (url) => {
  if (url.includes('anime-list-full.json')) return jsonRes(DATASET);
  if (url.includes('api.aniskip.com')) {
    return jsonRes({
      found: true,
      results: [
        { interval: { startTime: 0, endTime: 60.5 }, skipType: 'recap', episodeLength: 1440 },
        { interval: { startTime: 61, endTime: 151 }, skipType: 'op', episodeLength: 1440 },
        { interval: { startTime: 1320, endTime: 1410.25 }, skipType: 'mixed-ed', episodeLength: 1440 },
      ],
      message: 'Successfully found skip times',
      statusCode: 200,
    });
  }
  throw new Error(`url inesperada: ${url}`);
};

// ── Índice TMDB->MAL ─────────────────────────────────────────────────────

test('índice Fribb: tv/season/offset entram; filme e sem mal_id ficam fora', () => {
  const index = server.buildAnimeListIndex(DATASET);
  assert.deepEqual(index.get('30991:1'), { malId: 164, episodeOffset: 0 });
  assert.deepEqual(index.get('30991:2'), { malId: 999, episodeOffset: 12 });
  assert.deepEqual(index.get('12345:1'), { malId: 42, episodeOffset: 0 }); // formato antigo (número)
  assert.equal(index.has('128:1'), false);
  assert.equal(index.has('777:1'), false);
  assert.equal(server.buildAnimeListIndex(null).size, 0);
  assert.equal(server.buildAnimeListIndex({}).size, 0);
});

// ── AniSkip ──────────────────────────────────────────────────────────────

test('AniSkip com match MAL: normaliza op/recap/mixed-ed p/ ms e cacheia', async () => {
  const { sources, calls } = makeSources(aniskipOk);
  const { segments } = await sources.fetchAniSkipSegments(
    { tmdbId: 30991, season: 1, episode: 3, durationSec: 1440 },
  );
  assert.deepEqual(segments, [
    { type: 'recap', startMs: 0, endMs: 60500 },
    { type: 'intro', startMs: 61000, endMs: 151000 },
    { type: 'credits', startMs: 1320000, endMs: 1410250 },
  ]);
  const aniskipCall = calls.find((c) => c.url.includes('api.aniskip.com'));
  assert.ok(aniskipCall.url.includes('/v2/skip-times/164/3?'), aniskipCall.url);
  assert.ok(aniskipCall.url.includes('episodeLength=1440'));
  assert.ok(decodeURIComponent(aniskipCall.url).includes('types[]=recap'));

  const beforeCalls = calls.length;
  const { segments: again } = await sources.fetchAniSkipSegments(
    { tmdbId: 30991, season: 1, episode: 3, durationSec: 1440 },
  );
  assert.deepEqual(again, segments);
  assert.equal(calls.length, beforeCalls, '2ª consulta vem do cache, sem fetch');
});

test('AniSkip temporada 2 usa MAL próprio + episode_offset', async () => {
  const { sources, calls } = makeSources(aniskipOk);
  await sources.fetchAniSkipSegments({ tmdbId: 30991, season: 2, episode: 1 });
  const aniskipCall = calls.find((c) => c.url.includes('api.aniskip.com'));
  assert.ok(aniskipCall.url.includes('/v2/skip-times/999/13?'), aniskipCall.url);
});

test('AniSkip sem match (tmdb desconhecido ou temporada não mapeada) = vazio, sem chamar AniSkip', async () => {
  const { sources, calls } = makeSources(aniskipOk);
  assert.deepEqual(await sources.fetchAniSkipSegments({ tmdbId: 424242, season: 1, episode: 1 }), { segments: [], transient: false });
  assert.deepEqual(await sources.fetchAniSkipSegments({ tmdbId: 30991, season: 3, episode: 1 }), { segments: [], transient: false });
  assert.equal(calls.filter((c) => c.url.includes('api.aniskip.com')).length, 0);
});

test('AniSkip sem rede (dataset fora) = vazio e cooldown não martela', async () => {
  const { sources, calls } = makeSources(() => { throw new Error('rede fora'); });
  assert.deepEqual(await sources.fetchAniSkipSegments({ tmdbId: 30991, season: 1, episode: 1 }), { segments: [], transient: true }, 'dataset fora = transitório, não ausência');
  const datasetCalls = calls.filter((c) => c.url.includes('anime-list-full')).length;
  assert.equal(datasetCalls, 1);
  assert.deepEqual(await sources.fetchAniSkipSegments({ tmdbId: 30991, season: 1, episode: 2 }), { segments: [], transient: true });
  assert.equal(calls.filter((c) => c.url.includes('anime-list-full')).length, 1, 'cooldown segura o retry');
});

test('AniSkip 404 (ninguém marcou) = vazio', async () => {
  const { sources } = makeSources((url) =>
    url.includes('anime-list-full') ? jsonRes(DATASET) : jsonRes({ found: false }, 404));
  assert.deepEqual(await sources.fetchAniSkipSegments({ tmdbId: 30991, season: 1, episode: 9 }), { segments: [], transient: false }, '404 = ausência definitiva');
});

test('parse AniSkip: found=false, tipo desconhecido e intervalo torto caem', () => {
  assert.deepEqual(server.parseAniSkipSegments({ found: false, results: [] }), []);
  assert.deepEqual(server.parseAniSkipSegments(null), []);
  assert.deepEqual(
    server.parseAniSkipSegments({
      found: true,
      results: [
        { interval: { startTime: 10, endTime: 5 }, skipType: 'op' },
        { interval: { startTime: 0, endTime: 90 }, skipType: 'preview' },
        { interval: { startTime: -3, endTime: 90 }, skipType: 'ed' },
      ],
    }),
    [],
  );
});

// ── PublicMetaDB ─────────────────────────────────────────────────────────

test('PublicMetaDB sem chave = vazio sem nenhum fetch', async () => {
  const { sources, calls } = makeSources(() => { throw new Error('não devia chamar'); }, {});
  assert.deepEqual(await sources.fetchPublicMetaDbSegments({ tmdbId: 1399, season: 1, episode: 1 }), { segments: [], transient: true }, 'sem chave = transitório');
  assert.equal(calls.length, 0);
});

test('PublicMetaDB com chave: Bearer, params tv e mediana dos registros', async () => {
  const { sources, calls } = makeSources(
    () => jsonRes({
      data: [
        { intro_start_ms: 0, intro_end_ms: 62000, credits_start_ms: 3180000, credits_end_ms: 3240000, recap_start_ms: null, recap_end_ms: null, preview_start_ms: 3240000, preview_end_ms: 3300000 },
        { intro_start_ms: 2000, intro_end_ms: 64000, credits_start_ms: 3170000, credits_end_ms: 3240000, recap_start_ms: 0, recap_end_ms: 30000 },
        { intro_start_ms: 999000, intro_end_ms: 1000000 },
      ],
    }),
    { PUBLICMETADB_API_KEY: 'pm-teste' },
  );
  const { segments } = await sources.fetchPublicMetaDbSegments({ tmdbId: 1399, season: 1, episode: 1 });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.startsWith('https://publicmetadb.com/api/external/skips?'), calls[0].url);
  assert.ok(calls[0].url.includes('tmdb_id=1399'));
  assert.ok(calls[0].url.includes('media_type=tv'));
  assert.equal(calls[0].opts.headers.authorization, 'Bearer pm-teste');
  // Mediana resiste ao registro torto (999000); preview entra; recap só
  // de um registro entra; null/null ignorado.
  assert.deepEqual(segments, [
    { type: 'recap', startMs: 0, endMs: 30000 },
    { type: 'intro', startMs: 2000, endMs: 64000 },
    { type: 'credits', startMs: 3175000, endMs: 3240000 },
    { type: 'preview', startMs: 3240000, endMs: 3300000 },
  ]);
});

test('PublicMetaDB 401 (chave inválida) = vazio, sem erro', async () => {
  const { sources } = makeSources(() => jsonRes({ error: 'unauthorized' }, 401), { PUBLICMETADB_API_KEY: 'pm-errada' });
  assert.deepEqual(await sources.fetchPublicMetaDbSegments({ tmdbId: 1399, season: 1, episode: 1 }), { segments: [], transient: true }, '401 = transitório');
});

test('parse PublicMetaDB aceita objeto único na raiz e array solto', () => {
  assert.deepEqual(
    server.parsePublicMetaDbSegments({ intro_start_ms: 1000, intro_end_ms: 91000 }),
    [{ type: 'intro', startMs: 1000, endMs: 91000 }],
  );
  assert.deepEqual(server.parsePublicMetaDbSegments([{ credits_start_ms: 100, credits_end_ms: 50 }]), []);
  assert.deepEqual(server.parsePublicMetaDbSegments(null), []);
});

// ── Cliente (skipMarkerExtraSources) ─────────────────────────────────────

test('cliente busca as duas rotas e devolve RawEpisodeSegments-like', async () => {
  const urls = [];
  const fetcher = async (url) => {
    urls.push(String(url));
    if (String(url).includes('/aniskip')) {
      return jsonRes({ segments: [{ type: 'intro', startMs: 61000, endMs: 151000 }] });
    }
    return jsonRes({ segments: [{ type: 'credits', startMs: 1320000, endMs: 1410000 }] });
  };
  const results = await client.fetchExtraSkipSources(
    { tmdbId: 30991, season: 1, episode: 3, durationSec: 1440 },
    { fetcher },
  );
  assert.equal(urls.length, 2);
  assert.ok(urls.every((u) => u.includes('tmdbId=30991') && u.includes('season=1') && u.includes('episode=3')));
  assert.deepEqual(results, [
    { source: 'aniskip', segments: { intro: { startSec: 61, endSec: 151 }, recap: null, credits: null, preview: null }, failed: false },
    { source: 'publicmetadb', segments: { intro: null, recap: null, credits: { startSec: 1320, endSec: 1410 }, preview: null }, failed: false },
  ]);
});

test('cliente: vazio definitivo não é failed; timeout e HTTP ruim são', async () => {
  const empty = await client.fetchExtraSkipSources(
    { tmdbId: 1, season: 1, episode: 1 },
    { fetcher: async () => jsonRes({ segments: [] }) },
  );
  assert.ok(empty.every((r) => r.failed === false && !r.segments.intro));

  const hanging = (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const timedOut = await client.fetchExtraSkipSources(
    { tmdbId: 1, season: 1, episode: 1 },
    { fetcher: hanging, timeoutMs: 20 },
  );
  assert.ok(timedOut.every((r) => r.failed === true));

  const httpBad = await client.fetchExtraSkipSources(
    { tmdbId: 1, season: 1, episode: 1 },
    { fetcher: async () => jsonRes({}, 500) },
  );
  assert.ok(httpBad.every((r) => r.failed === true));
});

test('cliente sem tmdbId/temporada válida não consulta nada', async () => {
  let called = 0;
  const fetcher = async () => { called += 1; return jsonRes({ segments: [] }); };
  assert.deepEqual(await client.fetchExtraSkipSources({ tmdbId: null, season: 1, episode: 1 }, { fetcher }), []);
  assert.deepEqual(await client.fetchExtraSkipSources({ tmdbId: 1, season: 0, episode: 1 }, { fetcher }), []);
  assert.equal(called, 0);
});

// ── Wiring ───────────────────────────────────────────────────────────────

test('rotas registradas no server.ts e paths do contrato', () => {
  const serverTs = read('server.ts');
  assert.ok(serverTs.includes('import skipMarkerRouter from "./server/routes/skipMarkerRoutes"'));
  assert.ok(serverTs.includes('app.use(skipMarkerRouter)'));
  const routes = read('server/routes/skipMarkerRoutes.ts');
  assert.ok(routes.includes('"/api/skip-markers/aniskip"'));
  assert.ok(routes.includes('"/api/skip-markers/publicmetadb"'));
});


test('índice Fribb: especial season=0 e filme não sequestram a T1 (auditoria 2026-12-27)', () => {
  const index = server.buildAnimeListIndex([
    { mal_id: 111, type: 'SPECIAL', themoviedb_id: { tv: 500 }, season: { tmdb: 0 } },
    { mal_id: 222, type: 'TV', themoviedb_id: { tv: 500 }, season: { tmdb: 1 } },
    { mal_id: 333, type: 'MOVIE', themoviedb_id: 600 },
    { mal_id: 444, type: 'MOVIE', themoviedb_id: { tv: 700 } },
    { mal_id: 555, type: 'OVA', themoviedb_id: { tv: 800 } },
    { mal_id: 666, type: 'ONA', themoviedb_id: 900 },
    { mal_id: 777, type: 'TV', themoviedb_id: { tv: 1000 }, season: { tmdb: 0 } },
  ]);
  assert.deepEqual(index.get('500:1'), { malId: 222, episodeOffset: 0 }, 'T1 é da série, não do especial');
  assert.equal(index.has('600:1'), false, 'filme (número) fora do namespace TV');
  assert.equal(index.has('700:1'), false, 'filme fora mesmo com tv no objeto');
  assert.equal(index.has('800:1'), false, 'OVA sem temporada não vira T1');
  assert.deepEqual(index.get('900:1'), { malId: 666, episodeOffset: 0 }, 'ONA episódico entra');
  assert.equal(index.has('1000:1'), false, 'season=0 nunca vira T1');
});

test('cliente: transient do servidor vira failed (não grava negativo de 7d)', async () => {
  const results = await client.fetchExtraSkipSources(
    { tmdbId: 1, season: 1, episode: 1 },
    { fetcher: async () => jsonRes({ segments: [], transient: true }) },
  );
  assert.ok(results.every((r) => r.failed === true));
  const routes = read('server/routes/skipMarkerRoutes.ts');
  assert.match(routes, /transient: true/, 'rota expõe transient');
  assert.match(routes, /result\.transient \? "no-store"/, 'transitório sem cache HTTP');
});
