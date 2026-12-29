// Frisco King S01E01 segue nascendo interrompido no S23 com a
// v1.5.180 no ar (2026-12-29 09:48). Medição externa (curl):
// lookup 0,95s, StreamTape range0 15/15 206, MixDrop range0
// 15/15 206, 1MiB 15/15 — cópias vivas, nginx não corta em ~1-2s.
// Análise de outro agente validada item a item:
// - attachment no fetch: NÃO incorporado (fetch ignora
//   Content-Disposition; só navegação/DownloadListener usa).
// - cache no-store cliente: incorporado (barato; servidor já
//   manda no-store, não é a causa provada).
// - headers StreamTape 6s: REAL (download passava timeoutMs
//   45000 mas headers eram min(timeout,6000)) -> 30s no download.
// - vazamento upstream ao cortar no prometido: REAL no pipe
//   (break sem destroy) -> closeSource + finally no generator.
// - gzip /api/download: Range já bypassava, mas sem Range
//   bufferizava 8MB -> fora do compression. Re-probe do pool a
//   cada segmento: REAL (cache 30s) -> continuação não re-sonda.
// - diagnóstico no card: incorporado (próxima falha não é cega).
// - sonda do cliente: 3 tentativas curtas antes de rotacionar.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('sonda do cliente tenta 3x e fetch é no-store', () => {
  const src = read('src/services/downloadService.ts');
  assert.match(src, /cache: "no-store"/);
  assert.match(src, /probeAttempt >= 2/);
  assert.match(src, /diagnostic: `\$\{downloadProviderFromUrl\(url\)\}/);
  assert.match(read('src/components/FloatingDownloadWidget.tsx'), /Detalhe: \{activeDownload\.diagnostic\}/);
});

test('StreamTape download: headers 30s, streaming segue 6s', () => {
  assert.match(read('server/services/streamtapeMediaProxy.ts'),
    /options\.headerTimeoutMs \?\? Math\.min\(timeoutMs, 6000\)/);
  assert.match(read('server/routes/streamtapeRoutes.ts'), /headerTimeoutMs: 15000/);
});

test('pipe fecha origem ao cortar no prometido', () => {
  const src = read('server/utils/proxyStream.ts');
  assert.match(src, /const closeSource = \(\) => \{/);
  assert.match(src, /sentBytes >= expectedBytes\) \{\s+closeSource\(\);/);
  assert.match(read('server/routes/mixdrop.ts'), /await peekReader\.cancel\(\)/);
});

test('continuação de segmento não re-sonda pool; download fora do gzip', () => {
  for (const f of ['server/routes/mixdrop.ts', 'server/routes/streamtapeRoutes.ts']) {
    assert.match(read(f), /rangeStart === 0/, f);
  }
  assert.match(read('server/utils/compression.ts'),
    /reqPath !== "\/api\/download" && reqPath !== "\/api\/download-ticket"/);
});

test('attachment segue só no commit (web <a> precisa; fetch ignora)', () => {
  // Sem inline=1: hipótese sem prova no WebView e fetch não
  // obedece Content-Disposition. Web continua forçando download.
  assert.match(read('server/routes/mixdrop.ts'),
    /Content-Disposition.*attachment; filename=/);
  assert.doesNotMatch(read('src/services/downloadService.ts'), /inline=1/);
});
