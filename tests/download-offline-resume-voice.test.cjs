/**
 * Download/offline/resume/voz — regressões:
 * re-download falho preserva offline, HTML/truncado não vira offline,
 * stall/concorrência, geração anti-corrida, metadados nativos,
 * despejo do histórico, card do Continue Assistindo, exclusão manual
 * do smart, timeout STT, legenda/chat escopados e busca de cue.
 * Determinístico, sem bun/esbuild: funções puras reais via
 * _prod-extract + import direto do vttParser (strip de tipos do Node).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const dl = loadProduction('src/services/downloadService.ts', [
  'preserveOfflineState',
  'validateDownloadedBody',
  'createDownloadLimiter',
  'readChunkWithStallTimeout',
]);

const smart = loadProduction('src/services/smartDownloadLogic.ts', [
  'SMART_ATTEMPT_COOLDOWN_MS',
  'nextEpisodeCandidates',
  'planSmartDownloads',
]);

const voice = loadProduction('src/utils/voiceCapture.ts', [
  'VOICE_STT_TIMEOUT_MS',
  'runVoiceSttRequest',
]);

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ftypHead = () => {
  const head = new Uint8Array(16);
  head.set([0, 0, 0, 24], 0);
  head.set([...'ftypisom'].map((c) => c.charCodeAt(0)), 4);
  return head;
};

// ---------------------------------------------------------------- (1)
test('re-download preserva hasOfflineBlob/blobSize do offline válido', () => {
  const prev = { id: 'movie:1', hasOfflineBlob: true, blobSize: 12345 };
  const next = { id: 'movie:1', hasOfflineBlob: false, blobSize: undefined };
  assert.deepEqual(dl.preserveOfflineState(prev, next), {
    id: 'movie:1', hasOfflineBlob: true, blobSize: 12345,
  });
  assert.equal(dl.preserveOfflineState(undefined, next), next);
  assert.equal(dl.preserveOfflineState({ id: 'x' }, next), next);
});

// ---------------------------------------------------------------- (2)
test('HTML/truncado/assinatura errada não viram offline pronto', () => {
  const html = new TextEncoder().encode('<!DOCTYPE html><html>erro</html>'.padEnd(2048, ' '));
  assert.equal(dl.validateDownloadedBody({
    receivedBytes: 2048, contentLength: 2048, contentType: 'text/html',
    fileName: 'Filme.mp4', head: html.slice(0, 16),
  }).ok, false);
  // HTML com content-type genérico cai na assinatura/corpo.
  assert.equal(dl.validateDownloadedBody({
    receivedBytes: 2048, contentLength: 2048, contentType: 'application/octet-stream',
    fileName: 'Filme.mp4', head: html.slice(0, 16),
  }).reason, 'html-body');
  // Truncado: recebido != Content-Length.
  assert.equal(dl.validateDownloadedBody({
    receivedBytes: 5000, contentLength: 9000, contentType: 'video/mp4',
    fileName: 'Filme.mp4', head: ftypHead(),
  }).reason, 'truncated');
  // MP4 sem ftyp.
  assert.equal(dl.validateDownloadedBody({
    receivedBytes: 9000, contentLength: 9000, contentType: 'video/mp4',
    fileName: 'Filme.mp4', head: new Uint8Array(16).fill(7),
  }).reason, 'bad-mp4-signature');
  // MP4 íntegro passa; sem Content-Length também (assinatura prova).
  assert.equal(dl.validateDownloadedBody({
    receivedBytes: 9000, contentLength: 9000, contentType: 'video/mp4',
    fileName: 'Filme.mp4', head: ftypHead(),
  }).ok, true);
  assert.equal(dl.validateDownloadedBody({
    receivedBytes: 9000, contentLength: 0, contentType: null,
    fileName: 'Filme.mp4', head: ftypHead(),
  }).ok, true);
  assert.equal(dl.validateDownloadedBody({
    receivedBytes: 10, contentLength: 10, fileName: 'Filme.mp4', head: ftypHead(),
  }).ok, false);
});

// ---------------------------------------------------------------- (3)
test('limitador global: no máximo N simultâneos, FIFO e abortável', async () => {
  const limiter = dl.createDownloadLimiter(2);
  const r1 = await limiter.acquire();
  const r2 = await limiter.acquire();
  assert.equal(limiter.activeCount(), 2);
  let thirdGranted = false;
  const third = limiter.acquire().then((release) => { thirdGranted = true; return release; });
  const ctrl = new AbortController();
  const aborted = limiter.acquire(ctrl.signal);
  ctrl.abort();
  await assert.rejects(aborted, /aborted/);
  await new Promise((r) => setImmediate(r));
  assert.equal(thirdGranted, false);
  r1();
  const r3 = await third;
  assert.equal(thirdGranted, true);
  assert.equal(limiter.activeCount(), 2);
  r2(); r3(); r3(); // release idempotente
  assert.equal(limiter.activeCount(), 0);
});

test('watchdog de stall cancela reader pendurado', async () => {
  let cancelled = false;
  const hanging = {
    read: () => new Promise(() => {}),
    cancel: () => { cancelled = true; },
  };
  await assert.rejects(
    dl.readChunkWithStallTimeout(hanging, 20),
    (err) => err.name === 'DownloadStallError',
  );
  assert.equal(cancelled, true);
  const okReader = { read: async () => ({ done: false, value: new Uint8Array([1]) }) };
  assert.deepEqual(
    [...(await dl.readChunkWithStallTimeout(okReader, 1000)).value],
    [1],
  );
});

// ------------------------------------------------------- (4)(5)(6) fiação
test('geração por download + arquivo único + metadados como commit', () => {
  const svc = read('src/services/downloadService.ts');
  const store = read('src/services/offlineStorage.ts');
  // Geração bumpa em trigger/remove/clear e guarda commit/marcação.
  assert.match(svc, /bumpDownloadGeneration\(id\)/);
  assert.match(svc, /saveBlob\(id, blob, targetFileName, \{\s*generation,\s*isCurrent,/);
  assert.match(svc, /markOfflineBlobReady\(id, blob\.size, generation\)/);
  assert.doesNotMatch(svc, /void deleteBlob\(id\);\s*return;/);
  // Re-download espera deleção física pendente do mesmo id.
  assert.match(svc, /await awaitPendingBlobDeletes\(id\)/);
  // Arquivo físico único por geração; anterior só apaga pós-commit.
  assert.match(store, /storedFileName = `\$\{stem\}\.\$\{generationTag\}\$\{ext\}`/);
  assert.match(store, /if \(previousPath && previousPath !== filePath\)/);
  // Falha de metadados nativos: apaga o novo, propaga, sem fallback.
  assert.match(store, /noFallback: true/);
  assert.doesNotMatch(store, /IndexedDB fallback falhou \(ok em mobile\)/);
  // Delete/clear apagam físico mesmo sem registro (varredura da pasta).
  assert.match(store, /Filesystem\.readdir\(\{\s*path: "downloads"/);
  assert.match(store, /name\.startsWith\(prefix\)/);
  // Registro mais novo durante a deleção não é apagado.
  assert.match(store, /current\.timestamp === stored\.timestamp/);
  // Despejados pelo teto do histórico têm o blob apagado.
  assert.match(svc, /const evicted = combined\.slice\(DOWNLOAD_HISTORY_LIMIT\)/);
  assert.match(svc, /for \(const old of evicted\)/);
});

// ---------------------------------------------------------------- (7)
test('remover card do Continue Assistindo remove o título, não o episódio', () => {
  const home = read('src/pages/HomePage.tsx');
  const handler = home.slice(
    home.indexOf('handleRemoveHistoryItem'),
    home.indexOf('useEffect(() => {\n    const syncHistory'),
  );
  assert.match(handler, /removePlaybackItem\(item\.id, targetType, undefined, undefined/);
  assert.doesNotMatch(handler, /item\.season, item\.episodeNumber/);
});

// ---------------------------------------------------------------- (8)
test('smart não rebaixa episódio apagado manualmente', () => {
  const base = {
    prefs: { smartNextEpisode: true, deleteWatchedDownloads: false },
    downloads: [{
      id: 'tv:100:1:1', tmdbId: 100, title: 'Série', type: 'series',
      season: 1, episode: 1, hasOfflineBlob: true,
    }],
    watchedKeys: ['100_s1_e1'],
    attempts: {},
    now: 1_800_000_000_000,
  };
  const plan = smart.planSmartDownloads(base);
  assert.equal(plan.queue.length, 1);
  assert.equal(plan.queue[0].episode, 2);
  // Apagou o S1E2 manualmente: não rebaixa nem pula p/ S2E1.
  const excluded = smart.planSmartDownloads({ ...base, excludedIds: ['tv:100:1:2'] });
  assert.equal(excluded.queue.length, 0);
});

test('exclusão manual lembrada; remoção automática não exclui; evento no scan reagenda', () => {
  const svc = read('src/services/downloadService.ts');
  const smartSvc = read('src/services/smartDownloads.ts');
  assert.match(svc, /rememberDownloadExclusion\(id\)/);
  assert.match(svc, /clearDownloadExclusion\(item\.id\)/);
  assert.equal((smartSvc.match(/manual: false/g) || []).length, 2);
  assert.match(smartSvc, /excludedIds: Object\.keys\(getDownloadExclusions\(\)\)/);
  assert.match(smartSvc, /isDownloadExcluded\(item\.id\)/);
  assert.match(smartSvc, /rescanPending = true/);
  assert.match(smartSvc, /if \(rescanPending\) \{\s*rescanPending = false;\s*scheduleScan\("rescan"\);/);
});

// ---------------------------------------------------------------- (9)
test('STT com prazo duro: pendurado rejeita e aborta o sinal', async () => {
  let seenSignal = null;
  await assert.rejects(
    voice.runVoiceSttRequest((signal) => {
      seenSignal = signal;
      return new Promise(() => {});
    }, 20),
    (err) => err.name === 'VoiceSttTimeoutError',
  );
  assert.equal(seenSignal.aborted, true);
  assert.equal(await voice.runVoiceSttRequest(async () => 'ok', 1000), 'ok');
  // Ambos os motores usam o helper (inFlight/sending liberam no finally).
  assert.match(read('src/utils/voiceCapture.ts'), /runVoiceSttRequest\(async \(signal\)/);
  assert.match(read('src/hooks/usePlayerVoiceAssistant.ts'), /runVoiceSttRequest\(async \(signal\)/);
});

// --------------------------------------------------------------- (10)
test('legenda: escolha manual escopada por título/episódio/servidor', () => {
  const cues = read('src/hooks/useSubtitleCues.ts');
  assert.match(cues, /tmdbId \|\| mediaId \|\| ""/);
  assert.match(cues, /isSeries \? `s\$\{season \|\| 0\}e\$\{episode \|\| 0\}` : "movie"/);
  assert.match(cues, /subtitleManualChoicesRef\.current\.get\(subtitleContextKey\) \?\?/);
  const lookup = read('src/hooks/useSubtitleLookup.ts');
  assert.match(lookup, /subtitleManuallySelectedRef\.current === titleKeyRef\.current/);
  assert.match(lookup, /stateTitleKey === titleKey/);
});

// --------------------------------------------------------------- (11)
test('chat: reset por código, guard de envio e draft otimista', () => {
  const hook = read('src/hooks/useWatchParty.ts');
  assert.match(hook, /previousCode !== nextCode/);
  assert.match(hook, /chatSendInFlightRef\.current\) return false/);
  assert.match(hook, /cancelled \|\| codeRef\.current !== code/);
  const panel = read('src/components/player/WatchPartyPanel.tsx');
  assert.match(panel, /sendingDraftRef\.current\) return/);
  assert.match(panel, /setDraft\(""\);\s*try \{\s*const ok = await party\.sendChat\(text\);/);
  assert.match(panel, /draftCodeRef\.current === party\.code/);
});

// --------------------------------------------------------------- (12)
test('findActiveSubtitleText: mesmo resultado da varredura antiga', async () => {
  const vtt = await import('../src/utils/vttParser.ts');
  // Referência = algoritmo antigo (janela de 1000 para trás).
  const reference = (cues, t) => {
    let last = -1;
    cues.forEach((c, i) => { if (c.start <= t) last = i; });
    if (last === -1) return null;
    let first = last;
    let scanned = 0;
    for (let i = last - 1; i >= 0 && scanned < 1000; i--, scanned++) {
      if (cues[i].end >= t) first = i;
    }
    const seen = new Set();
    const lines = [];
    for (let i = first; i <= last; i++) {
      if (t >= cues[i].start && t <= cues[i].end && !seen.has(cues[i].text)) {
        seen.add(cues[i].text);
        lines.push(cues[i].text);
      }
    }
    return lines.length ? lines.join('\n') : null;
  };
  // RNG determinístico (LCG) p/ cues sobrepostas/duplicadas.
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const cues = [];
  for (let i = 0; i < 600; i++) {
    const start = i * 2 + rand();
    cues.push({ start, end: start + rand() * 30, text: `fala ${i % 50}` });
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let t = 0; t < 1250; t += 3.7) {
    assert.equal(vtt.findActiveSubtitleText(cues, t), reference(cues, t), `t=${t}`);
  }
  // Cue longa atrás de centenas de curtas encerradas continua ativa.
  const long = [{ start: 0, end: 1000, text: 'placa' }];
  for (let i = 0; i < 500; i++) long.push({ start: i + 1, end: i + 1.5, text: `curta ${i}` });
  assert.equal(vtt.findActiveSubtitleText(long, 600), 'placa');
  // Teto de 1000 preservado: longa a >1000 cues de distância não volta.
  const far = [{ start: 0, end: 10000, text: 'placa' }];
  for (let i = 0; i < 1500; i++) far.push({ start: i + 1, end: i + 1.5, text: `curta ${i}` });
  assert.equal(vtt.findActiveSubtitleText(far, 1400.2), reference(far, 1400.2));
});
