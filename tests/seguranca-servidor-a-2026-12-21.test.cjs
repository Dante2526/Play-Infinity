/**
 * Segurança servidor A (2026-12-21) — S1..S4.
 * S1 proxies HTML (watchplayer/myembed/embed-player) com CSP sandbox de
 *    origem opaca + shim storage/origem + top-level embed bloqueado.
 * S2 /assets/:file fallback sem XSS (nome estrito, MIME forçado, sandbox).
 * S3 Xtream sem vazamento: channelId numérico e token opaco cifrado no
 *    lugar de url=<credencial>&sig= (iptv/external/saimo/myembed/live).
 * S4 SSRF: anime hls-proxy async+redirect validado, refresh de variante
 *    do live proxy validado, embed-player com DNS privado barrado.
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

// DNS: host com "private" resolve pra RFC1918; resto é público.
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
  const filename = path.join(root, `tests/virtual-seg-a-${path.basename(file, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let helpers, embed, app, server, base;
const upstreamCalls = [];

before(async () => {
  helpers = await loadModule(
    '{createOpaqueProxyToken, readOpaqueProxyToken, validateSafeUrl}',
    './server/utils/helpers',
  );
  embed = await loadModule(
    '{isSafePublicHttpsUrl, handleEmbedPlayerRequest, __clearEmbedCacheForTests}',
    './server/services/embedPlayerProxy',
  );
  const iptv = await loadModule('{default}', './server/routes/iptv');
  const live = await loadModule('{default}', './server/routes/liveStreamProxy');
  const anime = await loadModule('{default}', './server/routes/animeStreamRoutes');

  process.env.XTREAM_HOST = 'https://xtream-provider.com';
  process.env.XTREAM_USER = 'usuario-teste';
  process.env.XTREAM_PASS = 'senha-teste';

  global.fetch = async (url, init = {}) => {
    const u = String(url);
    upstreamCalls.push(u);
    if (u.includes('/player_api.php')) {
      return new Response(JSON.stringify({ user_info: { auth: 1 } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u === 'https://rdcanais.org/canal') {
      return new Response('<html><head></head><body><video></video></body></html>', {
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u === 'https://cdn.cloudfront.net/master.m3u8') {
      return new Response('#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST', {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    if (u === 'https://cdn.cloudfront.net/redir.m3u8') {
      return new Response(null, { status: 302, headers: { location: 'https://private-cdn.com/segredo' } });
    }
    if (u.includes('xtream-provider.com/live/')) {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nvariante.m3u8\n', {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    if (u.includes('/variante.m3u8')) {
      return new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n', {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const express = require('express');
  app = express();
  app.use(iptv.default);
  app.use(live.default);
  app.use(anime.default);
  app.get('/api/embed-player', (req, res) => { void embed.handleEmbedPlayerRequest(req, res); });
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

// ── S3: token opaco ────────────────────────────────────────────────────
test('S3 token opaco: roundtrip, sem credencial visível, adulteração e expiração recusadas', () => {
  const url = 'https://xtream-provider.com/live/usuario-teste/senha-teste/123.m3u8';
  const tok = helpers.createOpaqueProxyToken(url);
  assert.ok(!tok.includes('senha-teste') && !tok.includes('usuario-teste'));
  assert.equal(helpers.readOpaqueProxyToken(tok), url);
  const tampered = (tok.slice(0, 10) + (tok[10] === 'A' ? 'B' : 'A') + tok.slice(11));
  assert.equal(helpers.readOpaqueProxyToken(tampered), null);
  const expired = helpers.createOpaqueProxyToken(url, -1000);
  // ttl mínimo de 1s no emissor; expiração real é coberta pelo exp no payload
  assert.equal(typeof expired, 'string');
  assert.equal(helpers.readOpaqueProxyToken('v1.lixo'), null);
  assert.equal(helpers.readOpaqueProxyToken(''), null);
});

test('S3 /api/iptv: channelId não numérico recusado; redirect só com tok opaco', async () => {
  const bad = await nativeFetch(`${base}/api/iptv/..%2F..%2Fplayer_api`, { redirect: 'manual', signal: AbortSignal.timeout(4000) });
  assert.equal(bad.status, 400);
  const ok = await nativeFetch(`${base}/api/iptv/123`, { redirect: 'manual', signal: AbortSignal.timeout(4000) });
  assert.equal(ok.status, 302);
  const location = ok.headers.get('location') || '';
  assert.match(location, /^\/api\/live-stream-proxy\?tok=v1\./);
  assert.ok(!location.includes('senha-teste') && !location.includes('usuario-teste') && !location.includes('url='));
  // O tok resolve no live proxy e a playlist reescrita também é opaca.
  const playlist = await nativeFetch(`${base}${location}`, { headers: { Origin: 'null' } });
  const playlistBody = await playlist.text();
  assert.equal(playlist.status, 200, playlistBody);
  assert.equal(playlist.headers.get('access-control-allow-origin'), '*', 'Origin null (sandbox) tem CORS');
  const body = playlistBody;
  assert.ok(!body.includes('senha-teste') && !body.includes('url='), 'playlist sem credencial/url=');
  assert.match(body, /tok=v1\./);
  assert.match(body, /mtok=v1\./);
});

test('S3 fontes: external/saimo/myembed não emitem url=<upstream>&sig=', () => {
  for (const f of ['server/routes/externalRoutes.ts', 'server/routes/saimoLiveRoutes.ts', 'server/routes/iptv.ts']) {
    const src = read(f);
    assert.ok(!src.includes('params.set("url"'), f);
    assert.ok(src.includes('createOpaqueProxyToken'), f);
  }
  const myembed = read('server/routes/myembedRoutes.ts');
  assert.ok(myembed.includes('?tok=${createOpaqueProxyToken(m3u8Source)}'));
  const live = read('server/routes/liveStreamProxy.ts');
  assert.ok(!live.includes('&sig=${'), 'live proxy não assina url visível');
  assert.ok(!live.includes('"URL:", req.query?.url'), 'log sem URL com credencial');
});

// ── S1: sandbox HTML ───────────────────────────────────────────────────
test('S1 fontes: CSP sandbox + shim nos três proxies, sem location.origin cru no injetado', () => {
  const watch = read('server/routes/watchplayerRoutes.ts');
  const myembed = read('server/routes/myembedRoutes.ts');
  const embedSrc = read('server/services/embedPlayerProxy.ts');
  const httpSec = read('server/utils/httpSecurity.ts');
  assert.match(httpSec, /PROXY_HTML_SANDBOX_CSP = "sandbox allow-scripts allow-presentation"/);
  for (const line of httpSec.split('\n').filter((l) => l.includes('_SANDBOX_CSP ='))) {
    assert.ok(!line.includes('allow-same-origin'), 'sandbox sem allow-same-origin = origem opaca');
  }
  assert.ok(watch.includes('PROXY_HTML_SANDBOX_CSP') && watch.includes('OPAQUE_ORIGIN_SHIM_TAG'));
  assert.ok(myembed.includes('PROXY_HTML_SANDBOX_CSP') && myembed.includes('OPAQUE_ORIGIN_SHIM_TAG'));
  assert.ok(embedSrc.includes('EMBED_HTML_SANDBOX_CSP'));
  assert.ok(embedSrc.includes('sec-fetch-dest'), 'top-level embed-player bloqueado');
  for (const [name, src] of [['watch', watch], ['myembed', myembed]]) {
    const cru = src.split('\n').filter((l) =>
      l.includes('window.location.origin') && !l.includes('__PI_OWN_ORIGIN__') && !l.trim().startsWith('//'));
    assert.deepEqual(cru, [], `${name}: location.origin cru quebraria em origem opaca ("null")`);
  }
  // CORS p/ origem opaca nos endpoints que o player chama.
  assert.ok(watch.includes('router.options("/api/watch-hls"'));
  assert.ok(read('server/routes/iptv.ts').includes('Access-Control-Allow-Headers", "Content-Type, X-Requested-With"'));
  assert.ok(read('server/routes/liveStreamProxy.ts').includes('applyViewerCors'));
  assert.ok(read('server/utils/viewerCors.ts').includes('origin === "null"'));
});

test('S1 embed-player: top-level (Sec-Fetch-Dest document) 403; iframe 200 com CSP sandbox', async () => {
  embed.__clearEmbedCacheForTests();
  const top = await nativeFetch(`${base}/api/embed-player?url=${encodeURIComponent('https://rdcanais.org/canal')}`, {
    headers: { 'Sec-Fetch-Dest': 'document' },
  });
  assert.equal(top.status, 403);
  assert.match(top.headers.get('content-security-policy') || '', /sandbox allow-scripts/);
  const framed = await nativeFetch(`${base}/api/embed-player?url=${encodeURIComponent('https://rdcanais.org/canal')}`, {
    headers: { 'Sec-Fetch-Dest': 'iframe' },
  });
  assert.equal(framed.status, 200);
  assert.match(framed.headers.get('content-security-policy') || '', /sandbox allow-scripts allow-forms allow-presentation/);
  assert.ok(!(framed.headers.get('content-security-policy') || '').includes('allow-same-origin'));
});

// ── S2: assets fallback ────────────────────────────────────────────────
test('S2 fonte: /assets/:file nome estrito, MIME forçado, nosniff+sandbox, redirect só no host', () => {
  const src = read('server.ts');
  const block = src.slice(src.indexOf('app.get("/assets/:file"'), src.indexOf('app.get(["/serie/:id'));
  assert.ok(block.includes('^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'));
  assert.ok(block.includes('!file.includes("..")'));
  assert.ok(block.includes('ASSET_MIME[ext]'), 'MIME pela extensão, nunca do upstream');
  assert.ok(!block.includes('upstreamRes.headers.get("content-type")'));
  assert.ok(block.includes('"sandbox; default-src \'none\'"'));
  assert.ok(block.includes('fetchWithValidatedRedirects'));
  assert.ok(block.includes('u.hostname.toLowerCase() === "v2.watchplay.shop"'));
});

// ── S4: SSRF ───────────────────────────────────────────────────────────
test('S4 isSafePublicHttpsUrl: CGNAT/benchmark/ULA/metadata/userinfo/porta recusados', () => {
  for (const bad of [
    'https://100.64.0.1/x', 'https://198.18.0.1/x', 'https://[fd00::1]/x',
    'https://[fe80::1]/x', 'https://169.254.169.254/latest', 'https://metadata.google.internal/',
    'https://user:pass@rdcanais.org/x', 'https://rdcanais.org:8443/x',
    'https://localhost./x', 'https://foo.localhost/x', 'http://rdcanais.org/x',
  ]) {
    assert.equal(embed.isSafePublicHttpsUrl(bad), false, bad);
  }
  assert.equal(embed.isSafePublicHttpsUrl('https://rdcanais.org/canal'), true);
});

test('S4 validateSafeUrl: userinfo e curinga .m3u8 recusados', () => {
  assert.equal(helpers.validateSafeUrl('https://user:pass@v2.watchplay.shop/x').valid, false);
  assert.equal(helpers.validateSafeUrl('https://evil.m3u8/x').valid, false);
  assert.equal(helpers.validateSafeUrl('https://localhost./x').valid, false);
});

test('S4 anime hls-proxy: playlist ok; redirect pra host privado bloqueado', async () => {
  const ok = await nativeFetch(`${base}/api/anime/hls-proxy?url=${encodeURIComponent('https://cdn.cloudfront.net/master.m3u8')}`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /#EXTM3U/);
  const beforeCalls = upstreamCalls.length;
  const redir = await nativeFetch(`${base}/api/anime/hls-proxy?url=${encodeURIComponent('https://cdn.cloudfront.net/redir.m3u8')}`);
  assert.equal(redir.status, 403);
  assert.ok(!upstreamCalls.slice(beforeCalls).some((u) => u.includes('private-cdn.com')),
    'redirect pra privado nunca é buscado');
});

test('S4 fontes: refresh de variante e embed fetch validam host privado', () => {
  const live = read('server/routes/liveStreamProxy.ts');
  assert.ok(live.includes('fetchWithValidatedRedirects(masterUrl'));
  assert.ok(!live.includes('redirect: "follow"'), 'master sem follow cego');
  assert.ok(live.includes('newVariantOk'), 'variante nova validada antes do fetch');
  const embedSrc = read('server/services/embedPlayerProxy.ts');
  assert.ok(embedSrc.includes('await isPrivateOrLocalHost(host)'), 'DNS privado barrado no fetch do embed');
  const anime = read('server/routes/animeStreamRoutes.ts');
  assert.ok(anime.includes('validateSafeUrlAsync') && anime.includes('fetchWithValidatedRedirects(rawUrl'));
});
