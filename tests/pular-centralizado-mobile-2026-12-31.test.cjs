// Print do Near (2026-12-31, Naruto Shippuden mobile): PULAR RECAP
// encostando no avancar 10s e longe do fim da barra (pillarbox).
// Direita = fim da barra de progresso; vertical mobile = centralizado
// entre avancar 10s e barra. Topo mobile: Auto Prox. antes do AJUSTAR.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const skin = read('src/components/NetflixPlayerSkin.tsx');
const topBar = read('src/components/player/SkinTopBar.tsx');
const layout = read('src/components/player/skipButtonLayout.ts');

test('direita exata no fim da barra, sem fallback pillarbox vencendo', () => {
  assert.match(layout, /rightPx: Math\.round\(progress\.rightInsetPx\)/);
  assert.doesNotMatch(layout, /Math\.max\(fallback\.rightPx/);
  assert.match(skin, /rightInsetPx: Math\.round\(rootRect\.right - barRect\.right\)/);
});

test('mobile centraliza entre avancar 10s e barra; desktop mantem base acima da timeline', () => {
  assert.match(skin, /const isMobileSkin = rootRect\.width < 640 \|\| rootRect\.height <= 500;/);
  assert.match(skin, /querySelector\('\[aria-label="Avançar 10 segundos"\]'\)/);
  assert.match(skin, /centeredSkipBottomInset\(\{/);
  assert.match(layout, /export function centeredSkipBottomInset/);
  // Sem centered (desktop/sem avancar): bottom da barra + 8.
  assert.match(skin, /bottomInsetPx: Math\.round\(rootRect\.bottom - barRect\.top \+ 8/);
});

test('topo mobile: Auto Prox. antes do AJUSTAR', () => {
  const toggle = topBar.indexOf('{autoplayNextToggle}');
  const ajustar = topBar.indexOf('aspectRatio === "cover" ? "Zoom"');
  assert.ok(toggle > -1 && ajustar > toggle);
  // Desktop: toggle do topo continua display:none, inferior visivel.
  assert.match(skin, /renderAutoplayNextToggle\("hidden max-sm:flex/);
  assert.match(skin, /renderAutoplayNextToggle\("flex max-sm:hidden/);
});
