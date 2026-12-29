// Velocidade do download nativo: Range paralelo provado por sonda,
// segmento que retoma do byte onde parou, parcial reaproveitado no
// retry e fonte ordenada por velocidade medida (sem furar o áudio).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const MiB = 1024 * 1024;

const dl = loadProduction(
  'src/services/downloadService.ts',
  [
    'MAX_CONCURRENT_DOWNLOADS', 'DOWNLOAD_PARALLEL_CONNECTIONS',
    'DOWNLOAD_GLOBAL_CONNECTIONS', 'DOWNLOAD_SEGMENT_BYTES',
    'DOWNLOAD_PARALLEL_MIN_BYTES', 'DOWNLOAD_STALL_TIMEOUT_MS', 'DOWNLOAD_HEADERS_TIMEOUT_MS',
    'DOWNLOAD_SEGMENT_MAX_STALLED_ATTEMPTS', 'DOWNLOAD_SEGMENT_MAX_ATTEMPTS',
    'isRetryableDownloadError', 'createDownloadLimiter',
    'readChunkWithStallTimeout', 'planDownloadSegments',
    'decideDownloadConnections', 'parseDownloadContentRange',
    'smoothDownloadSpeed', 'formatDownloadSpeedEta',
    'downloadProviderFromUrl', 'updateDownloadProviderSpeed',
    'partialDownloadCaches', 'PARTIAL_DOWNLOAD_TTL_MS',
    'getPartialDownloadCache', 'clearPartialDownloadCache',
    'rememberPartialDownloadCache', 'downloadConnectionLimiter',
    'downloadPartialCacheKey', 'downloadPartialCacheKeysMatch',
    'headFromChunks', 'downloadHttpError', 'linkedAbortController', 'fetchDownloadRangeViaXhr', 'fetchDownloadRange',
    'readDownloadBody', 'prepareDownloadCopy', 'fetchDownloadBody',
    'downloadAudioRank', 'downloadAudioKind', 'buildDownloadCandidates', 'buildDownloadCandidateUrls',
  ],
  { safeLocalStorage: { getItem: () => null, setItem: () => {} } },
);

function makeFile(total) {
  const data = new Uint8Array(total);
  for (let i = 0; i < total; i++) data[i] = i % 251;
  return data;
}

function streamOf(bytes, tracker, delayMs = 15) {
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      if (offset >= bytes.length) {
        tracker.active--;
        controller.close();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const end = Math.min(bytes.length, offset + MiB);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
    cancel() { tracker.active--; },
  });
}

function rangeServer(data, tracker, hooks = {}) {
  return async (url, init = {}) => {
    const range = init.headers?.Range || '';
    tracker.requests.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      tracker.active++;
      tracker.maxActive = Math.max(tracker.maxActive, tracker.active);
      return new Response(streamOf(data, tracker), {
        status: 200,
        headers: { 'Content-Length': String(data.length), 'Content-Type': 'video/mp4' },
      });
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), data.length - 1);
    const verdict = hooks.onRange?.(start, end, tracker);
    if (verdict?.status) {
      return new Response('erro', { status: verdict.status });
    }
    const sliceEnd = verdict?.truncateTo !== undefined ? start + verdict.truncateTo : end + 1;
    tracker.active++;
    tracker.maxActive = Math.max(tracker.maxActive, tracker.active);
    return new Response(streamOf(data.subarray(start, sliceEnd), tracker), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(end - start + 1),
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
      },
    });
  };
}

function assertExact(chunks, data) {
  let offset = 0;
  for (const chunk of chunks) {
    assert.deepEqual(chunk, data.subarray(offset, offset + chunk.length));
    offset += chunk.length;
  }
  assert.equal(offset, data.length);
}

test('plano/conexões: paralelo só em arquivo grande e sem saveData', () => {
  assert.deepEqual(dl.planDownloadSegments(20, 8), [
    { index: 0, start: 0, end: 7 },
    { index: 1, start: 8, end: 15 },
    { index: 2, start: 16, end: 19 },
  ]);
  assert.equal(dl.decideDownloadConnections(8 * MiB), 1);
  assert.equal(dl.decideDownloadConnections(24 * MiB), 2);
  assert.equal(dl.decideDownloadConnections(700 * MiB), 4);
  assert.equal(dl.decideDownloadConnections(700 * MiB, { effectiveType: '3g' }), 2);
  assert.equal(dl.decideDownloadConnections(700 * MiB, { saveData: true }), 1);
  assert.deepEqual(dl.parseDownloadContentRange('bytes 8-15/100'), { start: 8, end: 15, total: 100 });
  assert.equal(dl.parseDownloadContentRange('bytes 8-100/100'), null);
});

test('simulação: 4 conexões Range montam o arquivo exato em ordem', async () => {
  const data = makeFile(40 * MiB);
  const tracker = { active: 0, maxActive: 0, requests: [] };
  const progress = [];
  const result = await dl.fetchDownloadBody({
    id: 'movie:parallel',
    url: 'https://x/api/download?url=aaa111&filename=f.mp4',
    signal: new AbortController().signal,
    fetchFn: rangeServer(data, tracker),
    onProgress: (received, total) => progress.push([received, total]),
  });
  assert.equal(result.connections, 4);
  assert.equal(result.rangeSupported, true);
  assert.ok(tracker.maxActive >= 3, `concorrência real medida: ${tracker.maxActive}`);
  assert.equal(tracker.requests[0], 'bytes=0-0', 'sonda de 1 byte prova Range/total');
  assertExact(result.chunks, data);
  assert.equal(progress.at(-1)[0], data.length);
  dl.clearPartialDownloadCache('movie:parallel');
});

