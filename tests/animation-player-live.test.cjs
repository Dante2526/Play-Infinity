// Guarda da caçada de animação PLAYER/SKIN + LIVE (base v1.5.84).
// Sem bun: node --test tests/animation-player-live.test.cjs
// Componentes React sem função pura exportada são verificados por
// wiring sobre o fonte real (padrão do repo).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("capas de carregamento/retomada nascem opacas (sem fade sobre preto)", () => {
  for (const rel of [
    "src/components/player/ModalLoadingOverlay.tsx",
    "src/components/player/SkinResumeCover.tsx",
  ]) {
    const src = read(rel);
    assert.doesNotMatch(src, /animate-in fade-in/, `${rel}: capa não faz fade-in`);
  }
  const modal = read("src/components/VideoPlayerModal.tsx");
  // Capa some no mesmo batch em que iframeVisible liga: fade de opacity
  // do iframe/vídeo era 0.5s sobre o palco preto.
  assert.doesNotMatch(modal, /transition: "opacity 0\.5s/);
  assert.doesNotMatch(modal, /transition: "transform 0\.3s ease, opacity/);
  assert.match(modal, /transition: "transform 0\.3s ease"/);
});

test("barras do Live escondidas não capturam clique nem foco", () => {
  const src = read("src/components/live/LivePlayerControls.tsx");
  // Base + ramo escondido com pointer-events-auto E -none ao mesmo
  // tempo: quem vence é a ordem do CSS gerado, não a intenção.
  assert.doesNotMatch(src, /z-30 pointer-events-auto \$\{/);
  assert.equal((src.match(/inert=\{!showControls\}/g) || []).length, 2);
  assert.equal(
    (src.match(/showControls \? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'/g) || []).length,
    2,
  );
});

test("auto-hide do Live segura com drawer/menu/foco e não fecha a gaveta", () => {
  const src = read("src/components/LivePlayerModal.tsx");
  assert.match(
    src,
    /!showChannelList && !showServerMenu && !showQualityMenu && !controlsFocusedRef\.current/,
  );
  assert.doesNotMatch(src, /setShowControls\(false\);\s*\n\s*setShowChannelList\(false\);/);
  // Um dono só do prazo: mouse reusa o mesmo reset (4s) do toque.
  assert.match(src, /const handleMouseMove = resetControlsTimeout;/);
  assert.doesNotMatch(src, /setShowControls\(false\);\s*\n\s*\}\s*\n\s*\}, 3500\);/);
});

test("tap no vídeo do Live decide pelo snapshot do toque", () => {
  const src = read("src/components/LivePlayerModal.tsx");
  assert.match(src, /controlsVisibleAtTapRef\.current = showControls/);
  assert.match(src, /const wasVisible = controlsVisibleAtTapRef\.current \?\? showControls;/);
  // Toggle + reset(true) no mesmo click era morto: sempre mostrava.
  assert.doesNotMatch(src, /setShowControls\(prev => !prev\);\s*\n\s*resetControlsTimeout\(\);/);
});

test("menus do Live fecham no voltar e no clique fora", () => {
  const server = read("src/components/live/LiveServerMenu.tsx");
  assert.match(server, /useBackInterceptor\(showServerMenu, closeMenu\)/);
  assert.match(server, /document\.addEventListener\('pointerdown', onPointerDown\)/);
  const quality = read("src/components/live/LiveQualityMenu.tsx");
  assert.match(quality, /useBackInterceptor\(open, \(\) => setOpen\(false\)\)/);
  assert.match(quality, /document\.addEventListener\('pointerdown', onPointerDown\)/);
  assert.match(quality, /onOpenChange\?\.\(value\)/);
});

test("sem backdrop-blur sobre o vídeo em drawer/menus/card do próximo", () => {
  for (const rel of [
    "src/components/live/LiveChannelDrawer.tsx",
    "src/components/live/LiveQualityMenu.tsx",
    "src/components/live/LiveServerMenu.tsx",
  ]) {
    assert.doesNotMatch(read(rel), /backdrop-blur/, rel);
  }
  const modal = read("src/components/VideoPlayerModal.tsx");
  assert.doesNotMatch(modal, /bg-neutral-950\/95 backdrop-blur/);
});

