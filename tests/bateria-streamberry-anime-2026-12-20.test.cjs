// Bateria 2026-12-20 — Frente SERVIDOR itens 3, 5, 6.
// 3 Vidara/Lulu pausa longa: identidade só no streamCache (segmento .ts
//   403 invalidava e o manifesto achava identities=[] -> 502), 2ª pausa
//   reusando streamUrl antigo, re-resolve sem timeout, heartbeat lookup
//   sem refresh=1 (renewedOk falso encurtava watchdog 7s->5s).
// 5 streamberry-hls/anidigital-segment repassavam Content-Length cru
//   sem Accept-Encoding identity/proxyMediaFraming (gzip/br =
//   ERR_CONTENT_LENGTH_MISMATCH) + irmãos watchplayer/saimo-peek/
//   mixdrop-download com o mesmo framing.
// 6 anime/hls-proxy ignorava Range (fMP4 BYTERANGE) e não destruía o
//   corpo upstream ao fechar o cliente.
// Fetch upstream SEMPRE mockado — nenhum stream real é acessado.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const nativeFetch = global.fetch;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let api;
let server;
let base;

// ── Upstream mockado ──────────────────────────────────────────────────
const OLD_MASTER = 'https://cdn-old.example/tok1/master.m3u8';
const OLD_SEG = 'https://cdn-old.example/tok1/seg1.ts';
const NEW_MASTER = 'https://cdn-new.example/tok2/master.m3u8';
const NEWEST_MASTER = 'https://cdn-new2.example/tok3/master.m3u8';
const HANG_MASTER = 'https://cdn-hang.example/tok9/master.m3u8';
const vidaraQueue = [OLD_MASTER, NEW_MASTER, NEWEST_MASTER, HANG_MASTER];
const upstreamCalls = []; // {url, headers}
let animeCancelCount = 0;

function headersOf(init) {
  const h = {};
  for (const [k, v] of Object.entries(init?.headers || {})) h[k.toLowerCase()] = v;
  return h;
}

