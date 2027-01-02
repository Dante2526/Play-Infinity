/**
 * v215 (prints do Near 2027-01-02): p.13 balão 4/6 e 5/6 com texto
 * borrado (ampliação além da fonte útil) e p.14 balão 3/10 com
 * recorte branco gigante — a máscara vazava do balão pra rede branca
 * de calhas/fundo de arte ligada a ele, e a contagem tinha duplicado
 * grande sobre o balão real do meio.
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
  const filename = path.join(root, 'tests/virtual-hq-balloon-v215.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('recorte: máscara não vaza pra rede branca de calhas/arte', async () => {
  const balloon = await loadBalloon();
  const W = 900;
  const H = 700;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 40, 70, 90);
  // Calhas brancas + arte clara ligada cobrindo o recorte.
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (x < 46 || x > 854 || y < 40 || y > 660 || (x > 282 && x < 318) || (y > 232 && y < 268)) {
        set(x, y, 250, 250, 248);
      }
    }
  }
  for (let y = 60; y < 640; y += 1) {
    for (let x = 60; x < 845; x += 1) if ((x + y) % 9) set(x, y, 238, 240, 236);
  }
  // Balão real com contorno aberto no topo (ligado à rede branca).
  const cx = 300;
  const cy = 250;
  const rx = 95;
  const ry = 58;
  for (let y = cy - ry - 4; y <= cy + ry + 4; y += 1) {
    for (let x = cx - rx - 4; x <= cx + rx + 4; x += 1) {
      const outer = ((x - cx) / (rx + 4)) ** 2 + ((y - cy) / (ry + 4)) ** 2;
      const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      if (outer <= 1 && inner > 1) {
        if (y < cy - ry + 6 && Math.abs(x - cx) < 26) set(x, y, 252, 252, 250);
        else set(x, y, 10, 10, 10);
      } else if (inner <= 1) set(x, y, 252, 252, 250);
    }
  }
  for (let line = 0; line < 3; line += 1) {
    const y0 = cy - 24 + line * 20;
    for (let y = y0; y < y0 + 11; y += 1) {
      for (let x = cx - 55; x < cx + 55; x += 4) set(x, y, 15, 15, 15);
    }
  }
  const mask = balloon.balloonMaskFromPixels(data, W, H, {
    x0: 0, y0: 0, x1: W - 1, y1: H - 1,
    target: { x: cx, y: cy, r: 55 },
    peers: [{ x: 120, y: 90, r: 40 }, { x: 480, y: 410, r: 40 }],
    expectW: 190, expectH: 116, expectCx: cx, expectCy: cy,
  });
  assert.ok(mask, 'máscara contida existe (não cai no fallback)');
  assert.ok(mask.width <= 190 * 1.8, `largura contida: ${mask.width}`);
  assert.ok(mask.height <= 116 * 1.95, `altura contida (antes vazava 6x): ${mask.height}`);
});

test('contagem: rede branca gigante não vira balão nem duplicado', async () => {
  const balloon = await loadBalloon();
  const W = 900;
  const H = 1300;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 50, 80, 120);
  const real = (ccx, ccy, rrx, rry) => {
    for (let y = ccy - rry - 3; y <= ccy + rry + 3; y += 1) {
      for (let x = ccx - rrx - 3; x <= ccx + rrx + 3; x += 1) {
        const o = ((x - ccx) / (rrx + 3)) ** 2 + ((y - ccy) / (rry + 3)) ** 2;
        const inn = ((x - ccx) / rrx) ** 2 + ((y - ccy) / rry) ** 2;
        if (o <= 1 && inn > 1) set(x, y, 10, 10, 10);
        else if (inn <= 1) set(x, y, 252, 252, 250);
      }
    }
    for (let line = 0; line < 3; line += 1) {
      const y0 = ccy - 16 + line * 14;
      for (let y = y0; y < y0 + 8; y += 1) {
        for (let x = ccx - rrx / 2; x <= ccx + rrx / 2; x += 3) set(Math.round(x), y, 20, 20, 20);
      }
    }
  };
  real(220, 180, 110, 58);
  real(220, 1120, 110, 58);
  // Rede branca gigante no meio: moldura + calhas + arte clara +
  // cacos escuros + marquinhas de texto em dois "lóbulos".
  for (let y = 380; y <= 900; y += 1) {
    for (let x = 60; x <= 840; x += 1) {
      if (x < 110 || x > 790 || y < 430 || y > 850 || (x > 430 && x < 470) || (y > 620 && y < 660)) {
        set(x, y, 250, 250, 248);
      }
    }
  }
  for (let y = 450; y < 610; y += 1) for (let x = 130; x < 420; x += 1) if ((x + y) % 6) set(x, y, 240, 242, 238);
  for (let y = 680; y < 840; y += 1) for (let x = 490; x < 780; x += 1) if ((x - y) % 6) set(x, y, 240, 242, 238);
  for (let k = 0; k < 40; k += 1) {
    const x0 = 90 + ((k * 173) % 700);
    const y0 = 410 + ((k * 97) % 450);
    for (let y = y0; y < y0 + 34; y += 1) for (let x = x0; x < x0 + 26; x += 1) set(x, y, 18, 22, 30);
  }
  for (const [tx, ty] of [[270, 530], [630, 760]]) {
    for (let line = 0; line < 3; line += 1) {
      const y0 = ty - 16 + line * 14;
      for (let y = y0; y < y0 + 8; y += 1) for (let x = tx - 55; x < tx + 55; x += 3) set(x, y, 20, 20, 20);
    }
  }
  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  assert.equal(found.length, 2, `só os 2 reais, veio ${found.length}: ${JSON.stringify(found.map((b) => b.id))}`);
  assert.ok(found.every((b) => b.w * b.h < 0.045), 'nenhum falso grande na lista');
});

test('qualidade: ampliação e exibição limitadas à fonte útil', async () => {
  const balloon = await loadBalloon();
  assert.equal(balloon.balloonUpscaleScale(120, 70), 4, 'fonte pequena amplia no máximo 4x');
  assert.ok(balloon.balloonUpscaleScale(900, 500) <= 2, 'fonte grande não estica até 2600');
  assert.equal(balloon.balloonUpscaleScale(2400, 1200), 1, 'fonte já grande não amplia');
  // 125px de fonte num celular DPR ~2,3: teto ~185px CSS (~45% da
  // tela), não 96% borrado.
  const cap = balloon.balloonDisplayMaxCssWidth(125, 2.3);
  assert.ok(cap >= 170 && cap <= 200, `teto de exibição pela fonte: ${cap}`);
  assert.ok(balloon.balloonDisplayMaxCssWidth(400, 2.3) > 500, 'fonte maior pode ocupar mais tela');

  const component = read('src/components/HqBalloonMode.tsx');
  const service = read('src/services/hqBalloonMode.ts');
  assert.match(component, /balloonUpscaleScale\(mask\.width, mask\.height\)/, 'upscale limitado');
  assert.match(component, /balloonDisplayMaxCssWidth\(shape\.nativeWidth/, 'exibição limitada à fonte');
  assert.match(component, /max-h-\[68dvh\] w-\[92%\]/, 'foco sem esticar até a borda');
  // v217: raio proporcional ao upscale (1,6 deixava degrau de 4px serrilhado).
  assert.match(component, /Math\.min\(6, Math\.max\(2, upscale \* 1\.1\)\)/, 'silhueta proporcional ao upscale');
  assert.match(service, /Math\.pow\(t, 1\.25\)/, 'tinta sem engrossar/borrar');
  assert.match(service, /pi:hq-balloons:v8:/, 'contagem antiga guardada não volta');
});
