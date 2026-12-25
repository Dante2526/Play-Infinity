// Itens 5-8 (2026-12-16): erro offline não cai p/ servidor online,
// "Assistir de novo" limpa o estado de fim, Live não troca de servidor
// sozinho em pausa/cast nem mantém HLS local durante cast, e o VIP não
// entra em ping-pong unmute/pause nem serve fallback HTML sem <base>.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('5: handleSilentFallback encerra no erro local quando mídia é download', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  const start = src.indexOf('const handleSilentFallback');
  const head = src.slice(start, start + 900);
  assert.match(head, /if \(isOfflineMediaRef\.current\) \{[\s\S]*?setError\("Não foi possível reproduzir o arquivo baixado\. Pode estar corrompido\."\);[\s\S]*?return;/);
  // guard antes de qualquer troca de servidor da cascata
  assert.ok(head.indexOf('isOfflineMediaRef.current') < src.indexOf('manualSwitchReturnRef.current;', start));
});

test('5: erro local_video_error não passa por transição/retry/fallback online', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  const branch = src.slice(src.indexOf('event.data.type === "STREAM_DISCONNECTED"'));
  const guardAt = branch.indexOf('event.data.reason === "local_video_error"');
  assert.ok(guardAt > 0);
  assert.ok(guardAt < branch.indexOf('JANELA DE TRANSIÇÃO'));
  assert.match(branch.slice(guardAt, guardAt + 400), /setError\("Não foi possível reproduzir o arquivo baixado/);
});

test('5 irmãos: retry manual remonta arquivo, resume watchdog e bloqueio não agem no offline', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  assert.match(src, /(?<!\!)\bif \(isOfflineMediaUrl\) \{[\s\S]{0,600}handleExtract\(urlInput\);\s*return;\s*\}/);
  const arm = src.slice(src.indexOf('const armResumeWatchdog'));
  assert.match(arm.slice(0, 400), /if \(isOfflineMediaRef\.current\) return;/);
  const blocked = src.slice(src.indexOf('blockedServerKeys.size === 0'));
  assert.match(blocked.slice(0, 400), /if \(isOfflineMediaRef\.current\) return;/);
});

test('6: Assistir de novo limpa handledEndedKey e irmãos do estado de fim', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  const replay = src.slice(src.indexOf('Assistir de novo') - 1600, src.indexOf('Assistir de novo'));
  assert.match(replay, /handledEndedKeyRef\.current = "";/);
  assert.match(replay, /lastSeekBackRef\.current = \{ at: Date\.now\(\), remainingSec: lastKnownDurationRef\.current \};/);
  assert.match(replay, /countdownDismissedForRef\.current = "";/);
  assert.match(replay, /setNextCardLatchKey\(""\);/);
  assert.match(replay, /setAutoplayCountdown\(null\);/);
});

test('7: troca automática Live barrada com cast ativo (manual/zap fora dela)', () => {
  const src = read('src/components/LivePlayerModal.tsx');
  const sw = src.slice(src.indexOf('const switchToNextServer = useCallback'));
  assert.match(sw.slice(0, 2000), /if \(castActiveRef\.current\) return;/);
  assert.match(src, /if \(userPausedRef\.current \|\| castActiveRef\.current\) return;/); // online
});

