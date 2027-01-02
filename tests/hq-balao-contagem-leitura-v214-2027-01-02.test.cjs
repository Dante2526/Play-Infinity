/**
 * v214 (print do Near 2027-01-02): página contava 7 balões com 6
 * reais — o fantasma era a área branca grande de arte à direita
 * (papel cru 0,49 da caixa vs 0,65+ dos balões), não o KRASH.
 * Trava de papel cru barra fundo de arte e onomatopeia sem derrubar
 * cluster ligado (lóbulos). Leitura: balão ampliado maior na tela,
 * canvas de saída maior e nitidez/contraste mais fortes, sem
 * inventar letra (só pixels da página original).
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
  const filename = path.join(root, 'tests/virtual-hq-balloon-v214.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('contagem: fundo branco de arte e onomatopeia não viram balão', async () => {
  const balloon = await loadBalloon();
  const W = 900;
  const H = 1300;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 60, 90, 140);

  const realBalloon = (cx, cy, rx, ry) => {
    for (let y = cy - ry - 3; y <= cy + ry + 3; y += 1) {
      for (let x = cx - rx - 3; x <= cx + rx + 3; x += 1) {
        const outer = ((x - cx) / (rx + 3)) ** 2 + ((y - cy) / (ry + 3)) ** 2;
        const inner = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (outer <= 1 && inner > 1) set(x, y, 10, 10, 10);
        else if (inner <= 1) set(x, y, 252, 252, 250);
      }
    }
    for (let line = 0; line < 3; line += 1) {
      const y0 = cy - 16 + line * 14;
      for (let y = y0; y < y0 + 8; y += 1) {
        for (let x = cx - rx / 2; x <= cx + rx / 2; x += 3) set(Math.round(x), y, 20, 20, 20);
      }
    }
  };
  realBalloon(220, 180, 110, 58);
  realBalloon(220, 1120, 110, 58);

  // Fundo branco grande de arte (janela) com cacos escuros e
  // marquinhas alinhadas: papel cru ~metade da caixa.
  for (let y = 420; y <= 820; y += 1) {
    for (let x = 480; x <= 860; x += 1) set(x, y, 250, 250, 248);
  }
  for (let k = 0; k < 26; k += 1) {
    const x0 = 500 + ((k * 137) % 300);
    const y0 = 440 + ((k * 89) % 330);
    for (let y = y0; y < y0 + 46; y += 1) {
      for (let x = x0; x < x0 + 34; x += 1) set(x, y, 18, 22, 30);
    }
  }
  for (let line = 0; line < 3; line += 1) {
    const y0 = 560 + line * 30;
    for (let y = y0; y < y0 + 10; y += 1) {
      for (let x = 580; x <= 760; x += 4) set(x, y, 20, 20, 20);
    }
  }

  // Onomatopeia amarela: traços grossos ligados, sem caixa de papel.
  for (let letter = 0; letter < 5; letter += 1) {
    const x0 = 90 + letter * 74;
    for (let y = 520; y <= 680; y += 1) {
      for (let x = x0; x < x0 + 30; x += 1) set(x, y, 246, 226, 140);
    }
    for (let y = 520; y <= 550; y += 1) {
      for (let x = x0; x < x0 + 62; x += 1) set(x, y, 246, 226, 140);
    }
    for (let y = 650; y <= 680; y += 1) {
      for (let x = x0; x < x0 + 62; x += 1) set(x, y, 246, 226, 140);
    }
  }

  const found = balloon.detectBalloonsFromPixels(data, W, H, false);
  assert.equal(found.length, 2, `só os 2 balões reais, veio ${found.length}: ${JSON.stringify(found.map((b) => b.id))}`);
});

test('leitura: balão maior na tela, canvas maior, contraste sem inventar letra', () => {
  const component = read('src/components/HqBalloonMode.tsx');
  const service = read('src/services/hqBalloonMode.ts');
  assert.match(component, /max-h-\[68dvh\] w-\[92%\]/, 'foco sem esticar além da fonte (v215)');
  assert.match(component, /Math\.max\(54, balloon\.w \* 300\)/, 'balão pequeno proporcional sem borrar (v215)');
  assert.match(component, /balloonUpscaleScale\(mask\.width, mask\.height\)/, 'upscale limitado à fonte útil (v215)');
  assert.match(component, /sharpenBalloonPixels\(shaped\.data, output\.width, output\.height, 0\.4, Math\.max\(1, Math\.round\(upscale \* 0\.75\)\)\)/, 'nitidez final sem borrar (v215)');
  assert.match(service, /Math\.pow\(t, 1\.25\)/, 'tinta sem engrossar/borrar (v215)');
  assert.match(service, /pi:hq-balloons:v8:/, 'contagem antiga guardada não volta');
});

test('página nova abre normal: função ligada, ampliado só no toque', () => {
  const page = read('src/pages/ComicsPage.tsx');

  // Atravessar de página pela sequência fecha o zoom (goBalloonPage),
  // sem desligar o modo; dentro da mesma página o zoom continua.
  const goPage = page.slice(page.indexOf('const goBalloonPage'), page.indexOf('const nextBalloon'));
  assert.match(goPage, /setBalloonFocus\(false\)/, 'página nova sem balão ampliado');
  assert.doesNotMatch(goPage, /setBalloonMode\(false\)|setBalloonFocus\(true\)/, 'função continua ligada, sem abrir zoom');
  const next = page.slice(page.indexOf('const nextBalloon'), page.indexOf('const prevBalloon'));
  assert.match(next, /balloonIndex < balloons\.length - 1\) \{\s*setBalloonIndex\(balloonIndex \+ 1\);\s*setBalloonFocus\(true\)/, 'próximo na mesma página segue ampliado');
  assert.doesNotMatch(next, /setBalloonFocus\(true\);\s*goBalloonPage/, 'atravessar pra próxima não abre ampliado');
  const prev = page.slice(page.indexOf('const prevBalloon'), page.indexOf('const handleBalloonTap'));
  assert.match(prev, /balloonIndex > 0\) \{\s*setBalloonIndex\(balloonIndex - 1\);\s*setBalloonFocus\(true\)/, 'anterior na mesma página segue ampliado');
  assert.doesNotMatch(prev, /setBalloonFocus\(true\);\s*goBalloonPage/, 'voltar de página não abre ampliado');

  // Ampliar continua sendo toque: marcador e toque na página abrem.
  assert.match(page, /onClick=\{\(\) => \{ setBalloonIndex\(balloonPos\); if \(!balloonReorder\) setBalloonFocus\(true\)/, 'toque no marcador amplia');
  assert.match(page, /const pendingTap = balloonTapPendingRef\.current;[\s\S]{0,500}setBalloonFocus\(true\)/, 'toque pendente (outra página/scan) amplia no toque dele');

  // Capítulo novo (irmão): modo não desliga, zoom fecha e toque/scan
  // do capítulo anterior não abrem zoom no novo. Mangá usa o mesmo
  // leitor (RTL só muda a ordem de detecção).
  const chapterReset = page.slice(
    page.indexOf('setCurrentPage(Math.min(Math.max(0, session.initialPage)'),
    page.indexOf('}, [session.ticket.chapter.id]);'),
  );
  assert.doesNotMatch(chapterReset, /setBalloonMode\(false\)/, 'capítulo novo mantém a função ligada');
  assert.match(chapterReset, /setBalloonFocus\(false\)/, 'capítulo novo abre normal');
  assert.match(chapterReset, /balloonTapPendingRef\.current = null/, 'toque do capítulo anterior não vaza');
  assert.match(chapterReset, /balloonScanSeqRef\.current \+= 1/, 'scan do capítulo anterior invalidado');
  assert.match(page, /const balloonRtl = session\.kind === "manga" \|\| chapter\.kind === "manga"/, 'mangá no mesmo caminho');

  // Scan da página nova não mostra marcadores da anterior.
  assert.match(page, /Marcadores\/contagem da página anterior não vazam[\s\S]{0,120}setBalloons\(\[\]\);\s*setBalloonScanning\(true\)/, 'limpa antes de escanear a página nova');
});
