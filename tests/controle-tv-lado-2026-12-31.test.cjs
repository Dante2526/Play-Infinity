// Pedido do Near (2026-12-31, TV LG): ao clicar no modalzinho do
// controle de TV, opção pro cliente escolher o lado do botão
// (Esquerda/Direita) — arrastar na TV é difícil. Persistir a escolha,
// arrastar continua valendo e cuidado pra não ficar em cima do
// Continue Assistindo.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

async function compileModule(entry) {
  const output = await esbuild.build({
    stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-controle-tv-lado.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('lado: salvo inválido/ausente = direita; arrastar decide pela metade', async () => {
  const { parseVirtualRemoteSide, virtualRemoteSideFromCenter } =
    await compileModule('src/utils/virtualRemoteSide.ts');
  assert.equal(parseVirtualRemoteSide('left'), 'left');
  assert.equal(parseVirtualRemoteSide('right'), 'right');
  assert.equal(parseVirtualRemoteSide(null), 'right');
  assert.equal(parseVirtualRemoteSide('lixo'), 'right');
  assert.equal(virtualRemoteSideFromCenter(300, 1920), 'left');
  assert.equal(virtualRemoteSideFromCenter(1600, 1920), 'right');
  assert.equal(virtualRemoteSideFromCenter(960, 1920), 'right');
});

test('Continue: sem fileira ou sem sobreposição, desvio zero', async () => {
  const { computeContinueAvoidanceLift } =
    await compileModule('src/utils/virtualRemoteSide.ts');
  const base = {
    side: 'right', viewportWidth: 1920, viewportHeight: 1080,
    sideMarginPx: 16, anchorWidthPx: 220, anchorHeightPx: 48,
    baseBottomPx: 96,
  };
  assert.equal(computeContinueAvoidanceLift({ ...base, continueRect: null }), 0);
  // Fileira bem acima do botão (topo da tela): sem sobreposição.
  assert.equal(computeContinueAvoidanceLift({
    ...base, continueRect: { top: 100, bottom: 340, left: 0, right: 1920 },
  }), 0);
  // Fileira estreita do outro lado: sem sobreposição horizontal.
  assert.equal(computeContinueAvoidanceLift({
    ...base, continueRect: { top: 800, bottom: 1040, left: 0, right: 900 },
  }), 0);
});

test('Continue: sobrepondo, sobe pra logo acima da fileira (dois lados)', async () => {
  const { computeContinueAvoidanceLift } =
    await compileModule('src/utils/virtualRemoteSide.ts');
  // Botão: bottom 96, altura 48 -> ocupa y 936..984 numa tela 1080.
  // Fileira y 820..1060 sobrepõe; subir = 984-820+12 = 176.
  for (const side of ['left', 'right']) {
    const lift = computeContinueAvoidanceLift({
      side, viewportWidth: 1920, viewportHeight: 1080,
      sideMarginPx: 16, anchorWidthPx: 220, anchorHeightPx: 48,
      baseBottomPx: 96,
      continueRect: { top: 820, bottom: 1060, left: 0, right: 1920 },
    });
    assert.equal(lift, 176, side);
    // Base nova (1080-(96+176)=808) fica acima do topo 820 com folga.
    assert.ok(1080 - (96 + lift) <= 820 - 12);
  }
});

test('Continue: fileira alta demais desce pra baixo dela sem invadir a base', async () => {
  const { computeContinueAvoidanceLift } =
    await compileModule('src/utils/virtualRemoteSide.ts');
  // Painel aberto alto (360): ocupa y 640..1000; fileira y 300..560
  // não sobrepõe... usa fileira y 500..760 sobrepondo o topo do painel:
  // subir exigiria 1000-500+12=512, teto é 640-76=564 -> sobe.
  const liftUp = computeContinueAvoidanceLift({
    side: 'right', viewportWidth: 1920, viewportHeight: 1080,
    sideMarginPx: 16, anchorWidthPx: 220, anchorHeightPx: 360,
    baseBottomPx: 80,
    continueRect: { top: 500, bottom: 760, left: 0, right: 1920 },
  });
  assert.equal(liftUp, 512);
  // Fileira colada no topo (y 90..700): subir não cabe (teto 564 <
  // 922); descer: bottom novo = 1080-(700+12+360)=8 < 16, não cabe;
  // sobe o máximo sem passar do cabeçalho.
  const liftMax = computeContinueAvoidanceLift({
    side: 'right', viewportWidth: 1920, viewportHeight: 1080,
    sideMarginPx: 16, anchorWidthPx: 220, anchorHeightPx: 360,
    baseBottomPx: 80,
    continueRect: { top: 90, bottom: 700, left: 0, right: 1920 },
  });
  assert.equal(liftMax, 564);
  // Botão baixo com fileira no meio: descer cabe e é o caminho.
  // Botão y 936..984, fileira y 700..940 sobrepõe 4px; subir =
  // 984-700+12=296 <= teto 860 -> sobe (preferido).
  const liftBtn = computeContinueAvoidanceLift({
    side: 'left', viewportWidth: 1920, viewportHeight: 1080,
    sideMarginPx: 16, anchorWidthPx: 220, anchorHeightPx: 48,
    baseBottomPx: 96,
    continueRect: { top: 700, bottom: 940, left: 0, right: 1920 },
  });
  assert.equal(liftBtn, 296);
});

test('modalzinho: opção Esquerda/Direita persistida, botão e painel no lado', () => {
  const remote = read('src/components/VirtualRemote.tsx');
  assert.match(remote, /virtual-remote-side/);
  assert.match(remote, /Lado do botão/);
  assert.match(remote, /label: 'Esquerda'/);
  assert.match(remote, /label: 'Direita'/);
  assert.match(remote, /aria-pressed=\{side === option\.value\}/);
  // Persiste e relê na abertura (safe storage: TV pode bloquear).
  assert.match(remote, /parseVirtualRemoteSide\(safeLocalStorage\.getItem\(VIRTUAL_REMOTE_SIDE_STORAGE_KEY\)\)/);
  assert.match(remote, /safeLocalStorage\.setItem\(VIRTUAL_REMOTE_SIDE_STORAGE_KEY, next\)/);
  // Escolha explícita reancora; arrastar continua e sincroniza o lado.
  assert.match(remote, /const chooseSide[\s\S]{0,300}setPosition\(null\)/);
  assert.match(remote, /onDragStart/);
  assert.match(remote, /syncSideFromDrag\(\)/);
  // Botão fechado e painel ancorados no lado escolhido.
  assert.match(remote, /virtual-remote-btn fixed \$\{side === 'left' \? 'left-4' : 'right-4'\}/);
  assert.match(remote, /!position \? \(side === 'left' \? 'left-4' : 'right-4'\) : ''/);
  // Mobile segue sem o botão (hidden md:flex) nos dois estados.
  assert.match(remote, /hidden md:flex items-center gap-2/);
  assert.match(remote, /virtual-remote-container hidden md:flex/);
});

test('Continue: fileira marcada e desvio aplicado ancorado (arrastado manda)', () => {
  const row = read('src/components/ContinueWatchingRow.tsx');
  assert.match(row, /data-continue-watching-row="true"/);
  const remote = read('src/components/VirtualRemote.tsx');
  assert.match(remote, /querySelector<HTMLElement>\('\[data-continue-watching-row="true"\]'\)/);
  assert.match(remote, /computeContinueAvoidanceLift\(\{/);
  assert.match(remote, /if \(position \|\| isSuppressed\) \{\s*setAvoidLift\(0\)/);
  assert.match(remote, /bottom: `\$\{baseBottomPx \+ avoidLift\}px`/);
});

test('foco TV: opção de lado é dona das setas/Enter/Voltar', async () => {
  const { decideRemoteKey } = await compileModule('src/utils/smartTvKeys.ts');
  const ctx = {
    isSmartTV: true, hasTvFocus: true, focusOnControl: false,
    isEditableTarget: false, isRangeTarget: false, trapActive: false,
    focusInVirtualRemoteSide: true,
  };
  for (const key of ['ArrowLeft', 'ArrowRight', 'Enter', 'Escape']) {
    assert.equal(decideRemoteKey({ key }, ctx).handle, 'ignore', key);
  }
  // Sem foco na opção, navegação espacial segue dona.
  assert.equal(
    decideRemoteKey({ key: 'ArrowRight' }, { ...ctx, focusInVirtualRemoteSide: false }).handle,
    'spatial',
  );
  const hook = read('src/hooks/useSmartTV.ts');
  assert.match(hook, /focusInVirtualRemoteSide:\s*\n?\s*!!activeEl\?\.closest\('\.virtual-remote-side'\)/);
  const remote = read('src/components/VirtualRemote.tsx');
  assert.match(remote, /activeEl\?\.closest\('\.virtual-remote-side'\)/);
  assert.match(remote, /virtual-remote-side-btn/);
  const css = read('src/index.css');
  assert.match(css, /\.virtual-remote-container \.virtual-remote-side-btn:focus-visible/);
});
