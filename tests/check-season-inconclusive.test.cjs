/**
 * Item 3 da bateria (/api/check-season esconde episódios que existem).
 *
 * Contrato corrigido:
 * - transitório (timeout/rede/429/5xx/403) é inconclusivo, nunca ausência;
 * - frase "não encontrada" solta não derruba página com URL de stream;
 * - catálogo só é definitivo com cobertura total 1..count (tamanho não
 *   é cobertura; vazio não prova ausência);
 * - sondagem só mira episódio fora do catálogo (sem fan-out à toa).
 * Cache/validação/concorrência/deadline já existiam — guardas no fim.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const { loadProduction } = require('./_prod-extract.cjs');

// Helpers puros extraídos do fonte real (sem node_modules/esbuild/bun).
const season = loadProduction('server/routes/checkSeasonRoutes.ts', [
  'checkSeasonCatalogVerified', 'checkSeasonProbeTargets',
]);
const unavailable = loadProduction('server/services/playbackChecks.ts', [
  'watchPlayerHtmlHasStreamUrl', 'isWatchPlayerUnavailablePage',
], {
  WATCH_STREAM_URL_RE: /url\s*:\s*["'](\/api\/watch-hls\?[^"']+|https?:\\\/\\\/[^"']+|https?:\/\/[^"']+)["']/i,
});

// Veredito real extraído, com stubs só das dependências de token/leitura
// (o fetch da playlist é mockado por teste via fetchImpl — sem rede).
const checks = loadProduction('server/services/playbackChecks.ts', [
  'verifyWatchPlayerHtmlStreamVerdict',
], {
  WATCH_STREAM_URL_RE: /url\s*:\s*["'](\/api\/watch-hls\?[^"']+|https?:\\\/\\\/[^"']+|https?:\/\/[^"']+)["']/i,
  parseWatchHlsToken: () => null,
  isWatchProxyEntryUrl: () => false,
  readTextWithCap: async (res) => ({ text: await res.text(), exceeded: false }),
});

test('catálogo definitivo só com cobertura total 1..count', () => {
  assert.equal(season.checkSeasonCatalogVerified([1, 2, 3], 3), true);
  assert.equal(season.checkSeasonCatalogVerified([1, 2, 3, 4], 3), true);
  // Tamanho >= count com buraco no meio NÃO é definitivo (E25/E26).
  const catalog = [...Array.from({ length: 24 }, (_, i) => i + 1), 27, 28];
  assert.equal(season.checkSeasonCatalogVerified(catalog, 26), false);
  // Vazio não prova ausência.
  assert.equal(season.checkSeasonCatalogVerified([], 26), false);
  assert.equal(season.checkSeasonCatalogVerified([1, 2], 0), false);
});

test('sondagem só mira episódio fora do catálogo', () => {
  const catalog = Array.from({ length: 24 }, (_, i) => i + 1);
  assert.deepEqual(season.checkSeasonProbeTargets(catalog, 26), [25, 26]);
  assert.deepEqual(season.checkSeasonProbeTargets([], 3), [1, 2, 3]);
  assert.deepEqual(season.checkSeasonProbeTargets([1, 2, 3], 3), []);
  assert.deepEqual(season.checkSeasonProbeTargets([2], 4), [1, 3, 4]);
});

const STREAM_HTML = '<html><body><script>createMyPlayer({url:"https://cdn.example/st/playlist.m3u8"})</script></body></html>';
const stubRes = (status, body = '') => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }),
  text: async () => body,
});

test('frase de ausência solta não derruba página com stream', async () => {
  const noisy = STREAM_HTML.replace('</body>', '<footer>série não encontrada? erro 404 login-card</footer></body>');
  assert.equal(unavailable.watchPlayerHtmlHasStreamUrl(noisy), true);
  assert.equal(unavailable.isWatchPlayerUnavailablePage(noisy, 'https://v2.watchplay.shop/tvshow/1/7/25', 200), false);
  // O veredito decide pela playlist, não pela frase.
  assert.equal(
    await checks.verifyWatchPlayerHtmlStreamVerdict(noisy, 1000, {
      fetchImpl: async () => stubRes(200, '#EXTM3U\n#EXT-X-VERSION:3\n'),
    }),
    'live',
  );
  assert.equal(
    await checks.verifyWatchPlayerHtmlStreamVerdict(noisy, 1000, {
      fetchImpl: async () => stubRes(404),
    }),
    'dead',
    'playlist 404 continua dead',
  );
  assert.equal(
    await checks.verifyWatchPlayerHtmlStreamVerdict(noisy, 1000, {
      fetchImpl: async () => stubRes(429),
    }),
    'unknown',
    '429 continua inconclusivo',
  );
});

test('página de ausência sem stream continua ausência; transitório não', () => {
  const absent = '<html><body>Série não encontrada</body></html>';
  assert.equal(unavailable.isWatchPlayerUnavailablePage(absent, 'https://v2.watchplay.shop/tvshow/1/7/25', 200), true);
  assert.equal(unavailable.isWatchPlayerUnavailablePage(absent, 'https://v2.watchplay.shop/login', 200), true);
  assert.equal(unavailable.isWatchPlayerUnavailablePage('', 'https://v2.watchplay.shop/tvshow/1/7/25', 404), true);
  for (const status of [401, 403, 429, 500, 503]) {
    assert.equal(
      unavailable.isWatchPlayerUnavailablePage(absent, 'https://v2.watchplay.shop/tvshow/1/7/25', status),
      false,
      `status ${status} é inconclusivo, não ausência`,
    );
  }
});

test('rota: transitório vira inconclusiveEpisodes, nunca ausência', () => {
  const src = read('server/routes/checkSeasonRoutes.ts');
  assert.match(src, /classifyHttpFailureStatus\(upstream\.status\) === "transient" \? null : false/);
  assert.match(src, /catch \{\s*return null; \/\/ timeout\/rede: inconclusivo/);
  assert.match(src, /inconclusiveEpisodes/);
  assert.match(src, /checkSeasonProbeTargets\(catalogEpisodeNumbers, count\)/);
  assert.match(src, /checkSeasonCatalogVerified\(catalogEpisodeNumbers, count\)/);
  // Catálogo vazio não é mais definitivo.
  assert.doesNotMatch(src, /episodes: \[\][\s\S]{0,200}verifiedFromCatalog: true/);
  // Sem fallback morto de temporada provando episódio.
  assert.doesNotMatch(src, /fallbackCheck|checkVizerSeason|checkVipSeason/);
});

test('guardas que já existiam: cache, validação, concorrência, deadline', () => {
  const src = read('server/routes/checkSeasonRoutes.ts');
  assert.match(src, /seasonAvailabilityCache\.get\(cacheKey\)/);
  assert.match(src, /seasonAvailabilityCacheTtlMs/);
  assert.match(src, /!\/\^\[1-9\]\\d\{0,9\}\$\/\.test\(tmdbId\)/);
  assert.match(src, /encodeURIComponent\(tmdbId\)/);
  assert.match(src, /const count = Math\.min\(rawCount, 100\)/);
  assert.match(src, /const CONCURRENCY = 5;/);
  assert.match(src, /CHECK_SEASON_DEADLINE_MS = 25000/);
  assert.match(src, /checkEpisodeInflight/);
  const caches = read('server/utils/caches.ts');
  assert.match(caches, /SEASON_AVAILABILITY_NEGATIVE_TTL_MS = 1000 \* 60/);
});
