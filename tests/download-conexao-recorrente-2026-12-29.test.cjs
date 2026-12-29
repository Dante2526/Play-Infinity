// Aparelho real (relato do dono 2026-12-29): download preso em
// "conexão interrompida" mesmo com simulação verde. A simulação
// resetava 1x; a CDN/VPS real reseta recorrente ao longo de dezenas
// de segmentos. Teto de 4 tentativas por segmento e 20 retomadas
// externas contavam também as falhas COM progresso — episódio longo
// avançando morria no meio. Progresso zera os contadores; só falha
// repetida sem byte novo condena.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const MiB = 1024 * 1024;
const dl = loadProduction(
  'src/services/downloadService.ts',
  [
    'MAX_CONCURRENT_DOWNLOADS', 'DOWNLOAD_PARALLEL_CONNECTIONS',
    'DOWNLOAD_GLOBAL_CONNECTIONS', 'DOWNLOAD_SEGMENT_BYTES',
    'DOWNLOAD_PARALLEL_MIN_BYTES', 'DOWNLOAD_STALL_TIMEOUT_MS',
    'DOWNLOAD_HEADERS_TIMEOUT_MS', 'DOWNLOAD_SEGMENT_MAX_STALLED_ATTEMPTS',
    'DOWNLOAD_SEGMENT_MAX_ATTEMPTS', 'DOWNLOAD_STALL_MAX_RETRIES',
    'DOWNLOAD_HTTP_MAX_RETRIES', 'downloadRetryDelayMs',
    'isRetryableDownloadError', 'downloadRetryLabel', 'planDownloadRetry',
    'createDownloadLimiter', 'readChunkWithStallTimeout',
    'planDownloadSegments', 'decideDownloadConnections',
    'parseDownloadContentRange', 'partialDownloadCaches',
    'PARTIAL_DOWNLOAD_TTL_MS', 'getPartialDownloadCache',
    'clearPartialDownloadCache', 'rememberPartialDownloadCache',
    'downloadConnectionLimiter', 'downloadPartialCacheKey',
    'downloadPartialCacheKeysMatch', 'headFromChunks', 'downloadHttpError',
    'linkedAbortController', 'fetchDownloadRangeViaXhr', 'fetchDownloadRange', 'readDownloadBody',
    'prepareDownloadCopy', 'fetchDownloadBody',
  ],
  { safeLocalStorage: { getItem: () => null, setItem: () => {} } },
);

test('segmento que reseta 6x avançando 1MiB por vez conclui exato', async () => {
  const total = 16 * MiB;
  const data = Buffer.alloc(total);
  data.writeUInt32BE(24, 0);
  data.write('ftypisom', 4, 'ascii');
  for (let i = 12; i < total; i++) data[i] = i % 251;

  let resets = 0;
  const fetchFn = async (url, opts = {}) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(opts.headers?.Range || '');
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), total - 1);
    const headers = {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    };
    // 1º segmento (0..8MiB): entrega 1MiB e reseta, 6 vezes seguidas
    // — acima do teto antigo de 4 tentativas do segmento.
    if (end === 8 * MiB - 1 && start < 6 * MiB) {
      resets++;
      const partial = data.subarray(start, start + MiB);
      let pulled = false;
      const stream = new ReadableStream({
        pull(controller) {
          if (!pulled) {
            pulled = true;
            controller.enqueue(new Uint8Array(partial));
            return;
          }
          controller.error(new TypeError('network reset'));
        },
      });
      return new Response(stream, { status: 206, headers });
    }
    return new Response(data.subarray(start, end + 1), { status: 206, headers });
  };

  const result = await dl.fetchDownloadBody({
    id: 'tv:1:1:1',
    url: 'https://x/api/download?url=aaa111&ticket=simulado',
    cacheKeyUrl: 'https://x/api/download?url=aaa111',
    audio: 'dub',
    signal: new AbortController().signal,
    fetchFn,
  });
  assert.ok(result, 'concluiu sem matar a transferência');
  assert.equal(resets, 6);
  let offset = 0;
  for (const chunk of result.chunks) {
    assert.deepEqual(Buffer.from(chunk), data.subarray(offset, offset + chunk.length));
    offset += chunk.length;
  }
  assert.equal(offset, total);
  dl.clearPartialDownloadCache('tv:1:1:1');
});

test('dois downloads vivos mantêm os dois parciais', () => {
  const mk = (key) => ({
    cacheKey: key, totalBytes: 100, segmentBytes: dl.DOWNLOAD_SEGMENT_BYTES,
    segments: new Map(), updatedAt: Date.now(),
  });
  dl.rememberPartialDownloadCache('tv:1:1:1', mk('download-source:a'));
  dl.rememberPartialDownloadCache('tv:2:1:1', mk('download-source:b'));
  assert.ok(dl.getPartialDownloadCache('tv:1:1:1'), 'parcial do 1º sobrevive ao 2º');
  assert.ok(dl.getPartialDownloadCache('tv:2:1:1'));
  dl.clearPartialDownloadCache('tv:1:1:1');
  dl.clearPartialDownloadCache('tv:2:1:1');
});

test('timeouts alinhados: headers 60s, stall/idle de download 45s', () => {
  assert.equal(dl.DOWNLOAD_HEADERS_TIMEOUT_MS, 60_000);
  assert.equal(dl.DOWNLOAD_STALL_TIMEOUT_MS, 45_000);
  const root = path.join(__dirname, '..');
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');
  const streamtape = fs.readFileSync(path.join(root, 'server/routes/streamtapeRoutes.ts'), 'utf8');
  const saimo = fs.readFileSync(path.join(root, 'server/routes/saimoRoutes.ts'), 'utf8');
  assert.match(mixdrop, /idleMs: 45000/);
  assert.match(streamtape, /timeoutMs: 45000/);
  assert.match(saimo, /downloadFilename \? 45000 : 15000/);
});

test('retomada externa: progresso zera o teto, teto duro total existe', () => {
  const svc = fs.readFileSync(
    path.join(__dirname, '..', 'src/services/downloadService.ts'), 'utf8');
  assert.match(svc, /bytesNow > \(meta\.stallRetryBytes \|\| 0\)/);
  assert.match(svc, /totalRetryAttempts \|\| 0\) >= 60/);
  assert.match(svc, /stallRetryBytes: bytesNow/);
});
