const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");

// Near (2026-12-26): Guardião expandido cortado; depois: "nn quero
// rolar, ajusta sem isso". Card compacto (desktop 2 colunas, celular
// enxuto) que encolhe proporcionalmente até caber inteiro — sem
// rolagem, tudo visível de uma vez.
describe("Guardião expandido cabe inteiro sem rolar (2026-12-26)", () => {
  const { computeGuardianPanelLayout, computeGuardianPanelFit } = loadProduction(
    "src/components/guardianPanelLayout.ts",
    ["computeGuardianPanelLayout", "computeGuardianPanelFit"],
  );

  const viewports = [
    { viewportWidth: 1920, viewportHeight: 1080 },
    { viewportWidth: 1366, viewportHeight: 640 }, // notebook baixo (print do Near)
    { viewportWidth: 390, viewportHeight: 844 },
    { viewportWidth: 360, viewportHeight: 560 },
    { viewportWidth: 320, viewportHeight: 480 },
  ];

  test("card dentro da viewport em qualquer posição, altura escalada cabe", () => {
    for (const vp of viewports) {
      const asideWidth = vp.viewportWidth >= 640 ? 128 : 56;
      const asideHeight = vp.viewportWidth >= 640 ? 56 : 48;
      const positions = [
        null,
        { x: 10, y: 10 },
        { x: vp.viewportWidth - asideWidth - 10, y: 10 },
        { x: 10, y: vp.viewportHeight - asideHeight - 10 },
        { x: vp.viewportWidth - asideWidth - 10, y: vp.viewportHeight - asideHeight - 10 },
        { x: Math.floor(vp.viewportWidth / 2) - 20, y: Math.floor(vp.viewportHeight / 2) - 20 },
      ];
      for (const pos of positions) {
        const layout = computeGuardianPanelLayout({ ...vp, pos, asideWidth, asideHeight });
        const edge = vp.viewportWidth >= 640 ? 24 : 12;
        const anchorLeft = pos ? pos.x : vp.viewportWidth - edge - asideWidth;
        const anchorTop = pos ? pos.y : vp.viewportHeight - edge - asideHeight;
        const panelLeft = anchorLeft + layout.offsetLeft;
        assert.ok(panelLeft >= 12, `esquerda fora: ${panelLeft}`);
        assert.ok(panelLeft + layout.panelWidth <= vp.viewportWidth - 12, "direita fora");
        // alturas naturais plausíveis: compacto, print do Near, muitos alertas
        for (const natural of [320, 520, 800, 1200]) {
          const scale = computeGuardianPanelFit(natural, layout.maxHeight);
          assert.ok(scale > 0 && scale <= 1);
          const scaled = natural * scale;
          const panelTop = layout.openUpward
            ? anchorTop + asideHeight - 56 - scaled
            : anchorTop + 56;
          assert.ok(panelTop >= 12 - 0.01, `topo fora: ${panelTop} natural=${natural}`);
          assert.ok(panelTop + scaled <= vp.viewportHeight - 12 + 0.01, "rodapé fora");
        }
      }
    }
    // desktop largo pras 2 colunas; celular usa a largura toda
    assert.strictEqual(
      computeGuardianPanelLayout({ viewportWidth: 1366, viewportHeight: 640, pos: null, asideWidth: 128, asideHeight: 56 }).panelWidth,
      640,
    );
    assert.strictEqual(
      computeGuardianPanelLayout({ viewportWidth: 390, viewportHeight: 844, pos: null, asideWidth: 56, asideHeight: 48 }).panelWidth,
      366,
    );
    assert.strictEqual(computeGuardianPanelFit(300, 500), 1);
    assert.ok(Math.abs(computeGuardianPanelFit(1000, 500) - 0.5) < 1e-9);
  });

  test("sem rolagem no card, compacto em 2 colunas, nada truncado", () => {
    const content = fs.readFileSync(
      path.join(__dirname, "..", "src", "components", "AdminMascotWidget.tsx"),
      "utf-8",
    );
    const panel = content.split("Modal / Card Expansível")[1];
    assert.strictEqual(panel.includes("overflow-y-auto"), false, "rolagem voltou");
    assert.strictEqual(panel.includes("custom-scrollbar"), false);
    assert.match(content, /computeGuardianPanelFit\(naturalHeight, panelLayout\.maxHeight\)/);
    assert.match(content, /transform: `scale\(\$\{panelFit\.scale\}\)`/);
    assert.match(content, /grid-cols-\[1\.15fr_0\.85fr\]/);
    assert.strictEqual(/<h4[^>]*truncate/.test(content), false);
    assert.match(content, /<h4[^>]*break-words/);
  });
});
