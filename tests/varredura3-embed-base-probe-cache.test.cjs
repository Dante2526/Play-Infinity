/**
 * Varredura 3 (2026-12-24):
 * 1. <base href> do upstream sequestrava iframe filho reescrito para
 *    /api/embed-player root-relative (resolvia pro host deles → 404).
 *    Filho estático e dinâmico agora absolutizados na origem nossa
 *    validada (deriveWatchRequestOrigin no handler; default produção).
 * 2. /api/embed-probe devolvia public,max-age=300 até em fallback/
 *    alive=false, congelando falha transitória no cache do browser.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
require('node:dns').promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
const read = f => fs.readFileSync(path.join(root, f), 'utf-8');
const TMP_CACHE = path.join(os.tmpdir(), `embed-varredura3-test-${process.pid}.json`);
process.env.MINHATELA_CACHE_FILE = TMP_CACHE;
const SHARED = (globalThis.__MT_SHARED__ = globalThis.__MT_SHARED__ || {});

async function loadModule(exportsFrom, file, shared = {}) {
  const sharedKeys = Object.keys(shared);
  const plugin = {
    name: 'mt-shared-modules',
    setup(build) {
      if (sharedKeys.length === 0) return;
      const filter = new RegExp('^(' + sharedKeys.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$');
      build.onResolve({ filter }, args => ({ path: args.path, namespace: 'mt-shared' }));
      build.onLoad({ filter: /.*/, namespace: 'mt-shared' }, args => ({
        contents: `module.exports = globalThis.__MT_SHARED__[${JSON.stringify(args.path)}];`,
        loader: 'js',
      }));
    },
  };
  const output = await esbuild.build({
    stdin: { contents: `export ${exportsFrom} from '${file}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false, plugins: [plugin],
  });
  const filename = path.join(root, `tests/virtual-${path.basename(file, '.ts')}-v3.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let proxy, mt;
test.before(async () => {
  mt = await loadModule('{__setSnapshotForTests, getMinhaTelaEmbedHosts}', './server/services/minhatelaCatalog');
  SHARED['./minhatelaCatalog'] = mt;
  mt.__setSnapshotForTests([{ slug: 'x', name: 'X', streams: [{ url: 'https://rdcanais.net/premiere' }] }]);
  proxy = await loadModule(
    '{sanitizeEmbedHtml, rewriteChildIframes, normalizeEmbedProxyOrigin, embedProbeCacheControl, resolveEmbedPlayerHtml, __clearEmbedCacheForTests}',
    './server/services/embedPlayerProxy',
    { './minhatelaCatalog': true }
  );
});
test.after(() => {
  mt.__setSnapshotForTests(null);
  try { fs.unlinkSync(TMP_CACHE); } catch {}
  proxy.__clearEmbedCacheForTests();
});

const PAGE = '<html><head><title>p</title></head><body>' +
  '<iframe src="https://rdcanais.org/premiere?a=1&b=2#frag"></iframe></body></html>';

test('1: filho estático absolutizado — <base> do upstream não sequestra', () => {
  const out = proxy.sanitizeEmbedHtml(PAGE, 'https://rdcanais.net/premiere');
  assert.ok(out.includes('<base href="https://rdcanais.net/">'), 'base do upstream mantida p/ assets relativos');
  const m = out.match(/<iframe src="([^"]+)"/);
  assert.ok(m, 'iframe filho presente');
  // Simulação da resolução do browser contra o <base>:
  const resolved = new URL(m[1], 'https://rdcanais.net/');
  assert.equal(resolved.origin, 'https://play-infinity.stream', 'filho vai pra nossa origem, não pro upstream');
  assert.equal(resolved.pathname, '/api/embed-player');
  assert.ok(m[1].includes('a=1%26b=2%23frag'), '& e # escapados preservados');
});

test('1: origem da requisição (localhost) vence; inválida cai em produção', () => {
  const local = proxy.rewriteChildIframes(PAGE, 'http://localhost:3000');
  assert.ok(local.includes('src="http://localhost:3000/api/embed-player?url='), 'dev local absolutiza local');
  for (const bad of ['', null, undefined, 'javascript:alert(1)', 'https://evil.example/x', '//evil.example']) {
    assert.equal(proxy.normalizeEmbedProxyOrigin(bad), 'https://play-infinity.stream', `origem inválida ${bad} → produção`);
  }
  const out = proxy.sanitizeEmbedHtml(PAGE, 'https://rdcanais.net/premiere', 'http://127.0.0.1:5173');
  assert.ok(out.includes('window.__EMBED_PROXY_ORIGIN__ = "http://127.0.0.1:5173"'), 'origem injetada p/ filho dinâmico');
  assert.ok(out.includes("(window.__EMBED_PROXY_ORIGIN__ || '') + '/api/embed-player?url='"), 'interceptador dinâmico absolutiza');
});

test('1: cache separa origem — probe (produção) não serve HTML local e vice-versa', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html' } });
  };
  try {
    proxy.__clearEmbedCacheForTests();
    const url = 'https://rdcanais.net/premiere';
    const prod = await proxy.resolveEmbedPlayerHtml(url);
    const local = await proxy.resolveEmbedPlayerHtml(url, 'http://localhost:3000');
    const prod2 = await proxy.resolveEmbedPlayerHtml(url);
    assert.ok(prod.includes('src="https://play-infinity.stream/api/embed-player'));
    assert.ok(local.includes('src="http://localhost:3000/api/embed-player'));
    assert.equal(prod2, prod);
    assert.equal(calls, 2, 'uma busca por origem; repetição na mesma origem é cache');
  } finally {
    globalThis.fetch = origFetch;
    proxy.__clearEmbedCacheForTests();
  }
});

test('1: handler deriva origem validada do Host (sem ecoar header cru)', () => {
  const src = read('server/services/embedPlayerProxy.ts');
  assert.match(src, /deriveWatchRequestOrigin\(\s*req\.headers\?\.host,/);
  assert.match(src, /resolveEmbedPlayerHtmlWithMeta\(raw, requestOrigin\)/);
});

test('2: embed-probe só cacheia 5 min público probe saudável', () => {
  assert.equal(proxy.embedProbeCacheControl({ alive: true, fallback: false }), 'public, max-age=300');
  assert.equal(proxy.embedProbeCacheControl({ alive: false, fallback: true }), 'no-store', 'fallback transitório nunca congela');
  assert.equal(proxy.embedProbeCacheControl({ alive: true, fallback: true }), 'no-store');
  assert.equal(proxy.embedProbeCacheControl({ alive: false, fallback: false }), 'private, max-age=15', 'morto sem fallback: TTL curto privado');
  const route = read('server/routes/externalRoutes.ts');
  assert.match(route, /embedProbeCacheControl\(result\)/, 'rota usa o contrato');
  assert.doesNotMatch(route.slice(route.indexOf("'/api/embed-probe'")), /public, max-age=300/, 'sem 300 fixo na rota do probe');
});
