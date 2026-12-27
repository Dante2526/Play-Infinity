const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

// Near (2026-12-26): título do player por cima dos botões no mobile
// (print Jogos Vorazes em paisagem) — escolheu a opção 3: título
// embaixo, acima da barra de progresso, topo só com botões.
// Celular em paisagem passa de 640px de largura, então a condição
// mobile é largura <640px OU altura ≤500px; as duas variantes
// separadas (max-sm + max-height) são o OU — a sintaxe com vírgula
// dentro de um @media arbitrário não gera CSS no Tailwind 3.4
// (provado compilando), por isso este teste trava as duas classes.
const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

describe("título do player embaixo no mobile — opção 3 (2026-12-26)", () => {
  const topBar = read("src/components/player/SkinTopBar.tsx");
  const skin = read("src/components/NetflixPlayerSkin.tsx");

  test("título central do topo some no mobile (largura ou altura)", () => {
    assert.match(
      topBar,
      /max-sm:hidden \[@media\(max-height:500px\)\]:hidden/,
      "centro da SkinTopBar precisa esconder em <640px e em altura ≤500px",
    );
    // Desktop/TV (largo e alto) mantém o título central de sempre.
    assert.match(topBar, /\{topTitleText\}/);
  });

  test("título embaixo aparece só no mobile, acima da timeline", () => {
    const titleIdx = skin.indexOf("hidden max-sm:flex [@media(max-height:500px)]:flex");
    const timelineIdx = skin.indexOf("LINHA DA TIMELINE (SCRUBBER)");
    assert.ok(titleIdx > -1, "linha do título de baixo não encontrada");
    assert.ok(timelineIdx > titleIdx, "título precisa ficar acima da barra de progresso");
    // Uma linha truncada, sem roubar toque do scrubber/gestos.
    const row = skin.slice(titleIdx, timelineIdx);
    assert.match(row, /truncate/);
    assert.match(row, /pointer-events-none/);
    assert.match(row, /\{bottomTitleText\}/);
  });

  test("título alinhado com a barra e sem badge de resolução (2026-12-27)", () => {
    const titleIdx = skin.indexOf("hidden max-sm:flex");
    const timelineIdx = skin.indexOf("LINHA DA TIMELINE (SCRUBBER)");
    const row = skin.slice(titleIdx, timelineIdx);
    // Espaçador = largura do tempo decorrido; gap igual ao da timeline.
    assert.match(row, /gap-2\.5 sm:gap-4/);
    assert.match(row, /w-\[34px\] shrink-0/);
    // 720p/resolução fora; CAM (aviso) e controles nativos ficam.
    assert.match(row, /<QualityBadge quality=\{null\} isCam=\{isCam\}/);
    assert.doesNotMatch(row, /<QualityBadge quality=\{quality\}/);
    assert.match(row, /Controles Nativos/);
  });

  test("texto de baixo: série com nome + episódio, filme sem aspas", () => {
    assert.match(skin, /const bottomTitleText = isSeries/);
    assert.match(skin, /· S\$\{season\}:E\$\{episode\}/);
  });

  test("banner de som bloqueado sobe no mobile p/ não cobrir o título", () => {
    assert.match(
      skin,
      /bottom-36 sm:bottom-28 \[@media\(max-height:500px\)\]:bottom-36/,
    );
  });

  test("nenhuma classe com vírgula em @media arbitrário (não gera CSS)", () => {
    assert.doesNotMatch(topBar + skin, /\[@media\([^)]*\),\(/);
  });
});
