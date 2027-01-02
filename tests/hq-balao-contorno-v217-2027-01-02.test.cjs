/**
 * v217 (auditoria sobre 7d2ab47/v216, prints p.17/21): texto e
 * vazamento gigante resolvidos, mas recorte torto por contorno
 * duplo (dilatação pulando o traço e pegando branco do vizinho),
 * quinas de 90° da morfologia quadrada e silhueta serrilhada do
 * smooth curto demais pro upscale.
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
  const filename = path.join(root, 'tests/virtual-hq-balloon-v217.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function stackedBalloons(W, H) {
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 45, 75, 105);
  // Dois balões empilhados separados por traço fino (BRUNCH. sobre
  // o vizinho): interior branco, contorno preto de ~3px.
  for (const cy of [170, 345]) {
    for (let y = cy - 86; y <= cy + 86; y += 1) {
      for (let x = 194; x <= 506; x += 1) {
        const outer = ((x - 350) / 156) ** 2 + ((y - cy) / 86) ** 2;
        const inner = ((x - 350) / 150) ** 2 + ((y - cy) / 80) ** 2;
        if (outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
        else if (inner <= 1) set(x, y, 252, 252, 250);
      }
    }
    for (let line = 0; line < 3; line += 1) {
      const y0 = cy - 24 + line * 20;
      for (let y = y0; y < y0 + 11; y += 1) {
        for (let x = 295; x < 405; x += 4) set(x, y, 15, 15, 15);
      }
    }
  }
  return data;
}

test('contorno duplo: máscara não pula o traço nem pega branco do vizinho', async () => {
  const balloon = await loadBalloon();
  const W = 700;
  const H = 560;
  const data = stackedBalloons(W, H);
  const mask = balloon.balloonMaskFromPixels(data, W, H, {
    x0: 0, y0: 0, x1: W - 1, y1: H - 1,
    target: { x: 350, y: 170, r: 55 },
    peers: [{ x: 350, y: 345, r: 55 }],
    expectW: 300, expectH: 160, expectCx: 350, expectCy: 170,
  });
  assert.ok(mask, 'máscara existe');
  // Interior do alvo termina em y=250; traço até ~256; vizinho
  // começa ~259. Máscara justa não passa do traço.
  assert.ok(mask.y + mask.height - 1 <= 254,
    `base sem faixa do vizinho: ${mask.y + mask.height - 1}`);
  assert.ok(mask.width >= 295 && mask.width <= 306, `largura do interior: ${mask.width}`);
  assert.ok(mask.height >= 155 && mask.height <= 166, `altura do interior: ${mask.height}`);
});

test('quinas: fechamento circular não quadrada a curva', async () => {
  const balloon = await loadBalloon();
  const W = 700;
  const H = 560;
  const data = stackedBalloons(W, H);
  const mask = balloon.balloonMaskFromPixels(data, W, H, {
    x0: 0, y0: 0, x1: W - 1, y1: H - 1,
    target: { x: 350, y: 170, r: 55 },
    peers: [{ x: 350, y: 345, r: 55 }],
    expectW: 300, expectH: 160, expectCx: 350, expectCy: 170,
  });
  assert.ok(mask);
  const rowWidth = (y) => {
    let n = 0;
    for (let x = 0; x < mask.width; x += 1) if (mask.alpha[y * mask.width + x] > 0) n += 1;
    return n;
  };
  // Perto do topo a curva é estreita; kernel quadrado + dilatação
  // achatava/alargava esse trecho em segmento reto.
  assert.ok(rowWidth(2) < mask.width * 0.45, `topo curvo: ${rowWidth(2)}/${mask.width}`);
  assert.equal(mask.alpha[2 * mask.width + 2], 0, 'canto do bbox vazio');
  const service = read('src/services/hqBalloonMode.ts');
  assert.match(service, /erodeMaskCircular\(\s*dilateMaskCircular\(seed/, 'fechamento final circular');
  assert.doesNotMatch(service, /outlineRadius/, 'sem dilatação por cima do traço');
  assert.match(service, /splitLabels\[i\] > 0/, 'label de outro lóbulo fora da máscara final');
});

test('serrilhado: smooth proporcional ao upscale + contorno em gradiente', async () => {
  const balloon = await loadBalloon();
  // Diagonal em degraus de 4px (pixel nativo ampliado 4x).
  const W = 160;
  const H = 160;
  const shape = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const inside = Math.floor(x / 4) * 4 + Math.floor(y / 4) * 4 < 150;
      shape[i] = 250; shape[i + 1] = 250; shape[i + 2] = 250;
      shape[i + 3] = inside ? 255 : 0;
    }
  }
  const gradientCount = (arr) => {
    let n = 0;
    for (let i = 0; i < W * H; i += 1) {
      const a = arr[i * 4 + 3];
      if (a > 20 && a < 235) n += 1;
    }
    return n;
  };
  const short = balloon.paintBalloonOutline(balloon.smoothBalloonAlpha(shape, W, H, 1.6), W, H);
  const proportional = balloon.paintBalloonOutline(
    balloon.smoothBalloonAlpha(shape, W, H, Math.min(6, Math.max(2, 4 * 1.1))),
    W,
    H,
  );
  assert.ok(gradientCount(proportional) > gradientCount(short) * 1.35,
    `gradiente proporcional alisa o degrau: curto=${gradientCount(short)} proporcional=${gradientCount(proportional)}`);
  const component = read('src/components/HqBalloonMode.tsx');
  assert.match(component, /Math\.min\(6, Math\.max\(2, upscale \* 1\.1\)\)/,
    'smooth da silhueta proporcional ao upscale');
});
