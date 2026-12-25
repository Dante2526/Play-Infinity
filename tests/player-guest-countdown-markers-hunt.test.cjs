// Caçada player/marcadores/resume/legendas/watch-party-guest:
// helpers puros reais + wiring (source) dos gates.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('countdown congela em buffering e deriva remaining/rate', () => {
  const m = loadProduction('src/services/nextEpisodeTransition.ts', [
    'COUNTDOWN_LEAD_SECONDS', 'REARM_REMAINING_SECONDS', 'isValidDuration',
    'remainingSeconds', 'shouldStartCountdown', 'shouldFreezeCountdown',
    'countdownSecondsForRemaining', 'shouldRearmDismissedCountdown',
  ]);
  assert.equal(m.shouldFreezeCountdown({ buffering: true }), true);
  assert.equal(m.shouldFreezeCountdown({ paused: false, buffering: false }), false);
  assert.equal(m.shouldStartCountdown({
    currentTime: 990, duration: 1000, autoplayNext: true,
    alreadyCounting: false, dismissed: false, hasTarget: true, buffering: true,
  }), false);
  // 10s de vídeo a 0,5x = 20s de parede; a 2x = 5s. Créditos idem.
  assert.equal(m.countdownSecondsForRemaining({ remainingSec: 10, playbackRate: 0.5 }), 20);
  assert.equal(m.countdownSecondsForRemaining({ remainingSec: 10, playbackRate: 2 }), 5);
  assert.equal(m.countdownSecondsForRemaining({ remainingSec: 120, playbackRate: 0.5, inCredits: true }), 20);
  assert.equal(m.countdownSecondsForRemaining({ remainingSec: 3, playbackRate: 1 }), 3);
  // Cancelar só rearma faltando >30s (rewind curto não desfaz).
  assert.equal(m.shouldRearmDismissedCountdown(20), false);
  assert.equal(m.shouldRearmDismissedCountdown(31), true);
  assert.equal(m.shouldRearmDismissedCountdown(null), false);
});

test('cache de marcadores só reusa na mesma duração (±15s)', () => {
  const m = loadProduction('src/services/creditsMarker.ts', [
    'CREDITS_MARKER_DURATION_TOLERANCE_SEC', 'isMarkerCacheDurationCompatible',
  ]);
  assert.equal(m.isMarkerCacheDurationCompatible(1400, 1415), true);
  assert.equal(m.isMarkerCacheDurationCompatible(1400, 1416), false);
  assert.equal(m.isMarkerCacheDurationCompatible(1400, 1200), false);
  assert.equal(m.isMarkerCacheDurationCompatible(null, 1400), false); // legado = miss
  assert.equal(m.isMarkerCacheDurationCompatible(1400, 0), true); // sem duração não julga
  const src = read('src/services/creditsMarker.ts');
  assert.match(src, /sourceDurationSec: Number\.isFinite\(query\.durationSec\)/);
  assert.match(src, /if \(!isMarkerCacheDurationCompatible\(entry\.sourceDurationSec, query\.durationSec\)\) return undefined;/);
});

