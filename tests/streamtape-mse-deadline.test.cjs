// StreamTape/MixDrop MSE: prazo de 4,5s pro primeiro frame, diagnóstico via
// postMessage e recovery não cego sob MSE (Rauls S1E5 frio, 2026-12-12).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const routes = fs.readFileSync(path.join(root, 'server/routes/streamtapeRoutes.ts'), 'utf8');
const modal = fs.readFileSync(path.join(root, 'src/components/VideoPlayerModal.tsx'), 'utf8');
const recoverySrc = fs.readFileSync(path.join(root, 'server/services/streamtapeRecovery.ts'), 'utf8');

test('iframe: prazo MSE de 4,5s força nativo uma vez e playing cancela', () => {
  assert.match(routes, /armMseDeadline = function \(delayMs\)[\s\S]*?mseNative\("mse_timeout"\)[\s\S]*?armMseDeadline\(4500\)/);
  assert.match(routes, /msePlayingHandler = function \(\) \{ clearMseDeadline\(\); \};[\s\S]*?addEventListener\("playing", msePlayingHandler/);
  // Guard anti-loop MSE<->nativo preservado.
  assert.match(routes, /if \(window\.__piMseNative\) return;/);
  // Posição inicial preservada no fallback.
  // initialSeek so vale antes de aplicar/tocar: seek pro inicio (0)
  // nao volta p/ a retomada no fallback MSE->nativo (item 38).
  assert.match(routes, /var pos = v\.currentTime \|\| \(!appliedInitial && !hasEverPlayed \? initialSeek : 0\) \|\| 0;/);
});

test('iframe: diagnóstico mse_timeout/mse_codec/mse_fatal/native_error via postMessage', () => {
  assert.match(routes, /type: "WATCHPLAY_DIAGNOSTIC", provider: "srv_streamtape"/);
  assert.match(routes, /codec_unsupported[\s\S]*?"mse_codec:"/);
  // Codec corta depois do prefixo (mime vídeo+áudio inteiro, 140).
  assert.match(routes, /raw\.indexOf\("codec_unsupported:"\) === 0[\s\S]*?slice\(0, 140\)/);
  assert.match(routes, /"mse_fatal:" \+ r/, 'motivo real do fatal vai no diagnóstico (header_failed:mse_http_502 etc.)');
  assert.match(routes, /reportDiagnostic\("native_error"\)/);
  assert.match(routes, /nativeFallback: !!nativeFallback/);
  // Autoplay/metadados prontos: prazo MSE estaciona sem derrubar
  // fonte provada (rodada 4: sem loop de rearm de 1s).
  assert.match(routes, /mseDeadlineParkWorthy = function \(\) \{[\s\S]*?v\.paused && \(userPaused \|\| \(v\.readyState >= 2 && v\.duration > 0\)\)/);
  // Modal registra e concede graça única MSE→nativo (sem fallback),
  // com prazo próprio (não renewingUntil/renewingSince do BYSE) e
  // invalidando metadados/autoplay do elemento MSE recarregado.
  assert.match(modal, /WATCHPLAY_DIAGNOSTIC[\s\S]*?console\.info/);
  assert.match(modal, /nativeFallback === true[\s\S]*?mseNativeGraceFrameRef[\s\S]*?mseNativeGraceUntilRef\.current = Date\.now\(\) \+ mseGraceMs/);
  assert.match(modal, /metadataStartedRef\.current = false;\s*setPausedReady\(false\);\s*clearAutoplayCandidate\(\);/,
    'pausedReady do elemento MSE não segura watchdog/capa sobre o nativo recarregando');
  assert.match(modal, /renewingSinceRef\.current = 0;\s*renewingUntilRef\.current = 0;/);
  assert.ok(!/nativeFallback === true[\s\S]{0,900}?renewingUntilRef\.current = Math\.max/.test(modal), 'graça não reutiliza renewingUntil');
});

test('console: logs MixDrop sem fileId e AbortError da skin só em debug', () => {
  const hook = fs.readFileSync(path.join(root, 'src/hooks/useProviderFileIds.ts'), 'utf8');
  const skin = fs.readFileSync(path.join(root, 'src/components/NetflixPlayerSkin.tsx'), 'utf8');
  assert.ok(!/fileId: \$\{result\}|fileId HD: \$\{/.test(hook + modal), 'fileId não vai pro console');
  assert.match(skin, /name === "AbortError"\) console\.debug/);
});

test('recovery sob MSE: erro/stall força nativo via onMseFailure, sem duplicar', () => {
  assert.match(recoverySrc, /onMseFailure\?: \(reason: string\) => void/);
  assert.match(routes, /onMseFailure: function\(reason\) \{ if \(mseNativeFn\) mseNativeFn\(reason\); \}/);

  // Simulação com mock: extrai a factory do TS removendo tipos de forma
  // grosseira não é viável; valida o comportamento pela fonte serializável
  // usando vm sobre uma versão JS mínima equivalente dos guards.
  const src = recoverySrc
    .replace(/export function createStreamtapeRecovery\(video: HTMLVideoElement, options: \{[\s\S]*?\}\) \{/, 'function createStreamtapeRecovery(video, options) {')
    .replace(/function reportMseFailure\(reason: string\)/, 'function reportMseFailure(reason)')
    .replace(/async function get\(url: string\)/, 'async function get(url)')
    .replace(/let timer: ReturnType<typeof setTimeout> \| undefined;/, 'let timer;')
    .replace(/let stallTimer: ReturnType<typeof setTimeout> \| undefined;/, 'let stallTimer;')
    .replace(/let controller: AbortController \| undefined;/, 'let controller;')
    .replace(/async function recover\(alternate = false\)/, 'async function recover(alternate)')
    .replace(/let data: any;/, 'let data;')
    .replace(/let pendingRecover: boolean \| null = null;/, 'let pendingRecover = null;')
    .replace(/setPaused\(paused: boolean\)/, 'setPaused(paused)')
    .replace(/seek\(time: number\)/, 'seek(time)')
    .replace(/new Set<string>\(\)/g, 'new Set()')
    .replace(/\(window as any\)/g, 'window')
    .replace(/controller!\.signal/g, 'controller.signal');
  const listeners = {};
  const video = {
    src: 'blob:fake', paused: false, error: { code: 4 },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    play: () => Promise.resolve(), load: () => {},
  };
  const calls = [];
  const context = {
    window: { __piMseEngine: {}, __piMseNative: false },
    setTimeout, clearTimeout, console,
    fetch: () => Promise.reject(new Error('offline')),
    AbortController,
  };
  vm.createContext(context);
  const factory = vm.runInContext(src + '\ncreateStreamtapeRecovery;', context);
  factory(video, {
    fileId: 'fixture',
    context: { id: 336108, season: 1, episode: 5 },
    getTime: () => 0,
    onFatal: () => calls.push('fatal'),
    onMseFailure: (reason) => calls.push(reason),
  });
  listeners.error();
  listeners.error();
  assert.deepEqual(calls, ['mse_error'], 'força nativo uma vez, sem fatal duplicado');
});

test('MixDrop irmão: mesmo prazo MSE de 4,5s + diagnóstico nativeFallback', () => {
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');
  assert.match(mixdrop, /armMseDeadline = function \(delayMs\)[\s\S]*?mseNative\('mse_timeout'\)[\s\S]*?armMseDeadline\(4500\)/);
  assert.match(mixdrop, /type: "WATCHPLAY_DIAGNOSTIC", provider: "srv_mixdrop"[\s\S]*?nativeFallback: true/);
  // Guarda do diagnóstico: só posta nativeFallback se engine MSE
  // existiu (no_mse/attach_null nascem nativos, sem graça falsa);
  // flag liga com engine truthy no attach e no callback real (rodada 4).
  assert.match(mixdrop, /var mseEngineEverAttached = false;/);
  assert.match(mixdrop, /if \(engine\) mseEngineEverAttached = true;/);
  assert.match(mixdrop, /var shouldPostDiagnostic = mseEngineEverAttached &&\s*\n\s*effectiveReason !== 'no_mse' && effectiveReason !== 'attach_null';/);
  assert.match(mixdrop, /window\.__piMseNative = true;\s*\n\s*if \(shouldPostDiagnostic\) \{\s*try \{ window\.parent\.postMessage\(\{ type: "WATCHPLAY_DIAGNOSTIC", provider: "srv_mixdrop", reason: mseDiagnosticReason\(effectiveReason\), nativeFallback: true \}/);
  // Guarda piMseNative: elemento do attach guardado (callback
  // síncrono roda antes de artInstance existir) e motivo real
  // pendente se mesmo assim faltar elemento — retry posta ele.
  assert.match(mixdrop, /var mseAttachVideo = null;/);
  assert.match(mixdrop, /mseAttachVideo = video;/);
  assert.match(mixdrop, /var el = mseAttachVideo \|\| \(window\.artInstance && window\.artInstance\.video\) \|\| document\.querySelector\('video'\);/);
  assert.match(mixdrop, /msePendingDiagnosticReason = reason;/);
  assert.match(mixdrop, /var effectiveReason = msePendingDiagnosticReason \|\| reason;/);
  assert.match(mixdrop, /msePlayingHandler = function \(\) \{[\s\S]*?clearMseDeadline\(\);[\s\S]*?addEventListener\('playing', msePlayingHandler/);
  // Guarda por attach + timer anterior invalidado + codec inteiro +
  // autoplay/metadados prontos não derruba fonte provada.
  assert.match(mixdrop, /mp4: function \(video, url, artInstance\) \{[\s\S]*?clearMseDeadline\(\);/);
  assert.match(mixdrop, /var attachPlayed = false;[\s\S]*?attachGeneration !== mseAttachGeneration\) return;[\s\S]*?attachPlayed \|\| window\.__piMseNative/);
  assert.match(mixdrop, /mseDeadlineParkWorthy = function \(\) \{[\s\S]*?video\.paused && \(userPauseIntent \|\| \(video\.readyState >= 2 && video\.duration > 0\)\)/);
  assert.match(mixdrop, /raw === "codec_unsupported" \|\| raw\.indexOf\("codec_unsupported:"\) === 0[\s\S]*?slice\(0, 140\)/);
});

test('Google rodada: watchdog rearm, MixDrop attach listener/síncrono/reattach, motivo prefixo', () => {
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');

  // 1) Watchdog rearm: graça só do frame atual; timer segurado sem
  // rearm (gesto/pausa) recheca no fim da graça; fallback 1x/frame.
  assert.match(modal, /mseNativeGraceFrameRef\.current === frameClockKey\s*\n\s*\? mseNativeGraceUntilRef\.current - nowMs/);
  assert.match(modal, /let mainHeldWithoutRearm = false;\s*\n\s*let fastHeldWithoutRearm = false;/);
  assert.match(modal, /lastHoldWithoutRearm = true;/);
  assert.match(modal, /const rearmAfterMseGrace = \(graceFrameKey: string\) => \{[\s\S]*?if \(!mainHeldWithoutRearm && !fastHeldWithoutRearm\) return;[\s\S]*?if \(recheckFast\) fireFastMeta\(\);\s*\n\s*if \(recheckMain\) fireMainWatchdog\(\);/);
  assert.match(modal, /mseNativeGraceRearmRef\.current = rearmAfterMseGrace;/);
  assert.match(modal, /mseNativeGraceRearmRef\.current\?\.\(graceFrameKey\);/);
  assert.match(modal, /let watchdogFallbackFired = false;[\s\S]*?const fireWatchdogFallback = \(\) => \{/);
  // Deadline MSE com fonte provada pausada estaciona (não consome,
  // não loopa); graça provada com play pendente é limitada (rodada 4).
  assert.match(routes, /if \(mseDeadlineParkWorthy\(\)\) \{ parkMseDeadline\(\); return; \}/);
  assert.match(mixdrop, /if \(mseDeadlineParkWorthy\(\)\) \{ parkMseDeadline\(\); return; \}/);
  assert.match(routes, /mseProvenReady && mseDeadlineRearms < 3/);
  assert.match(mixdrop, /mseProvenReady && mseDeadlineRearms < 3/);

  // 2) MixDrop attach: geração por attach, listener removível,
  // reattach destrói engine anterior, callback síncrono não
  // sobrescreve o nativo, attach que lança cai pro nativo.
  assert.match(mixdrop, /var attachGeneration = \+\+mseAttachGeneration;/);
  assert.match(mixdrop, /onFatal: function \(reason\) \{[\s\S]*?attachGeneration !== mseAttachGeneration[\s\S]*?mseEngineEverAttached = true;[\s\S]*?mseNative\('fatal:' \+ reason\);/);
  assert.match(mixdrop, /msePlayingVideo\.removeEventListener\('playing', msePlayingHandler\)/);
  assert.match(mixdrop, /if \(window\.__piMseEngine\) \{\s*\n\s*try \{ window\.__piMseEngine\.destroy\(\); \} catch \(e\) \{\}\s*\n\s*window\.__piMseEngine = null;\s*\n\s*\}\s*\n\s*\/\/ Flag do diagnóstico é DESTE attach/);
  assert.match(mixdrop, /mseEngineEverAttached = false;\s*\n\s*if \(window\.__piMseNative\) \{ video\.src = url; return; \}/);
  assert.match(mixdrop, /try \{\s*\n\s*engine = window\.PlayInfinityMp4Mse\.attach\(video, url, \{/);
  assert.match(mixdrop, /if \(attachGeneration !== mseAttachGeneration\) \{[\s\S]*?engine\.destroy\(\)/);
  assert.match(mixdrop, /\/\/ Callback síncrono já caiu pro nativo[\s\S]*?window\.__piMseEngine = null;\s*\n\s*return;/);
  assert.match(mixdrop, /mseAttachUrl = url;/);
  assert.match(mixdrop, /el\.src = mseAttachUrl \|\| videoUrl;/);
  // Irmão StreamTape: callback síncrono destrói engine zumbi.
  assert.match(routes, /\/\/ Callback síncrono do attach já caiu pro nativo[\s\S]*?engine\.destroy\(\)/);
  assert.match(routes, /v\.removeEventListener\("playing", msePlayingHandler\)/);

  // 3) Motivo prefixo: fatal: sai antes de classificar (codec
  // preservado) e mse_fatal: não duplica, nos dois wrappers.
  for (const src of [routes, mixdrop]) {
    assert.match(src, /while \(raw\.indexOf\("fatal:"\) === 0\) raw = raw\.slice\("fatal:"\.length\);/);
    assert.match(src, /if \(r\.indexOf\("mse_fatal:"\) === 0\) return r;/);
    assert.match(src, /if \(r === "mse_timeout"\) return "mse_timeout";/);
  }
  assert.match(mixdrop, /return r \? "mse_fatal:" \+ r : "mse_fatal";/);
});

test('Google rodada 4: deadline sem loop/false timeout, callback síncrono diagnóstico, codec sem colon', () => {
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');

  // 1) Deadline loop: nenhum rearm incondicional de 1s resta; pausa/
  // oculto/offline estaciona em listeners (play/visibility/online),
  // graça de fonte provada é limitada a 3 rearmes nos dois wrappers.
  for (const src of [routes, mixdrop]) {
    assert.ok(!/readyState >= 3 \|\| mseReadyPaused/.test(src), 'rearm incondicional removido');
    assert.match(src, /parkMseDeadline = function \(\) \{/);
    assert.match(src, /addEventListener\(["']play["'], mseParkHandler\)/);
    assert.match(src, /addEventListener\(["']visibilitychange["'], mseParkHandler\)/);
    assert.match(src, /addEventListener\(["']online["'], mseParkHandler\)/);
    assert.match(src, /document\.hidden/);
    assert.match(src, /navigator\.onLine === false/);
    assert.match(src, /mseDeadlineRearms < 3/);
    // Timer velho não anula a referência do timer vigente.
    assert.match(src, /if \(mseDeadlineTimer === timerId\) mseDeadlineTimer = null;/);
    // clear remove o handler estacionado junto do deadline.
    assert.match(src, /removeEventListener\(["']visibilitychange["'], mseParkHandler\)/);
  }

  // 2) False timeout: progresso real (delta em ritmo de reprodução)
  // prova playback mesmo sem evento playing; salto de seek não prova;
  // pausa intencional sem metadado estaciona em vez de timeout.
  for (const src of [routes, mixdrop]) {
    assert.match(src, /deltaSec > 0\.25 && deltaSec <= elapsedSec \* 2 \+ 0\.5/);
  }
  assert.match(routes, /v\.paused && \(userPaused \|\|/);
  assert.match(mixdrop, /video\.paused && \(userPauseIntent \|\|/);

  // 3) Callback síncrono diagnóstico: MixDrop liga a flag no callback
  // real (codec/fatal síncrono posta diagnóstico/graça antes do
  // attach retornar); no_mse/attach_null seguem sem diagnóstico nos
  // dois wrappers.
  assert.match(mixdrop, /onFallback: function \(reason\) \{[\s\S]*?if \(reason !== 'no_mse'\) mseEngineEverAttached = true;[\s\S]*?mseNative\(reason\);/);
  assert.match(mixdrop, /effectiveReason !== 'no_mse' && effectiveReason !== 'attach_null'/);
  assert.match(routes, /reason !== "no_mse" && reason !== "attach_null"[\s\S]*?reportDiagnostic\(diagnosticReason\(reason\), true\)/);

  // 4) Codec sem colon: comportamento real das duas funções de motivo
  // extraídas da fonte (não regex sobre o texto).
  const extractReason = (src, name) => {
    const start = src.indexOf(`var ${name} = function (reason) {`);
    assert.ok(start !== -1, `${name} presente`);
    // Extração por chaves balanceadas (strings/comentários fora da
    // conta): buscar o fechamento por indentação truncava ou
    // engolia código seguinte se a função ganhasse bloco aninhado
    // na mesma indentação — o teste passaria testando outra coisa.
    let depth = 0;
    let end = -1;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
      const ch = src[i];
      const next = src[i + 1] || '';
      if (lineComment) { if (ch === '\n') lineComment = false; continue; }
      if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i++; } continue; }
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') { lineComment = true; i++; continue; }
      if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { end = i; break; }
    }
    assert.ok(end !== -1, `${name} fecha`);
    const fnSrc = src.slice(start, end + 1).replace(`var ${name} =`, 'var fn =') + ';';
    assert.ok(!/mseNative|parkMseDeadline|armMseDeadline/.test(fnSrc), `${name} extraída sem código vizinho`);
    const ctx = {};
    vm.createContext(ctx);
    return vm.runInContext(fnSrc + '\nfn;', ctx);
  };
  for (const fn of [extractReason(routes, 'diagnosticReason'), extractReason(mixdrop, 'mseDiagnosticReason')]) {
    assert.equal(fn('codec_unsupported'), 'mse_codec', 'codec seco sem colon');
    assert.equal(fn('fatal:codec_unsupported'), 'mse_codec');
    assert.equal(fn('codec_unsupported:'), 'mse_codec', 'mime vazio sem detalhe pendurado');
    assert.equal(
      fn('codec_unsupported:video/mp4; codecs="avc1.640028, mp4a.40.2"'),
      'mse_codec:video/mp4;codecs=avc1.640028,mp4a.40.2',
      'mime inteiro preservado',
    );
    assert.equal(fn('fatal:mse_timeout'), 'mse_timeout');
    assert.equal(fn('mse_fatal:'), 'mse_fatal');
    assert.equal(fn('header_failed:mse_http_502'), 'mse_fatal:header_failed:mse_http_502');
    assert.equal(fn('fatal:fatal:codec_unsupported:video/mp4'), 'mse_codec:video/mp4', 'prefixo fatal aninhado sai inteiro');
    assert.equal(fn('fatal:mse_fatal:header_failed'), 'mse_fatal:header_failed', 'sem duplicar mse_fatal:');
    assert.equal(fn('codec_unsupported:' + 'a'.repeat(200)).length, 'mse_codec:'.length + 140, 'detalhe do codec truncado em 140');
    assert.equal(fn(''), 'mse_fatal');
    assert.equal(fn(null), 'mse_fatal');
  }
});

test('Google rodada 5: progresso seek/retomada, pausa sem metadado estaciona, fireFastMeta rearm', () => {
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');
  const recovery = fs.readFileSync(path.join(root, 'src/services/playbackRecovery.ts'), 'utf8');

  // 1) Progresso seek/retomada: baseline nasce no alvo da retomada e
  // seeked zera baseline/relógio nos dois wrappers — salto curto de
  // retomada não prova reprodução e tocar a partir do alvo prova.
  assert.match(routes, /mseDeadlineLastTime = Math\.max\(v\.currentTime \|\| 0, initialSeek \|\| 0\)/);
  assert.match(mixdrop, /mseDeadlineLastTime = Math\.max\(video\.currentTime \|\| 0, initialResumeAt \|\| 0\)/);
  assert.match(routes, /mseSeekHandler = function \(\) \{\s*\n\s*mseDeadlineLastTime = v\.currentTime \|\| 0;\s*\n\s*mseDeadlineLastCheckAt = Date\.now\(\);\s*\n\s*\};\s*\n\s*v\.addEventListener\("seeked", mseSeekHandler\)/);
  assert.match(mixdrop, /mseSeekHandler = function \(\) \{\s*\n\s*if \(attachGeneration !== mseAttachGeneration\) return;\s*\n\s*mseDeadlineLastTime = video\.currentTime \|\| 0;/);
  assert.match(mixdrop, /video\.addEventListener\('seeked', mseSeekHandler\)/);
  // Listener de seek morre junto do deadline nos dois wrappers.
  assert.match(routes, /v\.removeEventListener\("seeked", mseSeekHandler\)/);
  assert.match(mixdrop, /mseSeekVideo\.removeEventListener\('seeked', mseSeekHandler\)/);
  // Retomada do park: alvo só entra na baseline se o seek ainda
  // não pousou (rodada 8: alvo velho matava a prova de progresso).
  assert.match(routes, /mseDeadlineLastTime = Math\.max\(parkedCur, \(v\.seeking \|\| v\.readyState < 1\) \? \(initialSeek \|\| 0\) : 0\);/);
  assert.match(mixdrop, /mseDeadlineLastTime = Math\.max\(parkedCur, parkedTarget\);/);

  // 2) Pausa sem metadado estaciona: modal segura por pausa
  // intencional vigente sem exigir pausedReady (metadados), e o
  // MixDrop não estaciona por startPaused stale depois do play.
  assert.match(recovery, /intentionalPause\?: boolean/);
  assert.match(recovery, /if \(input\.intentionalPause \|\| input\.intentionalPausedReady\) return true;/);
  assert.match(modal, /const intentionalPause = hasIntentionalPause\(\);/);
  assert.match(modal, /intentionalPause: intentionalPause \|\| pauseResumeGraceRemainingMs > 0/);
  assert.ok(!/intentionalPausedReady: pausedReadyRef\.current && hasIntentionalPause\(\)/.test(modal),
    'pausa sem metadados não cai no fallback');
  assert.ok(!/video\.paused && \(startPaused \|\|/.test(mixdrop), 'startPaused stale não estaciona');

  // 3) fireFastMeta rearm: pausa intencional estaciona COM poll de
  // rearm (não hold sem rearm) e PLAY que encerra a pausa ganha
  // graça de 4,5s antes do fallback julgar a fonte.
  assert.match(modal, /\} else if \(intentionalPause \|\| pauseResumeGraceRemainingMs > 0\) \{[\s\S]*?scheduleRearm\(rearm, rearmMs\);/);
  assert.match(modal, /const rearmMs = intentionalPause\s*\n\s*\? 5000\s*\n\s*: Math\.min\(5000, pauseResumeGraceRemainingMs \+ 50\);/);
  assert.match(modal, /intentionalPauseClearedAtRef\.current = Date\.now\(\);/);
  assert.match(modal, /4500 - \(nowMs - intentionalPauseClearedAtRef\.current\)/);
  // Graça pós-play não vaza pro frame seguinte.
  assert.match(modal, /intentionalPauseClearedAtRef\.current = 0;[\s\S]*?gestureGraceFrameRef\.current !==[\s\S]*?\}, \[activeIframeUrl, frameEpoch\]\)/);
});

test('Google rodada 6: fireGestureGrace x 4,5s, loop rearm, engine zumbi, dep órfã', () => {
  const recovery = fs.readFileSync(path.join(root, 'src/services/playbackRecovery.ts'), 'utf8');
  const engine = fs.readFileSync(path.join(root, 'public/mp4-mse-engine.js'), 'utf8');
  const comics = fs.readFileSync(path.join(root, 'src/pages/ComicsPage.tsx'), 'utf8');
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');

  // 1) fireGestureGrace (8s) x graça pós-pausa (4,5s): watchdog
  // segura até a graça do gesto vencer, quem julga é o gesto.
  assert.match(modal, /gestureGraceUntilRef\.current = Date\.now\(\) \+ GESTURE_PLAY_GRACE_MS;/);
  assert.match(modal, /gestureGrace: gestureGraceRemainingMs > 0/);
  assert.match(modal, /if \(gestureGraceRemainingMs > 0\) \{[\s\S]*?scheduleRearm\(rearm, gestureGraceRemainingMs \+ 50\);/);
  assert.match(recovery, /gestureGrace\?: boolean/);
  assert.match(recovery, /if \(input\.gestureGrace\) return true;/);
  // Graça do gesto não vaza pro frame seguinte.
  assert.match(modal, /gestureGraceUntilRef\.current = 0;[\s\S]{0,120}?\}, \[activeIframeUrl, frameEpoch\]\)/);

  // 2) Loop rearm: reprodução confirmada encerra todo hold de
  // startup (pausa depois de tocar não polla 5s pelo filme inteiro)
  // e timer de rearm se remove da lista ao disparar (sem vazamento).
  assert.match(recovery, /if \(input\.playbackConfirmed\) return false;/);
  assert.match(modal, /const scheduleRearm = \(fn: \(\) => void, delayMs: number\) => \{[\s\S]*?rearmTimers\.splice\(idx, 1\);[\s\S]*?fn\(\);/);
  assert.ok(!/rearmTimers\.push\(setTimeout/.test(modal), 'nenhum rearm cru vazando no array');

  // 3) Engine zumbi: destroy durante o boot/header não monta MSE,
  // não busca mais e não chama fallback por cima do nativo.
  assert.match(engine, /async function fetchRange\(start, end, timeoutMs, stopCheck\) \{\s*\n\s*\/\/ Engine destruído[\s\S]*?if \(engine\.destroyed\) throw new Error\('mse_destroyed'\);/);
  assert.match(engine, /function setupMse\(\) \{\s*\n\s*if \(engine\.destroyed\) return;/);
  assert.match(engine, /const header = await loadHeader\(\);[\s\S]*?if \(engine\.destroyed\) return;/);
  assert.match(engine, /\} catch \(err\) \{\s*\n\s*if \(engine\.destroyed\) return;/);
  assert.match(mixdrop, /\/mp4-mse-engine\.js\?v=9/);
  assert.match(routes, /\/mp4-mse-engine\.js\?v=9/);

  // 4) Dep órfã: watchdog não depende de isAnimeMedia (não usa;
  // flip recriava o efeito e perdia timer segurado) e a pinça não
  // depende de mode (lê modeRef; rebind de listener à toa).
  assert.match(modal, /\}, \[activeIframeUrl, frameEpoch, selectedServerKey, error, hasIntentionalPause, fireStartupFallbackOnce\]\);/);
  assert.ok(!/\}, \[activeIframeUrl, selectedServerKey, error, isAnimeMedia, hasIntentionalPause\]\);/.test(modal));
  assert.match(comics, /\}, \[applyFocal, captureFocalAt, clampZoom, effectiveZoom, queueZoomWithFocal\]\);/);
  assert.ok(!/\}, \[applyFocal, clampZoom, focalRect, mode\]\);/.test(comics));
});

test('Google rodada 7: gesto x graça MSE, epoch reset, pendingFocal bailout', () => {
  const comics = fs.readFileSync(path.join(root, 'src/pages/ComicsPage.tsx'), 'utf8');

  // 1) fireGestureGrace x mseNativeGrace: MSE que cai pro nativo
  // durante a graça do gesto é julgado no fim da graça MSE (4,5s),
  // não no relógio do gesto (8s) com o nativo ainda no prazo.
  assert.match(modal, /const mseGraceRemainingMs = mseNativeGraceFrameRef\.current === gestureFrameKey\s*\n\s*\? mseNativeGraceUntilRef\.current - Date\.now\(\)/);
  assert.match(modal, /if \(mseGraceRemainingMs > 0\) \{[\s\S]*?gestureGraceTimerRef\.current = setTimeout\(fireGestureGrace, mseGraceRemainingMs\);/);
  // O defer vem antes do fallback do gesto.
  const deferAt = modal.indexOf('mseGraceRemainingMs > 0');
  const gestureFallbackAt = modal.indexOf('Sem reprodução mesmo após gesto');
  assert.ok(deferAt > 0 && deferAt < gestureFallbackAt, 'graça MSE adia o julgamento do gesto');

  // 2) Epoch reset: bump monotônico em state — mesma URL com epoch
  // novo recria watchdog e reseta as graças (sem bailout por URL
  // igual, sem colisão de milissegundo).
  assert.match(modal, /const \[frameEpoch, setFrameEpoch\] = useState\(0\);/);
  assert.match(modal, /const next = Math\.max\(Date\.now\(\), transitionEpochRef\.current \+ 1\);/);
  assert.ok(!/transitionEpochRef\.current = Date\.now\(\)/.test(modal), 'nenhum bump cru fora do helper');
  assert.equal((modal.match(/bumpTransitionEpoch\(\);/g) || []).length, 6, 'seis pontos de bump pelo helper (abertura+extract inclusos)');
  // TODOS os bumps: navegação de episódio/temporada (hook) também
  // pelo helper — ref cru lá dessincronizava frameEpoch e a graça
  // MSE (chave pelo ref) nunca casava com o frameClockKey (state).
  const nav = fs.readFileSync(path.join(root, 'src/hooks/useEpisodeNavigation.ts'), 'utf8');
  assert.equal((nav.match(/bumpTransitionEpoch\(\);/g) || []).length, 2, 'hook bumpa pelo helper');
  assert.ok(!/transitionEpochRef/.test(nav), 'hook sem ref cru');
  assert.match(modal, /bumpTransitionEpoch, lastKnownTimeRef/, 'modal passa o helper pro hook');
  assert.match(modal, /key=\{`blob-\$\{activeIframeUrl\}-\$\{frameEpoch\}`\}/, 'key offline lê o state sincronizado');
  assert.match(modal, /key=\{`\$\{activeIframeUrl\}-\$\{frameEpoch\}`\}/, 'key do iframe lê o state sincronizado');
  assert.match(modal, /const frameClockKey=`\$\{activeIframeUrl \|\| ""\}:\$\{frameEpoch\}`;/);
  assert.match(modal, /\}, \[activeIframeUrl, frameEpoch, selectedServerKey, error, hasIntentionalPause, fireStartupFallbackOnce\]\);/);
  assert.match(modal, /gestureGraceFrameRef\.current !== `\$\{activeIframeUrl \|\| \"\"\}:\$\{frameEpoch\}`[\s\S]*?clearTimeout\(gestureGraceTimerRef\.current\)[\s\S]*?\}, \[activeIframeUrl, frameEpoch\]\);/);

  // 3) pendingFocal bailout: pinça que volta ao zoom commitado no
  // mesmo lote não deixa pendente preso — seq força o layout effect
  // e targetZoom impede aplicar sobre layout ainda não commitado.
  assert.match(comics, /const \[focalSeq, setFocalSeq\] = useState\(0\);/);
  assert.match(comics, /targetZoom: number;/);
  assert.match(comics, /pendingFocalRef\.current = pending;\s*\n\s*setZoom\(nextZoom\);\s*\n\s*setFocalSeq\(\(value\) => value \+ 1\);/);
  assert.match(comics, /if \(pending\.targetZoom !== zoom\) return;/);
  assert.match(comics, /\}, \[zoom, focalSeq, applyFocal\]\);/);
  assert.match(comics, /pendingFocalRef\.current\.targetZoom === zoomRef\.current/);
  assert.match(comics, /queueZoomWithFocal\(nextZoom, pending\);/);
});

test('Google rodada 8: duplo fallback/graça retorno, guarda StreamTape, baseline desestacionar, zoomBy rápido', () => {
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');
  const comics = fs.readFileSync(path.join(root, 'src/pages/ComicsPage.tsx'), 'utf8');

  // 1) Duplo fallback/graça retorno: gesto e watchdog compartilham
  // a guarda 1x por epoch — vencendo juntos na graça de retorno
  // (offline/oculto) ou no fim da graça MSE, só um silentFallback
  // sai pelo frame morto. Adiamento do gesto estica o prazo dele,
  // senão o watchdog saía do hold e julgava junto na volta.
  assert.match(modal, /const startupFallbackFiredFrameRef = useRef\(""\);/);
  assert.match(modal, /const fireStartupFallbackOnce = useCallback\(\(frameKey: string\) => \{\s*\n\s*if \(startupFallbackFiredFrameRef\.current === frameKey\) return false;\s*\n\s*startupFallbackFiredFrameRef\.current = frameKey;\s*\n\s*void silentFallbackRef\.current\(\);/);
  assert.match(modal, /Sem reprodução mesmo após gesto do usuário\. Acionando fallback\."\);[\s\S]*?fireStartupFallbackOnce\(gestureFrameKey\);/);
  assert.match(modal, /const fireWatchdogFallback = \(\) => \{[\s\S]*?fireStartupFallbackOnce\(frameClockKey\);/);
  assert.match(modal, /gestureGraceUntilRef\.current = Date\.now\(\) \+ mseGraceRemainingMs;/);
  assert.match(modal, /gestureGraceUntilRef\.current = Date\.now\(\) \+ STARTUP_WATCHDOG_REARM_MS \+ STARTUP_WATCHDOG_RETURN_GRACE_MS;/);
  assert.match(modal, /gestureGraceUntilRef\.current = Date\.now\(\) \+ STARTUP_WATCHDOG_RETURN_GRACE_MS;/);

  // 2) StreamTape guarda: __piMseNative sobe ANTES do diagnóstico,
  // do destroy e do load (igual ao MixDrop) — reentrada síncrona do
  // destroy não duplica diagnóstico nem recarrega o src.
  const guardAt = routes.indexOf('window.__piMseNative = true;');
  const diagnosticAt = routes.indexOf('reportDiagnostic(diagnosticReason(reason), true);');
  const destroyAt = routes.indexOf('window.__piMseEngine.destroy();');
  assert.ok(guardAt > 0 && guardAt < diagnosticAt && guardAt < destroyAt,
    'guarda do StreamTape antes de diagnóstico/destroy');
  assert.match(routes, /clearMseDeadline\(\);\s*\n\s*if \(window\.__piMseNative\) return;/);
  assert.equal((routes.match(/window\.__piMseNative = true;/g) || []).length, 1,
    'guarda sobe uma vez só no mseNative');

  // 3) Baseline desestacionar: progresso feito estacionado prova
  // reprodução antes do reset da baseline (playing perdido em aba
  // oculta/offline não vira mse_timeout na volta) e alvo de seek
  // já pousado/falho não entra na baseline nova, nos dois wrappers.
  for (const src of [routes, mixdrop]) {
    assert.match(src, /var parkedDeltaSec = parkedCur - mseDeadlineLastTime;/);
    assert.match(src, /parkedDeltaSec > 0\.25 && parkedDeltaSec <= parkedElapsedSec \* 2 \+ 0\.5/);
  }
  assert.match(routes, /if \(!v\.paused && !v\.seeking && parkedDeltaSec/);
  assert.match(routes, /hasEverPlayed = true;\s*\n\s*clearMseDeadline\(\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*mseDeadlineRearms = 0;/);
  assert.match(routes, /mseDeadlineLastTime = Math\.max\(parkedCur, \(v\.seeking \|\| v\.readyState < 1\) \? \(initialSeek \|\| 0\) : 0\);/);
  assert.match(mixdrop, /if \(!video\.paused && !video\.seeking && pendingSeekTarget === null && parkedDeltaSec/);
  assert.match(mixdrop, /attachPlayed = true;\s*\n\s*playbackEverStarted = true;/);
  assert.match(mixdrop, /var parkedTarget = pendingSeekTarget !== null/);
  assert.match(mixdrop, /mseDeadlineLastTime = Math\.max\(parkedCur, parkedTarget\);/);

  // 4) zoomBy rápido: base é o alvo pendente ainda não commitado —
  // dois +0,25 antes do re-render somam 0,5, toque duplo alterna e
  // pinça não volta ao zoom velho. Botão 100% idem.
  assert.match(comics, /const effectiveZoom = useCallback\(\s*\n\s*\(\) => pendingFocalRef\.current\?\.targetZoom \?\? zoomRef\.current,/);
  assert.match(comics, /zoomAtPoint\(effectiveZoom\(\) \+ delta,/);
  assert.match(comics, /zoomAtPoint\(effectiveZoom\(\) > 1 \? 1 : 2, x, y\);/);
  assert.match(comics, /zoom: effectiveZoom\(\),/);
  assert.match(comics, /zoomBy\(1 - effectiveZoom\(\)\)/);
  assert.ok(!/zoomAtPoint\(zoomRef\.current \+ delta/.test(comics), 'zoomBy sem base velha');
});

test('Google rodada 2: MixDrop destroy recursão, seeking baseline, fireGestureGrace pausa/vaza', () => {
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');

  // 1) MixDrop destroy recursão: guarda __piMseNative sobe ANTES do
  // destroy (igual ao StreamTape) — callback síncrono do destroy
  // (sb.abort/ms.close) reentra e enxerga o nativo, sem recursar,
  // duplicar diagnóstico nem recarregar o src. Sem elemento, o
  // destroy roda e, se o callback assumiu o nativo, não retorna
  // false (quem chamou atribuiria o src por cima).
  const nativeAt = mixdrop.indexOf('var mseNative = function (reason) {');
  const nativeBody = mixdrop.slice(nativeAt, mixdrop.indexOf('var art = new Artplayer({', nativeAt));
  const guardAt = nativeBody.indexOf('window.__piMseNative = true;');
  const postAt = nativeBody.indexOf('provider: "srv_mixdrop"');
  const destroyAfterGuardAt = nativeBody.indexOf('window.__piMseEngine.destroy();', guardAt);
  assert.ok(guardAt > 0 && guardAt < postAt && postAt < destroyAfterGuardAt,
    'guarda MixDrop antes de diagnóstico/destroy');
  assert.ok(!/clearMseDeadline\(\);\s*\n\s*if \(window\.__piMseEngine\) \{\s*\n\s*try \{ window\.__piMseEngine\.destroy\(\);/.test(nativeBody),
    'destroy não roda mais antes da guarda');
  assert.match(nativeBody, /if \(!el\) \{[\s\S]*?window\.__piMseEngine\.destroy\(\);[\s\S]*?if \(window\.__piMseNative\) return true;/);

  // 2) Falso progresso seeking: tick do deadline (não só o
  // estacionado) não prova reprodução com seek pousando/pendente —
  // currentTime já está no alvo e seek curto cabia na janela.
  assert.match(mixdrop, /if \(!video\.paused && !video\.seeking && pendingSeekTarget === null && deltaSec > 0\.25/);
  assert.match(routes, /if \(!v\.paused && !v\.seeking && deltaSec > 0\.25/);
  assert.ok(!/if \(!video\.paused && deltaSec/.test(mixdrop), 'MixDrop sem prova durante seeking');
  assert.ok(!/if \(!v\.paused && deltaSec/.test(routes), 'StreamTape sem prova durante seeking');

  // 3) fireGestureGrace pausa/vaza: pausa intencional depois do
  // gesto (ou graça pós-play) estaciona em poll esticando o prazo,
  // sem fallback por cima da pausa; return terminal zera
  // gestureGraceUntil (não vaza hold pro watchdog/frame novo) e a
  // limpeza de episódio/título/fechar zera junto do timer.
  assert.match(modal, /if \(transitionEpochRef\.current !== epoch \|\| gestureGraceFrameRef\.current !== gestureFrameKey \|\| `\$\{activeIframeUrlRef\.current \|\| \"\"\}:\$\{epoch\}` !== gestureFrameKey\) \{\s*\n\s*if \(gestureGraceFrameRef\.current === gestureFrameKey\) \{\s*\n\s*gestureGraceUntilRef\.current = 0;/);
  assert.match(modal, /if \(playbackConfirmedRef\.current \|\| healthPlaybackStartedRef\.current \|\| awaitingGestureRef\.current\) \{\s*\n\s*if \(gestureGraceFrameRef\.current === gestureFrameKey\) \{\s*\n\s*gestureGraceUntilRef\.current = 0;/);
  assert.match(modal, /const pauseResumeRemainingMs = intentionalPauseClearedAtRef\.current > 0\s*\n\s*\? 4500 - \(Date\.now\(\) - intentionalPauseClearedAtRef\.current\)/);
  assert.match(modal, /if \(hasIntentionalPause\(\) \|\| pauseResumeRemainingMs > 0\) \{\s*\n\s*const pausePollMs = hasIntentionalPause\(\) \? 5000 : pauseResumeRemainingMs \+ 50;\s*\n\s*gestureGraceUntilRef\.current = Date\.now\(\) \+ pausePollMs;\s*\n\s*gestureGraceTimerRef\.current = setTimeout\(fireGestureGrace, pausePollMs\);/);
  assert.match(modal, /gestureGraceUntilRef\.current = 0;\s*\n\s*gestureGraceFrameRef\.current = "";\s*\n\s*console\.warn\("\[VideoPlayerModal\] Sem reprodução mesmo após gesto do usuário\./);
  assert.match(modal, /clearTimeout\(gestureGraceTimerRef\.current\);\s*\n\s*gestureGraceTimerRef\.current = null;\s*\n\s*gestureGraceUntilRef\.current = 0;/);
});

test('gestureGrace timer não vaza entre frames', () => {
  // Dono da graça é o frame (url:epoch) onde o gesto nasceu.
  assert.match(modal, /const gestureGraceFrameRef = useRef\(""\);/);
  assert.match(modal, /const gestureFrameKey = `\$\{activeIframeUrlRef\.current \|\| ""\}:\$\{epoch\}`;\s*\n\s*gestureGraceFrameRef\.current = gestureFrameKey;/);

  // Troca de frame cancela o TIMER junto do prazo (antes só zerava
  // gestureGraceUntil e o timer do frame morto seguia vivo — o ramo
  // offline/oculto ressuscitava o prazo no frame novo). Gesto já
  // nascido neste frame (mesma chave) não é tocado pelo reset.
  assert.match(modal, /if \(gestureGraceFrameRef\.current !== `\$\{activeIframeUrl \|\| ""\}:\$\{frameEpoch\}`\) \{\s*\n\s*if \(gestureGraceTimerRef\.current\) clearTimeout\(gestureGraceTimerRef\.current\);\s*\n\s*gestureGraceTimerRef\.current = null;\s*\n\s*gestureGraceUntilRef\.current = 0;\s*\n\s*gestureGraceFrameRef\.current = "";\s*\n\s*\}\s*\n\s*\}, \[activeIframeUrl, frameEpoch\]\);/);

  // Ramo offline/oculto: poll recursivo confere epoch/dono antes
  // de esticar o prazo ou rearmar — frame morto não ressuscita.
  assert.match(modal, /const pollGestureReturn = \(\) => \{\s*\n\s*gestureGraceTimerRef\.current = null;\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(transitionEpochRef\.current !== epoch \|\| gestureGraceFrameRef\.current !== gestureFrameKey \|\| `\$\{activeIframeUrlRef\.current \|\| \"\"\}:\$\{epoch\}` !== gestureFrameKey\) return;/);

  // Return terminal só zera o prazo se ainda for o dono: timer velho
  // não apaga a graça de um gesto novo.
  assert.equal((modal.match(/if \(gestureGraceFrameRef\.current === gestureFrameKey\) \{\s*\n\s*gestureGraceUntilRef\.current = 0;/g) || []).length, 2,
    'epoch velho e confirmado/aguardando só zeram sendo donos');

  // Desmontar mata o timer (sem julgamento pós-fechamento).
  assert.match(modal, /useEffect\(\(\) => \(\) => \{\s*\n\s*if \(gestureGraceTimerRef\.current\) clearTimeout\(gestureGraceTimerRef\.current\);/);
});

test('Google rodada 4: graça de retorno do gesto recursiva, startupFallback por frame com reset', () => {
  // 1) Graça de retorno do gesto: poll recursivo (igual ao
  // holdWatchdog) — ainda offline/oculto reagenda o PRÓPRIO poll,
  // nunca fireGestureGrace direto; julgamento só é agendado com
  // RETURN_GRACE quando online+visível. Antes, volta em ciclo par
  // caía no fireGestureGrace sem a graça de retorno.
  assert.match(modal, /const pollGestureReturn = \(\) => \{[\s\S]*?if \(stillOffline \|\| stillHidden\) \{\s*\n(?:\s*\/\/[^\n]*\n)*\s*gestureGraceUntilRef\.current = Date\.now\(\) \+ STARTUP_WATCHDOG_REARM_MS \+ STARTUP_WATCHDOG_RETURN_GRACE_MS;\s*\n\s*gestureGraceTimerRef\.current = setTimeout\(pollGestureReturn, STARTUP_WATCHDOG_REARM_MS\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*gestureGraceUntilRef\.current = Date\.now\(\) \+ STARTUP_WATCHDOG_RETURN_GRACE_MS;\s*\n\s*gestureGraceTimerRef\.current = setTimeout\(fireGestureGrace, STARTUP_WATCHDOG_RETURN_GRACE_MS\);/);
  assert.ok(!/setTimeout\(fireGestureGrace, STARTUP_WATCHDOG_REARM_MS\)/.test(modal),
    'gesto não reagenda julgamento direto no poll de retorno');

  // 2) startupFallback chaveado por frame (url:epoch), não só
  // epoch: gesto e watchdog passam a mesma chave, e os resets de
  // frame [activeIframeUrl, frameEpoch] e de sessão
  // [season, episode, isOpen, playerTitleKey] zeram a guarda —
  // reabertura/troca de URL sem bump não bloqueia o fallback novo.
  assert.match(modal, /const startupFallbackFiredFrameRef = useRef\(""\);/);
  assert.ok(!/startupFallbackFiredEpochRef/.test(modal), 'guarda antiga só-epoch removida');
  assert.match(modal, /fireStartupFallbackOnce\(gestureFrameKey\);/);
  assert.match(modal, /fireStartupFallbackOnce\(frameClockKey\);/);
  assert.match(modal, /startupFallbackFiredFrameRef\.current = "";\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(gestureGraceFrameRef\.current !== `\$\{activeIframeUrl \|\| ""\}:\$\{frameEpoch\}`\) \{[\s\S]*?\}, \[activeIframeUrl, frameEpoch\]\);/);
  assert.match(modal, /gestureGraceFrameRef\.current = "";\s*\n(?:\s*\/\/[^\n]*\n)*\s*startupFallbackFiredFrameRef\.current = "";[\s\S]*?lastAdvanceRef\.current = \{ time: 0, at: Date\.now\(\), playing: false \};[\s\S]*?\}, \[season, episode, isOpen, playerTitleKey, clearAutoplayCandidate, setAwaitingGesture\]\);/);
});

test('Google rodada 5: reset sessão irmãos, poll zumbi, guarda gesto, elemento MixDrop', () => {
  // 1) Reset de sessão zera irmãos do reset de frame.
  assert.match(modal, /startupFallbackFiredFrameRef\.current = "";\s*\n\s*mseNativeGraceFrameRef\.current = "";\s*\n\s*mseNativeGraceUntilRef\.current = 0;\s*\n\s*intentionalPauseClearedAtRef\.current = 0;\s*\n\s*lastAdvanceRef\.current = \{ time: 0, at: Date\.now\(\), playing: false \};[\s\S]*?\}, \[season, episode, isOpen, playerTitleKey, clearAutoplayCandidate, setAwaitingGesture\]\);/);
  // 2) Poll de retorno encerra se playback confirmou/aguardando gesto, limpando a graça.
  assert.match(modal, /const pollGestureReturn = \(\) => \{[\s\S]*?if \(playbackConfirmedRef\.current \|\| healthPlaybackStartedRef\.current \|\| awaitingGestureRef\.current\) \{\s*\n\s*gestureGraceUntilRef\.current = 0;\s*\n\s*gestureGraceFrameRef\.current = "";\s*\n\s*return;\s*\n\s*\}/);
  // 3) holdWatchdog só respeita graça do gesto do próprio frame.
  assert.match(modal, /const gestureGraceRemainingMs = !playbackConfirmedRef\.current && gestureGraceFrameRef\.current === frameClockKey\s*\n\s*\? gestureGraceUntilRef\.current - nowMs\s*\n\s*: 0;/);
  // 4) MixDrop: elemento do attach vigente vence artInstance velha.
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');
  assert.match(mixdrop, /var el = mseAttachVideo \|\| \(window\.artInstance && window\.artInstance\.video\) \|\| document\.querySelector\('video'\);/);
  assert.ok(!/var el = \(window\.artInstance/.test(mixdrop), 'artInstance não pode vir primeiro');
});

test('Google rodada 6 (mensagem): pollReturn/holdWatchdog sem zumbi com playback provado', () => {
  // 1) holdWatchdog curto-circuita ANTES dos ramos de rearm quando o
  // startup já provou (confirmado ou health-started): pausa
  // intencional/renovação/offline depois de tocar não rearma poll
  // de 5s pelo filme inteiro.
  assert.match(modal, /const holdWatchdog = \(rearm: \(\) => void\) => \{\s*\n\s*const nowMs = Date\.now\(\);\s*\n\s*lastHoldWithoutRearm = false;\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(playbackConfirmedRef\.current \|\| healthPlaybackStartedRef\.current\) return true;/);
  // 2) pollReturn (irmão do pollGestureReturn) encerra no primeiro
  // tick se o playback provou enquanto offline/oculto — sem
  // rearmar o próprio poll nem agendar graça de retorno.
  assert.match(modal, /const pollReturn = \(\) => \{\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(playbackConfirmedRef\.current \|\| healthPlaybackStartedRef\.current\) return;\s*\n\s*const stillOffline/);
  // 3) Callers espelham lastHoldWithoutRearm (não só ligam): hold
  // com rearm ou curto-circuito confirmado limpa flag stale, senão
  // graça MSE futura rechecava timer já resolvido.
  assert.equal((modal.match(/mainHeldWithoutRearm = lastHoldWithoutRearm;/g) || []).length, 2,
    'main e graça de metadados espelham a flag');
  assert.equal((modal.match(/fastHeldWithoutRearm = lastHoldWithoutRearm;/g) || []).length, 1,
    'fastMeta espelha a flag');
  assert.ok(!/if \(lastHoldWithoutRearm\) (?:main|fast)HeldWithoutRearm = true;/.test(modal),
    'flag held não pode só ligar');
});


test('Google rodada 7: health no gesto, guarda frame, baseline arm, dep órfã leitor', () => {
  // 1) fireGestureGrace e pollGestureReturn encerram também com
  // startup provado só pelo health, igual aos irmãos do watchdog.
  assert.equal((modal.match(/if \(playbackConfirmedRef\.current \|\| healthPlaybackStartedRef\.current \|\| awaitingGestureRef\.current\)/g) || []).length, 2);
  // 2) fireGestureGrace confere dono + URL atual (troca sem bump) e
  // casa a graça MSE pela chave do gesto, não remontando da URL atual.
  assert.match(modal, /if \(transitionEpochRef\.current !== epoch \|\| gestureGraceFrameRef\.current !== gestureFrameKey \|\| `\$\{activeIframeUrlRef\.current \|\| ""\}:\$\{epoch\}` !== gestureFrameKey\)/);
  assert.match(modal, /const mseGraceRemainingMs = mseNativeGraceFrameRef\.current === gestureFrameKey/);
  assert.ok(!/const mseGraceFrameKey =/.test(modal));
  // 3) armMseDeadline não zera baseline antes do seek pousar nos
  // dois wrappers (pending/seeking/sem metadados preserva o alvo).
  const mixdrop = fs.readFileSync(path.join(root, 'server/routes/mixdrop.ts'), 'utf8');
  assert.match(mixdrop, /var armTarget = pendingSeekTarget !== null\s*\n\s*\? pendingSeekTarget\s*\n\s*: \(\(video\.seeking \|\| video\.readyState < 1\) \? \(initialResumeAt \|\| 0\) : 0\);\s*\n\s*mseDeadlineLastTime = Math\.max\(cur, armTarget\);/);
  assert.match(routes, /mseDeadlineLastTime = Math\.max\(cur, \(v\.seeking \|\| v\.readyState < 1\) \? \(initialSeek \|\| 0\) : 0\);/);
  assert.ok(!/mseDeadlineLastTime = cur;/.test(mixdrop));
  assert.ok(!/mseDeadlineLastTime = cur;/.test(routes));
  // 4) Efeito imersivo do leitor roda só na montagem: sem dep
  // órfã showControls remontando StatusBar/foco.
  const comics = fs.readFileSync(path.join(root, 'src/pages/ComicsPage.tsx'), 'utf8');
  assert.match(comics, /void StatusBar\.show\(\)\.catch\(\(\) => undefined\);\s*\n\s*\};\s*\n\s*\}, \[\]\);/);
});
