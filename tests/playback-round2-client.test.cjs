// Rodada 2 de bugs de reprodução — Frente A (cliente player).
// Autoplay bloqueado, stall sem status, loop de reload e deadlines.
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

test('autoplay bloqueado: pronto e pausado antes de confirmar', () => {
  const base = { paused: true, durationSec: 3600, readyState: 4, buffering: false, playbackConfirmed: false };
  assert.equal(rec.isAutoplayBlockedStatus(base), true);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, readyState: 2 }), true);
  // Rodada 3: só metadados (readyState 1, preload sem gesto nunca
  // chega a 2) também é bloqueio, com confirmação mais longa.
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, readyState: 1 }), true);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, readyState: 0 }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, buffering: true }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, durationSec: 0 }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, paused: false }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, paused: undefined }), false);
  // Depois de confirmar, pausa é do usuário — nunca "aguardando gesto".
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, playbackConfirmed: true }), false);
  assert.equal(rec.isAutoplayBlockedMessage('WATCHPLAY_AUTOPLAY_BLOCKED'), true);
  assert.equal(rec.isAutoplayBlockedMessage('WATCHPLAY_STATUS'), false);
});

test('watchdog segura aguardando gesto, mas não depois de confirmar', () => {
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: true, playbackConfirmed: false }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: true, playbackConfirmed: true }), false);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false }), false);
});

test('stall sem status: probe, nudge e só então fallback', () => {
  const base = { paused: false, documentHidden: false, externalPlayer: false };
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 0, actionsTaken: 0 }), 'probe');
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 1000, actionsTaken: 1 }), null);
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 8000, actionsTaken: 1 }), 'nudge');
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 17999, actionsTaken: 2 }), null);
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 18000, actionsTaken: 2 }), 'fallback');
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 999999, actionsTaken: 3 }), null);
  // Nunca pune pausa do usuário, aba oculta ou player externo.
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 999999, actionsTaken: 0, paused: true }), null);
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 999999, actionsTaken: 0, documentHidden: true }), null);
  assert.equal(rec.nextSyncStaleAction({ ...base, elapsedMs: 999999, actionsTaken: 0, externalPlayer: true }), null);
});

test('loop toca ~1s e morre: orçamento por janela corta o reload', () => {
  let state = rec.createReloadBudget();
  const key = 'tv:1:1:2:srv_byse';
  // Ciclo do bug: confirma 1s, morre, reload — repete a cada poucos segundos.
  let now = 1_000_000;
  const verdicts = [];
  for (let i = 0; i < 5; i++) {
    const d = rec.decideSameServerReload(state, { key, nowMs: now });
    state = d.state;
    verdicts.push(d.allowed);
    now += 4000;
  }
  assert.deepEqual(verdicts, [true, true, false, false, false]);
  // Fora da janela, volta a ter retry.
  const later = rec.decideSameServerReload(state, { key, nowMs: now + rec.SAME_SERVER_RELOAD_WINDOW_MS });
  assert.equal(later.allowed, true);
  // Outra identidade/servidor tem orçamento próprio.
  const other = rec.decideSameServerReload(state, { key: 'tv:1:1:2:srv_mixdrop', nowMs: now });
  assert.equal(other.allowed, true);
});

test('reprodução sustentada limpa o orçamento; soluço curto não', () => {
  let state = rec.createReloadBudget();
  const key = 'movie:9:srv_vip';
  state = rec.decideSameServerReload(state, { key, nowMs: 0 }).state;
  state = rec.decideSameServerReload(state, { key, nowMs: 1000 }).state;
  assert.equal(rec.decideSameServerReload(state, { key, nowMs: 2000 }).allowed, false);
  const short = rec.noteSustainedPlayback(state, { key, continuousPlayMs: 1000 });
  assert.equal(rec.decideSameServerReload(short, { key, nowMs: 3000 }).allowed, false);
  const sustained = rec.noteSustainedPlayback(state, { key, continuousPlayMs: rec.SUSTAINED_PLAYBACK_MS });
  assert.equal(rec.decideSameServerReload(sustained, { key, nowMs: 3000 }).allowed, true);
});