test('offset grande/zero do episódio não apaga o da temporada', () => {
  const m = loadProduction('src/utils/subtitleSync.ts', [
    'MAX_SEASON_PROPAGATED_OFFSET_SECONDS', 'shouldPropagateOffsetToSeason',
    'decideSeasonOffsetWrite',
  ]);
  assert.equal(m.decideSeasonOffsetWrite(2), 'propagate');
  assert.equal(m.decideSeasonOffsetWrite(10), 'keep');
  assert.equal(m.decideSeasonOffsetWrite(0), 'keep');
  assert.equal(m.decideSeasonOffsetWrite(0, { explicitSeasonReset: true }), 'clear');
  assert.doesNotMatch(read('src/hooks/useSubtitleCues.ts'),
    /else \{\s*localStorage\.removeItem\(subtitleSeasonOffsetKey\);/);
});

test('voltar: overlay > expandido > player, LIFO dentro da prioridade', () => {
  const m = loadProduction('src/utils/playerShellState.ts', [
    'BACK_PRIORITY_RANK', 'backInterceptors', 'registerBackInterceptor',
    'runBackInterceptors',
  ]);
  const order = [];
  // Overlay registrado ANTES de expandir (caso do bug): expandido
  // registrado depois não pode vencer.
  const offOverlay = m.registerBackInterceptor(() => { order.push('overlay'); return true; });
  const offExpanded = m.registerBackInterceptor(() => { order.push('expanded'); return true; }, 'expanded');
  assert.equal(m.runBackInterceptors(), true);
  assert.deepEqual(order, ['overlay']);
  offOverlay();
  assert.equal(m.runBackInterceptors(), true);
  assert.deepEqual(order, ['overlay', 'expanded']);
  offExpanded();
  assert.equal(m.runBackInterceptors(), false);
});

test('buffering sem avanço: nudge 45s, fallback 60s, com orçamento', () => {
  const m = loadProduction('src/utils/playerShellState.ts', [
    'BUFFERING_STALL_NUDGE_MS', 'BUFFERING_STALL_FALLBACK_MS',
    'decideBufferingStallAction',
  ]);
  const base = { paused: false, online: true };
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 44_000, actionsTaken: 0 }), null);
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 45_000, actionsTaken: 0 }), 'nudge');
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 59_000, actionsTaken: 1 }), null);
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 60_000, actionsTaken: 1 }), 'fallback');
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 90_000, actionsTaken: 2 }), null);
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 90_000, actionsTaken: 0, guest: true }), null);
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 90_000, actionsTaken: 0, online: false }), null);
  assert.equal(m.decideBufferingStallAction({ ...base, bufferingMs: 90_000, actionsTaken: 0, paused: true }), null);
});

test('legenda escala pelo container no mini/PiP', () => {
  const m = loadProduction('src/utils/subtitleAppearance.ts', [
    'FONT_SIZES', 'BACKGROUNDS', 'DEFAULT_SUBTITLE_APPEARANCE',
    'sanitizeSubtitleAppearance', 'FONT_SIZE_CSS', 'FONT_SIZE_FACTOR',
    'subtitleFontSizeCss',
  ]);
  const medium = { fontSize: 'medium', background: 'none' };
  assert.equal(m.subtitleFontSizeCss(medium, 320), '14px');
  assert.equal(m.subtitleFontSizeCss(medium, 1280), 'clamp(18px, 3vw, 32px)');
  assert.equal(m.subtitleFontSizeCss(medium, null), 'clamp(18px, 3vw, 32px)');
  assert.equal(m.subtitleFontSizeCss({ fontSize: 'xxlarge', background: 'none' }, 320), '27px');
});

