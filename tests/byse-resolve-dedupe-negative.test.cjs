const { test } = require('node:test');
const assert = require('node:assert/strict');

// Bug Near 2026-12-23: /api/byse-resolve 502 repetido dezenas de vezes
// p/ o mesmo título (Jogos Vorazes Parte 1, id=131631) e outros.
// Servidor: requisições idênticas simultâneas compartilham UMA seleção
// e a falha fica em cache negativo curto (30s; sem fonte 60s) — sem
// repetir discovery+resolução a cada prewarm/hover/cliente.
// Renovação (refresh=1) fura o negativo: é a recuperação de quem assiste.
const { loadProduction } = require('./_prod-extract.cjs');

const ticketsStub = () => ({
  seal: () => 'ticket',
  openMedia: () => { throw new Error('not used'); },
});

function makeHandler(sourcesImpl) {
  const calls = { sources: 0 };
  const { createByseRouter } = loadProduction('server/routes/byseRoutes.ts', ['createByseRouter'], {
    Router: () => {
      const routes = [];
      return { routes, get(paths, handler) { routes.push({ paths, handler }); } };
    },
    // Assets same-origin (hash/immutable + compat byse-hls.js) têm teste
    // próprio (player-assets-abr); aqui o stub só cumpre o contrato de
    // registro no router pra createByseRouter montar inteiro.
    registerPlayerAssetRoutes: (router) => {
      router.get('/api/player-assets/:file', () => { throw new Error('not used'); });
      router.get('/api/byse-hls.js', () => { throw new Error('not used'); });
    },
    Readable: { fromWeb: () => { throw new Error('not used'); } },
    createByseSourcePool: () => ({
      select: async () => null,
      refresh() {}, begin: () => () => {}, report() {},
    }),
    resolveByseStream: async () => { throw new Error('not used'); },
    invalidateByseStream: () => {},
    isByseTokenInvalidStatus: () => false,
    allowedByseMediaUrl: () => true,
    buildByseWrapperHtml: () => '',
    rewriteM3u8: (body) => body,
    BYSE_USER_AGENT: 'test',
    getByseTickets: ticketsStub,
    buildSilentPlayerErrorPage: () => 'erro',
    getByseSources: async () => [],
    getBlockedServerKeysForTmdb: () => new Set(),
    pipeUpstreamToResponse: async () => {},
    proxyMediaFraming: () => ({ ok: false }),
    resolveLiveSegmentContentType: () => 'video/mp2t',
    setOwnWrapperHtmlHeaders: () => {},
  });
  const router = createByseRouter({
    tickets: ticketsStub,
    sources: async (...args) => { calls.sources++; return sourcesImpl(...args); },
    resolve: async () => { throw new Error('not used'); },
    fetch: async () => { throw new Error('not used'); },
  });
  const route = router.routes.find((r) => Array.isArray(r.paths) && r.paths.includes('/api/byse-resolve'));
  assert.ok(route);
  assert.ok(router.routes.some((r) => r.paths === '/api/byse-hls.js'),
    'createByseRouter registra os assets do player (compat byse-hls.js)');
  const call = async (query) => {
    const req = { query, path: '/api/byse-resolve', setTimeout() {}, destroy() {}, socket: { setTimeout() {} } };
    const res = {
      headersSent: false, statusCode: 200, body: undefined,
      setHeader() {}, once() {},
      status(code) { this.statusCode = code; return this; },
      type() { return this; },
      json(body) { this.body = body; return this; },
      send(body) { this.body = body; return this; },
    };
    await route.handler(req, res);
    return res;
  };
  return { call, calls };
}

test('falha repetida do mesmo título: 1 seleção, resto é cache negativo', async () => {
  const { call, calls } = makeHandler(async () => []);
  for (let i = 0; i < 20; i++) {
    const res = await call({ id: '131631', name: 'Jogos Vorazes: Parte 1' });
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.reason, 'byse_no_source');
  }
  assert.equal(calls.sources, 1, 'discovery roda uma vez só na janela negativa');
});

test('requisições simultâneas idênticas compartilham a seleção (dedupe)', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { call, calls } = makeHandler(async () => { await gate; return []; });
  const pending = Array.from({ length: 5 }, () => call({ id: '131631', name: 'Jogos Vorazes' }));
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await Promise.all(pending);
  assert.ok(results.every((r) => r.statusCode === 404));
  assert.equal(calls.sources, 1);
});

test('refresh=1 (renovação) fura o cache negativo e tenta de verdade', async () => {
  const { call, calls } = makeHandler(async () => []);
  assert.equal((await call({ id: '131631' })).statusCode, 404);
  assert.equal(calls.sources, 1);
  assert.equal((await call({ id: '131631' })).statusCode, 404);
  assert.equal(calls.sources, 1, 'sem refresh segue no negativo');
  const renewal = await call({ id: '131631', refresh: '1', fileId: 'copy-a', exclude: 'copy-a' });
  assert.equal(renewal.statusCode, 404);
  assert.equal(calls.sources, 2, 'renovação re-seleciona de verdade');
});

test('prewarm=1 devolve HTTP 200 silencioso quando BYSE indisponível, sem mudar 404/502 das chamadas reais', async () => {
  const { call } = makeHandler(async () => []);
  const prewarmRes = await call({ id: '969681', prewarm: '1' });
  assert.equal(prewarmRes.statusCode, 200);
  assert.equal(prewarmRes.body.success, false);
  assert.equal(prewarmRes.body.prewarm, true);
  assert.equal(prewarmRes.body.unavailable, true);
  assert.equal(prewarmRes.body.noSource, true);

  const realRes = await call({ id: '969681' });
  assert.equal(realRes.statusCode, 404);
});
