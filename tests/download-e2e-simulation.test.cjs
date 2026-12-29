// Simulação ponta a ponta do download (pedido do dono 2026-12-21:
// "tem que rodar simulação de download que vai de 0 a 100%").
// Servidor HTTP local fiel ao contrato real: POST /api/download-ticket
// emite URL com ticket; GET /api/download honra Range 206/CL/CR.
// Cenário do print (Dexter S02E08): a 1ª fonte nasce com a conexão
// interrompida (corpo truncado/reset = TypeError no fetch, não HTTP),
// a 2ª responde 502 e a 3ª entrega o arquivo inteiro. O cliente tem
// que rotacionar de fonte e chegar a 100% com bytes exatos — antes,
// TypeError repetia a MESMA fonte 20x e o card ficava em
// "Conexão interrompida — aguardando para retomar" para sempre.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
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
    'planDownloadRetry', 'isDownloadInFlight', 'shouldReuseActiveDownload',
    'createDownloadLimiter', 'readChunkWithStallTimeout',
    'planDownloadSegments', 'decideDownloadConnections',
    'parseDownloadContentRange',
    'partialDownloadCaches', 'PARTIAL_DOWNLOAD_TTL_MS',
    'getPartialDownloadCache', 'clearPartialDownloadCache',
    'rememberPartialDownloadCache', 'downloadConnectionLimiter',
    'downloadPartialCacheKey', 'downloadPartialCacheKeysMatch',
    'headFromChunks', 'downloadHttpError', 'linkedAbortController',
    'fetchDownloadRangeViaXhr', 'fetchDownloadRange', 'readDownloadBody', 'prepareDownloadCopy', 'fetchDownloadBody',
    'downloadTicketRequestFor',
  ],
  { safeLocalStorage: { getItem: () => null, setItem: () => {} } },
);

function makeFile(total) {
  const data = Buffer.alloc(total);
  // Assinatura MP4 (ftyp) + padrão determinístico p/ conferir bytes.
  data.writeUInt32BE(24, 0);
  data.write('ftypisom', 4, 'ascii');
  for (let i = 12; i < total; i++) data[i] = i % 251;
  return data;
}

/** Servidor local: ticket + download Range por fonte. */
async function startServer(data, behavior) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push(`${req.method} ${url.pathname} url=${url.searchParams.get('url') || ''} range=${req.headers.range || '-'}`);
    if (url.pathname === '/api/download-ticket' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          success: true,
          downloadUrl: `/api/download?url=${encodeURIComponent(parsed.url)}&filename=${encodeURIComponent(parsed.filename || 'video.mp4')}&ticket=simulado`,
          expiresAt: Date.now() + 3600_000,
        }));
      });
      return;
    }
    if (url.pathname !== '/api/download') { res.writeHead(404); res.end(); return; }
    if (!url.searchParams.get('ticket')) { res.writeHead(401); res.end('sem ticket'); return; }
    const source = url.searchParams.get('url') || '';
    const mode = behavior[source] || 'ok';
    if (mode === 'http502') { res.writeHead(502); res.end('CDN fora'); return; }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!range) {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(data.length), 'Accept-Ranges': 'bytes' });
      res.end(data);
      return;
    }
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), data.length - 1);
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${start}-${end}/${data.length}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    });
    if (mode === 'truncate') {
      // Promete o span inteiro e morre no meio: o fetch do cliente
      // rejeita com TypeError (ERR_CONTENT_LENGTH_MISMATCH/reset),
      // exatamente o "conexão interrompida" do print.
      const partial = data.subarray(start, Math.min(end + 1, start + 64 * 1024));
      res.write(partial, () => res.socket.destroy());
      return;
    }
    // Drip em pedaços p/ o progresso andar de verdade.
    let offset = start;
    const pump = () => {
      if (offset > end) { res.end(); return; }
      const next = Math.min(end + 1, offset + MiB);
      res.write(data.subarray(offset, next));
      offset = next;
      setImmediate(pump);
    };
    pump();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, requests, base: `http://127.0.0.1:${server.address().port}` };
}

async function authorize(base, candidateUrl) {
  const request = dl.downloadTicketRequestFor(candidateUrl);
  assert.ok(request, 'URL de download reconhecida p/ ticket');
  const response = await fetch(request.endpoint, {
    method: 'POST',
    headers: { Authorization: 'Bearer simulado', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: request.rawUrl, filename: request.filename }),
  });
  const data = await response.json();
  assert.equal(data.success, true);
  return `${base}${data.downloadUrl}`;
}