test('restart explícito só confirma perto do início', () => {
  const m = loadProduction('src/services/playbackHistory.ts', [
    'isAbruptProgressRegression', 'isConfirmedRestartSave',
  ]);
  assert.equal(m.isConfirmedRestartSave(1200, 30), true);
  assert.equal(m.isConfirmedRestartSave(1200, 1190), false); // fonte ignorou o seek
  assert.equal(m.isConfirmedRestartSave(1200, 600), false);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /initialTime === 0 && savedItem && !savedItem\.completed/);
  assert.match(modal, /markExplicitRestartIntent\(\{/);
});

test('guest: gate único de transporte na skin + picker do modal', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /const canControlTransport = !watchPartyGuest;/);
  assert.match(skin, /if \(isLocked \|\| watchPartyGuestRef\.current\) return;\s*\n\s*pausedByWakeRef/);
  assert.match(skin, /if \(isLocked \|\| watchPartyGuestRef\.current \|\| !isFiniteSec\(playerStatus\.currentTime\)/);
  assert.match(skin, /if \(watchPartyGuestRef\.current\) return desiredPlaybackRateRef\.current;/);
  assert.match(skin, /onServerChange=\{canControlTransport && onServerChange/);
  assert.match(skin, /onEpisodeChange=\{onEpisodeChange \? \(e\) => \{ if \(!canControlTransport\) return;/);
  assert.match(skin, /observation\.shouldAutoSkip && observation\.autoSkipTarget && !watchPartyGuestRef\.current/);
  assert.match(skin, /const applyPiPPlay = \(\) => \{\s*\n\s*if \(watchPartyGuestRef\.current\) return;/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /\{watchParty\.role !== "guest" && <ModalSeasonEpisodePicker/);
});

test('teclado: espaço nativo em botão focado + overlay do modal', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /document\.activeElement\?\.tagName === "BUTTON"\) return;/);
  assert.match(skin, /showShortcutsHelp \|\| modalOverlayOpen\) return;/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /modalOverlayOpen=\{Boolean\(autoplayCountdown \|\| showEndScreen \|\| watchPartyUi\.open\)\}/);
});

test('troca de servidor: validar antes, no-op mesma chave, pausa, retorno, skeleton', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const start = modal.indexOf('const handleServerSwitch');
  const head = modal.slice(start, start + 4200);
  // Validação/no-op antes do epoch (mutação).
  assert.ok(head.indexOf('if (!srv) return;') < head.indexOf('++serverSelectionEpochRef'));
  assert.match(head, /serverKey === selectedServerKeyRef\.current && !errorRef\.current/);
  // Troca MANUAL é intenção de assistir (Near, 2026-12-25: escolheu
  // StreamTape pausado e ficou esperando o play): fonte nova autoplaya.
  // Fallback automático segue respeitando pausa intencional/pausado;
  // guest com host pausado não autoplaya por cima da sala.
  assert.match(head, /const wasPausedManual = automatic\s*\n\s*\? hasIntentionalPause\(\) \|\| \(pausedAtRef\.current !== null && hasPlayedRef\.current\)\s*\n\s*: watchPartyPaused;/);
  // Registro da fonte nova no pending; o intencional anterior não vaza.
  assert.match(modal, /pendingManualPauseRef\.current = wasPausedManual\s*\n\s*\? \{ identity: healthIdentityRef\.current, serverKey, requestedAtMs: Date\.now\(\), lastSentAtMs: 0 \}\s*\n\s*: null;\s*\n(?:\s*\/\/[^\n]*\n)*\s*intentionalPauseRef\.current = null;\s*\n\s*setPausedReady\(false\);/);
  assert.match(head, /if \(startupWasPending\) setStartupVerifiedIdentity\(healthIdentityRef\.current\);/);
  assert.match(modal, /pendingManualPauseRef\.current = wasPausedManual/);
  assert.match(modal, /manualSwitchReturnRef\.current = null;\s*\n\s*fallbackAttemptsRef\.current\.add\(selectedServerKey\);/);
  assert.match(modal, /state: 'available' as const,\s*\n\s*checkedAt: Date\.now\(\),/);
  assert.match(modal, /lastConfirmedServerRef\.current = \{/);
});

test('download disfarçado: blob vira srv_download no modal/seletor', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /setSelectedServerKey\("srv_download"\);\s*\n\s*setUrlInput\(defaultUrl\);/);
  assert.match(modal, /activeServerKey=\{isOfflineMediaUrl \? "srv_download" : selectedServerKey\}/);
  assert.match(modal, /serversList=\{isOfflineMediaUrl \|\| selectedServerKey === "srv_download"/);
  assert.match(modal, /offlineNextEpisode=\{isSeries && \(isOfflineMediaUrl \|\|/);
});

test('PiP mantém só o cue; concluído vira Assistido; autoplay-off sem tela de fim', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /if \(isNativePiP\) \{/);
  assert.match(skin, /markEpisodeWatched\(watchedId, snap\.season, snap\.episode, true, snap\.profileId\)/);
  const drawer = read('src/components/player/EpisodeDrawer.tsx');
  assert.match(drawer, /if \(isResumeCompleted\(entry\)\) \{\s*\n\s*return \{ watched: true/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.doesNotMatch(modal, /setAutoplayCountdown\(null\); setShowEndScreen\(true\); \}\} className="mt-2/);
  assert.match(modal, /isNativePiP=\{isNativePiP\}/);
});
