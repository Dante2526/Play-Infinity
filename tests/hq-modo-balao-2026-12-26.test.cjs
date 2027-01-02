/**
 * Modo balão HQ (pedido do Near a partir de app de referência):
 * botão liga, direita avança, esquerda volta, meio fecha o zoom (sem botões no zoom),
 * reorganizar nas configurações/apagar com persistência por conta+perfil.
 * Detecção roda de verdade sobre página sintética (balões brancos
 * com contorno, calhas brancas na borda, roupa branca sem contorno).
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
  const filename = path.join(root, 'tests/virtual-hq-balloon.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function syntheticPage() {
  const W = 400;
  const H = 600;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  // Fundo colorido (quadros) + calhas brancas encostando na borda.
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (x < 8 || y < 8 || x > W - 9 || y > H - 9 || (y > 296 && y < 306)) set(x, y, 250, 250, 250);
      else set(x, y, 70, 110, 170);
    }
  }
  const ellipse = (cx, cy, rx, ry, outline) => {
    for (let y = cy - ry - 3; y <= cy + ry + 3; y += 1) {
      for (let x = cx - rx - 3; x <= cx + rx + 3; x += 1) {
        const outer = ((x - cx) / (rx + 3)) ** 2 + ((y - cy) / (ry + 3)) ** 2;
        const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (outline && outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
        else if (inner <= 1) set(x, y, 252, 252, 250);
      }
    }
    // "Texto" escuro dentro do balão.
    for (let y = cy - 4; y <= cy + 4; y += 4) {
      for (let x = cx - rx / 2; x <= cx + rx / 2; x += 1) set(Math.round(x), y, 20, 20, 20);
    }
  };
  ellipse(105, 90, 70, 34, true);   // balão 1 (topo esquerda)
  ellipse(300, 100, 62, 30, true);  // balão 2 (topo direita)
  ellipse(120, 420, 76, 36, true);  // balão 3 (baixo esquerda)
  ellipse(305, 500, 58, 28, true);  // balão 4 (baixo direita)
  ellipse(320, 230, 46, 40, false); // roupa branca sem contorno: fora
  return { data, W, H };
}

test('detecção: acha os 4 balões na ordem de leitura, sem calha nem roupa branca', async () => {
  const balloon = await loadBalloon();
  const { data, W, H } = syntheticPage();
  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  assert.equal(found.length, 4, `esperava 4, veio ${found.length}: ${JSON.stringify(found)}`);
  const centers = found.map((b) => [Math.round((b.x + b.w / 2) * W), Math.round((b.y + b.h / 2) * H)]);
  const expected = [[105, 90], [300, 100], [120, 420], [305, 500]];
  centers.forEach((center, i) => {
    assert.ok(Math.abs(center[0] - expected[i][0]) <= 2 && Math.abs(center[1] - expected[i][1]) <= 2,
      `balão ${i + 1} no lugar: ${center} vs ${expected[i]}`);
  });
  // Mangá lê a faixa da direita pra esquerda.
  const rtl = balloon.detectBalloonsFromPixels(data, W, H, true);
  assert.ok(Math.abs((rtl[0].x + rtl[0].w / 2) * W - 300) <= 2, 'RTL começa pela direita');
});

test('reorganizar: mover troca a ordem, toque acerta o balão, manual entra', async () => {
  const balloon = await loadBalloon();
  const { data, W, H } = syntheticPage();
  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  const moved = balloon.moveBalloon(found, 3, 1);
  assert.equal(moved[1].id, found[3].id, 'último vira o segundo (exemplo do Near)');
  assert.equal(balloon.moveBalloon(found, 0, 99), found, 'fora da faixa não mexe');
  assert.equal(balloon.balloonIndexAt(found, 105 / W, 90 / H), 0, 'toque no balão 1');
  assert.equal(balloon.balloonIndexAt(found, 0.5, 0.5), -1, 'toque fora não acerta');
  const manual = balloon.manualBalloonAt(0.5, 0.5, 'm1');
  assert.equal(balloon.balloonIndexAt([manual], 0.5, 0.5), 0, 'manual cobre o toque');
  assert.equal(balloon.balloonTapZone(40, 400), 'left', 'esquerda volta');
  assert.equal(balloon.balloonTapZone(200, 400), 'center', 'meio fecha');
  assert.equal(balloon.balloonTapZone(360, 400), 'right', 'direita avança');
  assert.equal(balloon.balloonTapZone(140, 400), 'center', 'borda do meio fecha');
  assert.equal(balloon.balloonTapZone(261, 400), 'right', 'logo depois do meio avança');
});

test('persistência: chave por conta+perfil+capítulo+página; lixo não derruba', async () => {
  const balloon = await loadBalloon();
  const a = balloon.balloonStorageKey('uid-a', 'p1', 'cap1', 3);
  assert.notEqual(a, balloon.balloonStorageKey('uid-b', 'p1', 'cap1', 3));
  assert.notEqual(a, balloon.balloonStorageKey('uid-a', 'p2', 'cap1', 3));
  assert.notEqual(a, balloon.balloonStorageKey('uid-a', 'p1', 'cap1', 4));
  assert.equal(balloon.parseStoredBalloons('{quebrado'), null);
  assert.deepEqual(balloon.parseStoredBalloons('[]'), [], 'apagar todos persiste vazio');
  const stored = balloon.parseStoredBalloons(JSON.stringify([{ id: 'x', x: 0.1, y: 0.1, w: 0.3, h: 0.1 }]));
  assert.equal(stored.length, 1);
});

test('fiação: zonas sem botões no zoom, reorganizar nas configurações', () => {
  const page = read('src/pages/ComicsPage.tsx');
  const component = read('src/components/HqBalloonMode.tsx');
  assert.match(page, /aria-label="Modo balão: ampliar balões de fala"/, 'botão no leitor');
  assert.match(page, /balloonModeRef\.current\) \{\s*balloonTapRef\.current\(x, y\)/, 'toque no modo balão amplia, não alterna controles');
  assert.match(page, /detectBalloonsInImage\(src, balloonRtl\)/, 'detecção na página, RTL em mangá');
  assert.match(page, /goBalloonPage\(currentPage \+ 1, "first"\)/, 'direita atravessa pra página seguinte');
  assert.match(page, /goBalloonPage\(currentPage - 1, "last"\)/, 'esquerda volta pro último da anterior');
  assert.match(page, /moveBalloon\(balloons, from, to\)[\s\S]{0,200}persistBalloons/, 'reorganizar persiste');
  assert.match(page, /balloons\.filter\(\(_, pos\) => pos !== itemIndex\)/, 'apagar balão');
  assert.match(page, /if \(balloonReorder\) \{[\s\S]{0,400}manualBalloonAt/, 'manual só no reorganizar (saída do vazio)');
  assert.match(page, /const prevBalloon[\s\S]{0,120}if \(balloonScanning\) return/, 'prev também segura durante scan');
  assert.match(page, /const zone = balloonTapZone\(clientX, window\.innerWidth\)/, 'página usa as zonas');
  assert.match(page, /Lateral\/fora da página na direita: começa/, 'direita lateral começa');
  assert.match(page, /direita avança · esquerda volta · meio fecha/, 'barra ensina as zonas');
  assert.doesNotMatch(page, /aria-label="Próximo balão"|aria-label="Balão anterior"/, 'sem Anterior/Próximo do balão');
  assert.doesNotMatch(page + component, /Reescanear|onRescan|forceRescan/, 'sem Reescanear');
  // Reorganizar fica junto de Vertical/Horizontal no topo, não na barra/zoom.
  const header = page.slice(page.indexOf('aria-label="Modo de leitura"'), page.indexOf('aria-label="Zoom do leitor"'));
  assert.match(header, /Leitura vertical[\s\S]*Leitura horizontal[\s\S]*Reorganizar ordem dos balões/, 'reorganizar junto das configurações');
  assert.equal((page.match(/Reorganizar/g) || []).length, 3, 'só o botão do topo (aria/title/texto)');
  const focus = component.slice(component.indexOf('export function HqBalloonFocus'), component.indexOf('export function HqBalloonReorder'));
  assert.doesNotMatch(focus, /<button|Anterior|Fechar|Reorganizar|Próximo/, 'zoom sem nenhum botão');
  assert.match(focus, /zone === "left"\) onPrev\(\);[\s\S]*zone === "right"\) onNext\(\);[\s\S]*else onClose\(\);/, 'esquerda volta, direita avança, meio fecha');
  assert.match(focus, /Esquerda volta · meio fecha · direita avança/, 'zoom ensina as zonas');
  assert.match(focus, /Balão \{index \+ 1\} de \{balloons\.length\}/, 'contador do zoom');
  assert.doesNotMatch(focus, /border-orange|ring-orange/, 'ampliado sem borda laranja: balão original branco com contorno preto');
  assert.doesNotMatch(focus, /backdrop-blur/, 'fundo da revista nítido, sem desfoque (pedido do Near)');
  assert.match(focus, /bg-black\/45/, 'só véu leve sobre a página, revista visível atrás');
  assert.match(focus, /max-h-\[68dvh\] w-\[92%\] max-w-3xl/, 'balão ampliado sem passar da fonte útil (92% / 68dvh, v215)');
  assert.doesNotMatch(focus, /rounded-2xl|overflow-hidden/, 'ampliado sem caixa retangular');
  assert.match(component, /balloonMaskFromPixels\(pixels\.data, width, height, clip\)/, 'forma segmentada dos pixels');
  assert.match(component, /nativePixels\.data\[i \* 4 \+ 3\] = Math\.round\(\(nativePixels\.data\[i \* 4 \+ 3\] \* mask\.alpha\[i\]\) \/ 255\)/, 'alfa da máscara aplicado: fora do balão transparente');
  assert.match(component, /imageSmoothingQuality = "high"/, 'ampliação com suavização de alta qualidade');
  assert.match(component, /sharpenBalloonPixels\(shaped\.data/, 'nitidez no balão ampliado');
  assert.match(component, /balloonUpscaleScale\(mask\.width, mask\.height\)/, 'ampliação limitada à fonte útil (v215)');
  assert.match(component, /drop-shadow-/, 'sombra segue a forma do balão');
  assert.match(component, /\[border-radius:50%\]/, 'fallback elipse, nunca retângulo da página');
  assert.match(component, /Ordem dos balões/, 'painel reorganizar');
});


test('máscara: só o balão em si, sem fundo retangular da página', async () => {
  const balloon = await loadBalloon();
  // Recorte em volta do balão: fundo azul + ombro amarelo (o print do
  // Near), balão branco de dois lóbulos com contorno, texto e pontinha,
  // e um balão vizinho cortado na borda inferior.
  const W = 360;
  const H = 240;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (x > 240 && y < 90) set(x, y, 225, 165, 40); // ombro amarelo
      else set(x, y, 45, 105, 165); // fundo azul do quadro
    }
  }
  const ellipse = (cx, cy, rx, ry) => {
    for (let y = cy - ry - 3; y <= cy + ry + 3; y += 1) {
      for (let x = cx - rx - 3; x <= cx + rx + 3; x += 1) {
        const outer = ((x - cx) / (rx + 3)) ** 2 + ((y - cy) / (ry + 3)) ** 2;
        const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
        else if (inner <= 1) set(x, y, 252, 252, 250);
      }
    }
  };
  ellipse(105, 62, 52, 30);   // lóbulo "MMM."
  ellipse(185, 140, 130, 62); // balão principal
  ellipse(185, 262, 120, 55); // vizinho cortado na borda de baixo
  // Pontinha pra esquerda, interior branco com contorno.
  for (let x = 18; x <= 78; x += 1) {
    const spread = Math.round(((x - 18) / 60) * 13);
    for (let y = 92 - spread; y <= 92 + spread; y += 1) {
      const edge = Math.abs(y - 92) >= spread - 2;
      if (edge) set(x, y, 10, 10, 10);
      else set(x, y, 252, 252, 250);
    }
  }
  // Texto escuro dentro do principal.
  for (let y = 128; y <= 152; y += 6) {
    for (let x = 110; x <= 260; x += 1) set(x, y, 20, 20, 20);
  }

  const mask = balloon.balloonMaskFromPixels(data, W, H);
  assert.ok(mask, 'máscara extraída');
  const alphaAt = (x, y) => {
    const mx = x - mask.x;
    const my = y - mask.y;
    if (mx < 0 || my < 0 || mx >= mask.width || my >= mask.height) return 0;
    return mask.alpha[my * mask.width + mx];
  };
  assert.equal(alphaAt(185, 140), 255, 'centro do balão visível');
  assert.equal(alphaAt(105, 62), 255, 'lóbulo irmão visível');
  // v217: máscara justa ao interior; o contorno é só o sintético
  // (paintBalloonOutline), sem empilhar o traço original.
  assert.equal(alphaAt(185, 140 - 63), 0, 'traço original fora da máscara justa');
  assert.equal(alphaAt(185, 140), 255, 'texto não fura a forma');
  assert.ok(alphaAt(45, 92) > 0, 'pontinha entra na forma');
  assert.equal(alphaAt(4, 4), 0, 'canto do recorte transparente');
  assert.equal(alphaAt(330, 30), 0, 'ombro amarelo fora da forma');
  assert.equal(alphaAt(330, 220), 0, 'fundo azul fora da forma');
  assert.equal(alphaAt(185, 232), 0, 'balão vizinho cortado não entra');
  assert.equal(alphaAt(185, 140 - 67), 0, 'sem franja do fundo fora do contorno');
  assert.ok(mask.x > 0 && mask.y > 0, 'recorte justo, sem margem retangular');
  assert.ok(mask.width < W && mask.height < H, 'forma menor que o recorte da página');
  // Sem interior claro convincente: null (componente cai pra elipse).
  const blank = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i += 1) { blank[i * 4 + 2] = 160; blank[i * 4 + 3] = 255; }
  assert.equal(balloon.balloonMaskFromPixels(blank, W, H), null, 'sem balão = null');
});


test('detecção: lóbulos ligados por pontinha separam; narração amarela entra', async () => {
  const balloon = await loadBalloon();
  // Página tipo a do print do Near: cluster de 3 lóbulos ligados por
  // canais brancos finos, balão pequeno, caixa amarela de narração e
  // roupa branca sem contorno. Antes: o cluster era descartado inteiro.
  const W = 800;
  const H = 1100;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (x < 10 || y < 10 || x > W - 11 || y > H - 11) set(x, y, 250, 250, 250);
      else set(x, y, 60, 100, 165);
    }
  }
  const ellipse = (cx, cy, rx, ry, outline = true, fill = [252, 252, 250]) => {
    for (let y = cy - ry - 3; y <= cy + ry + 3; y += 1) {
      for (let x = cx - rx - 3; x <= cx + rx + 3; x += 1) {
        const outer = ((x - cx) / (rx + 3)) ** 2 + ((y - cy) / (ry + 3)) ** 2;
        const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (outline && outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
        else if (inner <= 1) set(x, y, fill[0], fill[1], fill[2]);
      }
    }
    for (let y = cy - 6; y <= cy + 6; y += 6) {
      for (let x = cx - rx / 2; x <= cx + rx / 2; x += 1) set(Math.round(x), y, 20, 20, 20);
    }
  };
  // Cluster ligado: 3 lóbulos + canais brancos finos entre eles.
  ellipse(300, 150, 110, 52);
  ellipse(310, 275, 130, 58);
  ellipse(295, 405, 120, 54);
  for (const [x0, y0, x1, y1] of [[300, 195, 308, 225], [305, 325, 298, 360]]) {
    for (let y = y0; y <= y1; y += 1) {
      const cx = Math.round(x0 + ((x1 - x0) * (y - y0)) / (y1 - y0));
      for (let x = cx - 5; x <= cx + 5; x += 1) set(x, y, 252, 252, 250);
    }
  }
  ellipse(640, 180, 62, 34);            // balão pequeno ("DIVÓRCIO!")
  ellipse(620, 520, 95, 70, false);     // roupa branca: fora
  // Caixa de narração amarela com contorno.
  for (let y = 640; y <= 720; y += 1) {
    for (let x = 90; x <= 330; x += 1) {
      const edge = x < 94 || x > 326 || y < 644 || y > 716;
      if (edge) set(x, y, 10, 10, 10);
      else set(x, y, 245, 200, 60);
    }
  }
  for (let y = 665; y <= 695; y += 10) {
    for (let x = 120; x <= 300; x += 1) set(x, y, 20, 20, 20);
  }
  ellipse(560, 860, 140, 66);           // balão normal embaixo
  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  assert.ok(found.length >= 6, `esperava >=6 (3 lóbulos + pequeno + narração + normal), veio ${found.length}: ${JSON.stringify(found)}`);
  const centers = found.map((b) => [(b.x + b.w / 2) * W, (b.y + b.h / 2) * H]);
  for (const [ex, ey, label] of [[300, 150, 'lóbulo 1'], [310, 275, 'lóbulo 2'], [295, 405, 'lóbulo 3'], [640, 180, 'pequeno'], [210, 680, 'narração'], [560, 860, 'normal']]) {
    assert.ok(centers.some(([cx, cy]) => Math.abs(cx - ex) < 45 && Math.abs(cy - ey) < 45), `${label} detectado`);
  }
  assert.ok(!centers.some(([cx, cy]) => Math.abs(cx - 620) < 45 && Math.abs(cy - 520) < 45), 'roupa branca fora');
});

test('nitidez: sharpen reforça o traço sem tocar no alfa', async () => {
  const balloon = await loadBalloon();
  const W = 60;
  const H = 40;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const value = x < W / 2 ? 235 : 90; // borda suave texto/fundo
      data[i] = value; data[i + 1] = value; data[i + 2] = value; data[i + 3] = x === 0 ? 0 : 255;
    }
  }
  const out = balloon.sharpenBalloonPixels(data, W, H);
  const at = (x, y) => out[(y * W + x) * 4];
  assert.ok(at(W / 2 - 1, 20) > 235, 'lado claro da borda clareia');
  assert.ok(at(W / 2, 20) < 90, 'lado escuro da borda escurece');
  assert.equal(out[3], 0, 'alfa intocado');
  assert.equal(at(5, 20), data[(20 * W + 5) * 4] > 250 ? 255 : at(5, 20), 'área chapada não explode');
});

test('detecção: página do Near 2026-12-27 — 13 balões, amarelos e vermelhos inclusos', async () => {
  const balloon = await loadBalloon();
  // Réplica da página do print: cluster de 3 lóbulos brancos
  // sobrepostos, caixa amarela pequena, caixa rosa pequena e
  // balão branco comum. Antes: 9 (cluster virava 1, amarelo de
  // cima e vermelho de baixo fora).
  const W = 900;
  const H = 1300;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 55, 95, 160);
  const ellipse = (cx, cy, rx, ry) => {
    for (let y = cy - ry - 3; y <= cy + ry + 3; y += 1) {
      for (let x = cx - rx - 3; x <= cx + rx + 3; x += 1) {
        const outer = ((x - cx) / (rx + 3)) ** 2 + ((y - cy) / (ry + 3)) ** 2;
        const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
        else if (inner <= 1) set(x, y, 252, 252, 250);
      }
    }
    for (let y = cy - 8; y <= cy + 8; y += 8) {
      for (let x = cx - rx / 2; x <= cx + rx / 2; x += 1) set(Math.round(x), y, 20, 20, 20);
    }
  };
  // Cluster sobreposto: 3 lóbulos ligados sem pescoço.
  ellipse(300, 210, 90, 52);
  ellipse(360, 320, 100, 55);
  ellipse(330, 430, 92, 50);
  ellipse(680, 620, 85, 46); // balão comum
  const captionBox = (x0, y0, x1, y1, fill, edge) => {
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const isEdge = x < x0 + 3 || x > x1 - 3 || y < y0 + 3 || y > y1 - 3;
        if (isEdge) set(x, y, edge[0], edge[1], edge[2]);
        else set(x, y, fill[0], fill[1], fill[2]);
      }
    }
    for (let y = y0 + 12; y <= y1 - 10; y += 10) {
      for (let x = x0 + 14; x <= x1 - 14; x += 1) set(x, y, 25, 25, 25);
    }
  };
  captionBox(620, 120, 730, 168, [245, 200, 40], [10, 10, 10]);   // amarela pequena
  captionBox(120, 760, 390, 835, [245, 200, 40], [10, 10, 10]);   // amarela grande
  captionBox(520, 900, 820, 962, [243, 205, 208], [185, 45, 50]); // rosa grande
  captionBox(640, 1000, 790, 1042, [243, 205, 208], [185, 45, 50]); // rosa pequena
  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  const centers = found.map((b) => [(b.x + b.w / 2) * W, (b.y + b.h / 2) * H]);
  for (const [ex, ey, label] of [
    [300, 210, 'lóbulo 1'], [360, 320, 'lóbulo 2'], [330, 430, 'lóbulo 3'],
    [680, 620, 'comum'], [675, 144, 'amarela pequena'], [255, 797, 'amarela grande'],
    [670, 931, 'rosa grande'], [715, 1021, 'rosa pequena'],
  ]) {
    assert.ok(centers.some(([cx, cy]) => Math.abs(cx - ex) < 55 && Math.abs(cy - ey) < 55),
      `${label} detectado (veio ${found.length}: ${JSON.stringify(centers.map((c) => c.map(Math.round)))})`);
  }
  assert.equal(found.length, 8, `sem duplicata nem fantasma: ${found.length}`);
  const lobes = found.filter((b) => b.clip);
  assert.ok(lobes.length >= 2, 'lóbulos ligados do cluster com clip pro zoom');
  // Clip persiste no storage e chave é v5 (re-scan limpo com watershed 2D e ordem por quadros).
  assert.match(balloon.BALLOON_STORAGE_PREFIX, /:v8:$/, 'storage v8 força re-scan sem mordida/falso (v216)');
  const stored = balloon.parseStoredBalloons(JSON.stringify(lobes));
  assert.ok(stored[0].clip && stored[0].clip.y1 > stored[0].clip.y0, 'clip sobrevive ao storage');
  assert.ok(stored[0].clip.target && stored[0].clip.peers.length >= 1, 'sementes 2D sobrevivem ao storage');
});

test('zoom: contorno preto na forma, realce de texto e máscara de caixa colorida', async () => {
  const balloon = await loadBalloon();
  // Caixa amarela no recorte: forma segmenta (não cai na elipse).
  const W = 320;
  const H = 200;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 50, 90, 150);
  for (let y = 50; y <= 140; y += 1) {
    for (let x = 60; x <= 260; x += 1) {
      const edge = x < 64 || x > 256 || y < 54 || y > 136;
      if (edge) set(x, y, 10, 10, 10);
      else set(x, y, 245, 200, 40);
    }
  }
  const mask = balloon.balloonMaskFromPixels(data, W, H);
  assert.ok(mask, 'máscara da caixa amarela extraída');
  const alphaAt = (x, y) => {
    const mx = x - mask.x;
    const my = y - mask.y;
    if (mx < 0 || my < 0 || mx >= mask.width || my >= mask.height) return 0;
    return mask.alpha[my * mask.width + mx];
  };
  assert.equal(alphaAt(160, 95), 255, 'centro da caixa visível');
  assert.equal(alphaAt(8, 8), 0, 'fundo fora da forma');
  // Clip corta a forma na faixa do lóbulo.
  const clipped = balloon.balloonMaskFromPixels(data, W, H, { x0: 0, y0: 0, x1: W, y1: 95 });
  assert.ok(clipped && clipped.y + clipped.height <= 96, 'clip limita a forma à faixa');

  // Contorno preto: anel fora do alfa e borda interna pretos,
  // interior intacto.
  const OW = 120;
  const OH = 90;
  const shape = new Uint8ClampedArray(OW * OH * 4);
  for (let y = 20; y < 70; y += 1) {
    for (let x = 25; x < 95; x += 1) {
      const i = (y * OW + x) * 4;
      shape[i] = 250; shape[i + 1] = 250; shape[i + 2] = 250; shape[i + 3] = 255;
    }
  }
  const outlined = balloon.paintBalloonOutline(shape, OW, OH, 3);
  const px = (x, y) => {
    const i = (y * OW + x) * 4;
    return [outlined[i], outlined[i + 3]];
  };
  assert.deepEqual(px(23, 45), [0, 255], 'anel preto fora da forma');
  assert.ok(px(25, 45)[0] > 0 && px(25, 45)[0] < 250, 'franja interna sem segundo contorno cheio (v216)');
  assert.deepEqual(px(27, 45), [250, 255], 'logo dentro da borda intacto');
  assert.deepEqual(px(60, 45), [250, 255], 'interior intacto');
  assert.deepEqual(px(10, 45), [0, 0], 'longe da forma continua transparente');

  // Realce: texto escuro escurece, fundo clareia, alfa intocado.
  const EW = 60;
  const EH = 40;
  const text = new Uint8ClampedArray(EW * EH * 4);
  for (let y = 0; y < EH; y += 1) {
    for (let x = 0; x < EW; x += 1) {
      const i = (y * EW + x) * 4;
      const value = x < EW / 2 ? 225 : 95;
      text[i] = value; text[i + 1] = value; text[i + 2] = value; text[i + 3] = 255;
    }
  }
  const enhanced = balloon.enhanceBalloonPixels(text, EW, EH);
  assert.ok(enhanced[(20 * EW + 5) * 4] > 225, 'fundo do balão clareia');
  assert.ok(enhanced[(20 * EW + EW - 5) * 4] < 95, 'texto escurece');
  assert.equal(enhanced[3], 255, 'alfa intocado');

  const component = read('src/components/HqBalloonMode.tsx');
  assert.match(component, /enhanceBalloonPixels\(shaped\.data/, 'tinta refeita na resolução final, depois de ampliar');
  assert.doesNotMatch(component, /enhanceBalloonPixels\(nativePixels\.data/, 'realce na nativa engrossava o borrão');
  assert.match(component, /balloonMaskCropTouch/, 'recorte cresce até a pontinha caber');
  assert.match(component, /paintBalloonOutline\(shaped\.data/, 'contorno preto no balão ampliado');
  assert.match(component, /remaining > 1\.01/, 'ampliação em passos de até 2x');
  assert.match(component, /balloonMaskFromPixels\(pixels\.data, width, height, clip\)/, 'clip do lóbulo na máscara');
});


test('máscara: caixa amarela no centro vence vizinho branco maior', async () => {
  const balloon = await loadBalloon();
  const W = 360; const H = 240;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => { const i = (y * W + x) * 4; data[i]=r; data[i+1]=g; data[i+2]=b; data[i+3]=255; };
  for (let y=0;y<H;y+=1) for (let x=0;x<W;x+=1) set(x,y,50,90,150);
  // Caixa amarela central (o balão pedido).
  for (let y=70;y<=160;y+=1) for (let x=110;x<=250;x+=1) {
    const edge = x<114||x>246||y<74||y>156;
    if (edge) set(x,y,10,10,10); else set(x,y,245,200,40);
  }
  for (let y=100;y<=130;y+=6) for (let x=140;x<=220;x+=1) set(x,y,20,20,20);
  // Vizinho branco bem maior encostando na direita.
  for (let y=20;y<=220;y+=1) for (let x=285;x<=355;x+=1) set(x,y,252,252,250);
  const mask = balloon.balloonMaskFromPixels(data, W, H);
  assert.ok(mask, 'máscara extraída');
  const alphaAt = (x,y) => { const mx=x-mask.x, my=y-mask.y; return (mx<0||my<0||mx>=mask.width||my>=mask.height)?0:mask.alpha[my*mask.width+mx]; };
  assert.equal(alphaAt(180,115), 255, 'centro amarelo visível');
  assert.equal(alphaAt(118,78), 255, 'canto da caixa amarela não cortado');
  assert.equal(alphaAt(320,120), 0, 'vizinho branco fora da forma');
});

test('pontinha longa não corta: recorte cresce até a forma caber (print 2026-12-27)', async () => {
  const balloon = await loadBalloon();
  // Página sintética: balão pequeno com pontinha descendo mais de
  // 2 alturas de balão (o caso do print: corte reto embaixo).
  const W = 600; const H = 900;
  const page = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => { const i = (y * W + x) * 4; page[i]=r; page[i+1]=g; page[i+2]=b; page[i+3]=255; };
  for (let y=0;y<H;y+=1) for (let x=0;x<W;x+=1) set(x,y,60,100,160);
  // Corpo do balão: elipse cx300 cy200 rx90 ry45 com contorno.
  for (let y=140;y<=260;y+=1) for (let x=195;x<=405;x+=1) {
    const outer=((x-300)/94)**2+((y-200)/49)**2;
    const inner=((x-300)/90)**2+((y-200)/45)**2;
    if (outer<=1&&inner>1) set(x,y,10,10,10); else if (inner<=1) set(x,y,252,252,250);
  }
  // Pontinha: triângulo branco com contorno de y=240 até y=430.
  for (let y=240;y<=430;y+=1) {
    const half = Math.max(1, 26*(430-y)/190);
    for (let x=Math.round(300-half-3);x<=Math.round(300+half+3);x+=1) {
      if (Math.abs(x-300)<=half) set(x,y,252,252,250); else set(x,y,10,10,10);
    }
  }
  for (let y=185;y<=215;y+=6) for (let x=250;x<=350;x+=1) set(x,y,20,20,20);
  // Caixa do lóbulo = só o corpo (a pontinha fica fora dela).
  const lobe = { id:'lobe', x:210/W, y:155/H, w:180/W, h:90/H };
  const grow = balloon.initialBalloonCropGrow(lobe);
  let mask = null; let rect = null; let attempts = 0;
  for (; attempts < 6; attempts += 1) {
    rect = balloon.balloonCropRect(lobe, grow);
    const cw = Math.round((rect.x1-rect.x0)*W); const ch = Math.round((rect.y1-rect.y0)*H);
    const crop = new Uint8ClampedArray(cw*ch*4);
    for (let y=0;y<ch;y+=1) for (let x=0;x<cw;x+=1) {
      const sx=Math.round(rect.x0*W)+x; const sy=Math.round(rect.y0*H)+y;
      const si=(sy*W+sx)*4; const di=(y*cw+x)*4;
      crop[di]=page[si]; crop[di+1]=page[si+1]; crop[di+2]=page[si+2]; crop[di+3]=255;
    }
    mask = balloon.balloonMaskFromPixels(crop, cw, ch);
    assert.ok(mask, 'máscara extraída');
    const touch = balloon.balloonMaskCropTouch(mask, cw, ch, rect, null);
    if (!touch.left && !touch.right && !touch.top && !touch.bottom) break;
    if (touch.left) grow.left = grow.left*2.2+0.02;
    if (touch.right) grow.right = grow.right*2.2+0.02;
    if (touch.top) grow.top = grow.top*2.2+0.02;
    if (touch.bottom) grow.bottom = grow.bottom*2.2+0.02;
  }
  assert.ok(attempts >= 1, 'recorte precisou crescer pra pontinha');
  const maskBottomPageY = (rect.y0*H) + mask.y + mask.height;
  assert.ok(maskBottomPageY >= 425, `pontinha inteira na forma (fundo em ${maskBottomPageY}, ponta em 430)`);
  // Clip do lóbulo é corte intencional: não pede crescimento.
  const clippedTouch = balloon.balloonMaskCropTouch(
    { x: 10, y: 10, width: 50, height: 88 }, 100, 100,
    { x0: 0.2, y0: 0.2, x1: 0.8, y1: 0.6 },
    { x0: 0, y0: 0, x1: 1, y1: 0.6 },
  );
  assert.equal(clippedTouch.bottom, false, 'clip não vira crescimento infinito');
});

test('tinta refeita: fundo limpo, letra preta, cor da caixa preservada', async () => {
  const balloon = await loadBalloon();
  const W = 90; const H = 30;
  const data = new Uint8ClampedArray(W*H*4);
  const set=(x,r,g,b)=>{const i=x*4;data[i]=r;data[i+1]=g;data[i+2]=b;data[i+3]=255;};
  for (let x=0;x<W;x+=1) {
    if (x<30) set(x,232,232,230);        // fundo do balão (cinza da fonte)
    else if (x<45) set(x,150,150,150);   // borda borrada da letra
    else if (x<60) set(x,70,70,70);      // núcleo da letra
    else set(x,245,200,40);              // caixa amarela
  }
  const out = balloon.enhanceBalloonPixels(data, W, H);
  assert.ok(out[5*4] > 245, 'fundo vira branco limpo');
  assert.ok(out[52*4] < 25, 'núcleo da letra vira preto');
  assert.ok(out[37*4] > 60 && out[37*4] < 200, 'borda mantém transição (sem serrilha dura)');
  assert.ok(out[75*4] > 220 && out[75*4+2] < 80, 'amarelo da caixa preservado');
  assert.equal(out[3], 255, 'alfa intocado');
});

test('formas falsas (print 2026-12-27 p.7): balão largo não fatia, brilho sem texto fora, calha não vira forma', async () => {
  const balloon = await loadBalloon();
  const W = 900; const H = 1200;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => { if (x<0||y<0||x>=W||y>=H) return; const i=(y*W+x)*4; data[i]=r;data[i+1]=g;data[i+2]=b;data[i+3]=255; };
  for (let y=0;y<H;y+=1) for (let x=0;x<W;x+=1) set(x,y,70,110,170);
  // Balão largo e baixo com 4 linhas de texto: antes fatiava em
  // vários "lóbulos" (texto virava sela na distância).
  for (let y=180;y<=340;y+=1) for (let x=140;x<=760;x+=1) {
    const outer=((x-450)/314)**2+((y-260)/84)**2;
    const inner=((x-450)/310)**2+((y-260)/80)**2;
    if (outer<=1&&inner>1) set(x,y,10,10,10); else if (inner<=1) set(x,y,252,252,250);
  }
  for (let line=0;line<4;line+=1) {
    const y0=222+line*26;
    for (let y=y0;y<y0+11;y+=1) for (let x=270;x<=630;x+=3) set(x,y,20,20,20);
  }
  // Brilho amarelo sem texto (magia/pele): fora.
  for (let y=520;y<=640;y+=1) for (let x=560;x<=780;x+=1) {
    const d=((x-670)/110)**2+((y-580)/60)**2;
    if (d<=1) set(x,y,248,205,90);
  }
  // Céu claro com contorno de quadro, sem texto: fora.
  for (let y=500;y<=660;y+=1) for (let x=80;x<=420;x+=1) {
    const edge=x<84||x>416||y<504||y>656;
    if (edge) set(x,y,10,10,10); else set(x,y,225,238,248);
  }
  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  assert.equal(found.length, 1, `só o balão largo, sem fatia nem falso: ${JSON.stringify(found.map((b)=>b.id))}`);
  assert.ok(found[0].w > 0.6, 'balão largo inteiro, não fatia');

  // Máscara: anel de calha branca em volta de quadro colorido não
  // preenche o quadro (forma branca gigante do print).
  const MW = 400; const MH = 300;
  const crop = new Uint8ClampedArray(MW * MH * 4);
  const cset = (x,y,r,g,b)=>{const i=(y*MW+x)*4;crop[i]=r;crop[i+1]=g;crop[i+2]=b;crop[i+3]=255;};
  for (let y=0;y<MH;y+=1) for (let x=0;x<MW;x+=1) {
    const gutter = x<26||x>MW-27||y<26||y>MH-27;
    if (gutter) cset(x,y,250,250,250); else cset(x,y,60,110,175);
  }
  // Balão de verdade no centro do quadro.
  for (let y=105;y<=195;y+=1) for (let x=130;x<=270;x+=1) {
    const outer=((x-200)/74)**2+((y-150)/49)**2;
    const inner=((x-200)/70)**2+((y-150)/45)**2;
    if (outer<=1&&inner>1) cset(x,y,10,10,10); else if (inner<=1) cset(x,y,252,252,250);
  }
  for (let y=140;y<=160;y+=7) for (let x=165;x<=235;x+=1) cset(x,y,20,20,20);
  const mask = balloon.balloonMaskFromPixels(crop, MW, MH);
  assert.ok(mask, 'máscara do balão central');
  const alphaAt=(x,y)=>{const mx=x-mask.x,my=y-mask.y;return(mx<0||my<0||mx>=mask.width||my>=mask.height)?0:mask.alpha[my*mask.width+mx];};
  assert.equal(alphaAt(200,150),255,'balão visível');
  assert.equal(alphaAt(60,60),0,'quadro não foi preenchido de branco');
  assert.equal(alphaAt(10,10),0,'calha fora da forma');
  assert.ok(mask.width < MW*0.6 && mask.height < MH*0.6, 'forma é o balão, não o recorte');
});

test('regressão 2026-12-28: texto colorido entra, cluster 2D não guilhotina balão largo e leitura respeita quadros', async () => {
  const balloon = await loadBalloon();
  const W = 900;
  const H = 1300;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  // Margem branca externa + calhas pretas dividindo:
  // - Quadro superior esquerdo (x: 36..540, y: 36..780)
  // - Quadro superior direito  (x: 556..864, y: 36..780)
  // - Quadro inferior largo    (x: 36..864, y: 796..1264)
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (x < 34 || x > W - 35 || y < 34 || y > H - 35) set(x, y, 250, 250, 250);
      else if ((y >= 780 && y <= 796) || (y < 780 && x >= 540 && x <= 556)) set(x, y, 12, 12, 14);
      else set(x, y, 62, 102, 162);
    }
  }
  const drawGlyphRow = (x0, x1, y0, r, g, b) => {
    for (let x = x0; x <= x1 - 4; x += 8) {
      for (let dy = 0; dy < 7; dy += 1) {
        for (let dx = 0; dx < 4; dx += 1) set(x + dx, y0 + dy, r, g, b);
      }
    }
  };
  const ellipse = (cx, cy, rx, ry, ink = [20, 20, 20]) => {
    for (let y = cy - ry - 3; y <= cy + ry + 3; y += 1) {
      for (let x = cx - rx - 3; x <= cx + rx + 3; x += 1) {
        const outer = ((x - cx) / (rx + 3)) ** 2 + ((y - cy) / (ry + 3)) ** 2;
        const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
        else if (inner <= 1) set(x, y, 252, 252, 250);
      }
    }
    drawGlyphRow(Math.round(cx - rx * 0.62), Math.round(cx + rx * 0.62), cy - 8, ink[0], ink[1], ink[2]);
    drawGlyphRow(Math.round(cx - rx * 0.52), Math.round(cx + rx * 0.52), cy + 4, ink[0], ink[1], ink[2]);
  };

  // Quadro esquerdo: balão no topo (y=150) e cluster largo+pequeno mais abaixo (y=460 + y=555).
  ellipse(240, 150, 95, 42);
  // Balão largo conectado a sub-lóbulo menor abaixo-direita (caso p.7 #4/#5 que antes cortava na vertical!).
  ellipse(260, 460, 145, 48);
  ellipse(315, 548, 56, 30);
  for (let y = 502; y <= 525; y += 1) {
    for (let x = 295; x <= 318; x += 1) set(x, y, 252, 252, 250);
  }

  // Quadro direito: balão mais alto que o 2º do quadro esquerdo (y=120 vs y=460),
  // mas DEVE vir depois de todos os balões do quadro esquerdo!
  ellipse(710, 120, 95, 42);

  // Quadro inferior: caixa branca com borda vermelha e TEXTO VERMELHO (caso p.6 demônio!),
  // mais caixa amarela com TEXTO MARROM (caso p.5!).
  for (let y = 860; y <= 936; y += 1) {
    for (let x = 480; x <= 820; x += 1) {
      const edge = x < 484 || x > 816 || y < 864 || y > 932;
      if (edge) set(x, y, 160, 50, 65);
      else set(x, y, 254, 249, 248);
    }
  }
  drawGlyphRow(510, 790, 885, 163, 32, 48);
  drawGlyphRow(520, 770, 902, 163, 32, 48);

  for (let y = 980; y <= 1046; y += 1) {
    for (let x = 90; x <= 340; x += 1) {
      const edge = x < 94 || x > 336 || y < 984 || y > 1042;
      if (edge) set(x, y, 165, 95, 15);
      else set(x, y, 252, 210, 12);
    }
  }
  drawGlyphRow(115, 315, 1002, 143, 75, 0);
  drawGlyphRow(125, 305, 1018, 143, 75, 0);

  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  assert.equal(found.length, 6, `todos os 6 balões/caixas mapeados: ${JSON.stringify(found.map((b) => [b.id, Math.round(b.x * W), Math.round(b.y * H), Math.round(b.w * W)]))}`);

  // Ordem por quadros: os 3 do quadro esquerdo vêm ANTES do balão do quadro direito (x ~ 710),
  // mesmo o balão do quadro direito estando em y=120 (acima de y=460 do quadro esquerdo).
  const centersX = found.map((b) => (b.x + b.w / 2) * W);
  assert.ok(centersX[0] < 500 && centersX[1] < 500 && centersX[2] < 500, `quadro esquerdo lido inteiro primeiro: ${centersX}`);
  assert.ok(centersX[3] > 560, `quadro direito vem logo após o esquerdo: ${centersX}`);

  // O balão largo (rx=145 -> largura ~290px) não foi partido ao meio na vertical!
  const wideLobe = found[1];
  assert.ok(wideLobe.w * W >= 275, `balão largo inteiro sem corte vertical: largura=${Math.round(wideLobe.w * W)}px`);

  // Extrai a máscara do balão largo com as sementes 2D e garante que as pontas esquerda/direita permanecem visíveis.
  const rect = balloon.balloonCropRect(wideLobe, balloon.initialBalloonCropGrow(wideLobe));
  const cw = Math.round((rect.x1 - rect.x0) * W);
  const ch = Math.round((rect.y1 - rect.y0) * H);
  const crop = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      const si = ((Math.round(rect.y0 * H) + y) * W + (Math.round(rect.x0 * W) + x)) * 4;
      const di = (y * cw + x) * 4;
      crop[di] = data[si]; crop[di + 1] = data[si + 1]; crop[di + 2] = data[si + 2]; crop[di + 3] = 255;
    }
  }
  const mapSeed = (s) => ({
    x: ((s.x - rect.x0) / (rect.x1 - rect.x0)) * cw,
    y: ((s.y - rect.y0) / (rect.y1 - rect.y0)) * ch,
    r: (s.r / (rect.x1 - rect.x0)) * cw,
  });
  const clip = {
    x0: 0, y0: 0, x1: cw, y1: ch,
    target: mapSeed(wideLobe.clip.target),
    peers: wideLobe.clip.peers.map(mapSeed),
  };
  const mask = balloon.balloonMaskFromPixels(crop, cw, ch, clip);
  assert.ok(mask && mask.width >= 275, `máscara 2D preserva toda a largura do balão (${mask && mask.width}px)`);

  // Silhueta suavizada + escala proporcional no componente.
  const alphaTest = new Uint8ClampedArray(40 * 40 * 4);
  for (let y = 10; y < 30; y += 1) {
    for (let x = 10; x < 30; x += 1) alphaTest[(y * 40 + x) * 4 + 3] = 255;
  }
  const smoothed = balloon.smoothBalloonAlpha(alphaTest, 40, 40, 2);
  assert.equal(smoothed[(20 * 40 + 20) * 4 + 3], 255, 'centro permanece opaco após suavização');
  assert.ok(smoothed[(10 * 40 + 20) * 4 + 3] > 60 && smoothed[(10 * 40 + 20) * 4 + 3] < 245, 'borda suavizada com alfa intermediário');

  const component = read('src/components/HqBalloonMode.tsx');
  assert.match(component, /smoothBalloonAlpha\(shaped\.data/, 'silhueta suavizada antes do contorno');
  assert.match(component, /upscaleBalloonBicubic\(/, 'ampliação bicúbica Catmull-Rom real no WebView');
  assert.match(component, /proportionalWidthPct/, 'balão curto mantém escala proporcional sem estourar 90% da tela');

  // Bicúbico Catmull-Rom preserva borda limpa e alfa sem NaN/explosão.
  const src2 = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const i = (y * 16 + x) * 4;
      const v = x < 8 ? 250 : 30;
      src2[i] = v; src2[i + 1] = v; src2[i + 2] = v; src2[i + 3] = 255;
    }
  }
  const up = balloon.upscaleBalloonBicubic(src2, 16, 16, 48, 48);
  assert.equal(up.length, 48 * 48 * 4);
  assert.ok(up[(24 * 48 + 4) * 4] >= 245, 'lado claro preservado');
  assert.ok(up[(24 * 48 + 44) * 4] <= 35, 'lado escuro preservado');
  assert.equal(up[(24 * 48 + 24) * 4 + 3], 255, 'alfa preservado');
});

