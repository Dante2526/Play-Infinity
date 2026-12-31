const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Near (2026-12-26, prints Dexter E9): clicar em "Episódios" abria a
// gaveta e a parte inferior do player bugava — faixa preta embaixo dos
// controles, mouse no preto. Causa dupla:
// 1) scrollIntoView({block:'center'}) no episódio atual rolava TODOS
//    os ancestrais, incluindo o documento (fullscreen é no
//    documentElement) — o palco subia pra "centrar" o botão.
// 2) O palco tinha `relative` + `fixed` juntos; no CSS gerado pelo
//    Tailwind .relative vem depois de .fixed e vence, então o
//    expandido nunca foi fixed de verdade e acompanhava a rolagem.
const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

let scroll;
test.before(async () => {
  scroll = await import("../src/utils/scrollWithinContainer.ts");
});

describe("scroll contido no container (drawer de episódios)", () => {
  test("center: episódio perto do fim centra só na lista", () => {
    // Lista 100..700 (600px), item em 640 com 60px: delta = 540-270.
    assert.equal(
      scroll.containerScrollDelta({
        containerStart: 100, containerSize: 600,
        itemStart: 640, itemSize: 60, align: "center",
      }),
      270,
    );
  });

  test("nearest: item já visível não move nada", () => {
    assert.equal(
      scroll.containerScrollDelta({
        containerStart: 100, containerSize: 600,
        itemStart: 300, itemSize: 60, align: "nearest",
      }),
      0,
    );
  });

  test("nearest: item cortado embaixo sobe só o necessário", () => {
    assert.equal(
      scroll.containerScrollDelta({
        containerStart: 100, containerSize: 600,
        itemStart: 680, itemSize: 60, align: "nearest",
      }),
      40,
    );
  });

  test("nearest: item cortado em cima desce só o necessário", () => {
    assert.equal(
      scroll.containerScrollDelta({
        containerStart: 100, containerSize: 600,
        itemStart: 60, itemSize: 60, align: "nearest",
      }),
      -40,
    );
  });

  test("item maior que o container alinha pelo início", () => {
    assert.equal(
      scroll.containerScrollDelta({
        containerStart: 0, containerSize: 200,
        itemStart: 50, itemSize: 400, align: "nearest",
      }),
      50,
    );
  });

  test("container inválido não gera delta", () => {
    assert.equal(
      scroll.containerScrollDelta({
        containerStart: 0, containerSize: 0,
        itemStart: 10, itemSize: 10, align: "center",
      }),
      0,
    );
  });
});

describe("wiring: nenhum overlay do player usa scrollIntoView", () => {
  const surfaces = [
    "src/components/player/EpisodeDrawer.tsx",
    "src/components/NetflixPlayerSkin.tsx",
    "src/components/live/LiveChannelDrawer.tsx",
    "src/components/player/ModalSeasonEpisodePicker.tsx",
    "src/components/VideoPlayerModal.tsx",
  ];
  for (const file of surfaces) {
    test(`${file} sem scrollIntoView`, () => {
      assert.doesNotMatch(read(file), /\.scrollIntoView\(/);
    });
  }

  test("drawer centra o episódio atual com scroll contido", () => {
    const drawer = read("src/components/player/EpisodeDrawer.tsx");
    assert.match(drawer, /scrollWithinContainer\(activeDrawerEpisodeRef\.current, \{ block: "center" \}\)/);
  });

  test("D-pad dentro de diálogo/player não rola a janela", () => {
    const tv = read("src/hooks/useSmartTV.ts");
    assert.match(tv, /closest\('\[role="dialog"\], \[data-player-open="true"\], \[data-live-player="true"\]'\)/);
    // TV: rolagem instantânea (smooth disputava com a navegação por setas);
    // fora da TV segue smooth.
    assert.match(tv, /scrollWithinContainer\(el, \{ block: 'nearest', inline: 'center', behavior: document\.body\.classList\.contains\('is-smart-tv'\) \? 'auto' : 'smooth' \}\)/);
  });

  test("palco expandido é fixed de verdade (sem relative junto)", () => {
    const modal = read("src/components/VideoPlayerModal.tsx");
    // relative só no modo card; expandido/PiP só fixed.
    assert.match(modal, /isExpanded \|\| isNativePiP \? "w-full h-full flex-1 fixed inset-0 z-\[999999\]" : "relative aspect-video"/);
    assert.doesNotMatch(modal, /className=\{`relative w-full bg-black/);
  });
});
