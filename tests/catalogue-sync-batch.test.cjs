const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { loadProduction } = require('./_prod-extract.cjs');

/**
 * Frente B (backend catálogo): batch unificado leve, sync incremental
 * Encontrei/Vizer + snapshot runtime, watchers sobre overlay e webhook sem
 * fallback hardcoded. Determinístico, sem bun/esbuild/rede: playableBatch
 * (módulo puro, sem imports) é importado direto com strip de tipos do
 * Node; os demais serviços têm as declarações reais extraídas via
 * _prod-extract (mesmo fallback dos outros testes).
 */
let batchPromise = null;
function loadBatch() {
  if (!batchPromise) {
    batchPromise = import(pathToFileURL(path.resolve(__dirname, '../server/services/playableBatch.ts')).href);
  }
  return batchPromise;
}

function loadSync() {
  return loadProduction('server/services/catalogueSync.ts', [
    'OVERLAY_CAP', 'SNAPSHOT_MIN_TOTAL', 'SNAPSHOT_MAX_DROP_RATIO', 'cleanIds',
    'isPrimaryInstance', 'syncIntervalMs', 'jitterDelayMs', 'buildSnapshotVersion',
    'validateIdSnapshot', 'parseAvailableSnapshot', 'parseDeadSourceIds',
    'parseAudioHints', 'audioHintFromLabel',
    'mergeOverlay', 'emptyOverlay', 'atomicWriteJsonSync',
  ], { fs, path, crypto });
}

// ---------------------------------------------------------------- batch puro

test('batch: evidência de presença lista todos os servidores e áudio honesto', async () => {
  const batch = await loadBatch();
  const presence = {
    srv_byse: { listed: true, audioPriority: 2 },
    srv_mixdrop: { listed: true, audioPriority: 0 },
    srv_streamtape: { listed: false, audioPriority: 0 },
    srv_vidara: { listed: true, audioPriority: 1 },
    srv_lulu: { listed: true, audioPriority: 2 },
    srv_vip: { listed: true, audioPriority: 0 },
    srv_watchplay: { listed: false, audioPriority: 1 },
    srv_saimo_hls: { listed: true, audioPriority: 2 },
    srv_anidigital: { listed: true, audioPriority: 1 },
  };
  const evidence = batch.evidenceFromPresence(presence);
  // srv_lulu presente na entrada mas fora da lista: servidor removido.
  assert.deepEqual(evidence.servers, ['srv_byse', 'srv_mixdrop', 'srv_saimo_hls', 'srv_vidara', 'srv_vip', 'srv_anidigital']);
  assert.equal(evidence.audio, 'dub'); // dub vence sub/desconhecido

  // Só legendado conhecido -> sub; só desconhecido -> null (nunca inventa).
  assert.equal(batch.evidenceFromPresence({ srv_byse: { listed: true, audioPriority: 2 } }).audio, 'sub');
  assert.equal(batch.evidenceFromPresence({ srv_vidara: { listed: true, audioPriority: 1 } }).audio, null);
  assert.deepEqual(batch.evidenceFromPresence(null), { servers: [], audio: null });
});

test('batch: evidência de entrada de catálogo e Saimo', async () => {
  const batch = await loadBatch();
  const entry = batch.evidenceFromCatalogEntry({
    audio: 'Legendado',
    servers: { mixdrop: 'abc', streamtape: 'def', byse: '', doodstream: 'ghi' },
    server_audio: { streamtape: 'Dublado' },
  });
  assert.deepEqual(entry.servers, ['srv_mixdrop', 'srv_streamtape']);
  assert.equal(entry.audio, 'dub');
  // Placeholder sem servidor mapeado: confirma pelo índice, sem inventar.
  assert.deepEqual(batch.evidenceFromCatalogEntry({ servers: {} }), { servers: [], audio: null });

  assert.deepEqual(
    batch.evidenceFromSaimoEntry({ servers: { saimo_dub: [], saimo_leg: ['x'] } }),
    { listed: true, servers: ['srv_saimo'], audio: 'sub' },
  );
  assert.equal(batch.evidenceFromSaimoEntry(null).listed, false);
});