test('deadline: aborta no prazo, pai aborta antes, clear desarma', async () => {
  const fast = rec.createDeadlineSignal(5);
  assert.equal(fast.signal.aborted, false);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(fast.signal.aborted, true);
  assert.equal(fast.timedOut(), true);
  fast.clear();

  const parent = new AbortController();
  const child = rec.createDeadlineSignal(60_000, parent.signal);
  parent.abort();
  assert.equal(child.signal.aborted, true);
  assert.equal(child.timedOut(), false);
  child.clear();

  const cleared = rec.createDeadlineSignal(5);
  cleared.clear();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cleared.signal.aborted, false);

  assert.ok(rec.CLIENT_LOOKUP_DEADLINE_MS.extract > 0);
  assert.ok(rec.CLIENT_LOOKUP_DEADLINE_MS.subtitles > 0);
  assert.ok(rec.CLIENT_LOOKUP_DEADLINE_MS.catalogue > 0);
});

test('wiring modal: gesto retoma mesma fonte, watchdog segura, orçamento no fallback', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /isAutoplayBlockedStatus\(/);
  assert.match(modal, /shouldHoldStartupWatchdog\(/);
  assert.match(modal, /awaitingGesture=\{awaitingGesture\}/);
  assert.match(modal, /onGesturePlay=\{handleGesturePlay\}/);
  // Gesto manda PLAY no frame atual, sem recarregar URL/trocar servidor.
  const gesture = modal.slice(modal.indexOf('const handleGesturePlay'), modal.indexOf('const handleGesturePlay') + 2800);
  assert.match(gesture, /postMessage\(\{ type: "PLAY" \}/);
  assert.doesNotMatch(gesture, /handleServerSwitch|setActiveIframeUrl/);
  assert.match(gesture, /GESTURE_PLAY_GRACE_MS/);
  // Orçamento aplicado no retry do mesmo servidor e limpo ao sustentar.
  assert.match(modal, /decideSameServerReload\(reloadBudgetRef\.current/);
  assert.match(modal, /noteSustainedPlayback\(reloadBudgetRef\.current/);
  // Extract com deadline.
  assert.match(modal, /createDeadlineSignal\(CLIENT_LOOKUP_DEADLINE_MS\.extract\)/);
  assert.match(modal, /extract-player\?url=\$\{encodeURIComponent\(cleanUrl\)\}`, \{ signal: deadline\.signal \}/);
});

test('wiring capa: botão de play sobre a capa, sem spinner aguardando gesto', () => {
  const overlay = read('src/components/player/ModalLoadingOverlay.tsx');
  assert.match(overlay, /awaitingGesture/);
  assert.match(overlay, /Toque para reproduzir/);
  assert.match(overlay, /onClick=\{onGesturePlay\}/);
  assert.match(overlay, /!awaitingGesture && shouldShowTransitionSpinner/);
  assert.match(overlay, /CoverBackdrop/);
});

test('wiring skin: isSyncStale consumido com orçamento', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /nextSyncStaleAction\(/);
  assert.match(skin, /sync_stale_unrecoverable/);
  assert.match(skin, /if \(!isSyncStale \|\| watchPartyGuest \|\| activeServerKey === "srv_download"\)/); // guest nao recupera
});

test('wiring deadlines: legenda e catálogo de fileId', () => {
  const sub = read('src/hooks/useSubtitleLookup.ts');
  assert.match(sub, /createDeadlineSignal\(CLIENT_LOOKUP_DEADLINE_MS\.subtitles, controller\.signal\)/);
  assert.match(sub, /deadline\.timedOut\(\)/);
  const cat = read('src/services/encontreiCatalog.ts');
  assert.match(cat, /createDeadlineSignal\(CLIENT_LOOKUP_DEADLINE_MS\.catalogue\)/);
  assert.match(cat, /fetch\(url, \{ signal: deadline\.signal \}\)/);
  // Nenhum fetch cru sem sinal sobrou no catálogo.
  assert.doesNotMatch(cat, /await fetch\(`\$\{getApiBase\(\)\}\/api\/encontrei-lookup/);
});
