/**
 * Item 3 (Chromecast Live) + segurança baixa.
 * - Receiver do Cast (Origin gstatic/cast.google.com) lê live-stream-proxy,
 *   iptv (302+OPTIONS), saimo-source e external-channel; origem estranha
 *   segue sem ACAO e o live proxy segue 403 p/ ela.
 * - POST /api/novo-episodio: blacklist + isPrivateOrLocalHost (DNS) antes
 *   de gravar; imageUrl crua não entra.
 * - /assets/:file: HTML disfarçado não é servido nem como .svg.
 * Fetch/DNS upstream sempre mockados.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const nativeFetch = global.fetch;
const CAST_ORIGINS = ['https://www.gstatic.com', 'https://cast.google.com'];

const origLookup = dns.promises.lookup;
dns.promises.lookup = async (host) => [
  { address: String(host).includes('private') ? '10.0.0.5' : '93.184.216.34', family: 4 },
];

async function loadModule(exportsFrom, file) {
  const esbuild = require('esbuild');
  const output = await esbuild.build({
    stdin: { contents: `export ${exportsFrom} from '${file}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-cast-cors-${path.basename(file, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let server, base, viewerCors, webCast;

before(async () => {
  viewerCors = await loadModule(
    '{isAllowedViewerOrigin, isCastReceiverOrigin, applyViewerCors}',
    './server/utils/viewerCors',
  );
  webCast = await loadModule('{isDirectCastUrl, castContentType}', './src/services/webCastSdk');
  const iptv = await loadModule('{default}', './server/routes/iptv');
  const live = await loadModule('{default}', './server/routes/liveStreamProxy');
  const saimo = await loadModule('{default}', './server/routes/saimoLiveRoutes');
  const external = await loadModule('{default}', './server/routes/externalRoutes');

  process.env.XTREAM_HOST = 'https://xtream-provider.com';
  process.env.XTREAM_USER = 'usuario-teste';
  process.env.XTREAM_PASS = 'senha-teste';

  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/player_api.php')) {
      return new Response(JSON.stringify({ user_info: { auth: 1 } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u === 'https://cdn.cloudfront.net/master.m3u8') {
      return new Response('#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST', {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const express = require('express');
  const app = express();
  app.use(iptv.default);
  app.use(live.default);
  app.use(saimo.default);
  app.use(external.default);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = nativeFetch;
  dns.promises.lookup = origLookup;
  delete process.env.XTREAM_HOST;
  delete process.env.XTREAM_USER;
  delete process.env.XTREAM_PASS;
  if (server) await new Promise((resolve) => server.close(resolve));
});

test('viewerCors: cast exato https, viewer conhecido, estranho fora', () => {
  for (const origin of CAST_ORIGINS) {
    assert.equal(viewerCors.isCastReceiverOrigin(origin), true, origin);
    assert.equal(viewerCors.isAllowedViewerOrigin(origin), true, origin);
  }
  // Sem https, subdomínio ou sufixo disfarçado não é o receiver.
  for (const origin of [
    'http://www.gstatic.com',
    'https://evil.gstatic.com',
    'https://www.gstatic.com.evil.example',
    'https://cast.google.com.evil.example',
    'https://evil.example',
  ]) {
    assert.equal(viewerCors.isCastReceiverOrigin(origin), false, origin);
    assert.equal(viewerCors.isAllowedViewerOrigin(origin), false, origin);
  }
  assert.equal(viewerCors.isAllowedViewerOrigin('https://play-infinity.stream'), true);
  assert.equal(viewerCors.isAllowedViewerOrigin('capacitor://localhost'), true);
});

test('live-stream-proxy: receiver lê a playlist, estranho segue 403', async () => {
  const target = `${base}/api/live-stream-proxy?url=${encodeURIComponent('https://cdn.cloudfront.net/master.m3u8')}`;
  for (const origin of CAST_ORIGINS) {
    const res = await nativeFetch(target, { headers: { Origin: origin } });
    assert.equal(res.status, 200, origin);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-allow-credentials'), null, 'cast sem credenciais');
    assert.match(await res.text(), /#EXTM3U/);
  }
  const evil = await nativeFetch(target, { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const preflight = await nativeFetch(target, {
    method: 'OPTIONS',
    headers: { Origin: CAST_ORIGINS[0], 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), CAST_ORIGINS[0]);
});

test('iptv: OPTIONS e 302 com ACAO do receiver, sem vazar credencial', async () => {
  const preflight = await nativeFetch(`${base}/api/iptv/123`, {
    method: 'OPTIONS',
    headers: { Origin: CAST_ORIGINS[1], 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), CAST_ORIGINS[1]);

  const res = await nativeFetch(`${base}/api/iptv/123`, {
    redirect: 'manual',
    headers: { Origin: CAST_ORIGINS[0] },
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('access-control-allow-origin'), CAST_ORIGINS[0]);
  const location = res.headers.get('location') || '';
  assert.match(location, /^\/api\/live-stream-proxy\?tok=v1\./);
  assert.ok(!location.includes('senha-teste'));
});

test('saimo-source e external-channel: OPTIONS/erro com ACAO do receiver', async () => {
  for (const route of ['/api/saimo-source', '/api/external-channel']) {
    const preflight = await nativeFetch(`${base}${route}`, {
      method: 'OPTIONS',
      headers: { Origin: CAST_ORIGINS[0], 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(preflight.status, 204, route);
    assert.equal(preflight.headers.get('access-control-allow-origin'), CAST_ORIGINS[0], route);
  }
  const external = await nativeFetch(`${base}/api/external-channel`, {
    headers: { Origin: CAST_ORIGINS[1] },
  });
  assert.equal(external.status, 400);
  assert.equal(external.headers.get('access-control-allow-origin'), CAST_ORIGINS[1]);

  const saimo = await nativeFetch(`${base}/api/saimo-source?channel=canal-inexistente-xyz`, {
    headers: { Origin: CAST_ORIGINS[1] },
  });
  assert.equal(saimo.status, 404);
  assert.equal(saimo.headers.get('access-control-allow-origin'), CAST_ORIGINS[1]);
});

test('webCastSdk: iptv/saimo-source são mídia direta HLS (irmãos do external)', () => {
  for (const url of ['/api/iptv/123', '/api/saimo-source?channel=sbt&source=2']) {
    assert.equal(webCast.isDirectCastUrl(url), true, url);
    assert.equal(webCast.castContentType(url, false), 'application/x-mpegURL', url);
  }
});

test('novo-episodio: blacklist + host privado (DNS) antes de gravar', () => {
  const src = read('server/routes/catalog.ts');
  const block = src.slice(src.indexOf('router.post("/api/novo-episodio"'), src.indexOf('router.get("/api/custom-episodes"'));
  assert.match(block, /isServerBlacklisted\(urlValidation\.parsedUrl!/);
  assert.match(block, /await isPrivateOrLocalHost\(urlValidation\.parsedUrl!\.hostname\)/);
  assert.ok(block.indexOf('isServerBlacklisted') < block.indexOf('customStreamStore.add'));
  assert.ok(block.indexOf('isPrivateOrLocalHost') < block.indexOf('customStreamStore.add'));
  // imageUrl opcional também não entra crua.
  assert.ok(!block.includes('imageUrl: imageUrl ||'));
  assert.match(block, /imageUrl: safeImageUrl/);
});

test('assets: HTML disfarçado não sai nem como .svg', () => {
  const src = read('server.ts');
  const block = src.slice(src.indexOf('app.get("/assets/:file"'), src.indexOf('app.get(["/serie/:id'));
  assert.match(block, /if \(!looksHtml\) \{/);
  assert.ok(!block.includes('ext === ".svg"'), 'sem exceção svg p/ corpo HTML');
});
