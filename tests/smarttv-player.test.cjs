const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('BYSE wrapper HTML includes MANIFEST_PARSED and autoplay muted handling', () => {
  const coreFile = path.join(process.cwd(), 'server', 'services', 'byse', 'core.ts');
  const content = fs.readFileSync(coreFile, 'utf8');

  assert.ok(content.includes('window.Hls.Events.MANIFEST_PARSED'), 'Must register MANIFEST_PARSED event on Hls instance');
  assert.ok(content.includes('WATCHPLAY_AUTOPLAY_MUTED'), 'Must report autoplay muted to parent skin when sound is blocked');
  assert.ok(content.includes('v.muted = true'), 'Must mute video on play error fallback');
});

test('VideoPlayerModal includes loading safety watchdog and TCL/BrowseHere detection', () => {
  const modalFile = path.join(process.cwd(), 'src', 'components', 'VideoPlayerModal.tsx');
  const content = fs.readFileSync(modalFile, 'utf8');

  assert.ok(content.includes('loadingSafetyTimer'), 'Must have loading safety timer for the overlay');
  // Detecção de TV é fonte única em utils/smartTvKeys (incl. TCL/BrowseHere
  // e Fire TV AFT genérico); o modal só consome isSmartTvUserAgent.
  assert.ok(content.includes('isSmartTvUserAgent'), 'Modal must use shared TV detection');
  const keys = fs.readFileSync(path.join(process.cwd(), 'src', 'utils', 'smartTvKeys.ts'), 'utf8').toLowerCase();
  assert.ok(keys.includes('tcl'), 'Must detect TCL in user agent');
  assert.ok(keys.includes('browsehere'), 'Must detect BrowseHere in user agent');
  assert.ok(content.includes('setIframeVisible(true)'), 'Must force iframe visible on load safety');
});

test('NetflixPlayerSkin supports Smart TV remote control keys (Enter, MediaPlayPause)', () => {
  const skinFile = path.join(process.cwd(), 'src', 'components', 'NetflixPlayerSkin.tsx');
  const content = fs.readFileSync(skinFile, 'utf8');

  assert.ok(content.includes('e.key === "Enter"'), 'Must handle enter key for remote OK');
  const shortcuts = fs.readFileSync(path.join(process.cwd(), 'src', 'utils', 'playerKeyboardShortcuts.ts'), 'utf8');
  // Media keys vêm do resolvedor compartilhado Live+VOD (key + keyCode).
  assert.ok(shortcuts.includes('resolveMediaKey'), 'shortcuts consomem o resolvedor de media keys');
  assert.ok(shortcuts.includes('case "toggle-play": return { type: "toggle-play" };'), 'toggle-play vira ação do player');
  const tvKeys = fs.readFileSync(path.join(process.cwd(), 'src', 'utils', 'smartTvKeys.ts'), 'utf8');
  assert.ok(tvKeys.includes('key === "mediaplaypause" || code === 85'), 'Must handle media play pause remote button');
  const centerControls = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'player', 'SkinCenterControls.tsx'), 'utf8');
  assert.ok(centerControls.includes('data-tv-primary="true"'), 'Must have data-tv-primary on play button');
});

test('useSmartTV hook detects TCL TVs and BrowseHere browser', () => {
  // Detecção mora em utils/smartTvKeys (isSmartTvDevice, rodada 6):
  // desktop grande com mouse não é mais classificado como TV.
  const keysFile = path.join(process.cwd(), 'src', 'utils', 'smartTvKeys.ts');
  const content = fs.readFileSync(keysFile, 'utf8').toLowerCase();
  const hook = fs.readFileSync(path.join(process.cwd(), 'src', 'hooks', 'useSmartTV.ts'), 'utf8');

  assert.ok(content.includes('tcl'), 'Must include tcl in user agent check');
  assert.ok(content.includes('browsehere'), 'Must include browsehere in user agent check');
  assert.ok(hook.includes('isSmartTvDevice'), 'Hook must use the pure detection');
});
