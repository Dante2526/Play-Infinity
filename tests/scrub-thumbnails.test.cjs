/**
 * Prévia de scrub com frame real (backend): parsers de storyboard HLS/VTT e
 * serviço de extração de 1 frame por bucket (cache em disco, concorrência,
 * timeout, degradação sem ffmpeg). Só fixtures locais e runner mockado —
 * nenhum fetch a provedor real. O único teste com ffmpeg de verdade gera um
 * clipe sintético local (lavfi) e é pulado onde ffmpeg não existe (é o caso
 * esperado na VPS hoje: por isso o serviço ainda não tem rota montada).
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
let api;

// Sem node_modules neste ambiente: mesmo padrão dos testes críticos —
// strip de tipos do fonte real + imports node: viram require. O serviço é
// autocontido (só node:*), então nada mais precisa ser resolvido.
before(() => {
  let src = stripTypeScriptTypes(
    fs.readFileSync(path.join(ROOT, 'server/services/scrubThumbnails.ts'), 'utf8'),
  );
  src = src
    .replace(/import \{ spawn \} from "node:child_process";/, 'const { spawn } = require("node:child_process");')
    .replace(/import \{ createHash, randomBytes \} from "node:crypto";/, 'const { createHash, randomBytes } = require("node:crypto");')
    .replace(/import \* as fs from "node:fs";/, 'const fs = require("node:fs");')
    .replace(/import \* as path from "node:path";/, 'const path = require("node:path");')
    .replace(/^export (async function|function|const|interface|type) /gm, '$1 ');
  const names = [
    'parseHlsAttributeList', 'parseHlsStoryboard', 'parseHlsMediaPlaylist',
    'selectHlsSegmentAtTime', 'parseThumbnailVtt', 'SCRUB_BUCKET_SECONDS',
    'scrubBucket', 'scrubCacheKey', 'sanitizeFfmpegHeaders',
    'buildFfmpegThumbnailArgs', 'SCRUB_THUMBNAIL_HTTP_STATUS',
    'createScrubThumbnailService',
  ];
  src += `\nmodule.exports = { ${names.join(', ')} };\n`;
  const m = new Module(path.join(ROOT, 'tests/virtual-scrub-thumbnails.cjs'), module);
  m.filename = path.join(ROOT, 'tests/virtual-scrub-thumbnails.cjs');
  m.paths = module.paths;
  m._compile(src, m.filename);
  api = m.exports;
});

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

function tmpCacheDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-thumbs-'));
}

function baseRequest(overrides = {}) {
  return {
    cacheKeyParts: ['srv_byse', 'tv:123:1:5', 'dub', 'file-abc', 12, 320],
    sourceUrl: 'https://cdn.example.invalid/master.m3u8?token=segredo',
    validateSourceUrl: (url) => url.startsWith('https://cdn.example.invalid/'),
    headers: { Referer: 'https://player.example.invalid/', 'User-Agent': 'Teste/1.0' },
    seekSeconds: 125,
    width: 320,
    ...overrides,
  };
}

// ── Parsers: storyboard nativo ──────────────────────────────────────────────

test('parseHlsStoryboard: I-frame, imagem, VTT de thumbs e variantes', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Português",URI="subs/pt.m3u8"',
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="thumbs",NAME="Thumbnails",URI="storyboard/thumbs.vtt"',
    '#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=50000,RESOLUTION=320x180,CODECS="jpeg",URI="images/index.m3u8"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=86000,RESOLUTION=640x360,CODECS="avc1.64001f",URI="iframes.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480',
    '480p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080',
    '1080p/index.m3u8',
    '',
  ].join('\n');
  const parsed = api.parseHlsStoryboard(master, 'https://cdn.example.invalid/v/master.m3u8');
  assert.deepEqual(parsed.thumbnailVttUrls, ['https://cdn.example.invalid/v/storyboard/thumbs.vtt']);
  assert.equal(parsed.imageVariants[0].uri, 'https://cdn.example.invalid/v/images/index.m3u8');
  assert.equal(parsed.imageVariants[0].resolution, '320x180');
  assert.equal(parsed.iframeVariants[0].uri, 'https://cdn.example.invalid/v/iframes.m3u8');
  assert.equal(parsed.iframeVariants[0].bandwidth, 86000);
  assert.deepEqual(parsed.variants.map((v) => v.resolution), ['854x480', '1920x1080']);
});

test('parseHlsStoryboard: master comum sem storyboard devolve listas vazias', () => {
  const parsed = api.parseHlsStoryboard(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n',
    'https://cdn.example.invalid/master.m3u8',
  );
  assert.deepEqual(parsed.iframeVariants, []);
  assert.deepEqual(parsed.imageVariants, []);
  assert.deepEqual(parsed.thumbnailVttUrls, []);
  assert.equal(parsed.variants.length, 1);
});

test('parseHlsMediaPlaylist + selectHlsSegmentAtTime: tempos, map, chave, byterange', () => {
  const playlist = api.parseHlsMediaPlaylist([
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXTINF:6.006,',
    'seg0.m4s',
    '#EXTINF:6.006,',
    'seg1.m4s',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXT-X-BYTERANGE:1000@2000',
    '#EXTINF:4.0,',
    'seg2.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n'), 'https://cdn.example.invalid/v/1080p/index.m3u8');
  assert.equal(playlist.isVod, true);
  assert.equal(playlist.segments.length, 3);
  assert.ok(Math.abs(playlist.totalDuration - 16.012) < 0.001);
  assert.equal(playlist.segments[0].encrypted, true);
  assert.equal(playlist.segments[0].mapUri, 'https://cdn.example.invalid/v/1080p/init.mp4');
  assert.equal(playlist.segments[2].encrypted, false);
  assert.deepEqual(playlist.segments[2].byteRange, { length: 1000, offset: 2000 });

  const at7 = api.selectHlsSegmentAtTime(playlist, 7);
  assert.equal(at7.segment.uri, 'https://cdn.example.invalid/v/1080p/seg1.m4s');
  assert.ok(Math.abs(at7.offsetSeconds - 0.994) < 0.001);
  assert.equal(api.selectHlsSegmentAtTime(playlist, 999), null);
  assert.equal(api.selectHlsSegmentAtTime(playlist, -1), null);
  // Hover em 100% (tempo == duração) ainda resolve o último segmento.
  assert.equal(api.selectHlsSegmentAtTime(playlist, playlist.totalDuration).segment.uri.endsWith('seg2.m4s'), true);
});

test('parseThumbnailVtt: sprite #xywh, imagem única e cue inválida descartada', () => {
  const cues = api.parseThumbnailVtt([
    'WEBVTT',
    '',
    '00:00:00.000 --> 00:00:10.000',
    'sprite.jpg#xywh=0,0,160,90',
    '',
    '00:00:10.000 --> 00:00:20.000',
    'sprite.jpg#xywh=160,0,160,90',
    '',
    '00:00:20.000 --> 00:00:30.000',
    'frame-3.jpg',
    '',
    '00:00:30.000 --> 00:00:40.000',
    'sprite.jpg#xywh=percent:10,10,20,20',
    '',
  ].join('\n'), 'https://cdn.example.invalid/v/storyboard/thumbs.vtt');
  assert.equal(cues.length, 3);
  assert.deepEqual(
    { start: cues[1].start, end: cues[1].end, x: cues[1].x, w: cues[1].w },
    { start: 10, end: 20, x: 160, w: 160 },
  );
  assert.equal(cues[0].url, 'https://cdn.example.invalid/v/storyboard/sprite.jpg');
  assert.equal(cues[2].url, 'https://cdn.example.invalid/v/storyboard/frame-3.jpg');
  assert.equal(cues[2].x, undefined);
});

// ── Bucket, chave e argv ────────────────────────────────────────────────────

test('scrubBucket/scrubCacheKey: bucket de 10s e chave opaca sem URL', () => {
  assert.deepEqual(api.scrubBucket(125), { index: 12, start: 120, end: 130, center: 125 });
  assert.deepEqual(api.scrubBucket(0), { index: 0, start: 0, end: 10, center: 5 });
  const key = api.scrubCacheKey(['srv_byse', 'tv:1:1:1', 'dub', 'file-abc', 12, 320]);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, api.scrubCacheKey(['srv_byse', 'tv:1:1:1', 'dub', 'file-abc', 12, 320]));
  assert.notEqual(key, api.scrubCacheKey(['srv_byse', 'tv:1:1:1', 'dub', 'outro-file', 12, 320]));
});

test('buildFfmpegThumbnailArgs: seek rápido, headers sanitizados, sem shell', () => {
  const args = api.buildFfmpegThumbnailArgs({
    sourceUrl: 'https://cdn.example.invalid/master.m3u8?token=segredo',
    headers: {
      Referer: 'https://player.example.invalid/\r\nX-Injetado: 1',
      'User-Agent': 'Teste/1.0',
      Authorization: 'Bearer nao-deve-ir',
    },
    seekSeconds: 125,
    width: 320,
  });
  assert.ok(args.indexOf('-ss') < args.indexOf('-i'), '-ss antes do -i (busca só o segmento/chunk)');
  assert.equal(args[args.indexOf('-ss') + 1], '125.000');
  const headerBlock = args[args.indexOf('-headers') + 1];
  assert.match(headerBlock, /Referer: https:\/\/player\.example\.invalid\/ X-Injetado: 1\r\n/);
  assert.doesNotMatch(headerBlock, /Authorization|nao-deve-ir/);
  assert.ok(args.includes('-protocol_whitelist'));
  assert.equal(args[args.length - 1], 'pipe:1');
});

// ── Serviço de extração ─────────────────────────────────────────────────────

test('serviço: extrai, cacheia em disco e a 2ª chamada é hit sem runner', async () => {
  const cacheDir = tmpCacheDir();
  let runs = 0;
  const service = api.createScrubThumbnailService({
    cacheDir,
    runner: async () => { runs++; return FAKE_JPEG; },
  });
  const first = await service.getThumbnail(baseRequest());
  assert.equal(first.status, 'ok');
  assert.equal(first.cache, 'miss');
  const second = await service.getThumbnail(baseRequest());
  assert.equal(second.status, 'ok');
  assert.equal(second.cache, 'hit');
  assert.equal(runs, 1);
  // Nome do arquivo é a chave sha256: nenhuma URL/token em disco.
  const shards = fs.readdirSync(cacheDir);
  const files = shards.flatMap((s) => fs.readdirSync(path.join(cacheDir, s)));
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{64}\.jpg$/);
  assert.doesNotMatch(files[0], /segredo|cdn/);
});

test('serviço: recusa URL fora da allowlist do provedor e esquema não-http', async () => {
  let runs = 0;
  const service = api.createScrubThumbnailService({
    cacheDir: tmpCacheDir(),
    runner: async () => { runs++; return FAKE_JPEG; },
  });
  const fora = await service.getThumbnail(baseRequest({ sourceUrl: 'https://evil.example.invalid/x.m3u8' }));
  assert.equal(fora.status, 'rejected');
  const arquivo = await service.getThumbnail(baseRequest({
    sourceUrl: 'file:///etc/passwd',
    validateSourceUrl: () => true,
  }));
  assert.equal(arquivo.status, 'rejected');
  assert.equal(runs, 0);
  assert.equal(api.SCRUB_THUMBNAIL_HTTP_STATUS.rejected, 403);
});

test('serviço: sem ffmpeg degrada pra unavailable (501), sem chamar runner', async () => {
  let runs = 0;
  const service = api.createScrubThumbnailService({
    cacheDir: tmpCacheDir(),
    runner: async () => { runs++; return FAKE_JPEG; },
    probe: async () => false,
  });
  const result = await service.getThumbnail(baseRequest());
  assert.equal(result.status, 'unavailable');
  assert.equal(api.SCRUB_THUMBNAIL_HTTP_STATUS.unavailable, 501);
  assert.equal(runs, 0);
  assert.equal(await service.isAvailable(), false);
});

test('serviço: dedup de inflight e concorrência máxima 2 com fila limitada', async () => {
  let releaseAll;
  const gate = new Promise((resolve) => { releaseAll = resolve; });
  let running = 0;
  let maxRunning = 0;
  let runs = 0;
  const service = api.createScrubThumbnailService({
    cacheDir: tmpCacheDir(),
    maxConcurrent: 2,
    maxQueue: 1,
    runner: async () => {
      runs++;
      running++;
      maxRunning = Math.max(maxRunning, running);
      await gate;
      running--;
      return FAKE_JPEG;
    },
  });
  const mk = (bucket) => baseRequest({ cacheKeyParts: ['srv_saimo_hls', 'tv:9:1:1', 'dub', 'src', bucket, 320] });
  // 2 rodando + 1 na fila + 1 recusado (busy) + duplicado do bucket 0 (dedup).
  const pending = [
    service.getThumbnail(mk(0)),
    service.getThumbnail(mk(1)),
    service.getThumbnail(mk(2)),
    service.getThumbnail(mk(3)),
    service.getThumbnail(mk(0)),
  ];
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseAll();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok', 'busy', 'ok']);
  assert.equal(maxRunning, 2);
  assert.equal(runs, 3, 'dedup: bucket repetido não extrai de novo');
  assert.equal(api.SCRUB_THUMBNAIL_HTTP_STATUS.busy, 429);
});

test('serviço: falha vira negativo curto e saída não-JPEG é recusada', async () => {
  let runs = 0;
  const service = api.createScrubThumbnailService({
    cacheDir: tmpCacheDir(),
    negativeTtlMs: 60000,
    runner: async () => { runs++; return Buffer.from('<html>erro</html>'); },
  });
  const first = await service.getThumbnail(baseRequest());
  assert.equal(first.status, 'failed');
  assert.equal(first.code, 'invalid_frame');
  const second = await service.getThumbnail(baseRequest());
  assert.equal(second.status, 'failed');
  assert.equal(second.code, 'negative_cache');
  assert.equal(runs, 1, 'hover repetido não martela o provedor');
});

test('serviço: timeout do runner vira failed/timeout sem vazar URL', async () => {
  const service = api.createScrubThumbnailService({
    cacheDir: tmpCacheDir(),
    runner: async () => {
      throw Object.assign(new Error('ffmpeg timeout em https://cdn.example.invalid/?token=segredo'), { code: 'timeout' });
    },
  });
  const result = await service.getThumbnail(baseRequest());
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'timeout');
  assert.doesNotMatch(JSON.stringify(result), /segredo/);
});

test('integração local: ffmpeg real extrai frame de clipe sintético (skip sem ffmpeg)', async (t) => {
  const dir = tmpCacheDir();
  const clip = path.join(dir, 'clip.mp4');
  try {
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
      '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', clip,
    ], { timeout: 30000 });
  } catch {
    t.skip('ffmpeg ausente neste ambiente (esperado na VPS hoje)');
    return;
  }
  const service = api.createScrubThumbnailService({ cacheDir: path.join(dir, 'cache') });
  assert.equal(await service.isAvailable(), true);
  // O serviço só aceita http(s) por desenho (anti-SSRF/file; a whitelist de
  // protocolos do ffmpeg também barra file:). Fixture servida em loopback
  // com Range, igual a um MP4 progressivo de provedor.
  const http = require('node:http');
  const clipBytes = fs.readFileSync(clip);
  const server = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), clipBytes.length - 1) : clipBytes.length - 1;
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${clipBytes.length}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      res.end(clipBytes.subarray(start, end + 1));
    } else {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': clipBytes.length });
      res.end(clipBytes);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const result = await service.getThumbnail({
      cacheKeyParts: ['fixture-local', 'clip', 0, 160],
      sourceUrl: `http://127.0.0.1:${port}/clip.mp4`,
      validateSourceUrl: (url) => url.startsWith(`http://127.0.0.1:${port}/`),
      seekSeconds: 1,
      width: 160,
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.jpeg[0], 0xff);
    assert.equal(result.jpeg[1], 0xd8);
    assert.equal(result.jpeg[result.jpeg.length - 2], 0xff);
    assert.equal(result.jpeg[result.jpeg.length - 1], 0xd9);
  } finally {
    server.close();
  }
});
