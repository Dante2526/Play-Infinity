// Toggle "Auto Próx." na barra inferior (Opção A de outro agente,
// validada 2026-12-30): conectado à pref real playerPrefs.autoplayNext,
// desligar cancela o countdown em curso e religar desfaz o dispensar
// deste episódio. Guardas centrais cobrem as outras superfícies que
// mexem na mesma pref (tela de fim, perfil, "não reproduzir
// automaticamente").
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const skin = fs.readFileSync(path.join(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');

test('skin expõe autoplayNext/onAutoplayNextChange com fallback standalone', () => {
  assert.match(skin, /autoplayNext\?: boolean;/);
  assert.match(skin, /onAutoplayNextChange\?: \(enabled: boolean\) => void;/);
  assert.match(skin, /const autoplayNextEnabled = autoplayNext \?\? localAutoplayNext;/);
  assert.match(skin, /updatePlayerPrefs\(\{ autoplayNext: next \}\)/, 'standalone persiste na mesma pref');
});

test('botão Auto Próx. só fullscreen + série + transporte + há próximo (guest/filme fora)', () => {
  assert.match(skin, /const showAutoplayNextToggle = isFullscreen && isSeries && canControlTransport && Boolean\(nextEpisode\);/);
  assert.match(skin, /showAutoplayNextToggle \? \(\s*<button\s+type="button"\s+role="switch"\s+aria-checked=\{autoplayNextEnabled\}/);
  assert.match(skin, /aria-label="Reprodução automática do próximo episódio"/);
  assert.match(skin, />Auto Próx\.<\/span>/);
  // Altura alinhada aos vizinhos da barra (44px), não os 36px do trecho.
  assert.match(skin, /min-h-\[44px\] px-2\.5 py-1 rounded-full border/);
  // Barra quebra em tela estreita em vez de cortar botão.
  assert.match(skin, /flex flex-wrap items-center justify-center gap-x-3/);
});

test('modal liga o toggle à pref real; desligar cancela, religar rearma', () => {
  assert.match(modal, /autoplayNext=\{playerPrefs\.autoplayNext\}/);
  assert.match(modal, /onAutoplayNextChange=\{\(enabled\) => \{\s*updatePrefs\(\{ autoplayNext: enabled \}\);/);
  assert.match(modal, /if \(!enabled\) \{\s*\/\/ Desligar cancela a conta em curso na hora e o card[\s\S]{0,300}if \(autoplayCountdownRef\.current\) setAutoplayCountdown\(null\);/);
  assert.match(modal, /countdownDismissedForRef\.current = "";/, 'religar limpa o dispensar deste episódio');
});

test('guardas centrais: pref desligada nunca avança, venha de onde vier', () => {
  // Efeito do countdown descarta conta com pref desligada.
  assert.match(modal, /watchParty\.role === "guest" \|\| !playerPrefs\.autoplayNext\) \{\s*setAutoplayCountdown\(null\);/);
  // Ended com countdown em curso só troca se a pref segue ligada.
  assert.match(modal, /target && playerPrefsRef\.current\.autoplayNext && autoplayCountdownRef\.current\?\.identity === nextEpisodeIdentityKey/);
  // Início do countdown e ended sem conta já exigiam a pref (irmãos).
  assert.match(modal, /shouldStartCountdown\(\{[^}]*autoplayNext: playerPrefsRef\.current\.autoplayNext,/s);
});
