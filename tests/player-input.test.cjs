const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

async function compileModule(entry) {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-player-input.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

// --- Gestos: zonas, valor, duplo toque -------------------------------------

test('gestos: esquerda=brilho, direita=volume; rotacionado usa metade superior', async () => {
  const { resolveGestureMode } = await compileModule('src/utils/playerGestures.ts');
  assert.equal(resolveGestureMode(100, 300, 800, 400, false), 'brightness');
  assert.equal(resolveGestureMode(700, 300, 800, 400, false), 'volume');
  assert.equal(resolveGestureMode(700, 50, 800, 400, true), 'brightness');
  assert.equal(resolveGestureMode(100, 350, 800, 400, true), 'volume');
});

test('gestos: valor satura nos limites e sinaliza reancoragem', async () => {
  const { computeGestureValue, gestureSpan } = await compileModule('src/utils/playerGestures.ts');
  const span = gestureSpan(800);
  assert.equal(span, 360);
  assert.equal(gestureSpan(300), 220); // piso
  const up = computeGestureValue('volume', 0.5, span / 2, span);
  assert.deepEqual(up, { value: 1, percent: 100, saturated: false });
  const over = computeGestureValue('volume', 0.9, span, span);
  assert.equal(over.value, 1);
  assert.equal(over.saturated, true);
  const bright = computeGestureValue('brightness', 0.2, 0, span);
  assert.deepEqual(bright, { value: 0.2, percent: 0, saturated: false });
  const brightMax = computeGestureValue('brightness', 1.2, span, span);
  assert.equal(brightMax.percent, 100);
  assert.equal(brightMax.saturated, true);
});

test('gestos: arrasto vertical exige eixo dominante; toque tem teto de movimento/tempo', async () => {
  const { isVerticalDrag, isTap } = await compileModule('src/utils/playerGestures.ts');
  assert.equal(isVerticalDrag(2, 30, false), true);
  assert.equal(isVerticalDrag(40, 10, false), false); // scrub horizontal
  assert.equal(isVerticalDrag(2, 5, false), false); // ainda é toque
  assert.equal(isTap(5, 120), true);
  assert.equal(isTap(30, 120), false);
  assert.equal(isTap(5, 600), false);
});

test('duplo toque: acumula ±10/20/30, lado oposto desconta, janela expira', async () => {
  const { createDoubleTapAccumulator } = await compileModule('src/utils/playerGestures.ts');
  const acc = createDoubleTapAccumulator();
  assert.equal(acc.tap('right', 0).kind, 'pending-single');
  assert.deepEqual(acc.tap('right', 200), { kind: 'seek', side: 'right', stepSeconds: 10, totalSeconds: 10 });
  assert.equal(acc.tap('right', 400).totalSeconds, 20);
  assert.equal(acc.tap('right', 600).totalSeconds, 30);
  const back = acc.tap('left', 800);
  assert.equal(back.stepSeconds, -10);
  assert.equal(back.totalSeconds, 20);
  assert.equal(acc.isAccumulating(900), true);
  // Fora da janela: volta a ser toque pendente (simples ou novo duplo).
  assert.equal(acc.tap('left', 2000).kind, 'pending-single');
  assert.equal(acc.tap('left', 2200).totalSeconds, -10);
});

test('duplo toque: lados diferentes sem seek não viram seek', async () => {
  const { createDoubleTapAccumulator } = await compileModule('src/utils/playerGestures.ts');
  const acc = createDoubleTapAccumulator();
  assert.equal(acc.tap('left', 0).kind, 'pending-single');
  assert.equal(acc.tap('right', 150).kind, 'pending-single');
  assert.equal(acc.tap('right', 300).totalSeconds, 10);
});

// --- Atalhos de teclado -----------------------------------------------------

test('atalhos: setas, J/L, números %, C legenda, ? ajuda', async () => {
  const { resolvePlayerShortcut } = await compileModule('src/utils/playerKeyboardShortcuts.ts');
  assert.deepEqual(resolvePlayerShortcut({ key: 'ArrowUp' }), { type: 'volume-delta', delta: 0.1 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'ArrowDown' }), { type: 'volume-delta', delta: -0.1 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'ArrowLeft' }), { type: 'seek-relative', seconds: -10 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'ArrowRight', shiftKey: true }), { type: 'seek-relative', seconds: 30 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'j' }), { type: 'seek-relative', seconds: -10 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'L' }), { type: 'seek-relative', seconds: 10 });
  assert.deepEqual(resolvePlayerShortcut({ key: '5' }), { type: 'seek-percent', percent: 50 });
  assert.deepEqual(resolvePlayerShortcut({ key: '0' }), { type: 'seek-percent', percent: 0 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'c' }), { type: 'toggle-subtitles' });
  assert.deepEqual(resolvePlayerShortcut({ key: '?', shiftKey: true }), { type: 'toggle-help' });
  assert.deepEqual(resolvePlayerShortcut({ key: ' ' }), { type: 'toggle-play' });
  assert.deepEqual(resolvePlayerShortcut({ key: 'm' }), { type: 'toggle-mute' });
  assert.deepEqual(resolvePlayerShortcut({ key: 'f' }), { type: 'toggle-fullscreen' });
});

