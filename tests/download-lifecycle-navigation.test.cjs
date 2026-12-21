// Lifecycle do download (print Rauls S01E01, 2026-12-19):
// iniciar nos detalhes -> abrir Meus Downloads NÃO interrompe, um card
// só, retomar na página sem popup duplicado, botões inteiros no celular
// e "rede lenta" só com stall provado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const dl = loadProduction(
  'src/services/downloadService.ts',
  [
    'isRetryableDownloadError', 'downloadRetryLabel', 'isDownloadInFlight',
    'shouldReuseActiveDownload', 'shouldShowFloatingDownload',
  ],
  {},
);

test('simulação: navegar detalhes -> downloads -> sair/voltar mantém o mesmo download vivo', () => {
  // Estado único do serviço, independente da página montada.
  const active = { id: 'tv:1:1:1', status: 'downloading' };
  for (const view of ['details', 'downloads', 'home', 'downloads', 'details']) {
    assert.equal(dl.isDownloadInFlight(active.status), true, view);
    // Widget só fora da página de downloads (lá o card do item assume).
    assert.equal(dl.shouldShowFloatingDownload(view, false), view !== 'downloads', view);
  }
  // Reconciliação ao abrir a página lê os ativos vivos do serviço:
  // com o estado preservado, Rauls não vira interrompido ao navegar.
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /reconcileInterruptedDownloads[\s\S]{0,400}activeDownloads\.values/);
});

test('simulação: fechar aviso e abrir downloads não apagam estado nem retry', () => {
  const svc = read('src/services/downloadService.ts');
  // dismiss = só esconde o flutuante; remoção real é outra função.
  const dismissBody = svc.slice(svc.indexOf('export function dismissActiveDownload'), svc.indexOf('function removeActiveDownload'));
  assert.match(dismissBody, /dismissedFloatingDownloads\.add/);
  assert.doesNotMatch(dismissBody, /activeDownloads\.delete/);
  assert.match(svc, /function removeActiveDownload[\s\S]{0,200}activeDownloads\.delete/);
  // Widget: "Abrir Meus Downloads" só navega, sem dismiss.
  const widget = read('src/components/FloatingDownloadWidget.tsx');
  assert.doesNotMatch(widget, /onNavigateToDownloads\(\);\s*dismissActiveDownload/);
  assert.match(widget, /getFloatingActiveDownload/);
  // App não monta o flutuante sobre a página de downloads.
  assert.match(read('src/App.tsx'), /viewState\.type !== 'downloads'[\s\S]{0,400}FloatingDownloadWidget/);
});

test('simulação: retomar/clicar de novo reaproveita; cancelar libera; retry interno continua', () => {
  for (const status of ['queued', 'retrying', 'starting', 'downloading', 'external']) {
    assert.equal(dl.shouldReuseActiveDownload(status, false), true, status);
    assert.equal(dl.shouldReuseActiveDownload(status, true), false, `retry ${status}`);
  }
  for (const status of ['completed', 'error', undefined]) {
    assert.equal(dl.shouldReuseActiveDownload(status, false), false, String(status));
  }
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /shouldReuseActiveDownload\(activeDownloads\.get\(existingId\)\?\.status/);
  // Cancelar remove estado e marca interrompido (card fica p/ baixar de novo).
  assert.match(svc, /export function cancelActiveDownload[\s\S]{0,600}removeActiveDownload\(id\)/);
  assert.match(svc, /downloadState: "interrupted"/);
});

test('um card só na página: banner do topo apenas p/ ativo fora do filtro', () => {
  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /orphanActiveDownloads = visibleActiveDownloads\.filter\(d => !filteredHistoryIds\.has\(d\.id\)\)/);
  assert.match(page, /\{orphanActiveDownloads\.map/);
  assert.doesNotMatch(page, /\{visibleActiveDownloads\.map/);
  // Card do item carrega velocidade + cancelar/reordenar + barra.
  assert.match(page, /itemActiveDownload\.speed/);
  assert.match(page, /cancelActiveDownload\(itemActiveDownload\.id\)/);
  assert.match(page, /reorderQueuedDownload\(itemActiveDownload\.id, -1\)/);
});

test('botões do card inteiros no celular: grade 2 colunas, sem shrink-0 estourando', () => {
  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /grid grid-cols-2 gap-2 w-full min-w-0 sm:flex/);
  assert.doesNotMatch(page, /flex items-center gap-2 shrink-0 self-end/);
  // Badges (S01E01/data/interrompido) quebram linha em vez de cortar.
  assert.match(page, /flex flex-wrap items-center gap-2 mb-1/);
});

test('rede lenta só com stall provado; queda/servidor têm rótulo próprio e retomam', () => {
  assert.match(dl.downloadRetryLabel({ name: 'DownloadStallError' }), /^Rede lenta/);
  assert.doesNotMatch(dl.downloadRetryLabel({ name: 'TypeError' }), /Rede lenta/);
  assert.match(dl.downloadRetryLabel({ name: 'TypeError' }), /Conexão interrompida/);
  assert.doesNotMatch(dl.downloadRetryLabel({ name: 'AbortError' }), /Rede lenta/);
  assert.match(dl.downloadRetryLabel({ name: 'DownloadHttpError', status: 502 }), /502/);
  assert.equal(dl.isRetryableDownloadError({ name: 'DownloadHttpError', status: 502 }), true);
  assert.equal(dl.isRetryableDownloadError({ name: 'DownloadHttpError', status: 404 }), false);
  const svc = read('src/services/downloadService.ts');
  // Autorização sem conexão e HTTP transitório retomam, não morrem.
  assert.match(svc, /authorized\.code === "NETWORK" &&\s*scheduleRetry\(\{ name: "TypeError", authorizationNetwork: true \}\)/);
  assert.match(svc, /if \(scheduleRetry\(err\)\) return;/);
  // Retry preserva o aviso fechado (não ressuscita popup).
  assert.match(svc, /preserveDismissed: \(meta\.stallRetryAttempt \|\| 0\) > 0/);
});

test('progresso honesto: sem tamanho declarado não é 0% fingido nem Turbo inventado', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /progressKnown: totalBytes > 0/);
  assert.match(svc, /bytesReceived: receivedLength/);
  const bar = read('src/components/BidirectionalProgressBar.tsx');
  assert.doesNotMatch(bar, /MixDrop Turbo|pontos de download simultâneo|Expansão bidirecional ativa/);
  assert.match(bar, /indeterminate/);
  const widget = read('src/components/FloatingDownloadWidget.tsx');
  assert.doesNotMatch(widget, /Iniciando transferência direta/);
  assert.match(widget, /activeDownload\.status === "queued" \|\| activeDownload\.status === "retrying"[\s\S]{0,80}activeDownload\.speed/);
});