test('batch: normalize preserva tipo, dedupe e aceita nome opcional', async () => {
  const batch = await loadBatch();
  const items = batch.normalizeBatchItems([
    { id: 10, type: 'movie' },
    { id: 10, type: 'series', name: '  Série X  ' },
    { id: 10, type: 'movie' },
    { id: -1, type: 'movie' },
    { id: 'abc' },
    42,
  ], undefined);
  assert.deepEqual(items, [
    { id: 10, type: 'movie', name: undefined },
    { id: 10, type: 'tv', name: 'Série X' },
    { id: 42, type: undefined, name: undefined },
  ]);
  assert.deepEqual(batch.normalizeBatchItems(undefined, ['7', '7', '8']), [
    { id: 7, type: undefined, name: undefined },
    { id: 8, type: undefined, name: undefined },
  ]);
});

test('batch: season/episode alvo validado/clampado, dedupe considera S/E', async () => {
  const batch = await loadBatch();
  const items = batch.normalizeBatchItems([
    { id: 10, type: 'tv', season: 3, episode: 5 }, // temporada nova
    { id: 10, type: 'tv', season: 3, episode: 5 }, // dedupe exato
    { id: 10, type: 'tv' }, // 1x1 legado: pergunta distinta
    { id: 10, type: 'tv', season: 1, episode: 1 }, // 1x1 explícito = ausente
    { id: 10, type: 'tv', season: 2 }, // episódio ausente vira 1
    { id: 10, type: 'movie', season: 3, episode: 5 }, // filme ignora S/E
    { id: 11, season: '4', episode: '2' }, // sem tipo: alvo vale p/ TV
    { id: 12, type: 'series', season: 5000, episode: 99999 }, // clamp nos tetos
    { id: 13, type: 'tv', season: 0, episode: -3 }, // clamp no piso = 1x1
    { id: 14, type: 'tv', season: 'x', episode: 7 }, // parte inválida vira 1
    { id: 15, type: 'tv', season: 2.9, episode: true }, // trunca; bool inválido
    { id: 16, type: 'tv', season: Infinity, episode: NaN },
  ], undefined);
  assert.deepEqual(items, [
    { id: 10, type: 'tv', name: undefined, season: 3, episode: 5 },
    { id: 10, type: 'tv', name: undefined },
    { id: 10, type: 'tv', name: undefined, season: 2, episode: 1 },
    { id: 10, type: 'movie', name: undefined },
    { id: 11, type: undefined, name: undefined, season: 4, episode: 2 },
    { id: 12, type: 'tv', name: undefined, season: batch.BATCH_MAX_SEASON, episode: batch.BATCH_MAX_EPISODE },
    { id: 13, type: 'tv', name: undefined },
    { id: 14, type: 'tv', name: undefined, season: 1, episode: 7 },
    { id: 15, type: 'tv', name: undefined, season: 2, episode: 1 },
    { id: 16, type: 'tv', name: undefined },
  ]);
  assert.equal(batch.normalizeEpisodeTarget(1, 1), undefined);
  assert.deepEqual(batch.normalizeEpisodeTarget(3, undefined), { season: 3, episode: 1 });
});

test('batch: chave de cache de sonda inclui S/E e não envenena outros alvos', async () => {
  const batch = await loadBatch();
  assert.equal(batch.getProbeCacheKey(10, 'tv'), 'tv:10');
  assert.equal(batch.getProbeCacheKey(10, 'tv', 1, 1), 'tv:10'); // 1x1 = legado
  assert.equal(batch.getProbeCacheKey(10, 'tv', 3, 5), 'tv:10:3:5');
  assert.equal(batch.getProbeCacheKey(10, 'series', 3, 1), 'tv:10:3:1');
  assert.equal(batch.getProbeCacheKey(10, 'movie', 3, 5), 'movie:10'); // filme ignora
  assert.equal(batch.getProbeCacheKey(10, undefined, 3, 5), 'any:10:3:5');
  assert.equal(batch.getProbeCacheKey(10, 'tv', 5000, 99999), 'tv:10:999:9999'); // clamp

  // Negativo cacheado do 1x1 não esconde a temporada nova (e vice-versa).
  const cache = new batch.PlayableProbeCache(() => 1_000_000);
  let probes = 0;
  const probeFor = (playable) => async () => {
    probes++;
    return { playable, type: 'tv', servers: playable ? ['srv_vip'] : [], audio: playable ? 'dub' : null };
  };
  const legacy = await cache.run(batch.getProbeCacheKey(10, 'tv'), probeFor(false));
  const newSeason = await cache.run(batch.getProbeCacheKey(10, 'tv', 3, 5), probeFor(true));
  assert.equal(probes, 2);
  assert.equal(legacy.playable, false);
  assert.equal(newSeason.playable, true);
  await cache.run(batch.getProbeCacheKey(10, 'tv', 3, 5), probeFor(false));
  assert.equal(probes, 2); // positivo do alvo segue cacheado na própria chave
});

