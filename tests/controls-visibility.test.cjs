// Auto-hide dos controles: 4s de inatividade, pausado/menu/buffering/foco
// TV não escondem, e o toque que mostra não esconde de novo no mesmo gesto
// (regressão: touchstart/click mostravam e o toque simples confirmado
// ~300ms depois escondia — controles piscavam ~1s, sem tempo de pausar).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const hook = read('src/hooks/useControlsVisibility.ts');
const skin = read('src/components/NetflixPlayerSkin.tsx');

test('auto-hide em 4s (não 2,8s) nos dois caminhos de agendamento', () => {
  assert.match(hook, /export const CONTROLS_AUTO_HIDE_MS = 4000;/);
  assert.equal((hook.match(/CONTROLS_AUTO_HIDE_MS\)/g) || []).length, 2);
  assert.doesNotMatch(hook, /2800|3500/);
});

test('pausado mantém controles visíveis e cancela o timer', () => {
  assert.match(hook, /if \(paused\) \{[\s\S]*?setControlsVisible\(true\);[\s\S]*?clearTimeout\(hideTimerRef\.current\)/);
});

test('menu/modal/slider/scrubbing/keepVisible bloqueiam o auto-hide', () => {
  for (const flag of [
    'isScrubbing', 'isDraggingBrightness', 'isDraggingVolume',
    'showSpeedMenu', 'showEpisodeDrawer', 'showAudioSubtitleModal',
    'keepControlsVisible',
  ]) {
    assert.ok(hook.includes(flag), flag);
  }
  assert.match(hook, /else if \(autoHideBlocked\) \{[\s\S]*?setControlsVisible\(true\);/);
  // Skin alimenta keepControlsVisible: foco TV, ajuda, coberturas, buffering.
  assert.match(skin, /keepControlsVisible:\s*\n?\s*controlsKeyboardFocused \|\| showShortcutsHelp \|\| !!resumeCover \|\| !!seekCover/);
  assert.match(skin, /playerStatus\.buffering && hasEverSynced/);
});

test('touchstart global não acorda pela superfície (só controle de verdade)', () => {
  assert.doesNotMatch(hook, /clientY < h \* 0\.25/);
  assert.match(hook, /handleWindowTouch[\s\S]*?closest\?\.\('button, a, input/);
});

test('toque simples decide pelo snapshot do pointerdown, não pelo estado atual', () => {
  assert.match(skin, /controlsVisibleAtSurfaceTapRef\.current = controlsVisibleRef\.current;/);
  assert.match(skin, /const wasVisible = controlsVisibleAtSurfaceTapRef\.current \?\? controlsVisibleRef\.current;/);
  assert.match(skin, /if \(wasVisible\) \{[\s\S]*?setControlsVisible\(false\);[\s\S]*?\} else \{\s*handleUserActivity\(\);/);
});

test('click na raiz só acorda escondido ou reinicia em controle; foco reinicia', () => {
  assert.match(skin, /onFocusCapture=\{\(e\) => \{/);
  assert.match(skin, /:focus-visible/);
  assert.match(skin, /!controlsVisibleRef\.current\s*\) \{\s*handleUserActivity\(\);/);
  assert.doesNotMatch(skin, /onClick=\{handleUserActivity\}/);
});

test('interação na barra inferior reinicia o timer', () => {
  // Entre o onClick do container e a timeline mora a linha do título
  // mobile (opção 3, 2026-12-26) — o contrato é o timer reiniciar.
  assert.match(skin, /e\.stopPropagation\(\);\s*handleUserActivity\(\);\s*\}\}\s*>[\s\S]{0,2000}?\{?\/\* LINHA DA TIMELINE/);
});
