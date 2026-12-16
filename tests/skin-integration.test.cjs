const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('skin liga gestos, duplo toque e HUD de seek', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /gestureHandlers/);
  assert.match(skin, /onSeekRelative: \(seconds\) => \{ if \(!watchPartyGuestRef\.current\) handleSeekRelative\(seconds\); \}/);
  assert.match(skin, /seekHud/);
  assert.match(skin, /data-player-open="true"/);
});

test('skin usa atalhos puros e ajuda', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /resolvePlayerShortcut/);
  assert.match(skin, /PLAYER_SHORTCUTS_HELP/);
  assert.match(skin, /toggle-subtitles/);
});

test('preview honesto, sem blur, qualidade e legenda configurável', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /ScrubPreviewCard/);
  assert.doesNotMatch(skin, /backdrop-blur/);
  assert.doesNotMatch(skin, /seasonEpisodeStills/);
  assert.match(skin, /quality=\{quality\}/);
  assert.match(skin, /subtitleAppearanceStyle\(subtitleAppearance, skinSize\.width \|\| 320\)/);
  assert.match(skin, /role="slider"/);
});

test('velocidade até 2x e remote sem history.back duplicado', () => {
  assert.match(read('src/components/player/SpeedMenu.tsx'), /1\.75, 2/);
  const remote = read('src/components/VirtualRemote.tsx');
  assert.match(remote, /playinfinity:tv_back/);
});
