/**
 * Regressões do CSP sandbox (origem opaca) — itens 1, 2 e 4.
 * 1) WatchPlayer séries: action_secure_sign é JSON chamado pelo player
 *    em origem opaca (Origin: null + X-Requested-With): precisa de
 *    preflight OPTIONS + ACAO e NÃO pode levar CSP sandbox.
 * 2) token.page perdido: Referer truncado na origem opaca não carrega
 *    ?url=<página>; guard fetch/XHR anexa wp=<effectiveTargetUrl> e o
 *    servidor valida (isWatchProxyEntryUrl) antes do Referer.
 * 4) Scrub: postMessage pra frame opaco só entrega com targetOrigin
 *    "*" (confiança = source + requestId validados dos dois lados).
 *    SET_SUBTITLE_URL: <track src> pra nossa origem morre no
 *    default-src 'self'; VTT entra via fetch CORS -> Blob URL,
 *    revogando o anterior (watch + myembed x2).
 * Fetch/DNS upstream sempre mockados; nenhum stream real.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const vm = require('node:vm');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const nativeFetch = global.fetch;

const PAGE = 'https://v2.watchplay.shop/tvshow/1/1/1';
const PAGE2 = 'https://v2.watchplay.shop/tvshow/2/1/1';
const SIGNED = 'https://vid1.hclod.qzz.io/st/playlist.m3u8?md5=segredo&expires=9999999999';

const origLookup = dns.promises.lookup;
dns.promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }];

async function loadModule(exportsFrom, file) {
  const esbuild = require('esbuild');
  const output = await esbuild.build({
    stdin: { contents: `export ${exportsFrom} from '${file}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-sandbox124-${path.basename(file, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let proxy, server, base;
const upstream = [];

before(async () => {
  proxy = await loadModule('{parseWatchHlsToken}', './server/services/watchHlsProxy');
  const watch = await loadModule('{default}', './server/routes/watchplayerRoutes');
  const iptv = await loadModule('{default}', './server/routes/iptv');

  global.fetch = async (url, init = {}) => {
    const u = String(url);
    upstream.push({ url: u, headers: init.headers || {} });
    if (u.includes('action_secure_sign=1')) {
      return new Response(JSON.stringify({ signed_url: SIGNED }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u === 'https://v2.watchplay.shop/api') {
      return new Response(JSON.stringify({ data: { video_url: SIGNED } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.startsWith('https://vid1.hclod.qzz.io/')) {
      return new Response('#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST\n', {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    }
    if (u.startsWith('https://v2.watchplay.shop/movie/')) {
      return new Response('<html><head></head><body><video></video></body></html>', {
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const express = require('express');
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(watch.default);
  app.use(iptv.default);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = nativeFetch;
  dns.promises.lookup = origLookup;
  if (server) await new Promise((resolve) => server.close(resolve));
});

const tokenPage = (url) => proxy.parseWatchHlsToken(new URL(url).searchParams.get('tok'))?.p;

// ── Item 1: action_secure_sign CORS/OPTIONS sem CSP sandbox ──────────
test('1: preflight OPTIONS do sign (Origin null + X-Requested-With) 204 com ACAO, sem CSP', async () => {
  const res = await nativeFetch(
    `${base}/api/watchplayer-stream?url=${encodeURIComponent(PAGE)}&action_secure_sign=1&raw_url=${encodeURIComponent('https://vid1.hclod.qzz.io/st/playlist.m3u8')}`,
    {
      method: 'OPTIONS',
      headers: {
        Origin: 'null',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-requested-with',
      },
    },
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-methods') || '', /GET/);
  assert.match(res.headers.get('access-control-allow-headers') || '', /X-Requested-With/i);
  assert.equal(res.headers.get('content-security-policy'), null, 'JSON/preflight sem CSP sandbox');
});

test('1: GET sign devolve JSON tokenizado com ACAO e sem CSP sandbox; wp vira página do token', async () => {
  const res = await nativeFetch(
    `${base}/api/watchplayer-stream?url=${encodeURIComponent(PAGE)}&action_secure_sign=1`
    + `&raw_url=${encodeURIComponent('https://vid1.hclod.qzz.io/st/playlist.m3u8')}`
    + `&wp=${encodeURIComponent(PAGE2)}`,
    { headers: { Origin: 'null', 'X-Requested-With': 'XMLHttpRequest' } },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('content-security-policy'), null);
  const body = await res.json();
  assert.ok(!JSON.stringify(body).includes('segredo'), 'assinatura não vaza');
  assert.match(body.signed_url, /\/api\/watch-hls\?tok=/);
  assert.equal(tokenPage(body.signed_url), PAGE2, 'wp validado = página efetiva do token');
});

test('1: sign bloqueado é JSON 403 com ACAO sem CSP; OPTIONS sem sign é 405', async () => {
  const blocked = await nativeFetch(
    `${base}/api/watchplayer-stream?url=${encodeURIComponent('javascript:alert(1)')}&action_secure_sign=1`,
    { headers: { Origin: 'null' } },
  );
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get('access-control-allow-origin'), '*');
  assert.equal(blocked.headers.get('content-security-policy'), null);
  assert.deepEqual(await blocked.json(), { error: 'blocked' });

  const noSign = await nativeFetch(`${base}/api/watchplayer-stream?url=${encodeURIComponent(PAGE)}`, {
    method: 'OPTIONS',
    headers: { Origin: 'null', 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(noSign.status, 405);
});

test('1: HTML do player continua com CSP sandbox e injeta piWatchPageUrl efetiva', async () => {
  const movie = 'https://v2.watchplay.shop/movie/42';
  const res = await nativeFetch(`${base}/api/watchplayer-stream?url=${encodeURIComponent(movie)}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') || '', /sandbox allow-scripts/);
  assert.ok(!(res.headers.get('content-security-policy') || '').includes('allow-same-origin'));
  const html = await res.text();
  assert.ok(html.includes(`var piWatchPageUrl = "${movie}";`), 'guard sabe a página efetiva');
});

// ── Item 2: wp= no guard e no servidor ───────────────────────────────
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} não encontrado`);
  let depth = 0, inSingle = false, inDouble = false, inLineComment = false;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    const ch = src[i], prev = src[i - 1];
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
    if (inSingle) { if (ch === "'" && prev !== '\\') inSingle = false; continue; }
    if (inDouble) { if (ch === '"' && prev !== '\\') inDouble = false; continue; }
    if (ch === '/' && src[i + 1] === '/') { inLineComment = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{') depth++;
    if (ch === '}' && --depth === 0) return src.slice(start, i + 1).replace(/\\\\/g, '\\');
  }
  throw new Error(`${name} sem fechamento`);
}

test('2: guard anexa wp=effectiveTargetUrl nas URLs nossas, sem tocar nas demais', () => {
  const src = read('server/routes/watchplayerRoutes.ts');
  const ORIGIN = 'https://app.example';
  const context = {
    console, URL, URLSearchParams,
    window: {
      __PI_OWN_ORIGIN__: ORIGIN,
      location: { origin: 'null', href: `${ORIGIN}/api/watchplayer-stream?url=x` },
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(
    `var piWatchPageUrl = ${JSON.stringify(PAGE)};\n`
    + `${extractFunction(src, 'piOwnApiUrl')}\n${extractFunction(src, 'piWatchProxySource')}\n`
    + 'globalThis.__api = { piOwnApiUrl, piWatchProxySource };',
    context,
  );
  const { piOwnApiUrl, piWatchProxySource } = context.__api;
  const wp = `wp=${encodeURIComponent(PAGE)}`;
  assert.equal(piOwnApiUrl('/api/watchplay-proxy-api'), `${ORIGIN}/api/watchplay-proxy-api?${wp}`);
  assert.equal(piOwnApiUrl('/api/watch-hls?tok=abc'), `${ORIGIN}/api/watch-hls?tok=abc&${wp}`);
  // wp velho é trocado, não duplicado; tok verbatim.
  const replaced = piOwnApiUrl(`/api/watch-hls?tok=abc&wp=${encodeURIComponent(PAGE2)}`);
  assert.equal(replaced, `${ORIGIN}/api/watch-hls?tok=abc&${wp}`);
  assert.equal((replaced.match(/wp=/g) || []).length, 1);
  // Sign pela rota do player também carrega a página efetiva.
  assert.ok(piOwnApiUrl('/api/watchplayer-stream?url=x&action_secure_sign=1').includes(`&${wp}`));
  // Terceiro/asset: intactos, sem wp vazando pra fora.
  assert.equal(piOwnApiUrl('https://evil.example/api/watch-hls?tok=abc'), 'https://evil.example/api/watch-hls?tok=abc');
  assert.equal(piOwnApiUrl('/assets/player.js'), '/assets/player.js');
  // Fonte CDN montada no navegador: u= + wp= (página p/ re-assinar).
  const fromCdn = piWatchProxySource('https://vid1.hclod.qzz.io/st/playlist.m3u8');
  assert.ok(fromCdn.startsWith(`${ORIGIN}/api/watch-hls?u=`), fromCdn);
  assert.ok(fromCdn.includes(`&${wp}`), fromCdn);
  // Guard fetch/XHR usa piOwnApiUrl (inclusive Request).
  assert.match(src, /guardedFetch[\s\S]*?piOwnApiUrl\(input\)/);
  assert.match(src, /input instanceof Request[\s\S]*?piOwnApiUrl\(input\.url\)/);
  assert.match(src, /XMLHttpRequest\.prototype\.open = function\(method, url\) \{[\s\S]*?piOwnApiUrl\(url\)/);
});

async function postProxyApi(query, referer) {
  upstream.length = 0;
  const res = await nativeFetch(`${base}/api/watchplay-proxy-api${query}`, {
    method: 'POST',
    headers: {
      Origin: 'null',
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
      ...(referer ? { Referer: referer } : {}),
    },
    body: new URLSearchParams({ action: 'getVideo' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  return { body, upstreamReferer: upstream.at(-1)?.headers?.Referer };
}

test('2: proxy-api com Referer truncado (opaco) usa wp validado como página do token', async () => {
  const { body, upstreamReferer } = await postProxyApi(
    `?wp=${encodeURIComponent(PAGE)}`,
    'https://play-infinity.stream/',
  );
  assert.equal(tokenPage(body.data.video_url), PAGE);
  assert.equal(upstreamReferer, PAGE);
});

test('2: wp inválido cai pro Referer; sem wp e sem Referer útil, página ausente', async () => {
  const referer = 'https://play-infinity.stream/api/watchplayer-stream?url=' + encodeURIComponent(PAGE2);
  const fallback = await postProxyApi(`?wp=${encodeURIComponent('https://evil.example/movie/1')}`, referer);
  assert.equal(tokenPage(fallback.body.data.video_url), PAGE2, 'wp fora da allowlist não vence o Referer');

  const none = await postProxyApi('', 'https://play-infinity.stream/');
  assert.equal(tokenPage(none.body.data.video_url), undefined);
});

test('2: watch-hls u= com wp usa a página no referer upstream e nos tokens da playlist', async () => {
  upstream.length = 0;
  const raw = 'https://vid1.hclod.qzz.io/st2/playlist.m3u8';
  const res = await nativeFetch(
    `${base}/api/watch-hls?u=${encodeURIComponent(raw)}&wp=${encodeURIComponent(PAGE)}`,
    { headers: { Origin: 'null' } },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const text = await res.text();
  const segLine = text.split('\n').find((l) => l.includes('/api/watch-hls?tok='));
  assert.ok(segLine, text);
  assert.equal(tokenPage(new URL(segLine.trim(), base).href), PAGE);
  assert.equal(upstream.at(-1)?.headers?.Referer, PAGE);
});

// ── Item 4: scrub "*" + legenda fetch->Blob ──────────────────────────
test('4: scrub pede com targetOrigin "*" validando source/requestId dos dois lados', () => {
  const hook = read('src/hooks/useScrubThumbnails.ts');
  assert.match(hook, /frameWindow\.postMessage\(\s*\{[\s\S]*?SCRUB_REQUEST_TYPE[\s\S]*?\},\s*"\*",\s*\)/);
  assert.ok(!hook.includes('targetOrigin = frameUrl.origin'), 'origem real não entrega em frame opaco');
  // Resposta só do iframe atual + requestId emitido.
  assert.match(hook, /event\.source !== frameWindow/);
  assert.match(hook, /validateScrubThumbnailResponse\(event\.data, issuedRef\.current\)/);
  // Iframe só aceita do pai + requestId bem-formado; resposta também "*".
  const script = read('server/services/scrubCaptureScript.ts');
  assert.match(script, /event\.source !== window\.parent/);
  assert.match(script, /typeof d\.requestId !== "string"/);
  assert.match(script, /window\.parent\.postMessage\(msg, "\*"\)/);
});

function subtitleHandlers(file) {
  const src = read(file);
  const marker = "if (e.data && e.data.type === 'SET_SUBTITLE_URL')";
  const blocks = [];
  let idx = 0;
  while ((idx = src.indexOf(marker, idx)) !== -1) {
    const end = src.indexOf("if (e.data && e.data.type === 'SHOW_SUBTITLE')", idx);
    assert.notEqual(end, -1, `${file}: SHOW_SUBTITLE após handler`);
    blocks.push(src.slice(idx, end));
    idx = end;
  }
  return blocks;
}

function makeSubtitleWorld(fetchImpl) {
  const revoked = [];
  const created = [];
  let counter = 0;
  class FakeURL extends URL {
    static createObjectURL(blob) {
      counter++;
      const url = `blob:null/${counter}`;
      created.push({ url, blob });
      return url;
    }
    static revokeObjectURL(url) { revoked.push(url); }
  }
  class FakeBlob {
    constructor(parts, opts) { this.parts = parts; this.type = opts?.type; }
  }
  const vid = {
    children: [],
    appendChild(track) { track.parentNode = vid; vid.children.push(track); },
  };
  const document = {
    querySelector: (sel) => (sel === 'video' ? vid : null),
    getElementById: (id) => vid.children.find((t) => t.id === id && !t.removed) || null,
    createElement: () => ({
      track: { mode: '' },
      removed: false,
      addEventListener() {},
      remove() { this.removed = true; },
    }),
  };
  const window = {
    __PI_OWN_ORIGIN__: 'https://app.example',
    location: { origin: 'null' },
    artInstance: { video: vid },
  };
  return { revoked, created, vid, document, window, FakeURL, FakeBlob, fetchImpl };
}

function vttResponse(txt) {
  const bytes = new TextEncoder().encode(txt);
  let sent = false;
  return {
    ok: true, status: 200,
    body: { getReader: () => ({
      read: async () => (sent ? { done: true } : (sent = true, { done: false, value: bytes })),
      cancel() {},
    }) },
  };
}

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function runSubtitle(block, world, data) {
  const fn = new Function('e', 'window', 'document', 'fetch', 'URL', 'Blob', 'art', 'TextDecoder', block);
  fn({ data }, world.window, world.document, world.fetchImpl, world.FakeURL, world.FakeBlob, undefined, TextDecoder);
}

test('4: SET_SUBTITLE_URL fetch VTT CORS -> Blob, revoga anterior, limpa e recusa externa (watch+myembed)', async () => {
  // Premissa CORS: subtitle-file manda ACAO * (fetch de origem opaca passa).
  assert.match(read('server/routes/subtitlesRoutes.ts'), /\/api\/subtitle-file[\s\S]*?Access-Control-Allow-Origin", "\*"/);
  // Blob track precisa de blob: no default-src dos CSP finais.
  assert.match(read('server/routes/watchplayerRoutes.ts'), /default-src 'self' blob:/);
  assert.match(read('server/routes/myembedRoutes.ts'), /default-src 'self' blob:/);

  const handlers = [
    ...subtitleHandlers('server/routes/watchplayerRoutes.ts').map((b) => ['watch', b]),
    ...subtitleHandlers('server/routes/myembedRoutes.ts').map((b) => ['myembed', b]),
  ];
  assert.equal(handlers.length, 3, 'watch x1 + myembed x2');

  for (const [name, block] of handlers) {
    const fetchCalls = [];
    const world = makeSubtitleWorld(async (url, init) => {
      fetchCalls.push({ url, init });
      return vttResponse('WEBVTT\n\n00:00.000 --> 00:01.000\nOlá\n');
    });
    runSubtitle(block, world, { type: 'SET_SUBTITLE_URL', url: '/api/subtitle-file?key=a.vtt' });
    await flush();
    assert.equal(fetchCalls.length, 1, name);
    assert.equal(fetchCalls[0].url, 'https://app.example/api/subtitle-file?key=a.vtt', name);
    assert.equal(fetchCalls[0].init.credentials, 'omit', name);
    assert.equal(world.vid.children.length, 1, name);
    assert.equal(world.vid.children[0].src, 'blob:null/1', name);
    assert.equal(world.created[0].blob.type, 'text/vtt', name);
    assert.equal(world.vid.children[0].track.mode, 'showing', name);

    // Troca: blob anterior revogado, track antigo removido.
    runSubtitle(block, world, { type: 'SET_SUBTITLE_URL', url: '/api/subtitle-file?key=b.vtt' });
    await flush();
    assert.deepEqual(world.revoked, ['blob:null/1'], name);
    assert.equal(world.vid.children.filter((t) => !t.removed).length, 1, name);
    assert.equal(world.vid.children.at(-1).src, 'blob:null/2', name);

    // Limpeza: revoga e remove, sem fetch novo.
    runSubtitle(block, world, { type: 'SET_SUBTITLE_URL', url: null });
    await flush();
    assert.deepEqual(world.revoked, ['blob:null/1', 'blob:null/2'], name);
    assert.equal(world.vid.children.filter((t) => !t.removed).length, 0, name);
    assert.equal(fetchCalls.length, 2, name);

    // Externa/javascript: recusada sem fetch.
    runSubtitle(block, world, { type: 'SET_SUBTITLE_URL', url: 'https://evil.example/x.vtt' });
    runSubtitle(block, world, { type: 'SET_SUBTITLE_URL', url: 'javascript:alert(1)' });
    await flush();
    assert.equal(fetchCalls.length, 2, name);
  }
});

test('4: corrida de legendas — resposta velha não sobrescreve a nova', async () => {
  const [block] = subtitleHandlers('server/routes/watchplayerRoutes.ts');
  const deferred = [];
  const world = makeSubtitleWorld((url) => new Promise((resolve) => deferred.push({ url, resolve })));
  const ok = (txt) => vttResponse(txt);
  runSubtitle(block, world, { type: 'SET_SUBTITLE_URL', url: '/api/subtitle-file?key=velha.vtt' });
  runSubtitle(block, world, { type: 'SET_SUBTITLE_URL', url: '/api/subtitle-file?key=nova.vtt' });
  assert.equal(deferred.length, 2);
  deferred[1].resolve(ok('WEBVTT nova'));
  await flush();
  deferred[0].resolve(ok('WEBVTT velha'));
  await flush();
  const alive = world.vid.children.filter((t) => !t.removed);
  assert.equal(alive.length, 1);
  assert.equal(world.created.length, 1, 'só a legenda nova vira Blob');
  assert.equal(world.created[0].blob.parts[0], 'WEBVTT nova');
});