test('simulação 0→100: fonte nasce interrompida, rotaciona e conclui exato', async () => {
  const data = makeFile(40 * MiB);
  const { server, requests, base } = await startServer(data, {
    mixdropMorto: 'truncate',
    'streamtape:tapeMorto': 'http502',
    'saimo:999:tv:2:8:dub': 'ok',
  });
  try {
    const candidates = [
      `${base}/api/download?url=mixdropMorto&filename=Dexter.S02E08.mp4`,
      `${base}/api/download?url=${encodeURIComponent('streamtape:tapeMorto')}&filename=Dexter.S02E08.mp4`,
      `${base}/api/download?url=${encodeURIComponent('saimo:999:tv:2:8:dub')}&filename=Dexter.S02E08.mp4`,
    ];
    let progress = [];
    let currentUrl = candidates[0];
    let result = null;
    const labels = [];
    for (let attempt = 0; attempt < 6 && !result; attempt++) {
      const authorizedUrl = await authorize(base, currentUrl);
      try {
        result = await dl.fetchDownloadBody({
          id: 'tv:999:2:8',
          url: authorizedUrl,
          cacheKeyUrl: currentUrl,
          audio: 'dub',
          signal: new AbortController().signal,
          onProgress: (received, total) => progress.push([received, total]),
        });
      } catch (err) {
        const plan = dl.planDownloadRetry({
          err,
          attempt,
          currentUrl,
          candidateUrls: candidates,
          bytesReceived: 0,
        });
        assert.ok(plan, `tentativa ${attempt} tem plano de retomada (${err.name})`);
        labels.push(plan.label);
        assert.equal(plan.rotated, true, `erro ${err.name} rotaciona de fonte, não repete a morta`);
        assert.equal(plan.delayMs, 1000, 'rotação rápida, sem backoff de fila eterna');
        currentUrl = plan.url;
        progress = []; // rotação descarta parcial: barra recomeça honesta
      }
    }
    assert.ok(result, 'download concluiu');
    assert.match(labels[0], /tentando outra fonte/, 'conexão interrompida tenta outra fonte');
    // Bytes exatos, em ordem, 100%.
    let offset = 0;
    for (const chunk of result.chunks) {
      assert.deepEqual(Buffer.from(chunk), data.subarray(offset, offset + chunk.length));
      offset += chunk.length;
    }
    assert.equal(offset, data.length);
    assert.equal(result.totalBytes, data.length);
    // Progresso: nasce 0, monotônico, termina no total (100%).
    assert.equal(progress[0][0], 0, 'progresso nasce em 0');
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i][0] >= progress[i - 1][0], 'progresso nunca anda para trás');
    }
    assert.equal(progress.at(-1)[0], data.length, 'progresso chega a 100%');
    assert.ok(progress.some(([received, total]) => total === data.length && received > 0 && received < total),
      'houve progresso intermediário real');
    // Ticket foi pedido por tentativa e a sonda Range existiu.
    assert.ok(requests.filter((r) => r.startsWith('POST /api/download-ticket')).length >= 3);
    assert.ok(requests.some((r) => r.includes('range=bytes=0-0')), 'sonda de 1 byte');
    dl.clearPartialDownloadCache('tv:999:2:8');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('plano de retry: conexão/stall no 0 rotaciona; com progresso e ticket esperam', () => {
  const candidates = ['https://x/api/download?url=a', 'https://x/api/download?url=b', 'https://x/api/download?url=c'];
  const typeErr = { name: 'DownloadNetworkError' };
  let plan = dl.planDownloadRetry({ err: typeErr, attempt: 0, currentUrl: candidates[0], candidateUrls: candidates, bytesReceived: 0 });
  assert.equal(plan.url, candidates[1]);
  assert.equal(plan.rotated, true);
  plan = dl.planDownloadRetry({ err: typeErr, attempt: 1, currentUrl: candidates[1], candidateUrls: candidates, bytesReceived: 0 });
  assert.equal(plan.url, candidates[2]);
  // Fontes esgotadas: espera longa na última (rede pode voltar).
  plan = dl.planDownloadRetry({ err: typeErr, attempt: 2, currentUrl: candidates[2], candidateUrls: candidates, bytesReceived: 0 });
  assert.equal(plan.url, candidates[2]);
  assert.equal(plan.rotated, false);
  assert.ok(plan.delayMs >= 20000, 'backoff cresce, não martela');
  // Stall com bytes: mantém a cópia (parcial reusável).
  plan = dl.planDownloadRetry({ err: { name: 'DownloadStallError' }, attempt: 0, currentUrl: candidates[0], candidateUrls: candidates, bytesReceived: 5 * MiB });
  assert.equal(plan.url, candidates[0]);
  assert.equal(plan.rotated, false);
  // Stall no byte 0: fonte suspeita, rotaciona.
  plan = dl.planDownloadRetry({ err: { name: 'DownloadStallError' }, attempt: 0, currentUrl: candidates[0], candidateUrls: candidates, bytesReceived: 0 });
  assert.equal(plan.url, candidates[1]);
  // Falha de ticket é do endpoint comum: não rotaciona.
  plan = dl.planDownloadRetry({ err: { name: 'TypeError', authorizationNetwork: true }, attempt: 0, currentUrl: candidates[0], candidateUrls: candidates, bytesReceived: 0 });
  assert.equal(plan.url, candidates[0]);
  assert.equal(plan.rotated, false);
  // Fonte única: espera longa, teto de 20 retomadas.
  plan = dl.planDownloadRetry({ err: typeErr, attempt: 0, currentUrl: candidates[0], candidateUrls: [candidates[0]], bytesReceived: 0 });
  assert.equal(plan.rotated, false);
  assert.equal(dl.planDownloadRetry({ err: typeErr, attempt: 20, currentUrl: candidates[0], candidateUrls: candidates }), null);
  // TypeError de programação não é conexão: terminal, sem retry.
  assert.equal(dl.planDownloadRetry({ err: { name: 'TypeError' }, attempt: 0, currentUrl: candidates[0], candidateUrls: candidates }), null);
  // Ticket vencido: 401 re-autoriza na mesma cópia com teto próprio
  // de 2 renovações — attempt alto (stall anterior) não bloqueia.
  plan = dl.planDownloadRetry({ err: { name: 'DownloadHttpError', status: 401 }, attempt: 0, currentUrl: candidates[0], candidateUrls: candidates });
  assert.equal(plan.url, candidates[0]);
  assert.match(plan.label, /renovando/);
  assert.ok(dl.planDownloadRetry({ err: { name: 'DownloadHttpError', status: 401 }, attempt: 5, currentUrl: candidates[0], candidateUrls: candidates, ticketRenewals: 1 }));
  assert.equal(dl.planDownloadRetry({ err: { name: 'DownloadHttpError', status: 401 }, attempt: 5, currentUrl: candidates[0], candidateUrls: candidates, ticketRenewals: 2 }), null);
});

