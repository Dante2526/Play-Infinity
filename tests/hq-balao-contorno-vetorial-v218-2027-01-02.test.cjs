/**
 * v218 (auditoria sobre cac2920/v217): contorno preto sumia (radius
 * 1,3–2px na saída + d<=0.6 morto) e silhueta ondulada estrutural
 * (mordida JPEG ampliada). Correção: contorno externo suavizado como
 * curva fechada, clip+stroke vetorial no canvas; raster só fallback.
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
  const filename = path.join(root, 'tests/virtual-hq-balloon-v218.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function alphaFrom(W, H, inside) {
  const alpha = new Uint8ClampedArray(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (inside(x, y)) alpha[y * W + x] = 255;
    }
  }
  return alpha;
}

function roughness(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[(i - 1 + points.length) % points.length];
    const b = points[i];
    const c = points[(i + 1) % points.length];
    sum += Math.hypot(a.x - 2 * b.x + c.x, a.y - 2 * b.y + c.y);
  }
  return sum / points.length;
}

function bbox(points) {
  return {
    minX: Math.min(...points.map((p) => p.x)),
    maxX: Math.max(...points.map((p) => p.x)),
    minY: Math.min(...points.map((p) => p.y)),
    maxY: Math.max(...points.map((p) => p.y)),
  };
}

test('contorno ondulado (JPEG): suavização apaga a onda sem achatar a forma', async () => {
  const balloon = await loadBalloon();
  const W = 220; const H = 160;
  // Elipse com mordidas periódicas de ±3px na borda (bloco JPEG).
  const alpha = alphaFrom(W, H, (x, y) => {
    const dx = (x - 110) / 88;
    const dy = (y - 80) / 58;
    const r = Math.hypot(dx, dy);
    const wave = 1 + 0.045 * Math.sin(Math.atan2(dy, dx) * 24);
    return r <= wave;
  });
  const raw = balloon.extractBalloonContour(alpha, W, H);
  assert.ok(raw && raw.length > 100, `contorno extraído (${raw && raw.length} pts)`);
  const smooth = balloon.smoothBalloonContour(raw);
  assert.ok(
    roughness(smooth) < roughness(raw) * 0.45,
    `onda reduzida: ${roughness(raw).toFixed(3)} -> ${roughness(smooth).toFixed(3)}`,
  );
  const rb = bbox(raw);
  const sb = bbox(smooth);
  assert.ok(Math.abs(sb.maxX - rb.maxX) <= 4 && Math.abs(sb.minX - rb.minX) <= 4, 'largura preservada');
  assert.ok(Math.abs(sb.maxY - rb.maxY) <= 4 && Math.abs(sb.minY - rb.minY) <= 4, 'altura preservada');
});

test('pontinha aguda preservada e base reta do watershed arredonda', async () => {
  const balloon = await loadBalloon();
  const W = 240; const H = 160;
  // Elipse + cauda triangular estreita pra direita.
  const alpha = alphaFrom(W, H, (x, y) => {
    const ellipse = ((x - 95) / 80) ** 2 + ((y - 80) / 55) ** 2 <= 1;
    const tail = x >= 150 && x <= 228 && Math.abs(y - 80) <= (228 - x) * 0.16 + 1;
    return ellipse || tail;
  });
  const raw = balloon.extractBalloonContour(alpha, W, H);
  const smooth = balloon.smoothBalloonContour(raw);
  assert.ok(bbox(smooth).maxX >= bbox(raw).maxX - 3,
    `ponta não achata: ${bbox(raw).maxX} -> ${bbox(smooth).maxX}`);

  // Balão colado cortado reto embaixo (watershed): canto arredonda.
  const flat = alphaFrom(220, 160, (x, y) =>
    ((x - 110) / 88) ** 2 + ((y - 70) / 58) ** 2 <= 1 && y <= 105);
  const flatRaw = balloon.extractBalloonContour(flat, 220, 160);
  const flatSmooth = balloon.smoothBalloonContour(flatRaw);
  // Perto do canto (x 42–52) a base reta raw está em y=105; suavizada
  // ela sobe em curva (canto arredondado), sem baixar o centro da base.
  const yNearX = (pts, tx) => {
    const lower = pts.filter((p) => p.y > 90);
    return lower.reduce((best, p) =>
      Math.abs(p.x - tx) < Math.abs(best.x - tx) ? p : best, lower[0]).y;
  };
  assert.ok(yNearX(flatSmooth, 40) < 103.6,
    `canto do corte reto arredonda em curva: y ${yNearX(flatSmooth, 40).toFixed(1)} no canto`);
  assert.ok(yNearX(flatSmooth, 110) >= 104.5, 'centro da base não sobe');
  assert.ok(bbox(flatSmooth).maxY >= 102, 'base não sobe demais');
});

test('máscara vazia/desconectada/furo: maior componente ou null seguro', async () => {
  const balloon = await loadBalloon();
  assert.equal(balloon.extractBalloonContour(new Uint8ClampedArray(100 * 80), 100, 80), null, 'vazia -> null');
  const tiny = alphaFrom(100, 80, (x, y) => x >= 40 && x < 46 && y >= 30 && y < 36);
  assert.equal(balloon.extractBalloonContour(tiny, 100, 80), null, 'pequena demais -> null');

  const W = 260; const H = 160;
  const alpha = alphaFrom(W, H, (x, y) => {
    const main = ((x - 90) / 70) ** 2 + ((y - 80) / 50) ** 2 <= 1;
    const hole = ((x - 90) / 25) ** 2 + ((y - 80) / 16) ** 2 <= 1;
    const blob = ((x - 225) / 18) ** 2 + ((y - 40) / 14) ** 2 <= 1;
    return (main && !hole) || blob;
  });
  const contour = balloon.extractBalloonContour(alpha, W, H);
  assert.ok(contour, 'contorno do componente principal');
  assert.ok(bbox(contour).maxX < 175, 'blob desconectado fora');
  assert.ok(bbox(contour).minX <= 25 && bbox(contour).maxY >= 125, 'contorno externo, não o furo');

  // v219: contorno em coordenadas nativas (centro do pixel); quem
  // desenha escala+desloca na montagem do Path2D, extraindo uma vez.
  const vector = balloon.balloonVectorContour(alpha, W, H);
  assert.ok(vector && vector.length >= 8, 'vetor nativo');
  assert.ok(bbox(vector).maxX < 175, 'coordenadas nativas, sem escala embutida');
  assert.equal(balloon.balloonVectorContour(new Uint8ClampedArray(W * H), W, H), null, 'sem forma -> null');
});

test('stroke proporcional à saída e fallback raster com borda interna sólida', async () => {
  const balloon = await loadBalloon();
  assert.equal(balloon.balloonOutlineStrokeWidth(1800, 900), 11, 'saída grande: ~1,2% do menor lado');
  assert.equal(balloon.balloonOutlineStrokeWidth(400, 300), 4, 'piso de 4px');
  assert.ok(balloon.balloonOutlineStrokeWidth(1200, 800) > balloon.balloonOutlineStrokeWidth(600, 400),
    'cresce com a saída (não some ao reduzir no celular)');

  const OW = 240; const OH = 180;
  const shape = new Uint8ClampedArray(OW * OH * 4);
  for (let y = 40; y < 140; y += 1) {
    for (let x = 50; x < 190; x += 1) {
      const i = (y * OW + x) * 4;
      shape[i] = 250; shape[i + 1] = 250; shape[i + 2] = 250; shape[i + 3] = 255;
    }
  }
  const outlined = balloon.paintBalloonOutline(shape, OW, OH);
  const px = (x, y) => outlined[(y * OW + x) * 4];
  assert.equal(px(49, 90), 0, 'anel externo preto');
  assert.equal(px(50, 90), 0, 'borda interna sólida (d<=0.6 morto corrigido)');
  assert.equal(px(54, 90), 250, 'interior intacto logo após o traço');
  assert.equal(outlined[(90 * OW + 30) * 4 + 3], 0, 'longe transparente');
});

test('componente: clip+stroke vetorial primário, raster só fallback', async () => {
  const component = read('src/components/HqBalloonMode.tsx');
  assert.match(component, /new Path2D\(\)/, 'Path2D do contorno suavizado');
  assert.match(component, /outputContext\.clip\(path\)/, 'clip vetorial recorta a imagem ampliada');
  assert.match(component, /outputContext\.stroke\(path\)/, 'stroke vetorial desenha o contorno');
  assert.match(component, /lineJoin = "round"/, 'junção redonda');
  assert.match(component, /strokeStyle = "#000000"/, 'contorno preto');
  assert.match(component, /balloonOutlineStrokeWidth\(curW, curH\)/, 'espessura proporcional à saída');
  assert.match(component, /typeof Path2D !== "undefined"/, 'sem Path2D cai no fallback');
  assert.match(component, /balloonVectorContour\(mask\.shape/, 'contorno vem da máscara cheia segmentada');
  // Fallback honesto mantido, mas fora do caminho vetorial.
  const vectorAt = component.indexOf('outputContext.clip(path)');
  const fallbackAt = component.indexOf('paintBalloonOutline(shaped.data');
  assert.ok(vectorAt > 0 && fallbackAt > vectorAt, 'raster só depois do ramo vetorial (else)');
  assert.match(component, /smoothBalloonAlpha\(shaped\.data/, 'fallback mantém silhueta raster');
});