test('atalhos: não sequestra modificadores nem campo editável; N/P só em série', async () => {
  const { resolvePlayerShortcut } = await compileModule('src/utils/playerKeyboardShortcuts.ts');
  assert.equal(resolvePlayerShortcut({ key: 'f', ctrlKey: true }), null);
  assert.equal(resolvePlayerShortcut({ key: 'k', metaKey: true }), null);
  assert.equal(resolvePlayerShortcut({ key: ' ', }, { isEditableTarget: true }), null);
  assert.equal(resolvePlayerShortcut({ key: 'n' }), null);
  assert.deepEqual(resolvePlayerShortcut({ key: 'n' }, { isSeries: true }), { type: 'next-episode' });
  assert.deepEqual(resolvePlayerShortcut({ key: 'p' }, { isSeries: true }), { type: 'previous-episode' });
  assert.deepEqual(resolvePlayerShortcut({ key: ',' }), { type: 'frame-step', frames: -1 });
  assert.deepEqual(resolvePlayerShortcut({ key: '<', shiftKey: true }), { type: 'speed-delta', delta: -0.25 });
});

// --- SmartTV: dono único por tecla ------------------------------------------

const baseCtx = {
  isSmartTV: false, hasTvFocus: false, focusOnControl: false,
  isEditableTarget: false, isRangeTarget: false, trapActive: false,
};

test('smarttv: desktop no player — setas são da skin (sem ação dupla)', async () => {
  const { decideRemoteKey } = await compileModule('src/utils/smartTvKeys.ts');
  const ctx = { ...baseCtx, playerOpen: true };
  assert.equal(decideRemoteKey({ key: 'ArrowRight' }, ctx).handle, 'ignore');
  assert.equal(decideRemoteKey({ key: 'Enter' }, ctx).handle, 'ignore');
});

test('smarttv: TV fora do player e foco em controle — navegação espacial é dona', async () => {
  const { decideRemoteKey } = await compileModule('src/utils/smartTvKeys.ts');
  assert.deepEqual(
    decideRemoteKey({ key: 'ArrowRight' }, { ...baseCtx, isSmartTV: true }),
    { handle: 'spatial', action: 'right' },
  );
  // Dentro do player, com foco num controle, espacial volta a ser dona.
  assert.equal(
    decideRemoteKey({ key: 'ArrowDown' }, { ...baseCtx, isSmartTV: true, playerOpen: true, focusOnControl: true }).handle,
    'spatial',
  );
  // Dentro do player sem foco em controle: skin (seek), mesmo em TV.
  assert.equal(
    decideRemoteKey({ key: 'ArrowRight' }, { ...baseCtx, isSmartTV: true, playerOpen: true }).handle,
    'ignore',
  );
  // Modal aberto restringe: espacial dona mesmo com player aberto.
  assert.equal(
    decideRemoteKey({ key: 'ArrowLeft' }, { ...baseCtx, playerOpen: true, trapPresent: true }).handle,
    'spatial',
  );
});