test("mini-player reabrindo não salta para o canto (8,8)", () => {
  // offsetWidth do container em tela cheia clampava x/y para 8.
  for (const rel of ["src/components/VideoPlayerModal.tsx", "src/hooks/useLiveMiniPlayer.ts"]) {
    const src = read(rel);
    assert.doesNotMatch(src, /miniContainerRef\.current\?\.offsetWidth \|\| (340|300)/, rel);
    assert.match(src, /cardDimensionsRef\.current\.width/, rel);
  }
});

test("FLIP parte do rect visual ao alternar no meio da animação", () => {
  const modal = read("src/components/VideoPlayerModal.tsx");
  assert.match(modal, /visualFirstRect/);
  assert.match(modal, /animateFlipFrom\(stage, visualFirstRect \?\? prev\.rect\)/);
  // Resize atualiza o rect assentado em vez de deixar geometria velha.
  assert.match(modal, /prevStageLayoutRef\.current = \{ \.\.\.prevLayout, rect:/);
});

test("skipNotice tem dono único de prazo, inclusive texto repetido", () => {
  const modal = read("src/components/VideoPlayerModal.tsx");
  assert.match(modal, /skipNoticeNonce/);
  assert.match(modal, /\}, \[skipNotice, skipNoticeNonce\]\);/);
  // Nenhum site do modal agenda o próprio clear do notice.
  assert.doesNotMatch(modal, /setTimeout\(\(\) => setSkipNotice\(null\)/);
  assert.doesNotMatch(modal, /setTimeout\(\(\) => \{\s*\n\s*setSkipNotice\(null\);/);
});

test("toast do LiveTvPage cancela o prazo anterior; cards sem ping infinito", () => {
  const src = read("src/components/LiveTvPage.tsx");
  assert.match(src, /toastTimerRef/);
  assert.match(src, /if \(toastTimerRef\.current\) clearTimeout\(toastTimerRef\.current\);/);
  // Ping só no hero (1) e nos estados de voz; card de canal é estático.
  const cardSection = src.slice(0, src.indexOf("interface LiveTvPageProps") > 0 ? src.length : src.length);
  const listItem = src.slice(src.indexOf("LiveChannelListItem"), src.indexOf("LiveChannelGridCard"));
  const gridCard = src.slice(src.indexOf("LiveChannelGridCard"), src.indexOf("export const LiveTvPage") > 0 ? src.indexOf("export const LiveTvPage") : src.length);
  assert.doesNotMatch(listItem, /animate-ping/);
  assert.doesNotMatch(gridCard, /animate-ping/);
  assert.ok(cardSection.length > 0);
});

test("reduced-motion cobre pulse arbitrário e spin decorativo da voz", () => {
  const src = read("src/components/player/SkinVoiceOverlays.tsx");
  const arbitrary = src.match(/animate-\[pulse_[^\]]+\]/g) || [];
  assert.ok(arbitrary.length >= 5);
  for (const cls of arbitrary) {
    assert.ok(
      src.includes(`${cls} motion-reduce:animate-none`),
      `${cls} com motion-reduce`,
    );
  }
  assert.match(src, /animate-spin \[animation-duration:6s\] motion-reduce:animate-none/);
  // Aura de tela cheia: sombra inset gigante não pulsa sobre o vídeo.
  assert.doesNotMatch(src, /shadow-\[inset_0_0_50px[^\]]*\][^"]*animate-pulse/);
});

test("scrub preview anima uma vez só e pílula de buffering segue o knob", () => {
  const card = read("src/components/player/ScrubPreviewCard.tsx");
  assert.doesNotMatch(card, /animate-in/);
  const skin = read("src/components/NetflixPlayerSkin.tsx");
  // Wrapper da skin é o dono da entrada do preview.
  assert.match(skin, /-top-28 sm:-top-36[^"]*animate-in fade-in zoom-in-95/);
  // Pílula centrada no knob: transition de left fazia chase/salto.
  assert.doesNotMatch(skin, /transition-\[left\] duration-200/);
});