test('batch: cache de sonda positivo/negativo com TTL e dedupe inflight', async () => {
  const batch = await loadBatch();
  let now = 1_000_000;
  const cache = new batch.PlayableProbeCache(() => now);
  let probes = 0;
  const probe = async () => {
    probes++;
    await new Promise((r) => setTimeout(r, 5));
    return { playable: true, type: 'movie', servers: ['srv_vip'], audio: 'dub' };
  };
  const [a, b] = await Promise.all([cache.run('movie:1', probe), cache.run('movie:1', probe)]);
  assert.equal(probes, 1); // inflight dedupe
  assert.equal(a, b);
  now += batch.PROBE_POSITIVE_TTL_MS - 1;
  await cache.run('movie:1', probe);
  assert.equal(probes, 1); // positivo ainda válido
  now += 2;
  await cache.run('movie:1', probe);
  assert.equal(probes, 2); // expirou

  let negProbes = 0;
  const negProbe = async () => { negProbes++; return { playable: false, type: 'tv', servers: [], audio: null }; };
  await cache.run('tv:2', negProbe);
  now += batch.PROBE_NEGATIVE_TTL_MS - 1;
  await cache.run('tv:2', negProbe);
  assert.equal(negProbes, 1);
  now += 2;
  await cache.run('tv:2', negProbe);
  assert.equal(negProbes, 2); // negativo expira antes (conteúdo novo aparece)
  assert.ok(batch.PROBE_NEGATIVE_TTL_MS < batch.PROBE_POSITIVE_TTL_MS);
});

test('batch: concorrência limitada preserva ordem', async () => {
  const batch = await loadBatch();
  let active = 0;
  let maxActive = 0;
  const results = await batch.mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    return n * 10;
  });
  assert.deepEqual(results, [10, 20, 30, 40, 50, 60, 70, 80]);
  assert.ok(maxActive <= 3, `maxActive=${maxActive}`);
});

// ---------------------------------------------------------------- sync puro

test('sync: só primária sincroniza e intervalo clamp 6-12h', async () => {
  const sync = loadSync();
  assert.equal(sync.isPrimaryInstance({}), true);
  assert.equal(sync.isPrimaryInstance({ NODE_APP_INSTANCE: '0' }), true);
  assert.equal(sync.isPrimaryInstance({ NODE_APP_INSTANCE: '1' }), false);
  assert.equal(sync.syncIntervalMs({}), 8 * 3600000);
  assert.equal(sync.syncIntervalMs({ CATALOG_SYNC_INTERVAL_HOURS: '1' }), 6 * 3600000);
  assert.equal(sync.syncIntervalMs({ CATALOG_SYNC_INTERVAL_HOURS: '48' }), 12 * 3600000);
  assert.equal(sync.jitterDelayMs(1000, 500, () => 0), 1000);
  assert.equal(sync.jitterDelayMs(1000, 500, () => 1), 1500);
});

test('sync: validação de snapshot rejeita piso e queda brusca', async () => {
  const sync = loadSync();
  const ids = (n, start = 1) => Array.from({ length: n }, (_, i) => start + i);
  const previous = { movieIds: ids(6000), seriesIds: ids(3000, 100000) };
  assert.equal(sync.validateIdSnapshot({ movieIds: ids(6100), seriesIds: ids(3050, 100000) }, previous).ok, true);
  assert.equal(sync.validateIdSnapshot({ movieIds: ids(10), seriesIds: ids(10, 100000) }, previous).ok, false);
  // Queda total >10%
  assert.equal(sync.validateIdSnapshot({ movieIds: ids(5000), seriesIds: ids(3000, 100000) }, previous).ok, false);
  // Queda concentrada em séries mesmo com total ok
  assert.equal(sync.validateIdSnapshot({ movieIds: ids(7000), seriesIds: ids(2000, 100000) }, previous).ok, false);
  assert.equal(sync.validateIdSnapshot(previous, null).ok, true);
});