function mockUpstream(url, init = {}) {
  const u = String(url);
  const headers = headersOf(init);
  upstreamCalls.push({ url: u, headers, method: init.method || 'GET' });

  // Catálogo Streamberry (slug-tmdb e slug em paralelo).
  if (u.startsWith('https://streamberry.com.br/api/v1/')) {
    return new Response(JSON.stringify({
      title: 'Filme Berry', tmdbId: 1, type: 'movie',
      players: [{ serverName: 'Vidara Dublado', embedUrl: 'https://czzbgnw.com/e/abc123', audioType: 'Dublado' }],
    }), { headers: { 'content-type': 'application/json' } });
  }
  // Embed Vidara (sem espelho) + POST /api/stream em sequência.
  if (u === 'https://czzbgnw.com/e/abc123') {
    return new Response('<html>embed</html>', { headers: { 'content-type': 'text/html' } });
  }
  if (u === 'https://czzbgnw.com/api/stream') {
    const m3u8 = vidaraQueue.shift();
    return new Response(JSON.stringify({ streaming_url: m3u8 }), {
      headers: { 'content-type': 'application/json' },
    });
  }
  // Manifestos: antigo morto, novos vivos, hang respeita abort (undici).
  if (u === OLD_MASTER || u === OLD_SEG) return new Response('gone', { status: 403 });
  if (u === NEW_MASTER || u === NEWEST_MASTER) {
    return new Response('#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST', {
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
  }
  if (u === HANG_MASTER) {
    return new Promise((_resolve, reject) => {
      const signal = init.signal;
      if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  }
  // Segmentos de framing (streamberry + anidigital compartilham casos).
  if (u.endsWith('/gz/seg.ts')) {
    // gzip "descomprimido pelo fetch": CL codificado 5, corpo real 10.
    return new Response('0123456789', {
      headers: { 'content-type': 'video/mp2t', 'content-encoding': 'gzip', 'content-length': '5' },
    });
  }
  if (u.endsWith('/bad206/seg.ts') || u.endsWith('/bad206/movie.mp4')) {
    return new Response('0123', {
      status: 206,
      headers: { 'content-type': 'video/mp2t', 'content-length': '100', 'content-range': 'bytes 0-3/100' },
    });
  }
  if (u.endsWith('/good206/seg.ts')) {
    return new Response('2345', {
      status: 206,
      headers: { 'content-type': 'video/mp2t', 'content-length': '4', 'content-range': 'bytes 2-5/10' },
    });
  }
  if (u.endsWith('/trunc/seg.ts')) {
    return new Response('0123', {
      headers: { 'content-type': 'video/mp2t', 'content-length': '10' },
    });
  }
  // Anime: BYTERANGE fMP4, manifestos, 416, corpo que nunca termina.
  if (u === 'https://cdn.cloudfront.net/movie.mp4') {
    assert.equal(headers.range, 'bytes=100-103', 'Range BYTERANGE chegou ao upstream');
    return new Response('abcd', {
      status: 206,
      headers: { 'content-type': 'video/mp4', 'content-length': '4', 'content-range': 'bytes 100-103/1000' },
    });
  }
  if (u === 'https://cdn.cloudfront.net/master.m3u8') {
    assert.equal(headers.range, undefined, 'Range NÃO vai pra manifesto .m3u8');
    return new Response('#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST', {
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
  }
  if (u === 'https://cdn.cloudfront.net/variant/1080') {
    assert.equal(headers.range, undefined, 'Range NÃO vai pra variante extensionless');
    return new Response('#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST', {
      headers: { 'content-type': 'text/plain' },
    });
  }
  if (u === 'https://cdn.cloudfront.net/eof.mp4') {
    return new Response(null, { status: 416, headers: { 'content-range': 'bytes */1000' } });
  }
  if (u === 'https://cdn.cloudfront.net/gz/seg.ts') {
    return new Response('0123456789', {
      headers: { 'content-type': 'video/mp2t', 'content-encoding': 'br', 'content-length': '5' },
    });
  }
  if (u === 'https://cdn.cloudfront.net/hang.ts') {
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(64).fill(0x47)); },
      cancel() { animeCancelCount += 1; },
    });
    return new Response(body, { headers: { 'content-type': 'video/mp2t' } });
  }
  return new Response('not found', { status: 404 });
}

before(async () => {
  const out = await esbuild.build({
    stdin: {
      contents: [
        "export * from './server/services/streamberryResolver';",
        "export { streamberryRouter, reResolveStreamberryManifest } from './server/routes/streamberryRoutes';",
        "export { anidigitalRouter } from './server/routes/anidigitalRoutes';",
        "export { default as animeRouter, animeUpstreamRangeHeader } from './server/routes/animeStreamRoutes';",
        "export * from './src/services/resumeAfterPause';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    plugins: [{
      name: 'fixture',
      setup(b) {
        b.onResolve({ filter: /utils\/helpers$/ }, (a) => ({ path: a.path, namespace: 'helpers' }));
        b.onResolve({ filter: /\/diagnostics$/ }, (a) => ({ path: a.path, namespace: 'diag' }));
        b.onLoad({ filter: /.*/, namespace: 'helpers' }, () => ({
          contents: `
            export const isPrivateOrLocalHost = async () => false;
            export const isPrivateOrLocalIp = () => false;
            export const validateSafeUrl = (url) => ({ valid: true, parsedUrl: new URL(url) });
            export const validateSafeUrlAsync = async (url) => ({ valid: true, parsedUrl: new URL(url) });
            export const createOpaqueProxyToken = () => 'tok';
            export const readOpaqueProxyToken = () => null;
            export const signProxyUrl = () => 'sig';
            export const verifyProxySignature = () => true;
          `,
        }));
        b.onLoad({ filter: /.*/, namespace: 'diag' }, () => ({
          contents: `
            export const resolveVixsrcStream = async () => null;
            export const resolveDirectAnimeStream = async () => null;
          `,
        }));
      },
    }],
  });
  const filename = path.join(root, 'tests/virtual-bateria-streamberry-anime.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(out.outputFiles[0].text, filename);
  api = compiled.exports;

  global.fetch = async (url, init) => mockUpstream(url, init);
  const app = express();
  app.use(api.streamberryRouter);
  app.use(api.anidigitalRouter);
  app.use(api.animeRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  global.fetch = nativeFetch;
  api.clearStreamberryCache();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const sbHls = (u, init) =>
  nativeFetch(`${base}/api/streamberry-hls?u=${encodeURIComponent(u)}&sig=sig`, init);
const aniSeg = (u, init) =>
  nativeFetch(`${base}/api/anidigital-segment?u=${encodeURIComponent(u)}&sig=sig`, init);
const anime = (u, extra = '', init) =>
  nativeFetch(`${base}/api/anime/hls-proxy?url=${encodeURIComponent(u)}${extra}`, init);

// ── Item 3 ────────────────────────────────────────────────────────────
test('3: segmento .ts 403 invalida cache mas identidade persiste e manifesto re-resolve', async () => {
  api.clearStreamberryCache();
  const resolved = await api.resolveStreamberryProviderStream({
    provider: 'vidara', id: 1, type: 'movie', name: 'Filme Berry',
  });
  assert.equal(resolved.m3u8, OLD_MASTER);

  // Pausa longa: primeiro o segmento morre (403) e derruba a resolução.
  const seg = await sbHls(OLD_SEG);
  assert.equal(seg.status, 502);
  await seg.text();
  assert.equal(
    api.peekStreamberryStream({ id: 1, type: 'movie', name: 'Filme Berry', provider: 'vidara' }),
    null, 'resolução cacheada caiu com o segmento morto',
  );

  // Manifesto com a URL antiga: antes identities=[] -> 502; agora a
  // ponte persistente re-resolve e serve o manifesto NOVO reescrito.
  const manifest = await sbHls(OLD_MASTER);
  assert.equal(manifest.status, 200);
  const text = await manifest.text();
  assert.match(text, /#EXTM3U/);
  assert.match(decodeURIComponent(text), /cdn-new\.example\/tok2\/seg1\.ts/);
});

test('3: 2ª pausa reusando o streamUrl antigo re-resolve de novo', async () => {
  // O wrapper guarda o streamUrl da abertura pra sempre: a mesma URL
  // morta volta na 2ª pausa e precisa re-resolver outra vez.
  const manifest = await sbHls(OLD_MASTER);
  assert.equal(manifest.status, 200);
  const text = await manifest.text();
  assert.match(decodeURIComponent(text), /cdn-new2\.example\/tok3\/seg1\.ts/);
});

test('3: re-resolve com manifesto novo pendurado respeita timeout', async () => {
  const started = Date.now();
  const renewed = await api.reResolveStreamberryManifest(403, OLD_MASTER, { timeoutMs: 400 });
  assert.equal(renewed, null, 'timeout vira null (502 honesto), não pendura');
  assert.ok(Date.now() - started < 3000, `demorou ${Date.now() - started}ms`);
  // E o fetch da re-resolução carrega timeoutMs+signal no código.
  const src = read('server/routes/streamberryRoutes.ts');
  assert.match(src, /timeoutMs: remainingMs/);
  assert.match(src, /signal: opts\.signal/);
});

test('3: heartbeat Vidara/Lulu/AniDigital com refresh=1 (sem renewedOk falso)', () => {
  const tv = { id: 9, type: 'tv', season: 1, episode: 2, name: 'Serie X' };
  for (const key of ['srv_vidara', 'srv_lulu']) {
    assert.match(api.buildRenewalUrl(key, tv), /refresh=1/, key);
  }
  assert.match(api.buildRenewalUrl('srv_anidigital', { ...tv, audio: 'dub' }), /refresh=1/);
  // O encurtamento 7s->5s continua existindo — mas agora só sobre
  // prova de extração fresca, não sobre cache de 2h/6h.
  assert.equal(api.resumeDeadlineMs('srv_vidara', false), 7000);
  assert.equal(api.resumeDeadlineMs('srv_vidara', true), 5000);
});

// ── Item 5 ────────────────────────────────────────────────────────────
async function framingCases(label, fetchSeg, host) {
  // 200 gzip/br: chunked sem CL, corpo inteiro, identity pedido.
  upstreamCalls.length = 0;
  const gz = await fetchSeg(`https://${host}/gz/seg.ts`);
  assert.equal(gz.status, 200, label);
  assert.equal(gz.headers.get('content-length'), null, `${label}: sem CL codificado`);
  assert.equal(await gz.text(), '0123456789', label);
  assert.equal(upstreamCalls.at(-1).headers['accept-encoding'], 'identity', label);

  // 206 com CL total != span: 502, nunca promete byte que não entrega.
  const bad = await fetchSeg(`https://${host}/bad206/seg.ts`, {
    headers: { Range: 'bytes=0-3' },
  });
  assert.equal(bad.status, 502, label);
  await bad.text();

  // 206 válido: status/CL/CR coerentes e corpo exato.
  const good = await fetchSeg(`https://${host}/good206/seg.ts`, {
    headers: { Range: 'bytes=2-5' },
  });
  assert.equal(good.status, 206, label);
  assert.equal(good.headers.get('content-length'), '4', label);
  assert.equal(good.headers.get('content-range'), 'bytes 2-5/10', label);
  assert.equal(await good.text(), '2345', label);
}

test('5: streamberry-hls framing (gzip chunked, 206 inválido 502, 206 válido)', async () => {
  await framingCases('streamberry', sbHls, 'cdn.example');
  // EOF curto com CL prometido: conexão destrói, não end() fingindo
  // (a rejeição pode vir no fetch ou na leitura do corpo).
  await assert.rejects(async () => {
    const trunc = await sbHls('https://cdn.example/trunc/seg.ts');
    await trunc.text();
  });
});

test('5: anidigital-segment framing (gzip chunked, 206 inválido 502, 206 válido)', async () => {
  await framingCases('anidigital', aniSeg, 'cdn-s01.mywallpaper-4k-image.net');
});

test('5: irmãos watchplayer/saimo-peek/mixdrop-download com mesmo framing', () => {
  const watch = read('server/routes/watchplayerRoutes.ts');
  assert.match(watch, /"Accept-Encoding": "identity"/);
  assert.match(watch, /proxyMediaFraming\(\{/);
  assert.match(watch, /expectedBytes: framing\.expectedBytes/);
  assert.doesNotMatch(watch, /for \(const header of \["content-length", "content-range"/);

  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /peekFraming\.expectedBytes !== peekBuf\.length/);
  assert.doesNotMatch(saimo, /const cr = upstreamRes\.headers\.get\("content-range"\);\s*\n\s*if \(cr\) res\.setHeader\("Content-Range", cr\);/);

  const mixdrop = read('server/routes/mixdrop.ts');
  assert.match(mixdrop, /proxyMediaFraming\(\{/);
  assert.match(mixdrop, /expectedBytes: framing\.expectedBytes/);

  // Nenhum proxy de segmento repassa CL cru mais.
  for (const f of ['server/routes/streamberryRoutes.ts', 'server/routes/anidigitalRoutes.ts']) {
    assert.doesNotMatch(read(f), /setHeader\("Content-Length", cl\)/, f);
    assert.match(read(f), /"Accept-Encoding": "identity"/, f);
  }
});

// ── Item 6 ────────────────────────────────────────────────────────────
test('6: anime hls-proxy encaminha Range BYTERANGE e devolve 206 coerente', async () => {
  const res = await anime('https://cdn.cloudfront.net/movie.mp4', '&is_segment=true', {
    headers: { Range: 'bytes=100-103' },
  });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-length'), '4');
  assert.equal(res.headers.get('content-range'), 'bytes 100-103/1000');
  assert.equal(await res.text(), 'abcd');
  // Pura: manifesto/variante sem flag não recebe Range; segmento sim.
  assert.equal(api.animeUpstreamRangeHeader('https://x/master.m3u8', 'bytes=0-0', false), undefined);
  assert.equal(api.animeUpstreamRangeHeader('https://x/variant/1080', 'bytes=0-0', false), undefined);
  assert.equal(api.animeUpstreamRangeHeader('https://x/variant/1080', 'bytes=0-9', true), 'bytes=0-9');
  assert.equal(api.animeUpstreamRangeHeader('https://x/init.mp4', 'bytes=0-9', false), 'bytes=0-9');
});

test('6: anime manifesto/variante com Range do cliente não truncam', async () => {
  const master = await anime('https://cdn.cloudfront.net/master.m3u8', '', {
    headers: { Range: 'bytes=0-0' },
  });
  assert.equal(master.status, 200);
  assert.match(await master.text(), /seg1\.ts.*is_segment=true/);

  const variant = await anime('https://cdn.cloudfront.net/variant/1080', '', {
    headers: { Range: 'bytes=0-0' },
  });
  assert.equal(variant.status, 200);
  assert.match(variant.headers.get('content-type'), /mpegurl/);
  assert.match(await variant.text(), /seg1\.ts/);
});

test('6: anime framing (br chunked, 206 inválido 502, 416 com Content-Range)', async () => {
  const gz = await anime('https://cdn.cloudfront.net/gz/seg.ts', '&is_segment=true');
  assert.equal(gz.status, 200);
  assert.equal(gz.headers.get('content-length'), null);
  assert.equal(await gz.text(), '0123456789');

  const bad = await anime('https://cdn.cloudfront.net/bad206/movie.mp4', '&is_segment=true', {
    headers: { Range: 'bytes=0-3' },
  });
  assert.equal(bad.status, 502);
  await bad.text();

  const eof = await anime('https://cdn.cloudfront.net/eof.mp4', '&is_segment=true', {
    headers: { Range: 'bytes=2000-2003' },
  });
  assert.equal(eof.status, 416);
  assert.equal(eof.headers.get('content-range'), 'bytes */1000');
  await eof.text();
});

test('6: fechar o cliente cancela o corpo upstream do anime', async () => {
  animeCancelCount = 0;
  const controller = new AbortController();
  const res = await nativeFetch(
    `${base}/api/anime/hls-proxy?url=${encodeURIComponent('https://cdn.cloudfront.net/hang.ts')}&is_segment=true`,
    { signal: controller.signal },
  );
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.ok(first.value?.length > 0, 'primeiro chunk chegou');
  controller.abort();
  const deadline = Date.now() + 3000;
  while (animeCancelCount === 0 && Date.now() < deadline) await wait(25);
  assert.ok(animeCancelCount >= 1, 'upstream foi cancelado ao fechar o cliente');
});
