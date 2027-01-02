/**
 * v219 (auditoria sobre 485fb23/v218, prints p.21): borda lisa e
 * pontinha preservada, mas achatamento onde balões se tocam.
 * 1) contorno sobre máscara cheia + pad que cobre escala/stroke;
 * 2) corte de watershed sem trava de pontinha, janela maior, ponta
 *    só aguda projetando do hull; 3) extração única, escala no desenho.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');

async function loadBalloon() {
  const output = await esbuild.build({
    stdin: { contents: "export * from './src/services/hqBalloonMode';", resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const filename = path.join(root, 'tests/virtual-hq-balloon-v219.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function shapeFrom(W, H, inside, value = 1) {
  const shape = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) if (inside(x, y)) shape[y * W + x] = value;
  }
  return shape;
}

const bbox = (pts) => ({
  minX: Math.min(...pts.map((p) => p.x)),
  maxX: Math.max(...pts.map((p) => p.x)),
  minY: Math.min(...pts.map((p) => p.y)),
  maxY: Math.max(...pts.map((p) => p.y)),
});

test('máscara cheia: pixel de borda entra mesmo com valor baixo; pad cobre escala+stroke', async () => {
  const balloon = await loadBalloon();
  const W = 220;
  const H = 160;
  // Valor 1 (máscara cheia), não alfa 255: threshold 128 perderia tudo.
  const shape = shapeFrom(W, H, (x, y) => ((x - 110) / 88) ** 2 + ((y - 80) / 58) ** 2 <= 1);
  const vector = balloon.balloonVectorContour(shape, W, H);
  assert.ok(vector && vector.length > 100, 'contorno da máscara cheia');
  const b = bbox(vector);
  assert.ok(b.minX <= 24 && b.maxX >= 196, `largura cheia preservada: ${b.minX}..${b.maxX}`);
  assert.ok(b.minY <= 24 && b.maxY >= 136, `altura cheia preservada: ${b.minY}..${b.maxY}`);
  assert.ok(b.maxX <= 198.5 && b.maxY <= 138.5, 'sem passar do bbox da máscara (não invade vizinho)');

  // Expansão 1,06x = ~3% do maior lado por lado + metade do stroke.
  assert.ok(balloon.balloonOutlinePad(700, 400, 5) >= Math.ceil(700 * 0.03 + 2.5),
    `pad balão largo: ${balloon.balloonOutlinePad(700, 400, 5)}`);
  assert.ok(balloon.balloonOutlinePad(1800, 900, 11) >= Math.ceil(1800 * 0.03 + 5.5),
    `pad saída grande: ${balloon.balloonOutlinePad(1800, 900, 11)}`);
  assert.ok(balloon.balloonOutlinePad(300, 200, 4) >= 12, 'piso de folga');
});

test('corte watershed: base reta vira curva, sem invadir; trava de ponta desligada no corte', async () => {
  const balloon = await loadBalloon();
  const W = 240;
  const H = 170;
  // Balão colado cortado reto embaixo (BRUNCH. sobre o vizinho).
  const shape = shapeFrom(W, H, (x, y) =>
    ((x - 120) / 95) ** 2 + ((y - 75) / 62) ** 2 <= 1 && y <= 112);
  const cutEdges = new Uint8Array(W * H);
  for (let x = 0; x < W; x += 1) if (shape[112 * W + x]) cutEdges[112 * W + x] = 1;
  const vector = balloon.balloonVectorContour(shape, W, H, cutEdges);
  assert.ok(vector, 'contorno com corte');
  const yNearX = (pts, tx) => {
    const lower = pts.filter((p) => p.y > 95);
    return lower.reduce((best, p) =>
      Math.abs(p.x - tx) < Math.abs(best.x - tx) ? p : best, lower[0]).y;
  };
  assert.ok(yNearX(vector, 42) < 110.5,
    `canto do corte arredonda em curva: y ${yNearX(vector, 42).toFixed(1)}`);
  assert.ok(bbox(vector).maxY <= 113, `base não invade o vizinho: ${bbox(vector).maxY.toFixed(1)}`);
  assert.ok(bbox(vector).maxY >= 109, 'base não sobe demais (forma preservada)');

  // Ponta aguda marcada como corte não é cauda: arredonda. Sem a
  // marca, a mesma ponta (cauda do MEXIDO) fica preservada.
  const tailShape = shapeFrom(260, 170, (x, y) => {
    const ellipse = ((x - 100) / 82) ** 2 + ((y - 85) / 56) ** 2 <= 1;
    const tail = x >= 155 && x <= 240 && Math.abs(y - 85) <= (240 - x) * 0.16 + 1;
    return ellipse || tail;
  });
  const raw = balloon.extractBalloonContour(new Uint8ClampedArray(tailShape.map((v) => v * 255)), 260, 170);
  const protectedSmooth = balloon.smoothBalloonContour(raw);
  const cutFlags = raw.map((p) => p.x > 215);
  const cutSmooth = balloon.smoothBalloonContour(raw, cutFlags);
  assert.ok(bbox(protectedSmooth).maxX >= bbox(raw).maxX - 3,
    `cauda preservada sem corte: ${bbox(raw).maxX} -> ${bbox(protectedSmooth).maxX.toFixed(1)}`);
  assert.ok(bbox(cutSmooth).maxX < bbox(protectedSmooth).maxX - 2,
    `ponta no corte arredonda: ${bbox(cutSmooth).maxX.toFixed(1)} vs ${bbox(protectedSmooth).maxX.toFixed(1)}`);
});

test('integração: balões fundidos geram shape cheia + cutEdges do watershed', async () => {
  const balloon = await loadBalloon();
  const W = 700;
  const H = 560;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 45, 75, 105);
  // Dois balões brancos fundidos, sem traço entre eles: só o
  // watershed separa (encontro BRUNCH. x MEXIDO).
  for (const cy of [175, 332]) {
    for (let y = cy - 82; y <= cy + 82; y += 1) {
      for (let x = 198; x <= 502; x += 1) {
        if (((x - 350) / 152) ** 2 + ((y - cy) / 82) ** 2 <= 1) set(x, y, 252, 252, 250);
      }
    }
    for (let line = 0; line < 3; line += 1) {
      const y0 = cy - 24 + line * 20;
      for (let y = y0; y < y0 + 11; y += 1) {
        for (let x = 295; x < 405; x += 4) set(x, y, 15, 15, 15);
      }
    }
  }
  const mask = balloon.balloonMaskFromPixels(data, W, H, {
    x0: 0, y0: 0, x1: W - 1, y1: H - 1,
    target: { x: 350, y: 175, r: 55 },
    peers: [{ x: 350, y: 332, r: 55 }],
    expectW: 304, expectH: 164, expectCx: 350, expectCy: 175,
  });
  assert.ok(mask, 'máscara do lóbulo alvo');
  assert.equal(mask.shape.length, mask.width * mask.height, 'shape cheia no recorte justo');
  assert.equal(mask.cutEdges.length, mask.width * mask.height, 'cutEdges no recorte justo');
  let cutCount = 0;
  let borderShape = 0;
  for (let i = 0; i < mask.shape.length; i += 1) {
    if (mask.cutEdges[i]) cutCount += 1;
    if (mask.shape[i] && mask.alpha[i] === 165) borderShape += 1;
  }
  assert.ok(cutCount > 20, `borda de corte marcada: ${cutCount}px`);
  assert.ok(borderShape > 50, `pixel de borda na máscara cheia: ${borderShape}px`);
  // Não desce pro vizinho: encontro fica perto do meio (y~253).
  assert.ok(mask.y + mask.height - 1 <= 264, `base contida: ${mask.y + mask.height - 1}`);
  const vector = balloon.balloonVectorContour(mask.shape, mask.width, mask.height, mask.cutEdges);
  assert.ok(vector && vector.length >= 8, 'contorno vetorial da máscara fundida');
  assert.ok(bbox(vector).maxY <= mask.height - 0.5 + 1, 'curva dentro da máscara');
});

test('componente: extração única, escala só no Path2D, pad novo', async () => {
  const component = read('src/components/HqBalloonMode.tsx');
  const calls = component.match(/balloonVectorContour\(/g) || [];
  assert.equal(calls.length, 1, 'balloonVectorContour roda uma vez por balão');
  assert.match(component, /balloonVectorContour\(mask\.shape, mask\.width, mask\.height, mask\.cutEdges\)/,
    'máscara cheia + corte do watershed');
  assert.match(component, /nativeContour\.map\(/, 'escala aplicada na montagem do desenho');
  assert.match(component, /balloonOutlinePad\(curW, curH, strokeWidth\)/, 'pad cobre escala+stroke');
  assert.match(component, /outputContext\.clip\(path\)/, 'clip vetorial mantido');
  assert.match(component, /outputContext\.stroke\(path\)/, 'stroke vetorial mantido');
  const service = read('src/services/hqBalloonMode.ts');
  assert.match(service, /n \* 0\.075/, 'janela do Gaussiano maior pro corte reto');
  assert.match(service, /angleDeg <= 80/, 'proteção só pra ponta realmente aguda');
});
