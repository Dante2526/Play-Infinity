// Harry Potter E2 preso em "Conexão interrompida — aguardando para
// retomar" pós-v1.5.150 (print do dono 2026-12-26 23:28): 1 reset
// entre os segmentos paralelos matava a transferência inteira,
// abortava os irmãos e rotacionava de fonte perdendo o parcial;
// ping-pong MixDrop↔StreamTape nunca completava. Correção: segmento
// retoma do byte onde parou, sonda ganha 1 retry e o plano fica na
// cópia quando há parcial reusável.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadProduction } = require('./_prod-extract.cjs');

const MiB = 1024 * 1024;
const dl = loadProduction(
  'src/services/downloadService.ts',
  [
    'MAX_CONCURRENT_DOWNLOADS', 'DOWNLOAD_PARALLEL_CONNECTIONS', 'DOWNLOAD_GLOBAL_CONNECTIONS',
    'DOWNLOAD_SEGMENT_BYTES', 'DOWNLOAD_PARALLEL_MIN_BYTES',
    'DOWNLOAD_STALL_TIMEOUT_MS', 'DOWNLOAD_HEADERS_TIMEOUT_MS',
    'DOWNLOAD_SEGMENT_MAX_STALLED_ATTEMPTS', 'DOWNLOAD_SEGMENT_MAX_ATTEMPTS', 'DOWNLOAD_STALL_MAX_RETRIES',
    'DOWNLOAD_HTTP_MAX_RETRIES',
    'downloadRetryDelayMs', 'isRetryableDownloadError', 'downloadRetryLabel',
    'planDownloadRetry', 'createDownloadLimiter', 'readChunkWithStallTimeout',
    'planDownloadSegments', 'decideDownloadConnections',
    'parseDownloadContentRange',
    'partialDownloadCaches', 'PARTIAL_DOWNLOAD_TTL_MS',
    'getPartialDownloadCache', 'clearPartialDownloadCache',
    'rememberPartialDownloadCache', 'downloadConnectionLimiter',
    'downloadPartialCacheKey', 'downloadPartialCacheKeysMatch',
    'headFromChunks', 'downloadHttpError', 'linkedAbortController',
    'fetchDownloadRangeViaXhr', 'fetchDownloadRange', 'readDownloadBody', 'prepareDownloadCopy', 'fetchDownloadBody',
  ],
  { safeLocalStorage: { getItem: () => null, setItem: () => {} } },
);

const A = 'https://x/api/download?url=aaa111&filename=f.mp4';
const B = 'https://x/api/download?url=bbb222&filename=f.mp4';
const netErr = { name: 'DownloadNetworkError' };

test('plano: reset com parcial reusável fica na cópia; sem parcial rotaciona', () => {
  const stay = dl.planDownloadRetry({
    err: netErr, attempt: 0, currentUrl: A, candidateUrls: [A, B],
    bytesReceived: 300 * MiB, reusableBytes: 300 * MiB, partialHttpRetries: 0,
  });
  assert.equal(stay.url, A);
  assert.equal(stay.rotated, false);
  assert.equal(stay.partialHttpRetry, true);
  assert.match(stay.label, /retomando de onde parou/);
  // Sem progresso por 2 retries segurando o parcial: aí rotaciona.
  const rotate = dl.planDownloadRetry({
    err: netErr, attempt: 2, currentUrl: A, candidateUrls: [A, B],
    bytesReceived: 300 * MiB, reusableBytes: 300 * MiB, partialHttpRetries: 2,
  });
  assert.equal(rotate.rotated, true);
  // Bytes da UI sem parcial reusável não seguram a rotação.
  const noPartial = dl.planDownloadRetry({
    err: netErr, attempt: 0, currentUrl: A, candidateUrls: [A, B],
    bytesReceived: 300 * MiB, reusableBytes: 0, partialHttpRetries: 0,
  });
  assert.equal(noPartial.rotated, true);
  // Byte 0 continua rotacionando rápido (fonte pode nascer morta).
  const zero = dl.planDownloadRetry({
    err: netErr, attempt: 0, currentUrl: A, candidateUrls: [A, B],
    bytesReceived: 0, reusableBytes: 0,
  });
  assert.equal(zero.url, B);
});

test('transferência: reset na sonda e no meio do segmento conclui exato', async () => {
  const total = 40 * MiB;
  const data = Buffer.alloc(total);
  data.writeUInt32BE(24, 0);
  data.write('ftypisom', 4, 'ascii');
  for (let i = 12; i < total; i++) data[i] = i % 251;

  const ranges = [];
  let probeCalls = 0;
  let segmentResetDone = false;
  const fetchFn = async (url, opts = {}) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(opts.headers?.Range || '');
    assert.ok(range, 'toda requisição pede Range');
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), total - 1);
    ranges.push([start, end]);
    if (start === 0 && end === 0) {
      probeCalls++;
      if (probeCalls === 1) throw new TypeError('fetch failed'); // reset na sonda
    }
    const headers = {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    };
    // Segmento que começa em 8MiB morre após 1MiB na 1ª vez.
    if (start === 8 * MiB && !segmentResetDone) {
      segmentResetDone = true;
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
    id: 'tv:224377:1:2',
    url: `${A}&ticket=simulado`,
    cacheKeyUrl: A,
    audio: 'dub',
    signal: new AbortController().signal,
    fetchFn,
  });
  assert.ok(result, 'download concluiu sem rotacionar de fonte');
  assert.equal(probeCalls, 2, 'sonda resetada ganhou 1 retry');
  // Retomada do segmento no byte exato onde o reset cortou.
  assert.ok(ranges.some(([s, e]) => s === 9 * MiB && e === 16 * MiB - 1),
    `segmento retomou em 9MiB (ranges: ${JSON.stringify(ranges)})`);
  let offset = 0;
  for (const chunk of result.chunks) {
    assert.deepEqual(Buffer.from(chunk), data.subarray(offset, offset + chunk.length));
    offset += chunk.length;
  }
  assert.equal(offset, total);
  dl.clearPartialDownloadCache('tv:224377:1:2');
});
