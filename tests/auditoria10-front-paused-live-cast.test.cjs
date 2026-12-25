// Auditoria 10 (frontend): troca manual pausada, micro-stall Live,
// cast Live externo, stale pós-pausa, MediaSession Live e undo skip.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let rec;
before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({ stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  };
  rec = await load('src/services/playbackRecovery');
});
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('item 3: pausa intencional pronta não é autoplay bloqueado nem fallback', () => {
  assert.equal(rec.isIntentionalPausedReady({ paused: true, durationSec: 3600, intentionalPause: true }), true);
  assert.equal(rec.isIntentionalPausedReady({ paused: true, durationSec: 0, intentionalPause: true }), false);
  assert.equal(rec.isIntentionalPausedReady({ paused: false, durationSec: 3600, intentionalPause: true }), false);
  assert.equal(rec.isIntentionalPausedReady({ paused: true, durationSec: 3600, intentionalPause: false }), false);
  assert.equal(rec.isIntentionalPausedReady({ paused: true, durationSec: NaN, intentionalPause: true }), false);

  const blocked = { paused: true, durationSec: 3600, readyState: 4, buffering: false, playbackConfirmed: false };
  // Resume inicial sem pausa intencional: capa de gesto segue valendo.
  assert.equal(rec.isAutoplayBlockedStatus(blocked), true);
  assert.equal(rec.isAutoplayBlockedStatus({ ...blocked, intentionalPause: true }), false);

  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false, intentionalPausedReady: true }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false, intentionalPausedReady: false }), false);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: true, playbackConfirmed: false }), true);
  // Renovação interna do wrapper (BYSE) também segura; sem ela, não.
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false, renewing: true }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false, renewing: false }), false);
  // Rodada 6: confirmado, nenhum hold de startup segura (pausa
  // depois de tocar não polla rearm pelo filme inteiro) e a graça
  // do gesto segura o watchdog até o fireGestureGrace julgar.
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: true, intentionalPause: true }), false);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: true, renewing: true }), false);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false, gestureGrace: true }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: true, gestureGrace: true }), false);
});

test('item 3: modal libera visibilidade no pausado-pronto sem fingir playback', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const ready = modal.slice(modal.indexOf('isIntentionalPausedReady({'), modal.indexOf('if (!playbackConfirmedRef.current) {', modal.indexOf('isIntentionalPausedReady({')));
  assert.match(ready, /setPlayerSkinReady\(true\)/);
  assert.match(ready, /setIsLoading\(false\)/);
  assert.match(ready, /setIframeVisible\(true\)/);
  assert.match(ready, /setPausedReady\(true\)/);
  assert.doesNotMatch(ready, /playbackConfirmedRef\.current = true/);
  // Overlay e skin enxergam o pausado-pronto (clique liberado).
  assert.match(modal, /\(\(!playbackConfirmedRef\.current && !pausedReady\) \|\| !iframeVisible\)/);
  assert.match(modal, /!iframeVisible \|\| \(!playbackConfirmedRef\.current && !pausedReady\)/);
  // Watchdog segura com pausa intencional vigente mesmo sem
  // metadados (rodada 5: pausedReady não é pré-requisito): os 3
  // timers (principal, graça +6s e sem-metadados) passam pelo MESMO
  // helper holdWatchdog — uma única definição do critério, três
  // pontos de guarda. Pausa estaciona COM rearm de 5s (play/
  // expiração volta a julgar); gesto segue sem rearm.
  assert.equal((modal.match(/intentionalPause: intentionalPause \|\| pauseResumeGraceRemainingMs > 0/g) || []).length, 1);
  // Item 7: offline/oculto também segura (sem comutar), sondando a
  // volta + graça de retorno; renewing rearma em 5s como antes.
  assert.match(modal, /const holdWatchdog = \(rearm: \(\) => void\) => \{/);
  assert.match(modal, /shouldHoldStartupWatchdog\(\{[^}]*renewing, offline, documentHidden \}\)/);
  assert.match(modal, /if \(renewing\) \{[\s\S]*?const rearmMs = mseGraceRemainingMs > 0\s*\n\s*\? Math\.min\(5000, mseGraceRemainingMs \+ 50\)\s*\n\s*: 5000;\s*\n\s*scheduleRearm\(rearm, rearmMs\);/);
  assert.match(modal, /else if \(offline \|\| documentHidden\)/);
  assert.match(modal, /scheduleRearm\(pollReturn, STARTUP_WATCHDOG_REARM_MS\)/);
  assert.match(modal, /scheduleRearm\(rearm, STARTUP_WATCHDOG_RETURN_GRACE_MS\)/);
  for (const timer of ['fireMainWatchdog', 'fireGrace', 'fireFastMeta']) {
    assert.match(modal, new RegExp(`if \\(holdWatchdog\\(${timer}\\)\\) \\{`), `${timer} guardado pelo holdWatchdog`);
  }
  assert.match(modal, /for \(const rearmTimer of rearmTimers\) clearTimeout\(rearmTimer\);/);
  // Metadata não autoplaya com pausa intencional; gesto suprimido.
  assert.match(modal, /if \(intentionalPause\) \{\s*\n\s*const target = isOfflineMediaRef\.current \? window/);
  assert.match(modal, /intentionalPause: intentionalPause \|\| pausedReadyRef\.current/);
});

test('item 3 irmãos: guest/host pausado, episódio pausado, fallback pausado', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /watchPartyHostPausedRef\.current = watchParty\.role === "guest" && watchParty\.room\?\.state\.paused === true/);
  // Guest não reaplica pausa local contra host tocando.
  assert.match(modal, /watchPartyRoleRef\.current === "guest" && !watchPartyHostPausedRef\.current/);
  // Troca manual autoplaya (Near, 2026-12-25); fallback automático
  // carrega a pausa intencional.
  assert.match(modal, /const wasPausedManual = automatic\s*\n\s*\? hasIntentionalPause\(\) \|\|/);
  // Episódio pausado carrega; avanço automático/fim/assistir-agora não.
  const capture = modal.slice(modal.indexOf('const captureEpisodeSwitchPause'), modal.indexOf('const handleEpisodeChange'));
  assert.match(capture, /watchPartyHostPausedRef\.current/);
  assert.match(capture, /nextTransitionTriggerRef\.current !== "autoplay" && !showEndScreen && !autoplayCountdown/);
  // PAUSE da skin durante loading registra intenção; PLAY limpa.
  assert.match(modal, /if \(type === "PAUSE"\) \{\s*\n\s*intentionalPauseRef\.current = \{/);
  assert.match(modal, /if \(type === "PLAY" \|\| type === "TOGGLE_PLAY"\) \{[\s\S]*?pendingManualPauseRef\.current = null;\s*\n\s*intentionalPauseRef\.current = null;/);
  // Download offline não autoplaya com pausa intencional (sem cair p/ online).
  assert.match(modal, /offlinePlayAfterSeekRef\.current = !hasIntentionalPause\(\)/);
});

test('item 4: erro não-fatal Live não aborta segmento com startLoad', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.doesNotMatch(live, /BUFFER_STALLED_ERROR/);
  assert.doesNotMatch(live, /BUFFER_NUDGE_ON_STALL/);
  // Restam só os legítimos: fatal rede, fatal mídia e recovery com prazo.
  assert.equal((live.match(/^\s*hls\.startLoad\(\);/gm) || []).length, 2);
  assert.equal((live.match(/hlsRef\.current\.startLoad\(\)/g) || []).length, 1);
  assert.match(live, /recoveryAttemptTimer = setTimeout/);
  assert.match(live, /frozenFrameInterval = setInterval/);
  // Nenhum outro startLoad no frontend VOD.
  const vod = read('src/components/VideoPlayerModal.tsx') + read('src/components/NetflixPlayerSkin.tsx');
  assert.doesNotMatch(vod, /startLoad/);
});

test('item 5: desconexão externa do cast Live limpa a pausa antes do reload', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  const block = live.slice(live.indexOf('const prevCastActiveRef'), live.indexOf('// Zap/troca de servidor'));
  const clearAt = block.indexOf('userPausedRef.current = false;');
  const reloadAt = block.indexOf('setReloadNonce((n) => n + 1);');
  assert.ok(clearAt >= 0 && reloadAt > clearAt, 'limpar userPausedRef antes do reloadNonce');
  // Irmão VOD refutado: modal/skin não têm contrato castActive/userPaused.
  const vod = read('src/components/VideoPlayerModal.tsx') + read('src/components/NetflixPlayerSkin.tsx');
  assert.doesNotMatch(vod, /subscribeCastSession|userPausedRef/);
});

