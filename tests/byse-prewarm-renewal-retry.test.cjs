// Itens 1, 2 e 4 das melhorias BYSE:
//  1) prewarm server-side resolve fileIds dos mais assistidos via
//     getByseSources (byseFileId nunca era populado) com gate de cluster;
//  2) renovação proativa com limiar de 15min, sync do cache compartilhado
//     antes de renovar e recheco do expiresAt (sem PoW duplicado);
//  4) retry único com backoff curto só em falha transitória (429/5xx/rede),
//     nunca 401/403/404, dentro do orçamento abaixo do deadline de 45s.
// Sem rede: lookup/prewarm injetados e cache compartilhado semeado em disco.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
// Isolamento: o core resolve o cache compartilhado a partir de
// process.cwd() na carga do módulo. Compilar com cwd num tmp exclusivo
// isola este arquivo do data/byse-resolve-cache.json real e do
// byse-shared-cache.test.cjs em paralelo — sem tocar no produto nem
// apagar/restaurar arquivo real (antes os dois disputavam o mesmo JSON).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'byse-prewarm-cache-'));
const cacheFile = path.join(tmpDir, 'data', 'byse-resolve-cache.json');
let api;

before(async () => {
  // isTestEnv do core só libera o cache compartilhado com esta flag.
  process.env.TEST_SHARED_CACHE = '1';
  delete process.env.NODE_APP_INSTANCE;
  assert.ok(!cacheFile.startsWith(root), 'cache de teste fora do repo');

  const out = await esbuild.build({
    stdin: {
      contents: [
        "export * from './server/services/byse/core';",
        "export * from './server/services/byse/prewarmTopWatched';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    plugins: [{
      name: 'fixture',
      setup(b) {
        // prewarmTopWatched importa catálogo/mostWatched pesados; os testes
        // injetam deps, então basta satisfazer os imports default.
        b.onResolve({ filter: /(catalogueSources|mostWatched)$/ }, a => ({ path: a.path, namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, a => ({
          contents: a.path.includes('catalogueSources')
            ? 'export const getByseSources = async () => [];'
            : 'export const getMostWatched = () => [];',
        }));
      },
    }],
  });
  const filename = path.join(root, 'tests', 'byse-prewarm-renewal-retry.bundle.cjs');
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = module.paths;
  const prevCwd = process.cwd();
  process.chdir(tmpDir);
  try { mod._compile(out.outputFiles[0].text, filename); } finally { process.chdir(prevCwd); }
  api = mod.exports;
});

after(() => {
  delete process.env.TEST_SHARED_CACHE;
  delete process.env.NODE_APP_INSTANCE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedSharedCache(entries) {
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(entries));
}
const warmEntry = (fileId, expiresInMs) => ({
  fileId,
  m3u8: 'https://r66nv9ed.com/' + fileId + '.m3u8',
  resolvedAt: Date.now(),
  expiresAt: Date.now() + expiresInMs,
});

// ── Item 4: classificação transitória ──────────────────────────────────────

test('retry: só 429/5xx/timeout de rede são transitórios; 401/403/404 nunca', () => {
  const t = api.isByseTransientFailure;
  assert.equal(t(new Error('BYSE upstream HTTP 429 (host/path)')), true);
  assert.equal(t(new Error('BYSE upstream HTTP 500 (host/path)')), true);
  assert.equal(t(new Error('BYSE upstream HTTP 503 (host/path)')), true);
  assert.equal(t(new Error('BYSE upstream HTTP 401 (host/path)')), false);
  assert.equal(t(new Error('BYSE upstream HTTP 403 (host/path)')), false);
  assert.equal(t(new Error('BYSE upstream HTTP 404 (host/path)')), false);
  assert.equal(t(new Error('BYSE upstream HTTP 410 (host/path)')), false);
  assert.equal(t(new Error('BYSE upstream HTTP 400 (host/path)')), false);
  // Shape inesperado com status 2xx embutido não é transitório.
  assert.equal(t(new Error('captcha falhou (200): [upstream]')), false);
  assert.equal(t(new Error('PoW não convergiu em 10s')), false);
  assert.equal(t(new Error('Nenhuma fonte HLS BYSE disponível')), false);
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  assert.equal(t(timeout), true);
  assert.equal(t(new TypeError('fetch failed')), true);
  const reset = new TypeError('fetch failed');
  reset.cause = { code: 'ECONNRESET' };
  assert.equal(t(reset), true);
  assert.equal(t(new Error('qualquer outra coisa')), false);
});

test('retry: backoff curto e orçamento abaixo do deadline de 45s da rota', () => {
  for (let i = 0; i < 20; i++) {
    const delay = api.byseRetryBackoffMs();
    assert.ok(delay >= 300 && delay <= 500, 'backoff 300-500ms, veio ' + delay);
  }
  assert.ok(api.BYSE_RESOLVE_BUDGET_MS < 45000);
  assert.ok(api.BYSE_RESOLVE_BUDGET_MS >= 30000);
});

test('retry: uma única segunda tentativa por resolução, compartilhada entre etapas', async () => {
  const ctx = { deadlineAt: Date.now() + 35000, retryUsed: false };
  let calls = 0;
  const started = Date.now();
  const value = await api.runByseStageWithSingleTransientRetry(ctx, async () => {
    calls++;
    if (calls === 1) throw new Error('BYSE upstream HTTP 503 (host/path)');
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(calls, 2);
  assert.equal(ctx.retryUsed, true);
  assert.ok(Date.now() - started >= 250, 'esperou o backoff antes de retentar');

  // Segunda etapa transitória na mesma resolução: sem novo retry.
  let calls2 = 0;
  await assert.rejects(
    api.runByseStageWithSingleTransientRetry(ctx, async () => {
      calls2++;
      throw new Error('BYSE upstream HTTP 429 (host/path)');
    }),
    /HTTP 429/,
  );
  assert.equal(calls2, 1);
});

test('retry: 403 não retenta e orçamento estourado não retenta', async () => {
  const ctx = { deadlineAt: Date.now() + 35000, retryUsed: false };
  let calls = 0;
  await assert.rejects(
    api.runByseStageWithSingleTransientRetry(ctx, async () => {
      calls++;
      throw new Error('BYSE upstream HTTP 403 (host/path)');
    }),
    /HTTP 403/,
  );
  assert.equal(calls, 1);
  assert.equal(ctx.retryUsed, false, 'falha não-transitória não consome o retry');

  const tight = { deadlineAt: Date.now() + 1000, retryUsed: false };
  let tightCalls = 0;
  await assert.rejects(
    api.runByseStageWithSingleTransientRetry(tight, async () => {
      tightCalls++;
      throw new Error('BYSE upstream HTTP 500 (host/path)');
    }),
    /HTTP 500/,
  );
  assert.equal(tightCalls, 1, 'sem orçamento pro retry + etapas seguintes, falha rápido');
});

// ── Item 2: renovação proativa ─────────────────────────────────────────────

test('renovação: limiar de 15min e gate de instância primária', () => {
  assert.equal(api.BYSE_RENEW_BEFORE_MS, 15 * 60 * 1000);
  assert.equal(api.isBysePrimaryInstance({}), true, 'fora do PM2 é primária');
  assert.equal(api.isBysePrimaryInstance({ NODE_APP_INSTANCE: '0' }), true);
  assert.equal(api.isBysePrimaryInstance({ NODE_APP_INSTANCE: '1' }), false);
});

test('renovação: sync antes de renovar enxerga token já renovado e não duplica PoW', () => {
  const fileId = 'renew_recheck_file';
  // Token expirando em 10min (dentro do limiar de 15) entra no cache local.
  const initial = warmEntry(fileId, 10 * 60 * 1000);
  seedSharedCache({ [fileId]: initial });
  api.syncByseSharedCache();
  assert.ok(api.getWarmByseStream(fileId), 'sync de boot carregou o token');

  // Outro processo renova e grava token novo (2h) no arquivo compartilhado.
  // resolvedAt idêntico de propósito: dois workers no mesmo ms não podem
  // fazer o merge ignorar o token renovado (era o flake do CI — esperado
  // 0 renovações, vinha 1 quando as duas escritas caíam no mesmo ms).
  const renewed = { ...warmEntry(fileId, 2 * 60 * 60 * 1000), resolvedAt: initial.resolvedAt };
  seedSharedCache({ [fileId]: renewed });

  // A varredura sincroniza antes e recheca o expiresAt: nada a renovar,
  // nenhuma resolução (PoW) disparada.
  assert.equal(api.renewExpiringByseTokens(), 0);
  assert.equal(api.getWarmByseStream(fileId).expiresAt, renewed.expiresAt);
});

test('renovação: token fora da janela de 15min não é renovado', () => {
  const fileId = 'renew_outside_window';
  seedSharedCache({ [fileId]: warmEntry(fileId, 20 * 60 * 1000) });
  assert.equal(api.renewExpiringByseTokens(), 0);
});

test('renovação: instância secundária do cluster não renova', () => {
  const fileId = 'renew_secondary_file';
  seedSharedCache({ [fileId]: warmEntry(fileId, 5 * 60 * 1000) });
  process.env.NODE_APP_INSTANCE = '1';
  try {
    assert.equal(api.renewExpiringByseTokens(), 0);
  } finally {
    delete process.env.NODE_APP_INSTANCE;
    // Neutraliza a entrada pra nenhuma varredura posterior tentar resolver.
    seedSharedCache({ [fileId]: warmEntry(fileId, 2 * 60 * 60 * 1000) });
    api.syncByseSharedCache();
  }
});

// ── Item 1: prewarm dos mais assistidos ────────────────────────────────────

const item = (over) => ({ id: 1, title: 'Titulo', type: 'movie', views: 10, lastWatched: '', ...over });

test('prewarm: resolve fileIds via lookup (filme direto, série S1E1), dedup e ordem', async () => {
  api.clearBysePrewarmLookupCache();
  const lookups = [];
  const lookup = async (id, season, episode, name) => {
    lookups.push({ id, season, episode, name });
    // Atraso inverso pra provar que a ordem de audiência é preservada.
    await new Promise(r => setTimeout(r, id === 111 ? 30 : 1));
    return [{ fileId: 'file_' + id, audio: 'Dublado' }];
  };
  const items = [
    item({ id: 111, tmdbId: 111, title: 'Filme A' }),
    item({ id: 222, tmdbId: 222, title: 'Serie B', type: 'series' }),
    item({ id: 333, tmdbId: 111, title: 'Filme A (dup)' }),
    item({ id: 'sem-tmdb', title: 'Sem TMDB' }),
    item({ id: 444, tmdbId: 444, title: 'Com byseFileId', byseFileId: 'direct_file' }),
  ];
  const fileIds = await api.collectBysePrewarmFileIds(items, lookup);
  assert.deepEqual(fileIds, ['file_111', 'file_222', 'direct_file']);
  assert.deepEqual(
    lookups.map(l => [l.id, l.season, l.episode]).sort(),
    [[111, undefined, undefined], [222, 1, 1]],
    'série sem episódio registrado aquece S1E1; byseFileId presente dispensa lookup',
  );
});

test('prewarm: cache de lookup (hit/miss) evita martelar o catálogo a cada ciclo', async () => {
  api.clearBysePrewarmLookupCache();
  let now = 1000000;
  let calls = 0;
  const lookup = async (id) => {
    calls++;
    return id === 555 ? [{ fileId: 'file_555', audio: 'Dublado' }] : [];
  };
  const items = [item({ tmdbId: 555 }), item({ tmdbId: 666, title: 'Sem fonte' })];
  assert.deepEqual(await api.collectBysePrewarmFileIds(items, lookup, () => now), ['file_555']);
  assert.equal(calls, 2);
  now += 10 * 60 * 1000; // próximo ciclo (10min): tudo em cache
  assert.deepEqual(await api.collectBysePrewarmFileIds(items, lookup, () => now), ['file_555']);
  assert.equal(calls, 2, 'segundo ciclo não repete lookup');
  now += 61 * 60 * 1000; // miss expira em 1h, hit dura 6h
  assert.deepEqual(await api.collectBysePrewarmFileIds(items, lookup, () => now), ['file_555']);
  assert.equal(calls, 3, 'só o miss é re-consultado após 1h');
});

test('prewarm: falha de lookup não vira cache negativo', async () => {
  api.clearBysePrewarmLookupCache();
  let calls = 0;
  const lookup = async () => {
    calls++;
    if (calls === 1) throw new Error('catalogo fora do ar');
    return [{ fileId: 'file_777', audio: 'Dublado' }];
  };
  const items = [item({ tmdbId: 777 })];
  assert.deepEqual(await api.collectBysePrewarmFileIds(items, lookup), []);
  assert.deepEqual(await api.collectBysePrewarmFileIds(items, lookup), ['file_777']);
  assert.equal(calls, 2);
});

test('prewarm: ciclo completo aquece só os fileIds resolvidos; gate de cluster no starter', async () => {
  api.clearBysePrewarmLookupCache();
  const warmed = [];
  const deps = {
    items: () => [item({ tmdbId: 888 }), item({ tmdbId: 999, title: 'Sem fonte' })],
    lookup: async (id) => (id === 888 ? [{ fileId: 'file_888', audio: 'Dublado' }] : []),
    prewarm: async (ids) => { warmed.push(...ids); },
  };
  const result = await api.runByseTopWatchedPrewarmOnce(deps);
  assert.deepEqual(result, { items: 2, fileIds: ['file_888'] });
  assert.deepEqual(warmed, ['file_888']);

  assert.equal(api.BYSE_PREWARM_INTERVAL_MS, 10 * 60 * 1000);
  assert.equal(api.startByseTopWatchedPrewarm(deps, { NODE_APP_INSTANCE: '1' }), false, 'secundária não agenda');
  assert.equal(api.startByseTopWatchedPrewarm(deps, {}), true, 'primária/fora do PM2 agenda');
  assert.equal(api.startByseTopWatchedPrewarm(deps, {}), false, 'não agenda duas vezes');
});

// ── Fiação ─────────────────────────────────────────────────────────────────

test('fiação: server.ts usa prewarm novo + sync de boot, sem coletar byseFileId morto', () => {
  const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  assert.match(server, /startByseTopWatchedPrewarm\(\)/);
  assert.match(server, /syncByseSharedCache\(\)/);
  assert.match(server, /setInterval\(\(\) => renewExpiringByseTokens\(\), 2 \* 60 \* 1000\)/);
  assert.doesNotMatch(server, /item\.byseFileId/);
  const core = fs.readFileSync(path.join(root, 'server', 'services', 'byse', 'core.ts'), 'utf8');
  assert.match(core, /MAX_CONCURRENT = 3/, 'prewarm mantém máx. 3 concorrentes');
  assert.match(core, /30 \* 60 \* 1000/, 'prewarm mantém pulo de cache >30min');
  assert.match(core, /byseResolveInflight\.size >= 6/, 'limite de 6 inflight preservado');
  assert.match(core, /byseNegativeCacheTtlMs[\s\S]{0,200}return 0;/, 'transitório não vira cache negativo');
});