test('estado honesto: retrying é espera própria, sem fila/Reproduzir falso', () => {
  assert.equal(dl.isDownloadInFlight('retrying'), true);
  assert.equal(dl.shouldReuseActiveDownload('retrying'), true);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /status: "retrying",\s*speed: plan\.label/,
    'espera de retomada não se disfarça de fila do limitador');
  assert.match(svc, /preserveDownloadProgress: !plan\.rotated/,
    'mesma cópia preserva barra; rotação zera honesto');
  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /d\.status === "retrying" \? d\.speed/,
    'badge diz a espera real, não "Aguardando na fila"');
  assert.match(page, /title=\{item\.hasOfflineBlob \? "Assistir offline" : "Assistir \(a cópia offline ainda não está pronta\)"\}/,
    'sem blob offline o botão não promete cópia pronta');
  assert.match(page, /waiting=\{itemActiveDownload\.status === "queued" \|\| itemActiveDownload\.status === "retrying"/,
    'barra sabe que está esperando, não transferindo');
  const bar = read('src/components/BidirectionalProgressBar.tsx');
  assert.match(bar, /waiting \? "Aguardando transferência"/,
    'rodapé não afirma "Baixando no aparelho" em espera');
  const widget = read('src/components/FloatingDownloadWidget.tsx');
  assert.match(widget, /status === "queued" \|\| activeDownload\.status === "retrying"/);
});
