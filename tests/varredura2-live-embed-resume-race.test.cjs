/**
 * Varredura 2, item 3 — race no resume() de embed Live após suspensão
 * >5min: fetchLiveCatalogue em andamento sem geração/disposed fazia o
 * finishResume (finally) remontar o iframe em background se suspend()
 * rodasse no meio, duplicava o reload com resume() 2x durante o fetch
 * e atualizava estado após zap/troca de servidor/unmount.
 * Correção: geração (embedResumeSeqRef) + identidade capturada
 * (canal/índice) + disposed; irmãos no mesmo arquivo: fetch do reload
 * manual, timer de servidor único com pausa/suspensão e comando de
 * voz após zap. Fiação por fonte, padrão do repo (round4).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const modal = fs.readFileSync(
  path.join(__dirname, '..', 'src/components/LivePlayerModal.tsx'),
  'utf8',
);

test('resume embed: geração declarada e capturada com canal/índice', () => {
  assert.match(modal, /const embedResumeSeqRef = useRef\(0\);/);
  assert.match(modal, /const modalDisposedRef = useRef\(false\);/);
  assert.match(modal, /const resumeSeq = embedResumeSeqRef\.current;/);
  assert.match(modal, /const resumeChannelId = channelIdRef\.current;/);
  assert.match(modal, /const resumeServerIndex = selectedServerIndexRef\.current;/);
  // Predicado completo: disposed + seq + ainda suspenso (resume 2x /
  // saída manual já concluíram) + canal + índice.
  assert.match(modal, /const isCurrentResume = \(\) => !modalDisposedRef\.current\s*\n\s*&& embedResumeSeqRef\.current === resumeSeq\s*\n\s*&& embedSuspendedRef\.current\s*\n\s*&& channelIdRef\.current === resumeChannelId\s*\n\s*&& selectedServerIndexRef\.current === resumeServerIndex;/);
});

test('resume embed: finishResume e then guardados, fresh pelo canal capturado', () => {
  assert.match(modal, /const finishResume = \(\) => \{\s*\n\s*if \(!isCurrentResume\(\)\) return;/);
  assert.match(modal, /if \(!isCurrentResume\(\) \|\| !isEmbedStreamRef\.current\) return;\s*\n\s*const fresh = channels\.find\(\(c\) => c\.id === resumeChannelId\);/);
  // Nenhum fetch resolve o canal pelo ref corrente (zap no meio
  // aplicava o canal novo com contexto do anterior).
  assert.doesNotMatch(modal, /channels\.find\(\(c\) => c\.id === channelIdRef\.current\)/);
  // Suspensão longa continua re-buscando e concluindo no finally.
  assert.match(modal, /if \(suspendedMs > 5 \* 60_000\) \{/);
  assert.match(modal, /\.finally\(finishResume\);/);
});

test('suspend invalida resume pendente e reinicia o relógio da suspensão', () => {
  const suspend = modal.slice(modal.indexOf('const suspend = () => {'));
  const body = suspend.slice(0, suspend.indexOf('const resume = () => {'));
  assert.match(body, /embedResumeSeqRef\.current \+= 1;/);
  // Resume em andamento zerou o carimbo com iframe desmontado:
  // suspender de novo reinicia a contagem dos >5min.
  assert.match(body, /if \(!embedSuspendedRef\.current \|\| !embedSuspendedAtRef\.current\) \{\s*\n\s*embedSuspendedAtRef\.current = Date\.now\(\);/);
});

test('troca canal/servidor/embed e cleanup incrementam a geração', () => {
  assert.match(modal, /useEffect\(\(\) => \{\s*\n\s*embedResumeSeqRef\.current \+= 1;\s*\n\s*if \(!isEmbedStream\) \{\s*\n\s*embedSuspendedRef\.current = false;\s*\n\s*setEmbedSuspended\(false\);\s*\n\s*\}\s*\n\s*\}, \[isEmbedStream, channel\.id, selectedServerIndex\]\);/);
  // Cleanup: disposed + gerações; setup limpa disposed (StrictMode).
  assert.match(modal, /modalDisposedRef\.current = false;\s*\n\s*return \(\) => \{\s*\n\s*modalDisposedRef\.current = true;\s*\n\s*embedResumeSeqRef\.current \+= 1;\s*\n\s*liveCatalogueReloadSeqRef\.current \+= 1;/);
  // suspend + cleanup + efeito de troca + 7 saídas manuais da
  // suspensão (toggle, reload, zap prev/next, voz, overlay, menu de
  // servidor, gaveta) = 10 incrementos síncronos.
  assert.equal((modal.match(/embedResumeSeqRef\.current \+= 1;/g) || []).length, 10);
});

test('irmão: fetch do reload manual com geração e cast sem índice velho', () => {
  assert.match(modal, /const reloadSeq = \+\+liveCatalogueReloadSeqRef\.current;/);
  assert.match(modal, /const reloadChannelId = channel\.id;/);
  assert.match(modal, /if \(modalDisposedRef\.current\s*\n\s*\|\| liveCatalogueReloadSeqRef\.current !== reloadSeq\s*\n\s*\|\| channelIdRef\.current !== reloadChannelId\) return;/);
  assert.match(modal, /const fresh = channels\.find\(\(c\) => c\.id === reloadChannelId\);/);
  assert.match(modal, /if \(castActiveRef\.current && selectedServerIndexRef\.current === reloadServerIndex\) \{/);
});

test('irmão: timer de servidor único rearma pausado/suspenso sem contar', () => {
  assert.match(modal, /if \(userPausedRef\.current \|\| embedSuspendedRef\.current\) \{\s*\n\s*singleServerReloadTimerRef\.current = setTimeout\(fireSingleServerReload, 5000\);\s*\n\s*return;\s*\n\s*\}/);
});

test('irmão: voz não executa comando após zap/unmount durante captura', () => {
  assert.match(modal, /const voiceChannelId = channel\.id;/);
  assert.match(modal, /const voiceStale = \(\) => modalDisposedRef\.current\s*\n\s*\|\| channelIdRef\.current !== voiceChannelId;/);
  // Permissão, captura e erro: os três awaits guardados.
  assert.equal((modal.match(/if \(voiceStale\(\)\) return;/g) || []).length, 3);
});