test('sync: parse tolerante de snapshot e dead-source-ids', async () => {
  const sync = loadSync();
  const runtime = sync.parseAvailableSnapshot({
    movieIds: [3, 1, 1, -2], seriesIds: [9], updatedAt: 'x', version: 'v1',
    audioHints: { 'movie:3': 'Dublado', 'tv:9': 'Legendado', 'movie:1': 'qualquer', bad: 'Dublado' },
  });
  // Selo só explícito e chave tipada: rótulo qualquer/chave inválida fora.
  assert.deepEqual(runtime, {
    movieIds: [1, 3], seriesIds: [9], updatedAt: 'x', version: 'v1',
    audioHints: { 'movie:3': 'dub', 'tv:9': 'sub' },
  });
  assert.equal(sync.parseAvailableSnapshot({ movieIds: [1], seriesIds: [] }).audioHints, undefined);
  const legacy = sync.parseAvailableSnapshot({ ids: [5, 4], generated_at: 'y' });
  assert.deepEqual(legacy.movieIds, [4, 5]);
  assert.deepEqual(legacy.seriesIds, [4, 5]);
  assert.equal(legacy.version, 'legacy-build');
  assert.equal(sync.parseAvailableSnapshot(null), null);
  assert.equal(sync.parseAvailableSnapshot({ foo: 1 }), null);

  assert.deepEqual(sync.parseDeadSourceIds({ movie: [2, 2, 1], series: [7], updatedAt: 'z' }),
    { deadMovieIds: [1, 2], deadSeriesIds: [7] });
  assert.deepEqual(sync.parseDeadSourceIds(undefined), { deadMovieIds: [], deadSeriesIds: [] });
  assert.deepEqual(sync.parseDeadSourceIds({ movie: 'nope' }), { deadMovieIds: [], deadSeriesIds: [] });
});

test('sync: merge de overlay é monotônico e verificado vence pendente', async () => {
  const sync = loadSync();
  const base = sync.mergeOverlay(sync.emptyOverlay(), {
    movies: [{ tmdb_id: 1, verified: false, discoveredAt: 'a' }],
    series: [{ tmdb_id: 2, serie_id: 20, verified: false, discoveredAt: 'a' }],
    episodes: [{ tmdb_id: 2, season: 1, episode: 1, discoveredAt: 'a' }],
  }, 'a');
  const merged = sync.mergeOverlay(base, {
    movies: [{ tmdb_id: 1, verified: true, servers: { mixdrop: 'x' }, discoveredAt: 'b' }],
    series: [{ tmdb_id: 3, serie_id: 30, verified: true, discoveredAt: 'b' }],
    episodes: [{ tmdb_id: 2, season: 1, episode: 1, discoveredAt: 'b' }],
  }, 'b');
  assert.equal(merged.movies.length, 1);
  assert.equal(merged.movies[0].verified, true);
  assert.equal(merged.series.length, 2);
  assert.equal(merged.episodes.length, 1);
  // Merge vazio não encolhe (rollback: falha mantém anterior)
  const again = sync.mergeOverlay(merged, {}, 'c');
  assert.equal(again.movies.length, 1);
  assert.equal(again.series.length, 2);
});

