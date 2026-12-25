/** Varredura 4: sniff live locked, erro cacheável, 206 public sem Vary. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf-8');

let proxyStream;
test.before(async () => {
  const output = await esbuild.build({
    stdin: { contents: `export {proxyMediaCacheHeaders} from './server/utils/proxyStream';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-proxyStream-v4.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  proxyStream = compiled.exports;
});

test('206/Range = private + Vary; 200 inteiro mantém public', () => {
  const h = proxyStream.proxyMediaCacheHeaders;
  assert.deepEqual(h({ status: 200, publicMaxAge: 3600 }), { cacheControl: 'public, max-age=3600', vary: null });
  assert.deepEqual(h({ status: 206, requestedRange: 'bytes=0-99', publicMaxAge: 3600 }),
    { cacheControl: 'private, max-age=3600', vary: 'Origin, Range' });
  assert.equal(h({ status: 200, requestedRange: 'bytes=0-', publicMaxAge: 300 }).vary, 'Origin, Range');
  assert.deepEqual(h({ status: 200, publicMaxAge: 600, privateOnly: true }),
    { cacheControl: 'private, max-age=600', vary: null });
});

test('todos os proxies HLS de mídia usam o helper (nenhum public cru)', () => {
  for (const f of ['server/routes/saimoRoutes.ts', 'server/routes/animeStreamRoutes.ts',
    'server/routes/streamberryRoutes.ts', 'server/routes/anidigitalRoutes.ts',
    'server/routes/watchplayerRoutes.ts']) {
    const src = read(f);
    assert.match(src, /proxyMediaCacheHeaders\(/, f);
    assert.doesNotMatch(src, /Cache-Control", "public, max-age=(300|3600)"/, f);
  }
});

test('live sniff: erro cancela reader, aborta e 502 no-store; catch global limpa cache/framing', () => {
  const src = read('server/routes/liveStreamProxy.ts');
  assert.match(src, /await reader\.cancel\(\)/);
  // Erros do sniff e demais saem pelo helper no-store (v1.5.125).
  assert.ok((src.match(/return sendLiveProxyError\(res, 502,/g) || []).length >= 2);
  assert.match(src, /res\.setHeader\("Cache-Control", "no-store"\);/);
  assert.match(src, /res\.removeHeader\("Content-Length"\)/);
  assert.match(src, /res\.removeHeader\("Content-Range"\)/);
  assert.doesNotMatch(src, /\} catch \(_\) \{\}\n        \} else \{/);
});

test('bolodechocolate: public só no 200 válido, erro nasce no-store', () => {
  const src = read('server/routes/bolodechocolate.ts');
  assert.match(src, /res\.setHeader\("Cache-Control", "no-store, no-cache, must-revalidate"\);\s*\n\s*const okCache/);
  assert.equal((src.match(/okCache\(\)/g) || []).length, 3);
  assert.doesNotMatch(src, /refreshRequested \? "no-store[^"]*" : "public/);
});

test('irmãos de erro com cache herdado respondem no-store', () => {
  const enc = read('server/routes/encontreiLookup.ts');
  assert.equal((enc.match(/res\.setHeader\("Cache-Control", "no-store"\);\s*\n\s*return res\.status\(500\)/g) || []).length, 4);
  assert.match(read('server/routes/subtitlesRoutes.ts'), /setHeader\("Cache-Control", "no-store"\); res\.status\(500\)/);
});
