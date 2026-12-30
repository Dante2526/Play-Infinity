// Fontes pequenas de marcador (2026-12-27): IntroHater integrado via
// servidor como AGREGADOR (importa Anime-Skip/IntroDB + contribuição
// própria; API sem origem por segmento) — voto dele não conta como
// concordância independente. ChapterDB (127 séries, capítulos, sem
// segmento intro/recap ainda) e SkipMe.db (URL da API não pública) e
// Anime Skip direto (client-id de conta + busca por nome, sem lookup
// por MAL/IMDb) ficaram fora; o dado do Anime Skip entra pelo
// IntroHater. Tudo com fetch mockado, sem rede.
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
let markers;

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
  markers = await load('src/services/creditsMarker');
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const D = 2700;
const seg = (startSec, endSec) => ({ startSec, endSec });
const source = (name, segments) => ({
  source: name,
  segments: { intro: null, recap: null, credits: null, preview: null, ...segments },
});

// Resposta real capturada da API pública (Breaking Bad S1E1) + sintéticos.
const INTROHATER_BB = [
  { start: 228, end: 247, label: 'Intro', votes: 1, verified: true, reportCount: 0, seriesSkip: false, videoId: 'tt0903747:1:1' },
  { start: 3434, end: 3500, label: 'Outro', votes: 1, verified: true, reportCount: 0, seriesSkip: false, videoId: 'tt0903747:1:1' },
];

test('parse IntroHater: label/segundos normalizam; voto negativo e post-credits fora', () => {
  assert.deepEqual(server.parseIntroHaterSegments(INTROHATER_BB), [
    { type: 'intro', startMs: 228000, endMs: 247000 },
    { type: 'credits', startMs: 3434000, endMs: 3500000 },
  ]);
  assert.deepEqual(server.parseIntroHaterSegments([
    { start: 0, end: 45, label: 'Recap', votes: 3 },
    { start: 50, end: 140, label: 'Intro', votes: -2 }, // comunidade reprovou
    { start: 2600, end: 2660, label: 'Preview', votes: 0 },
    { start: 2670, end: 2690, label: 'Post-Credits', votes: 5 },
    { start: 'x', end: 10, label: 'Intro', votes: 1 },
  ]), [
    { type: 'recap', startMs: 0, endMs: 45000 },
    { type: 'preview', startMs: 2600000, endMs: 2660000 },
  ]);
  assert.deepEqual(server.parseIntroHaterSegments(null), []);
  assert.deepEqual(server.parseIntroHaterSegments({ segments: [] }), []);
});

test('fetch IntroHater no servidor: URL imdb:s:e, cache, 429 transitório, imdb inválido sem fetch', async () => {
  const calls = [];
  const sources = server.createSkipMarkerSources({
    fetchFn: async (url) => { calls.push(String(url)); return jsonRes(INTROHATER_BB); },
    env: {}, animeListsCacheFile: null, now: () => 1_000_000,
  });
  const { segments } = await sources.fetchIntroHaterSegments({ imdbId: 'tt0903747', season: 1, episode: 1 });
  assert.equal(segments.length, 2);
  assert.ok(calls[0].includes('/api/v1/segments/tt0903747:1:1'), calls[0]);
  await sources.fetchIntroHaterSegments({ imdbId: 'tt0903747', season: 1, episode: 1 });
  assert.equal(calls.length, 1, '2ª consulta vem do cache do servidor');
  assert.deepEqual(await sources.fetchIntroHaterSegments({ imdbId: 'lixo', season: 1, episode: 1 }), { segments: [], transient: false });
  assert.equal(calls.length, 1, 'imdb inválido não gera fetch');

  let attempts = 0;
  const limited = server.createSkipMarkerSources({
    fetchFn: async () => { attempts++; return jsonRes({}, attempts === 1 ? 429 : 200); },
    env: {}, animeListsCacheFile: null, now: () => 2_000_000,
  });
  assert.deepEqual(await limited.fetchIntroHaterSegments({ imdbId: 'tt0903747', season: 1, episode: 2 }), { segments: [], transient: true }, '429 = transitório');
  assert.equal(attempts, 1, '429 não vira ausência definitiva (negativo curto)');
});