test('sync: escrita atômica não deixa tmp e conteúdo íntegro', async () => {
  const sync = loadSync();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-sync-'));
  const file = path.join(dir, 'sub', 'snapshot.json');
  sync.atomicWriteJsonSync(file, { movieIds: [1, 2] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { movieIds: [1, 2] });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['snapshot.json']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- watchers

test('watchers: overlay soma episódio/lançamento verificado sem dupla contagem', async () => {
  const catalogWatcher = loadProduction('server/services/catalogWatcher.ts', ['catalogEpisodeOrder', 'countEpisodesWithOverlay']);
  const { counts } = catalogWatcher.countEpisodesWithOverlay(
    [{ tmdb_id: 10, serie_id: 1, season: 1, episode: 1 }],
    [
      { tmdb_id: 10, serie_id: 1, season: 1, episode: 1, discoveredAt: 'x' }, // já no base
      { tmdb_id: 10, serie_id: 1, season: 1, episode: 2, discoveredAt: 'x' }, // novo real
      { tmdb_id: 11, serie_id: 2, season: 1, episode: 1, discoveredAt: 'x' },
    ],
  );
  assert.deepEqual(counts, { 10: 2, 11: 1 });

  const releases = loadProduction('server/services/newReleasesWatcher.ts', ['mergeReleasesCatalog']);
  const merged = releases.mergeReleasesCatalog(
    { movies: [{ video_id: 1, tmdb_id: 100 }], series: [{ serie_id: 5, slug: 'a' }] },
    {
      version: 1, updatedAt: 'x',
      movies: [
        { tmdb_id: 100, video_id: 1, verified: true, discoveredAt: 'x' }, // já no base
        { tmdb_id: 101, video_id: 2, verified: true, discoveredAt: 'x' }, // novo verificado
        { tmdb_id: 102, video_id: 3, verified: false, discoveredAt: 'x' }, // pendente não anuncia
      ],
      series: [
        { tmdb_id: 200, serie_id: 5, verified: true, discoveredAt: 'x' },
        { tmdb_id: 201, serie_id: 6, verified: true, discoveredAt: 'x' },
        { tmdb_id: 202, serie_id: 7, verified: false, discoveredAt: 'x' },
      ],
      episodes: [],
    },
  );
  assert.deepEqual(merged.movies.map((m) => m.video_id), [1, 2]);
  assert.deepEqual(merged.series.map((s) => s.serie_id), [5, 6]);
});

// ---------------------------------------------------------------- fiação

test('fiação: batch usa hints de todos + sonda limitada; rota de IDs com cache HTTP', () => {
  const root = path.resolve(__dirname, '..');
  const route = fs.readFileSync(path.join(root, 'server/routes/encontreiLookup.ts'), 'utf8');
  assert.match(route, /getPlaybackCataloguePresence\(/);
  assert.match(route, /BATCH_PROBE_MAX = 25/);
  assert.match(route, /mapWithConcurrency\(unverified\.slice\(0, BATCH_PROBE_MAX\), BATCH_PROBE_CONCURRENCY/);
  assert.match(route, /items: confirmedItems/);
  // Temporada nova: presença/índices/Saimo/sonda VIP no episódio alvo, sem 1x1 fixo
  assert.match(route, /item\.id, type === "tv" \? season : undefined, type === "tv" \? episode : undefined/);
  assert.match(route, /getVizerEpisodeIndex\(\)\.get\(`\$\{item\.id\}:\$\{season\}:\$\{episode\}`\)/);
  assert.match(route, /getEncontreiEpisodeIndex\(\)\.get\(`\$\{item\.id\}:\$\{season\}:\$\{episode\}`\)/);
  assert.match(route, /saimoStore\?\.findEpisode\(item\.id, season, episode\)/);
  assert.match(route, /seasons\.includes\(season\)/);
  // Tri-state: null = inconclusivo, não confirma nem cacheia ausência.
  assert.match(route, /checkVipSeasonState\(item\.id, item\.season \?\? 1\)/);
  assert.match(route, /checkVipEpisodeState\(item\.id, item\.season \?\? 1, item\.episode \?\? 1\)/);
  assert.match(route, /inconclusive: ok === null/);
  assert.match(route, /getProbeCacheKey\(item\.id, item\.type, item\.season, item\.episode\)/);
  assert.doesNotMatch(route, /\$\{item\.id\}:1:1/);
  assert.doesNotMatch(route, /findEpisode\(item\.id, 1, 1\)/);
  assert.doesNotMatch(route, /checkVipSeasonState\(item\.id, 1\)/);
  assert.match(route, /router\.get\("\/api\/available-tmdb-ids"/);
  assert.match(route, /deadMovieIds: dead\.deadMovieIds/);
  assert.match(route, /stale-while-revalidate=3600/);
  assert.match(route, /if-none-match/);

  const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  assert.match(server, /startCatalogSyncCron\(\)/);
});

test('webhook: sem fallback hardcoded, sem env responde 503', () => {
  const root = path.resolve(__dirname, '..');
  const catalog = fs.readFileSync(path.join(root, 'server/routes/catalog.ts'), 'utf8');
  assert.doesNotMatch(catalog, /WEBHOOK_SECRET\?\.trim\(\)\s*\|\|/);
  assert.match(catalog, /if \(!webhookSecret\) \{[\s\S]*?status\(503\)/);
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(envExample, /^WEBHOOK_SECRET=$/m);
});