test('7: timers de sintonia/stall adiam em pausa/cast em vez de trocar', () => {
  const src = read('src/components/LivePlayerModal.tsx');
  const initial = src.slice(src.indexOf('checkInitialTimeout'));
  assert.match(initial.slice(0, 500), /if \(userPausedRef\.current \|\| castActiveRef\.current \|\| watchdogHeld\(\)\) \{\s*initialTimeoutServerSwitchTimer = setTimeout\(checkInitialTimeout, 5000\);/);
  const stall = src.slice(src.indexOf('checkBufferStall'));
  assert.match(stall.slice(0, 500), /if \(userPausedRef\.current \|\| castActiveRef\.current \|\| watchdogHeld\(\)\) \{\s*bufferStallTimer = setTimeout\(checkBufferStall, 5000\);/);
  // recovery não religa download local durante cast
  const recovery = src.slice(src.indexOf('const attemptWaitingRecovery'));
  assert.match(recovery.slice(0, 500), /if \(castActiveRef\.current\) return;/);
});

test('7: cast não cria/mantém HLS local e encerrar remonta o player local', () => {
  const src = read('src/components/LivePlayerModal.tsx');
  // efeito do player retorna cedo com cast (sem new Hls/dash/src)
  const effect = src.slice(src.indexOf('if (castActiveRef.current) {\n      setIsLoading(false);'));
  assert.ok(effect.length > 0);
  assert.ok(src.indexOf('if (castActiveRef.current) {\n      setIsLoading(false);') < src.indexOf('const startHls'));
  // entrar no cast para o load atual; sair remonta via nonce
  assert.match(src, /hlsRef\.current\?\.stopLoad\(\)/);
  // Encerrar o cast: a pausa era do cast, não do usuário — limpa
  // userPausedRef ANTES do reloadNonce, senão o player local remonta
  // pausado e nunca retoma (auditoria 10, item 5).
  assert.match(src, /if \(wasCastActive\) \{[\s\S]{0,400}userPausedRef\.current = false;\s*\n\s*setReloadNonce\(\(n\) => n \+ 1\);/);
  // probe de embed morto reavalia ao encerrar o cast
  const probe = read('src/hooks/useEmbedProbe.ts');
  assert.match(probe, /if \(castActive\) return;/);
  assert.match(probe, /switchToNextServer, castActive\]/);
  assert.match(src, /manualOverrideIndexRef: manualEmbedOverrideRef,\s*castActive,/);
});

test('8: tryUnmute tem _unmuteBlocked e detecta pausa punida pelo navegador', () => {
  const src = read('server/routes/myembedRoutes.ts');
  assert.match(src, /var _unmuteBlocked = false;/);
  const fn = src.slice(src.indexOf('function tryUnmute()'));
  assert.match(fn.slice(0, 300), /if \(_userVolumeControl \|\| _unmuteBlocked\) return;/);
  assert.match(fn.slice(0, 1600), /_unmuteBlocked = true;[\s\S]*?v\.muted = true;/);
  assert.match(fn.slice(0, 1600), /_userPauseIntent/);
  // catches de play com som também fecham o loop
  assert.ok((src.match(/_unmuteBlocked = true;/g) || []).length >= 3);
  // gesto real da skin continua desmutando (SET_MUTED não consulta a flag)
  const setMuted = src.slice(src.indexOf('case "SET_MUTED":'));
  assert.doesNotMatch(setMuted.slice(0, 300), /_unmuteBlocked/);
});

test('8: fallback HTML serve <base> da origem e legenda nossa absolutizada', () => {
  const src = read('server/routes/myembedRoutes.ts');
  assert.match(src, /let htmlSourceOrigin = "https:\/\/playerflix\.ink";/);
  assert.match(src, /htmlSourceOrigin = "https:\/\/myembed\.biz";/);
  assert.match(src, /const baseTag = `<base href="\$\{htmlSourceOrigin\}\/">`;/);
  assert.match(src, /playerHtml\.replace\(\/<base\[\^>\]\*>\/gi, ''\)/);
  assert.match(src, /tag \+ baseTag \+ shieldScript/);
  // legenda /api/... não resolve contra o base do upstream: absolutiza
  // contra a NOSSA origem e só aceita http(s) same-origin (javascript:/
  // data:/origem externa de postMessage recusados) nos dois wrappers.
  assert.ok((src.match(/new URL\(e\.data\.url, window\.__PI_OWN_ORIGIN__ \|\| window\.location\.origin\)/g) || []).length >= 2);
  assert.ok((src.match(/_subUrl\.origin !== \(window\.__PI_OWN_ORIGIN__ \|\| window\.location\.origin\)/g) || []).length >= 2);
  assert.ok((src.match(/URL\.createObjectURL/g) || []).length >= 2, 'legenda entra via Blob (origem opaca)');
  assert.doesNotMatch(src, /window\.location\.origin \+ e\.data\.url/);
});
