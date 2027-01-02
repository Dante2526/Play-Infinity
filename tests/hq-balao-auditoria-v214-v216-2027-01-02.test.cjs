/**
 * v216 (auditoria do Modo Balão sobre c4dccce/v214, prints p.13/14):
 * a v215 já tinha contido o vazamento pra calha, limitado ampliação
 * à fonte e subido o storage pra v7. Faltavam: mordida do watershed
 * (peer separado plantado dentro do alvo), atalho de 2 riscos largos
 * como texto, gamma inchando halo, contorno duplo, cache permanente
 * de falha e fallback oval distorcido em página alta.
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
  const filename = path.join(root, 'tests/virtual-hq-balloon-v216.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function pageWithEllipse(W, H, cx, cy, rx, ry) {
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 45, 75, 105);
  for (let y = cy - ry - 4; y <= cy + ry + 4; y += 1) {
    for (let x = cx - rx - 4; x <= cx + rx + 4; x += 1) {
      const outer = ((x - cx) / (rx + 4)) ** 2 + ((y - cy) / (ry + 4)) ** 2;
      const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      if (outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
      else if (inner <= 1) set(x, y, 252, 252, 250);
    }
  }
  for (let line = 0; line < 3; line += 1) {
    const y0 = cy - 24 + line * 20;
    for (let y = y0; y < y0 + 11; y += 1) {
      for (let x = cx - 55; x < cx + 55; x += 4) set(x, y, 15, 15, 15);
    }
  }
  return { data, set };
}

test('mordida: peer separado/fora do recorte não planta label dentro do alvo', async () => {
  const balloon = await loadBalloon();
  const W = 700;
  const H = 400;
  const { data } = pageWithEllipse(W, H, 220, 200, 110, 70);
  const base = {
    x0: 0, y0: 0, x1: W - 1, y1: H - 1,
    target: { x: 220, y: 200, r: 50 },
    expectW: 220, expectH: 140, expectCx: 220, expectCy: 200,
  };
  // Peer logo fora da borda direita (balão vizinho já separado por
  // contorno): antes o fallback amplo plantava a label dele na
  // borda do alvo e arrancava a lateral direita.
  for (const peers of [
    [{ x: 348, y: 200, r: 70 }],
    [{ x: -40, y: 200, r: 70 }],
    [{ x: 220, y: -60, r: 70 }],
  ]) {
    const mask = balloon.balloonMaskFromPixels(data, W, H, { ...base, peers });
    assert.ok(mask, 'máscara existe');
    assert.ok(mask.width >= 215, `largura inteira sem mordida: ${mask.width}`);
    assert.ok(mask.height >= 135, `altura inteira sem mordida: ${mask.height}`);
    const rightAlpha = mask.alpha[(200 - mask.y) * mask.width + (322 - mask.x)];
    assert.ok(rightAlpha > 0, 'borda direita do balão preservada');
  }
});

test('texto: 2 riscos largos sozinhos não provam balão', async () => {
  const balloon = await loadBalloon();
  const W = 900;
  const H = 1300;
  const { data, set } = pageWithEllipse(W, H, 450, 400, 220, 130);
  // Apaga os glifos e deixa só 2 linhas sólidas largas (borda/arte).
  for (let y = 300; y < 500; y += 1) {
    for (let x = 260; x < 640; x += 1) {
      const inner = ((x - 450) / 220) ** 2 + ((y - 400) / 130) ** 2;
      if (inner <= 1) set(x, y, 252, 252, 250);
    }
  }
  for (const y0 of [368, 408]) {
    for (let y = y0; y < y0 + 3; y += 1) for (let x = 350; x < 550; x += 1) set(x, y, 15, 15, 15);
  }
  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  assert.equal(found.length, 0, `2 riscos não viram balão, veio ${found.length}`);
});

test('qualidade: gamma não incha halo, sharpen com raio, contorno sem duplicar', async () => {
  const balloon = await loadBalloon();
  const W = 90;
  const H = 30;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, v) => { const i = x * 4; data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255; };
  for (let x = 0; x < W; x += 1) set(x, x < 30 ? 232 : x < 45 ? 140 : x < 60 ? 70 : 250);
  const out = balloon.enhanceBalloonPixels(data, W, H);
  assert.ok(out[5 * 4] > 245, 'papel limpo');
  assert.ok(out[37 * 4] > 95 && out[37 * 4] < 135, `halo sem inchar: ${out[37 * 4]}`);
  assert.ok(out[52 * 4] < 30, 'núcleo da letra preto');

  // Borrão largo (upscale): raio proporcional recupera mais que 1px.
  const SW = 80;
  const SH = 40;
  const soft = new Uint8ClampedArray(SW * SH * 4);
  for (let y = 0; y < SH; y += 1) {
    for (let x = 0; x < SW; x += 1) {
      const i = (y * SW + x) * 4;
      const v = Math.round(245 - 165 * Math.exp(-((x - 40) ** 2) / 8));
      soft[i] = v; soft[i + 1] = v; soft[i + 2] = v; soft[i + 3] = 255;
    }
  }
  const at = (arr, x) => arr[(20 * SW + x) * 4];
  const r1 = balloon.sharpenBalloonPixels(soft, SW, SH, 0.4, 1);
  const r3 = balloon.sharpenBalloonPixels(soft, SW, SH, 0.4, 3);
  assert.ok(at(r3, 40) < at(r1, 40) - 10,
    `raio proporcional ao upscale age no borrão largo: r1=${at(r1, 40)} r3=${at(r3, 40)}`);

  // Contorno: anel fora existe, dentro não empilha segundo traço.
  const OW = 120;
  const OH = 90;
  const shape = new Uint8ClampedArray(OW * OH * 4);
  for (let y = 20; y < 70; y += 1) {
    for (let x = 25; x < 95; x += 1) {
      const i = (y * OW + x) * 4;
      shape[i] = 250; shape[i + 1] = 250; shape[i + 2] = 250; shape[i + 3] = 255;
    }
  }
  const outlined = balloon.paintBalloonOutline(shape, OW, OH);
  const px = (x, y) => outlined[(y * OW + x) * 4];
  assert.equal(px(24, 45), 0, 'anel fino fora da forma');
  assert.equal(px(27, 45), 250, 'interior logo após a borda intacto');
  assert.equal(outlined[(45 * OW + 20) * 4 + 3], 0, 'longe da forma transparente');
});

test('cache/fallback/grow: falha não gruda, aspecto da página, teto de expansão', async () => {
  const balloon = await loadBalloon();
  const capped = balloon.capBalloonCropGrow(
    { x: 0.4, y: 0.4, w: 0.2, h: 0.1 },
    { left: 2, right: 2, top: 2, bottom: 2 },
  );
  assert.ok(capped.left <= 0.26 && capped.top <= 0.24, `grow com teto: ${JSON.stringify(capped)}`);
  const tall = balloon.balloonFallbackAspect({ x: 0.3, y: 0.3, w: 0.24, h: 0.06 }, 0.5);
  const square = balloon.balloonFallbackAspect({ x: 0.3, y: 0.3, w: 0.24, h: 0.06 }, 1);
  assert.ok(Math.abs(square / tall - 2) < 0.01, 'fallback acompanha a proporção da página');

  const component = read('src/components/HqBalloonMode.tsx');
  const service = read('src/services/hqBalloonMode.ts');
  assert.match(component, /if \(!result && balloonShapeCache\.get\(key\) === promise\) balloonShapeCache\.delete\(key\)/,
    'falha transitória sai do cache');
  assert.match(component, /capBalloonCropGrow\(balloon, grow\)/, 'expansão do recorte com teto');
  assert.match(component, /balloonFallbackAspect\(balloon, pageAspect\)/, 'fallback sem distorcer');
  assert.match(service, /sIdx > 0 && \(seed\.x < 0/, 'peer fora do recorte é ignorado');
  assert.match(service, /bestIdx < 0 && sIdx === 0/, 'fallback amplo só pro alvo');
  assert.match(service, /pi:hq-balloons:v8:/, 'storage v8 força re-scan');
});