test('smarttv: campo editável/slider/modificador nunca são sequestrados', async () => {
  const { decideRemoteKey } = await compileModule('src/utils/smartTvKeys.ts');
  const tv = { ...baseCtx, isSmartTV: true };
  assert.equal(decideRemoteKey({ key: 'ArrowLeft' }, { ...tv, isEditableTarget: true }).handle, 'ignore');
  assert.equal(decideRemoteKey({ key: 'ArrowLeft' }, { ...tv, isRangeTarget: true }).handle, 'ignore');
  assert.equal(decideRemoteKey({ key: 'ArrowLeft', ctrlKey: true }, tv).handle, 'ignore');
  assert.equal(decideRemoteKey({ key: 'Backspace' }, { ...tv, isEditableTarget: true }).handle, 'ignore');
});

test('smarttv: voltar — keyCodes físicos, sem repeat, Backspace só em TV, trap dono do Escape', async () => {
  const { decideRemoteKey, shouldDedupeBack } = await compileModule('src/utils/smartTvKeys.ts');
  const tv = { ...baseCtx, isSmartTV: true };
  assert.equal(decideRemoteKey({ key: 'Escape' }, baseCtx).handle, 'back');
  assert.equal(decideRemoteKey({ key: '', keyCode: 10009 }, tv).handle, 'back'); // Tizen
  assert.equal(decideRemoteKey({ key: '', keyCode: 461 }, tv).handle, 'back'); // webOS
  assert.equal(decideRemoteKey({ key: '', keyCode: 4 }, tv).handle, 'back'); // Android TV
  assert.equal(decideRemoteKey({ key: 'Escape', repeat: true }, tv).handle, 'ignore');
  assert.equal(decideRemoteKey({ key: 'Backspace' }, baseCtx).handle, 'ignore');
  assert.equal(decideRemoteKey({ key: 'Backspace' }, tv).handle, 'back');
  assert.equal(decideRemoteKey({ key: 'Escape' }, { ...tv, trapActive: true }).handle, 'ignore');
  assert.equal(shouldDedupeBack(1000, 1200), true);
  assert.equal(shouldDedupeBack(1000, 2000), false);
});

// --- Focus trap / visibilidade ----------------------------------------------

test('foco: opacity-0 em ancestral oculta; fade no meio não', async () => {
  const { isHiddenByChain } = await compileModule('src/utils/focusTrap.ts');
  assert.equal(isHiddenByChain([{ opacity: '1' }, { opacity: '0' }]), true);
  assert.equal(isHiddenByChain([{ opacity: '0.5' }]), false);
  assert.equal(isHiddenByChain([{ visibility: 'hidden' }]), true);
  assert.equal(isHiddenByChain([{ display: 'none' }]), true);
  assert.equal(isHiddenByChain([{ opacity: '1' }], [{ ariaHidden: true }]), true);
  assert.equal(isHiddenByChain([{ opacity: '1' }], [{ tvHidden: true }]), true);
  assert.equal(isHiddenByChain([{ opacity: '1', display: 'flex', visibility: 'visible' }]), false);
});

test('foco: Tab circula com wrap nos dois sentidos', async () => {
  const { resolveTrapIndex } = await compileModule('src/utils/focusTrap.ts');
  assert.equal(resolveTrapIndex(0, 3, false), 1);
  assert.equal(resolveTrapIndex(2, 3, false), 0);
  assert.equal(resolveTrapIndex(0, 3, true), 2);
  assert.equal(resolveTrapIndex(-1, 3, false), 0);
  assert.equal(resolveTrapIndex(-1, 3, true), 2);
  assert.equal(resolveTrapIndex(0, 0, false), -1);
});
