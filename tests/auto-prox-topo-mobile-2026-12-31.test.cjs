// Print do Near (2026-12-31): no mobile o "Auto Próx." caía pra segunda
// linha da barra inferior. Mobile = fileira superior ao lado do AJUSTAR;
// desktop = barra inferior. Definição única do toggle, classes de
// visibilidade complementares (nunca os dois, nunca cortado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const skin = fs.readFileSync(path.join(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
const topBar = fs.readFileSync(path.join(__dirname, '../src/components/player/SkinTopBar.tsx'), 'utf8');

test('toggle definido uma vez só (sem duplicar botão/estado)', () => {
  assert.equal((skin.match(/role="switch"/g) || []).length, 1);
  assert.equal((skin.match(/>Auto Próx\.<\/span>/g) || []).length, 1);
  assert.match(skin, /const renderAutoplayNextToggle = \(visibilityClass: string\) =>/);
});

test('mobile: topo ao lado do AJUSTAR; desktop: barra inferior', () => {
  // Topo: escondido no desktop, visível <640px OU altura ≤500px
  // (celular em paisagem), mesmo critério do título da SkinTopBar.
  assert.match(skin, /autoplayNextToggle=\{renderAutoplayNextToggle\("hidden max-sm:flex \[@media\(max-height:500px\)\]:flex"\)\}/);
  // Inferior: visível no desktop, escondido no mesmo critério mobile.
  assert.match(skin, /\{renderAutoplayNextToggle\("flex max-sm:hidden \[@media\(max-height:500px\)\]:hidden"\)\}/);
  // SkinTopBar renderiza o toggle ANTES do AJUSTAR (inversao do Near), PiP depois.
  const ajustar = topBar.indexOf('aspectRatio === "cover" ? "Zoom"');
  const toggle = topBar.indexOf('{autoplayNextToggle}');
  const pip = topBar.indexOf('Botão Picture-in-Picture');
  assert.ok(ajustar > -1 && ajustar > toggle && pip > ajustar, 'toggle antes do AJUSTAR');
});

test('contrato intacto: fullscreen + série + transporte + há próximo', () => {
  assert.match(skin, /const showAutoplayNextToggle = isFullscreen && isSeries && canControlTransport && Boolean\(nextEpisode\);/);
  assert.match(skin, /aria-checked=\{autoplayNextEnabled\}/);
  assert.match(skin, /handleToggleAutoplayNext\(\);/);
});
