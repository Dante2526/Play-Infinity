/**
 * Log 2026-12-27: /api/hq/series/3229 e /2219 voltando 502 repetido
 * (HQ Now fora, detalhe sem cache). Cobertura:
 *  - série HQ Now com upstream fora + título conhecido (?name= do card)
 *    abre a MESMA série no Jon (fallback honesto, capítulos Jon);
 *  - título que não casa exato no Jon não abre série errada: 502 honesto;
 *  - cache negativo: falha recente não chama o upstream de novo a cada
 *    clique (sem martelo), mas continua erro honesto sem fallback;
 *  - cliente dedupe clique repetido na mesma série em voo.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const nativeFetch = global.fetch;
let api, server, base;
let graphqlCalls = 0;

global.__hqAuthorize = async () => ({
  ok: false, canActivate: false, status: 401, code: 'AUTH_REQUIRED', error: 'login',
});

const jonSeries = {
  id: 'jon:doutor-estranho-2023',
  provider: 'jon',
  kind: 'comics',
  name: 'Doutor Estranho (2023)',
  publisherId: 3,
  publisherName: 'Marvel Comics',
  status: null,
  available: true,
  chapters: [{ id: 'jon:9001', provider: 'jon', kind: 'comics', name: 'Cap 1', number: 1, readable: true }],
};

const fakeProviders = {
  jonSearch: async (query) => ({
    items: query.toLowerCase().includes('doutor')
      ? [{ ...jonSeries, chapters: undefined }]
      : [],
    stale: false,
  }),
  getJonSeries: async (slug) => {
    assert.equal(slug, 'doutor-estranho-2023');
    return { series: jonSeries, stale: false };
  },
};

before(async () => {
  const out = await esbuild.build({
    stdin: {
      contents: [
        "export { createHqRouter } from './server/routes/hqRoutes';",
        "export { createHqNowService } from './server/services/hqNow';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /hqTrial$/ }, (a) => ({ path: a.path, namespace: 'stub-hq-trial' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-hq-trial' }, () => ({
          contents: 'export const authorizeHqRead = async (req, opts) => global.__hqAuthorize(req, opts);',
          loader: 'js',
        }));
      },
    }],
  });
  const m = new Module(path.join(root, 'tests/virtual-hq-502.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-hq-502.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;

  const service = api.createHqNowService({
    fetchFn: async () => { graphqlCalls++; throw new Error('socket hang up'); },
    metadataTtlMs: 60 * 1000,
  });
  const app = express();
  app.use(api.createHqRouter({ service, providers: fakeProviders }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const getJson = async (p) => {
  const res = await nativeFetch(base + p);
  return { res, body: await res.json() };
};

test('série HQ Now fora + título do card: abre a mesma série no Jon', async () => {
  const { res, body } = await getJson(
    '/api/hq/series/3229?name=' + encodeURIComponent('Doutor Estranho (2023)'),
  );
  assert.equal(res.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.series.provider, 'jon');
  assert.equal(body.series.chapters[0].id, 'jon:9001');
  assert.deepEqual(body.fallback, { from: 'hqnow', to: 'jon' });
  assert.equal(body.degraded, true);
});

test('sem título que case no Jon: 502 honesto, sem série errada', async () => {
  const { res, body } = await getJson(
    '/api/hq/series/2219?name=' + encodeURIComponent('Invencível (2003)'),
  );
  assert.equal(res.status, 502);
  assert.equal(body.success, false);
});

test('cache negativo: clique repetido não chama o upstream de novo', async () => {
  const beforeCalls = graphqlCalls;
  const first = await getJson('/api/hq/series/7777');
  const second = await getJson('/api/hq/series/7777');
  const third = await getJson('/api/hq/series/7777');
  assert.equal(first.res.status, 502);
  assert.equal(second.res.status, 502);
  assert.equal(third.res.status, 502);
  assert.equal(graphqlCalls - beforeCalls, 1, 'só a primeira tentativa bate no upstream');
});

test('cliente: dedupe de clique repetido e name hint no detalhe', () => {
  const src = fs.readFileSync(path.join(root, 'src/pages/ComicsPage.tsx'), 'utf8');
  assert.ok(src.includes('detailLoadingRef.current === String(item.id)'), 'dedupe em voo');
  assert.ok(src.includes('?name=${encodeURIComponent(item.name.slice(0, 160))}'), 'name hint');
});
