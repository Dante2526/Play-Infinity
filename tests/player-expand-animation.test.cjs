const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/utils/playerExpandAnimation.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const m = new Module(__filename + '.fixture', module);
m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
const { computeFlipInverseTransform, PLAYER_EXPAND_DURATION_MS, PLAYER_EXPAND_EASING } = m.exports;

test('FLIP inverso: expandir do modal pra tela cheia', () => {
  const t = computeFlipInverseTransform(
    { left: 100, top: 80, width: 800, height: 450 },
    { left: 0, top: 0, width: 1600, height: 900 },
  );
  assert.equal(t, 'translate(100px, 80px) scale(0.5, 0.5)');
});

test('FLIP inverso: recolher da tela cheia pro modal', () => {
  const t = computeFlipInverseTransform(
    { left: 0, top: 0, width: 1600, height: 900 },
    { left: 100, top: 80, width: 800, height: 450 },
  );
  assert.equal(t, 'translate(-100px, -80px) scale(2, 2)');
});

test('FLIP: rect idêntico ou degenerado não anima', () => {
  const r = { left: 10, top: 10, width: 800, height: 450 };
  assert.equal(computeFlipInverseTransform(r, { ...r }), null);
  assert.equal(computeFlipInverseTransform({ ...r, width: 0 }, r), null);
  assert.equal(computeFlipInverseTransform(r, { ...r, height: 0 }), null);
});

test('duração/easing dentro do padrão de mercado', () => {
  assert.ok(PLAYER_EXPAND_DURATION_MS >= 280 && PLAYER_EXPAND_DURATION_MS <= 350);
  assert.equal(PLAYER_EXPAND_EASING, 'cubic-bezier(0.2, 0, 0, 1)');
});

const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
const util = fs.readFileSync(path.join(__dirname, '../src/utils/playerExpandAnimation.ts'), 'utf8');

test('card sem transition-all (layout por frame) e palco com ref do FLIP', () => {
  assert.ok(!/flex flex-col transition-all/.test(modal));
  assert.match(modal, /ref=\{stageRef\}/);
  assert.match(modal, /ref=\{cardRef\}/);
  assert.match(modal, /animateFlipFrom\(stage, visualFirstRect \?\? prev\.rect\)/);
  assert.match(modal, /animatePlayerEntrance\(cardRef\.current\)/);
});

test('só transform/opacity via WAAPI, will-change temporário, reduced-motion', () => {
  assert.match(util, /element\.animate\(/);
  assert.match(util, /\{ transform: inverse \}, \{ transform: "none" \}/);
  assert.match(util, /scale\(0\.96\)/);
  assert.match(util, /prefers-reduced-motion: reduce/);
  assert.match(util, /willChange = "transform"/);
  assert.match(util, /willChange = ""/);
  // Keyframes WAAPI só com transform (rect.width/height é só leitura p/ FLIP).
  const flipBody = util.split('animateFlipFrom')[1].split('animatePlayerEntrance')[0];
  const keyframes = flipBody.match(/element\.animate\(\s*\[([^\]]+)\]/)[1];
  assert.ok(!/width|height|top|left|padding/.test(keyframes));
});

test('FLIP universal cobre PC/Web, Mini-Player <-> Tela Cheia e retarget no resize', () => {
  assert.doesNotMatch(modal, /willUseNativeFullscreen/);
  assert.match(modal, /const miniTransition = prev !== null && prev\.mini !== isMiniPlayer;/);
  assert.match(modal, /const shouldMorph = expanding \|\| collapsing \|\| miniTransition;/);
  assert.match(modal, /animateFlipFrom\(stage, visualRect, remainingMs\)/);
  assert.match(modal, /Boolean\(isOpen && autoFullscreen\)/);
});

test('PiP nativo fora do FLIP e cleanup em fechar/resize/desmontar', () => {
  assert.match(modal, /!prev\.pip && !isNativePiP/);
  // Cleanup do FLIP dentro do fechar (após invalidar epoch/startup em
  // voo — a ordem entre eles não importa, o cancel tem que existir).
  assert.match(modal, /const handleCloseModal = \(\) => \{[\s\S]{0,500}?cancelExpandAnimation\(\);/);
  assert.match(modal, /window\.addEventListener\("resize", onResize\)/);
  assert.match(modal, /window\.addEventListener\("orientationchange", cancel\)/);
  assert.match(modal, /expandAnimationRef\.current\?\.cancel\(\)/);
});

test('backdrop-blur sai durante a animação de expansão', () => {
  assert.match(modal, /!isSmartTV && !isExpandAnimating \? "backdrop-blur-xl"/);
  // O overlay raiz não anima entrada (fade-in brigaria com o FLIP); o
  // único animate-in fade-in permitido é o card "Próximo episódio".
  const fadeIns = modal.split('\n').filter((line) => /animate-in fade-in/.test(line));
  assert.equal(fadeIns.length, 1);
  assert.match(fadeIns[0], /aria-label="Próximo episódio"/);
});
