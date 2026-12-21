// Bugs #5 e #6 (validação contra o código atual + irmãos):
// #5 Byse core.ts: v "error" sem guarda abortava (reportFatal) antes do
//    recovery do hls.js; mute silencioso no autoplay inicial sem emitir
//    WATCHPLAY_AUTOPLAY_MUTED (os outros 3 sites já emitiam).
// #6 animeStreamRoutes.ts: hls-proxy forçava is_segment=true/video/MP2T em
//    TODA URI reescrita (sub-playlist sem .m3u8, init fMP4 e .vtt
//    quebravam); /api/vixsrc-stream sem Hls.Events.ERROR nem
//    SET_PLAYBACK_RATE; fallback Blogger sem WATCHPLAY_VIDEO_ENDED.
//    Irmão /api/anime-stream direto tinha o mesmo buraco de ERROR e PLAY
//    sem mute+aviso.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const nativeFetch = global.fetch;
// hls-proxy valida DNS (anti-rebinding): stub público p/ o CDN mockado.
require('node:dns').promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }];

let server;
let base;
const upstream = new Map(); // url -> () => Response

before(async () => {
  globalThis.__animeStub = {
    vix: { masterUrl: 'https://cdn.cloudfront.net/vix/master.m3u8', embedUrl: 'https://vixsrc.to/embed/1' },
    direct: { isBlogger: true, streamUrl: 'https://www.blogger.com/video.g?token=x' },
  };
  const out = await esbuild.build({
    stdin: {
      contents: "export { default } from './server/routes/animeStreamRoutes';",
      loader: 'ts',
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    packages: 'external',
    format: 'cjs',
    write: false,
    plugins: [{
      name: 'fixture',
      setup(b) {
        b.onResolve({ filter: /\/diagnostics$/ }, (a) => ({ path: a.path, namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: [
            'export const resolveVixsrcStream = async () => globalThis.__animeStub.vix;',
            'export const resolveDirectAnimeStream = async () => globalThis.__animeStub.direct;',
          ].join('\n'),
        }));
      },
    }],
  });
  const m = new Module(path.join(root, 'tests/virtual-anime-routes.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-anime-routes.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);

  global.fetch = async (url) => {
    const make = upstream.get(String(url));
    if (!make) return new Response('not found', { status: 404 });
    return make();
  };
  const app = express();
  app.use(m.exports.default);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  global.fetch = nativeFetch;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const proxy = (url, extra = '') =>
  nativeFetch(`${base}/api/anime/hls-proxy?url=${encodeURIComponent(url)}${extra}`);

// ---------- #5 Byse ----------
test('#5: erro do elemento com hls.js acoplado não aborta antes do recovery', () => {
  const core = read('server/services/byse/core.ts');
  const handler = core.match(/v\.addEventListener\("error", function\(\) \{([\s\S]*?)\}\);/);
  assert.ok(handler, 'handler de erro do vídeo existe');
  assert.match(handler[1], /if \(activeHls\) return;/);
  assert.ok(
    handler[1].indexOf('if (activeHls) return;') < handler[1].indexOf('reportFatal'),
    'guarda vem antes do reportFatal (HLS nativo sem activeHls continua fatal)',
  );
  // O recovery que a guarda protege continua existindo.
  assert.match(core, /Hls\.Events\.ERROR/);
  assert.match(core, /recoverMediaError\(\)/);
  assert.match(core, /startLoad\(/);
});

test('#5: nenhum mute de autoplay silencioso (todo v.muted=true de fallback avisa a skin)', () => {
  const core = read('server/services/byse/core.ts');
  const sites = [...core.matchAll(/v\.muted = true;/g)];
  assert.ok(sites.length >= 2, `sites de mute: ${sites.length}`); // bateria Drive2 item1: fallback centralizado em playOrMutedFallback
  for (const site of sites) {
    const around = core.slice(site.index, site.index + 400);
    const isMuteCommand = /d\.type === "MUTE"/.test(core.slice(Math.max(0, site.index - 60), site.index));
    if (isMuteCommand) continue; // comando explícito da skin, não é autoplay
    assert.match(around, /WATCHPLAY_AUTOPLAY_MUTED/, `mute em ${site.index} sem aviso`);
  }
});

// ---------- #6 hls-proxy ----------
test('#6: rewrite classifica variante/legenda vs segmento/init/chave', async () => {
  upstream.set('https://cdn.cloudfront.net/master.m3u8', () => new Response([
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="PT",URI="subs/pt.vtt"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="PT",URI="audio/pt"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1920x1080',
    'variant/1080',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=80000,URI="iframes/1080"',
  ].join('\n'), { headers: { 'content-type': 'application/vnd.apple.mpegurl' } }));
  const master = await (await proxy('https://cdn.cloudfront.net/master.m3u8')).text();
  assert.doesNotMatch(master, /is_segment=true/, 'master não força segmento em variante/legenda/áudio/iframe');
  assert.match(master, /url=https%3A%2F%2Fcdn\.cloudfront\.net%2Fvariant%2F1080/);
  assert.match(master, /subs%2Fpt\.vtt/);

  upstream.set('https://cdn.cloudfront.net/media.m3u8', () => new Response([
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:6,',
    'seg1.ts',
    '#EXTINF:6,',
    'seg2.vtt',
    '#EXT-X-ENDLIST',
  ].join('\n'), { headers: { 'content-type': 'application/vnd.apple.mpegurl' } }));
  const media = await (await proxy('https://cdn.cloudfront.net/media.m3u8')).text();
  const lines = media.split('\n').filter((l) => l.includes('/api/anime/hls-proxy'));
  assert.equal(lines.length, 4);
  for (const line of lines) assert.match(line, /is_segment=true/, line);
});

test('#6: sub-playlist extensionless com CT genérico é manifesto (sniff #EXTM3U), não MP2T', async () => {
  upstream.set('https://cdn.cloudfront.net/variant/1080', () => new Response(
    '#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST',
    { headers: { 'content-type': 'text/plain' } },
  ));
  const res = await proxy('https://cdn.cloudfront.net/variant/1080');
  assert.match(res.headers.get('content-type'), /mpegurl/);
  const body = await res.text();
  assert.match(body, /seg1\.ts.*is_segment=true/);

  // #EXTM3U partido entre chunks pequenos também é detectado.
  upstream.set('https://cdn.cloudfront.net/variant/chunked', () => new Response(
    new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const part of ['#EX', 'TM3', 'U\n#EXTINF:6,\nseg9.ts\n']) controller.enqueue(enc.encode(part));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'application/octet-stream' } },
  ));
  const res2 = await proxy('https://cdn.cloudfront.net/variant/chunked', '&is_segment=true');
  assert.match(res2.headers.get('content-type'), /mpegurl/);
  assert.match(await res2.text(), /seg9\.ts/);
});

test('#6: Content-Type de segmento por extensão/upstream (fMP4, vtt, aac, TS disfarçado)', async () => {
  const cases = [
    ['https://cdn.cloudfront.net/init.mp4', 'text/css', /video\/mp4/],
    ['https://cdn.cloudfront.net/seg.m4s', 'application/octet-stream', /video\/mp4/],
    ['https://cdn.cloudfront.net/subs/pt.vtt', 'video/MP2T', /text\/vtt/],
    ['https://cdn.cloudfront.net/audio/seg.aac', 'text/plain', /audio\/aac/],
    ['https://cdn.cloudfront.net/seg1.ts', 'image/jpeg', /video\/MP2T/],
    ['https://cdn.cloudfront.net/seg-disfarcado', 'image/jpeg', /video\/MP2T/],
    ['https://cdn.cloudfront.net/key.bin', 'application/octet-stream', /application\/octet-stream/],
  ];
  for (const [url, ct, expected] of cases) {
    upstream.set(url, () => new Response(new Uint8Array([0x47, 1, 2, 3]), { headers: { 'content-type': ct } }));
    const res = await proxy(url, '&is_segment=true');
    assert.match(res.headers.get('content-type') || '', expected, `${url} (${ct})`);
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0x47, 1, 2, 3], `${url} bytes preservados`);
  }
});

// ---------- #6 vixsrc + irmão anime ----------
test('#6: vixsrc e anime direto têm Hls.Events.ERROR com recovery limitado e SET_PLAYBACK_RATE', async () => {
  const src = read('server/routes/animeStreamRoutes.ts');
  assert.equal((src.match(/hls\.on\(Hls\.Events\.ERROR/g) || []).length, 2, 'vixsrc + anime');
  assert.equal((src.match(/case "SET_PLAYBACK_RATE":/g) || []).length, 3, 'vixsrc + blogger + anime');

  const vix = await (await nativeFetch(`${base}/api/vixsrc-stream?id=123&type=movie`)).text();
  assert.match(vix, /Hls\.Events\.ERROR/);
  assert.match(vix, /recoverMediaError\(\)/);
  assert.match(vix, /startLoad\(Math\.floor\(video\.currentTime/);
  assert.match(vix, /case "SET_PLAYBACK_RATE":/);
  assert.match(vix, /WATCHPLAY_ERROR/);

  globalThis.__animeStub.direct = { streamUrl: 'https://cdn.cloudfront.net/anime/master.m3u8' };
  const anime = await (await nativeFetch(`${base}/api/anime-stream?provider=native&id=1&s=1&e=1`)).text();
  assert.match(anime, /Hls\.Events\.ERROR/);
  assert.match(anime, /case "SET_PLAYBACK_RATE":/);
  // Irmão: PLAY do anime avisa mute igual ao vixsrc.
  assert.match(anime, /WATCHPLAY_AUTOPLAY_MUTED/);
  globalThis.__animeStub.direct = { isBlogger: true, streamUrl: 'https://www.blogger.com/video.g?token=x' };
});

// ---------- #6 Blogger ----------
test('#6: Blogger NÃO emite ended sintético (duração desconhecida, bateria Drive2 item10)', async () => {
  const html = await (await nativeFetch(`${base}/api/anime-stream?provider=native&id=1&s=1&e=1`)).text();
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]).find((s) => s.includes('blogger-frame'));
  assert.ok(script, 'script do Blogger presente');

  const posted = [];
  let tick = null;
  let onMessage = null;
  const window = {
    parent: { postMessage: (msg) => posted.push(msg) },
    addEventListener: (type, fn) => { if (type === 'message') onMessage = fn; },
  };
  vm.runInNewContext(script, {
    window,
    document: { getElementById: () => ({}) },
    setInterval: (fn) => { tick = fn; return 1; },
    setTimeout: () => 1,
    console,
  });
  const ended = () => posted.filter((m) => m.type === 'WATCHPLAY_VIDEO_ENDED').length;
  const status = () => posted.filter((m) => m.type === 'WATCHPLAY_STATUS').at(-1);

  // Comando de outra janela é recusado (e.source !== window.parent);
  // o legítimo vem da skin (window.parent).
  onMessage({ source: {}, data: { type: 'PLAY' } });
  assert.equal(posted.length, 0, 'postMessage estranho não comanda o Blogger');
  onMessage({ source: window.parent, data: { type: 'SEEK', time: 1439 } });
  onMessage({ source: window.parent, data: { type: 'PLAY' } });
  tick(); tick(); tick(); // passa dos antigos 1440s inventados
  assert.equal(ended(), 0, 'sem ended sintético: episódio longo/pausado não é cortado');
  assert.equal(status().duration, 0, 'duração desconhecida, não inventada');
  assert.equal(status().paused, false);

  // Rate entra no relógio fake e no status.
  onMessage({ source: window.parent, data: { type: 'SET_PLAYBACK_RATE', rate: 2 } });
  assert.equal(status().playbackRate, 2);

  const before = status().currentTime;
  tick();
  assert.equal(status().currentTime, before + 2, 'relógio avança na velocidade pedida');
  assert.equal(ended(), 0);
});