test('item 10: despausar reancora o stale; healers seguem guardados', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const unpause = skin.slice(skin.indexOf('const pauseMs = pausedSinceRef.current'), skin.indexOf('if (hasEverSynced && isLongPause(pauseMs)'));
  assert.match(unpause, /if \(pauseMs > 0\) \{/);
  assert.match(unpause, /lastRealStatusAtRef\.current = now;/);
  assert.match(unpause, /setIsSyncStale\(false\);/);
  // Buffering-stall inativo pausado (nasce zerado ao despausar) e
  // guards guest/download do sync-stale intactos.
  assert.match(skin, /const active = Boolean\(playerStatus\.buffering\) && !playerStatus\.paused/);
  assert.match(skin, /if \(!isSyncStale \|\| watchPartyGuest \|\| activeServerKey === "srv_download"\)/);
});

test('item 10: MediaSession Live comanda uma vez só (pip só sem video)', () => {
  const hook = read('src/hooks/useLiveMiniPlayer.ts');
  const ms = hook.slice(hook.indexOf("ms.setActionHandler('play'"), hook.indexOf("ms.setActionHandler('nexttrack'"));
  assert.equal((ms.match(/dispatchEvent\(new CustomEvent\('pipControlAction'/g) || []).length, 2);
  assert.match(ms, /if \(video\) \{\s*\n\s*\/\/ Com <video> o comando é direto e único/);
  assert.match(ms, /\} else \{\s*\n\s*\/\/ Embed não tem <video>/);
  assert.match(ms, /if \(video\) \{\s*\n\s*video\.pause\(\);/);
});

test('item 10: undo skip negativo não sobrescreve o aviso Retornado', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const block = modal.slice(modal.indexOf('WATCHPLAY_INTRO_SKIPPED'), modal.indexOf('WATCHPLAY_UNAVAILABLE'));
  assert.match(block, /const sec = Number\(event\.data\.seconds\);/);
  assert.match(block, /sec < 0\) \{\s*\n\s*setSkipNotice\(`Retornado \(\$\{Math\.abs\(sec\)\}s\)`\);/);
  assert.doesNotMatch(block, /Abertura pulada \(\+\$\{sec\}s\)/);
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /setSkipNotice\(`Retornado \(\$\{Math\.abs\(secToRewind\)\}s\)`\);/);
});
