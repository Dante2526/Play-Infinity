// Dois cards de próximo episódio, um por situação (Near 2026-12-30):
// toggle "Auto Próx." LIGADO = só o card com barra de progresso/
// countdown, sem o card estático; DESLIGADO = só o card estático
// anunciando o próximo, sem countdown.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const skin = read('src/components/NetflixPlayerSkin.tsx');
const modal = read('src/components/VideoPlayerModal.tsx');
let transition;

before(async () => {
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './src/services/nextEpisodeTransition';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    transition = mod.exports;
  } catch {
    transition = await import(pathToFileURL(path.join(root, 'src/services/nextEpisodeTransition.ts')).href);
  }
});

const base = { countdownActive: false, latchKey: '', currentKey: '42:1:3' };

test('ligado: estático suprimido mesmo antes da conta começar (créditos/janela)', () => {
  const on = transition.decideNextEpisodeInteraction({ ...base, autoplayNext: true });
  assert.equal(on.promptSuppressed, true, 'sem card estático com toggle ligado');
  // Suprimir o estático não bloqueia avanço manual (Próx. Ep./voz/N).
  assert.equal(on.advanceBlocked, false);
  assert.equal(on.explicitNavBlocked, false);
});

test('desligado: estático livre e countdown nunca nasce', () => {
  const off = transition.decideNextEpisodeInteraction({ ...base, autoplayNext: false });
  assert.equal(off.promptSuppressed, false, 'card estático anuncia o próximo');
  // Nem nos créditos nem nos últimos segundos a conta começa desligado.
  assert.equal(transition.shouldStartCountdown({
    currentTime: 2650, duration: 2700, autoplayNext: false,
    alreadyCounting: false, dismissed: false, hasTarget: true, creditsStartSec: 2550,
  }), false);
  assert.equal(transition.shouldStartCountdown({
    currentTime: 2695, duration: 2700, autoplayNext: false,
    alreadyCounting: false, dismissed: false, hasTarget: true,
  }), false);
  // Ligado, a conta nasce nos créditos/últimos segundos (card com barra).
  assert.equal(transition.shouldStartCountdown({
    currentTime: 2550, duration: 2700, autoplayNext: true,
    alreadyCounting: false, dismissed: false, hasTarget: true, creditsStartSec: 2550,
  }), true);
});

test('cancelar a conta ligado não reabre o estático; guest segue sem card', () => {
  const cancelled = transition.decideNextEpisodeInteraction({
    ...base, autoplayNext: true, latchKey: '42:1:3',
  });
  assert.equal(cancelled.promptSuppressed, true);
  const guest = transition.decideNextEpisodeInteraction({ ...base, autoplayNext: false, guest: true });
  assert.equal(guest.promptSuppressed, true);
  assert.equal(guest.advanceBlocked, true);
});

test('wiring: modal passa autoplayNext só p/ série (filme de saga mantém estático)', () => {
  assert.match(modal, /autoplayNext: isSeries && playerPrefs\.autoplayNext,/);
  // Guarda dupla na skin (standalone/pref local também respeita).
  assert.match(skin, /showNextEpisodePrompt=\{canControlTransport && showNextEpisodePrompt && !nextEpisodePromptSuppressed && !\(isSeries && autoplayNextEnabled\)\}/);
});

test('desligar no meio: conta cancela e estático assume (latch/dispensar limpos)', () => {
  assert.match(modal, /if \(!enabled\) \{\s*\/\/ Desligar cancela a conta em curso na hora e o card[\s\S]{0,400}countdownDismissedForRef\.current = "";\s*setNextCardLatchKey\(""\);/);
  // "Não reproduzir automaticamente" idem: vira situação desligada.
  assert.match(modal, /updatePrefs\(\{ autoplayNext: false \}\); countdownDismissedForRef\.current = ""; setNextCardLatchKey\(""\); setAutoplayCountdown\(null\);/);
  // Skin limpa o dispensar interno só na virada ligado→desligado.
  assert.match(skin, /if \(wasEnabled && !autoplayNextEnabled\) setIsPromptDismissed\(false\);/);
});

test('tela de fim: religar troca p/ card countdown; desligar fica no manual', () => {
  assert.match(modal, /const enabled = e\.target\.checked; updatePrefs\(\{ autoplayNext: enabled \}\);/);
  assert.match(modal, /setAutoplayCountdown\(\{ \.\.\.t, secondsLeft: AUTOPLAY_COUNTDOWN_SECONDS, identity: nextEpisodeIdentityKey \}\); setNextCardLatchKey\(nextEpisodeIdentityKey\); setCountdownFrozenStable\(false\); setShowEndScreen\(false\);/);
  // Ended desligado segue p/ tela de fim (estático/manual), sem conta.
  assert.match(modal, /target && playerPrefsRef\.current\.autoplayNext && countdownDismissedForRef\.current !== nextEpisodeIdentityKey/);
});