test('cliente extra: só imdb consulta IntroHater+IntroDB via servidor; só tmdb não; preview atravessa', async () => {
  const urls = [];
  const fetcher = async (url) => {
    urls.push(String(url));
    return { ok: true, json: async () => ({ segments: [{ type: 'preview', startMs: 2600000, endMs: 2660000 }] }) };
  };
  const onlyImdb = await client.fetchExtraSkipSources(
    { imdbId: 'tt0903747', season: 1, episode: 1 }, { fetcher },
  );
  assert.deepEqual(onlyImdb.map((r) => r.source), ['introhater', 'introdb']);
  assert.deepEqual(onlyImdb[0].segments.preview, { startSec: 2600, endSec: 2660 });
  assert.ok(urls[0].includes('/api/skip-markers/introhater?'), urls[0]);
  assert.ok(urls[0].includes('imdbId=tt0903747'), urls[0]);
  assert.ok(urls[1].includes('/api/skip-markers/introdb?'), urls[1]);
  assert.ok(urls[1].includes('imdbId=tt0903747'), urls[1]);

  urls.length = 0;
  const onlyTmdb = await client.fetchExtraSkipSources({ tmdbId: 42, season: 1, episode: 1 }, { fetcher });
  assert.deepEqual(onlyTmdb.map((r) => r.source), ['aniskip', 'publicmetadb']);
});

test('consenso: agregador não infla concordância nem relaxa sanidade sozinho', () => {
  // Eco: IntroDB + IntroHater concordando = 1 fonte independente.
  const echo = markers.consensusEpisodeSegments([
    source('introdb', { intro: seg(60, 150) }),
    source('introhater', { intro: seg(61, 150) }),
  ], D);
  assert.equal(echo.sourcesAgreeing.intro, 1, 'eco do agregador não conta como 2ª fonte');

  // Cobertura única do agregador vale como fonte única.
  const alone = markers.consensusEpisodeSegments([
    source('introhater', { intro: seg(60, 150), recap: seg(0, 45) }),
  ], D);
  assert.deepEqual(alone.segments.intro, { startSec: 60, endSec: 150 });
  assert.equal(alone.sourcesAgreeing.intro, 1);
  assert.deepEqual(alone.segments.recap, { startSec: 0, endSec: 45 });

  // Independentes + agregador: agreeing conta só independentes.
  const mixed = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }),
    source('skipdb', { intro: seg(62, 149) }),
    source('introhater', { intro: seg(61, 150) }),
  ], D);
  assert.equal(mixed.sourcesAgreeing.intro, 2);

  // Segmento que só passa na sanidade relaxada (intro 400s de comprimento
  // em cluster) não é salvo por eco: introdb+introhater = duro, cai.
  const insane = markers.consensusEpisodeSegments([
    source('introdb', { intro: seg(60, 460) }),
    source('introhater', { intro: seg(60, 460) }),
  ], D);
  assert.equal(insane.segments.intro, null, 'eco não relaxa sanidade');
});

test('PublicMetaDB preview entra no parse (botão Pular prévia)', () => {
  const segments = server.parsePublicMetaDbSegments([{
    intro_start_ms: 60000, intro_end_ms: 150000,
    preview_start_ms: 2600000, preview_end_ms: 2660000,
  }]);
  assert.ok(segments.some((s) => s.type === 'preview' && s.startMs === 2600000));
});

test('fiação: rotas introhater/introdb registradas e cache do consenso v4', () => {
  const routes = read('server/routes/skipMarkerRoutes.ts');
  assert.ok(routes.includes('/api/skip-markers/introhater'));
  assert.ok(routes.includes('/api/skip-markers/introdb'));
  const credits = read('src/services/creditsMarker.ts');
  assert.ok(credits.includes('playinfinity_credits_markers_v4'), 'v4: consenso v3 foi gravado sem IntroDB (CORS)');
  assert.ok(credits.includes('imdbId: validImdbId(query)'), 'extra recebe imdb p/ IntroHater');
});
