// Frisco King S23 2026-12-29: sonda morria em 0% após v179-v183
// (timeouts). Solução estrutural do Carbon: prepare com polling —
// servidor aquece pool/token/peek em background, cliente só abre
// bytes quando ready, fallback pro caminho direto. + telemetria
// server-side mínima (sem PII/token/URL).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('prepare: rotas POST/GET com auth do ticket e warm loopback', () => {
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /router\.post\("\/api\/download-prepare"/);
  assert.match(mix, /router\.get\("\/api\/download-prepare\/:id"/);
  assert.match(mix, /authorizeDownloadRequest\(/);
  assert.match(mix, /127\.0\.0\.1:\$\{port\}\/api\/download/);
  assert.match(mix, /Range: "bytes=0-0", "x-download-prepare": "1"/);
  assert.match(mix, /DOWNLOAD_PREPARE_EXPIRED/);
});

test('prepare: estado compartilhado, dedupe e expiração', () => {
  const svc = read('server/services/downloadPrepare.ts');
  assert.match(svc, /createSharedFileCache/);
  assert.match(svc, /download-prepare-cache\.json/);
  assert.match(svc, /DOWNLOAD_PREPARE_TTL_MS = 3 \* 60 \* 1000/);
  assert.match(svc, /dedupeKey/);
  assert.match(svc, /randomBytes\(24\)/);
  // Sem ticket/URL/uid no estado nem na telemetria.
  assert.doesNotMatch(svc, /entry\.ticket|state:.*ticket/);
});

test('telemetria: provedor/etapa/status/tempo, sem PII', () => {
  const server = read('server.ts');
  assert.match(server, /\[download-telemetry\]|logDownloadTelemetry/);
  assert.match(server, /"prepare-warm"/);
  assert.match(server, /range === "bytes=0-0" \? "probe"/);
  const svc = read('server/services/downloadPrepare.ts');
  assert.match(svc, /prepare-start/);
  assert.match(svc, /prepare-ready/);
  assert.match(svc, /prepare-failed/);
});

test('cliente: polling antes da sonda com fallback honesto', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /export async function prepareDownloadCopy/);
  assert.match(svc, /\/api\/download-prepare/);
  assert.match(svc, /Date\.now\(\) \+ 60_000/);
  assert.match(svc, /await prepareDownloadCopy\(\{ fetchFn, url: input\.url, signal: input\.signal \}\);/);
  // Preparo roda antes da sonda bytes=0-0.
  assert.ok(svc.indexOf('await prepareDownloadCopy') < svc.indexOf('range: "bytes=0-0"'));
});