test('segmento truncado retoma do byte onde parou, sem rebaixar o segmento', async () => {
  const data = makeFile(40 * MiB);
  const tracker = { active: 0, maxActive: 0, requests: [] };
  let truncated = false;
  const fetchFn = rangeServer(data, tracker, {
    onRange(start) {
      if (start === 16 * MiB && !truncated) {
        truncated = true;
        return { truncateTo: 3 * MiB };
      }
      return null;
    },
  });
  const result = await dl.fetchDownloadBody({
    id: 'movie:resume-segment',
    url: 'https://x/api/download?url=bbb222&filename=f.mp4',
    signal: new AbortController().signal,
    fetchFn,
  });
  assert.ok(tracker.requests.includes(`bytes=${19 * MiB}-${24 * MiB - 1}`),
    'retry pede só o restante do segmento');
  assertExact(result.chunks, data);
  dl.clearPartialDownloadCache('movie:resume-segment');
});

test('falha preserva segmentos prontos: retry da mesma cópia só busca o que falta', async () => {
  const data = makeFile(40 * MiB);
  const url = 'https://x/api/download?url=ccc333&filename=f.mp4';
  const failing = { active: 0, maxActive: 0, requests: [] };
  await assert.rejects(
    dl.fetchDownloadBody({
      id: 'movie:partial',
      url,
      signal: new AbortController().signal,
      fetchFn: rangeServer(data, failing, {
        onRange: (start) => (start === 24 * MiB ? { status: 502 } : null),
      }),
    }),
    (err) => err.name === 'DownloadHttpError' && err.status === 502,
  );
  const cache = dl.getPartialDownloadCache('movie:partial');
  assert.ok(cache, 'parcial fica p/ retomada');
  const readyBytes = [...cache.segments.values()].reduce((sum, s) => sum + s.bytes, 0);
  assert.ok(readyBytes >= 16 * MiB, `segmentos prontos preservados: ${readyBytes}`);

  const second = { active: 0, maxActive: 0, requests: [] };
  const result = await dl.fetchDownloadBody({
    id: 'movie:partial',
    url,
    signal: new AbortController().signal,
    fetchFn: rangeServer(data, second),
  });
  assert.ok(result.reusedBytes >= 16 * MiB);
  assert.ok(result.newBytes < data.length, 'não rebaixou o arquivo inteiro');
  assertExact(result.chunks, data);
  dl.clearPartialDownloadCache('movie:partial');
});

test('sem Range: consome o 200 da sonda, sem pedir o arquivo duas vezes', async () => {
  const data = makeFile(2 * MiB);
  const tracker = { active: 0, maxActive: 0, requests: [] };
  const fetchFn = async (url, init) => {
    tracker.requests.push(init.headers?.Range || '');
    tracker.active++;
    return new Response(streamOf(data, tracker, 1), {
      status: 200,
      headers: { 'Content-Length': String(data.length), 'Content-Type': 'video/mp4' },
    });
  };
  const result = await dl.fetchDownloadBody({
    id: 'movie:no-range',
    url: 'https://x/api/download?url=ddd444&filename=f.mp4',
    signal: new AbortController().signal,
    fetchFn,
  });
  assert.equal(result.rangeSupported, false);
  assert.equal(result.connections, 1);
  assert.deepEqual(tracker.requests, ['bytes=0-0']);
  assertExact(result.chunks, data);
});

test('velocidade/ETA suavizados e fonte medida sem furar áudio nem Saimo', () => {
  assert.equal(dl.smoothDownloadSpeed(0, 100), 100);
  assert.ok(dl.smoothDownloadSpeed(100, 200) > 100);
  assert.match(dl.formatDownloadSpeedEta(50 * MiB, 100 * MiB, 10 * MiB), /10\.0 MB\/s • ~5s/);
  assert.equal(dl.updateDownloadProviderSpeed(undefined, 4 * MiB, 5000), undefined,
    'amostra pequena não vira reputação');
  assert.ok(dl.updateDownloadProviderSpeed(undefined, 40 * MiB, 4000) > 9 * MiB);

  const urls = dl.buildDownloadCandidateUrls({
    download_sources: [
      { provider: 'mixdrop', fileId: 'aaa111', audio: 'Dublado' },
      { provider: 'streamtape', fileId: 'bbb222', audio: 'Dublado' },
      { provider: 'saimo', fileId: 'saimo:123:movie:dub', audio: 'Dublado' },
      { provider: 'streamtape', fileId: 'ccc333', audio: 'Legendado' },
    ],
  }, 'f.mp4', 'https://x', { mixdrop: 1 * MiB, streamtape: 12 * MiB, saimo: 50 * MiB });
  assert.match(urls[0], /streamtape%3Abbb222/, 'medida mais rápida primeiro no mesmo áudio');
  assert.match(urls[1], /url=aaa111/);
  assert.match(urls[2], /saimo/, 'Saimo segue por último (banda da VPS)');
  assert.match(urls[3], /streamtape%3Accc333/, 'legendado nunca fura dublado por velocidade');
});

test('fiação: limiter de segmentos, progresso honesto e servidor sem estrangular', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /fetchDownloadBody\(\{/);
  assert.match(svc, /recordDownloadProviderSpeed\(/);
  assert.match(svc, /clearPartialDownloadCache\(id\)/);
  const server = read('server.ts');
  assert.match(server, /req\.path === "\/download" \|\|[\s\S]{0,120}liveStreamLimiter|liveStreamLimiter\(req, res, next\)/);
  assert.doesNotMatch(server, /"\/embed-probe",\s*\n\s*"\/download"/,
    'download segmentado fora do scraperLimiter de 30/min');
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /X-Accel-Buffering", "no"/);
  const offline = read('src/services/offlineStorage.ts');
  assert.match(offline, /nextChunkBase64/, 'base64 do próximo chunk sobreposto à gravação');
});
