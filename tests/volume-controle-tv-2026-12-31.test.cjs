/**
 * Volume pelo controle da TV (LG navegador, Near 2026-12-31):
 * "tentando aumentar o volume pelo próprio controle sem ser pelo
 * nosso controle deslizante lateral... se eu quiser aumentar pelo
 * controle, aumentar no controle".
 * 1. Tecla física de volume/mudo mapeada (nome + keyCode Android/
 *    Tizen/VK), repeat sobe/desce, mudo segurado não alterna.
 * 2. VOD: viaVolumeKey sem preventDefault (TV manda no ganho,
 *    elemento/slider acompanha), antes das guardas modal/mini/lock.
 * 3. Live irmão: mesma tecla, sem preventDefault, antes das guardas.
 * 4. Smart TV não restaura volume salvo <100% no elemento (elemento
 *    estrangulado fazia o rocker da TV parecer morto).
 * 5. Irmãos intactos: setas seguem navegação/volume conforme dono,
 *    brilho segue só slider (sem tecla física), decideRemoteKey
 *    nunca consome tecla de volume.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const tv = () => loadProduction('src/utils/smartTvKeys.ts', [
  'SMART_TV_UA', 'FIRE_TV_UA', 'isFireTvUserAgent', 'isSmartTvUserAgent',
  'isSmartTvDevice', 'resolveVolumeKey', 'decideRemoteKey', 'classifyRemoteKey',
  'resolveMediaKey', 'resolveLiveMediaKey',
]);

test('volume fisico: nomes AudioVolume/Volume e keyCodes Android/Tizen/VK', () => {
  const { resolveVolumeKey } = tv();
  for (const e of [{ key: 'AudioVolumeUp' }, { key: 'VolumeUp' }, { key: 'Unidentified', keyCode: 24 },
    { key: 'Unidentified', keyCode: 447 }, { key: 'Unidentified', keyCode: 175 }]) {
    assert.equal(resolveVolumeKey(e), 'volume-up', JSON.stringify(e));
  }
  for (const e of [{ key: 'AudioVolumeDown' }, { key: 'VolumeDown' }, { key: 'Unidentified', keyCode: 25 },
    { key: 'Unidentified', keyCode: 448 }, { key: 'Unidentified', keyCode: 174 }]) {
    assert.equal(resolveVolumeKey(e), 'volume-down', JSON.stringify(e));
  }
  for (const e of [{ key: 'AudioVolumeMute' }, { key: 'VolumeMute' }, { key: 'Unidentified', keyCode: 164 },
    { key: 'Unidentified', keyCode: 449 }, { key: 'Unidentified', keyCode: 173 }]) {
    assert.equal(resolveVolumeKey(e), 'volume-mute', JSON.stringify(e));
  }
  assert.equal(resolveVolumeKey({ key: 'AudioVolumeUp', repeat: true }), 'volume-up');
  assert.equal(resolveVolumeKey({ key: 'AudioVolumeMute', repeat: true }), null);
  assert.equal(resolveVolumeKey({ key: 'AudioVolumeUp', ctrlKey: true }), null);
  assert.equal(resolveVolumeKey({ key: 'ArrowUp' }), null);
});

test('navegacao espacial nunca consome tecla de volume', () => {
  const { decideRemoteKey } = tv();
  const ctx = { isSmartTV: true, hasTvFocus: true, focusOnControl: true,
    isEditableTarget: false, isRangeTarget: false, trapActive: false, trapPresent: false, playerOpen: true };
  assert.equal(decideRemoteKey({ key: 'AudioVolumeUp' }, ctx).handle, 'ignore');
  assert.equal(decideRemoteKey({ key: 'Unidentified', keyCode: 447 }, ctx).handle, 'ignore');
  // Seta continua da navegacao com foco (irmao intacto).
  assert.equal(decideRemoteKey({ key: 'ArrowUp' }, ctx).handle, 'spatial');
});

test('VOD: volume fisico viaVolumeKey, sem preventDefault, antes das guardas', () => {
  const shortcuts = read('src/utils/playerKeyboardShortcuts.ts');
  assert.match(shortcuts, /resolveVolumeKey\(e\)/);
  assert.match(shortcuts, /viaVolumeKey: true/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const volAt = skin.indexOf('const volumeKeyAction = resolvePlayerShortcut');
  const guardAt = skin.indexOf('if (showAudioSubtitleModal || showEpisodeDrawer');
  assert.ok(volAt > 0 && guardAt > volAt, 'volume antes da guarda de modal');
  assert.match(skin, /if \(!isVolumeKey\) e\.preventDefault\(\);/);
  // Slider acompanha: mesmo SET_VOLUME/SET_MUTED do slider/tecla.
  assert.match(skin, /case "volume-delta": \{[\s\S]*?SET_VOLUME/);
});

test('Live irmao: volume fisico antes das guardas, sem preventDefault', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  const volAt = live.indexOf('const volumeKey = resolveVolumeKey(e);');
  const guardAt = live.indexOf('if (isMiniPlayer) return; // mini: teclado é da página', volAt);
  assert.ok(volAt > 0 && guardAt > volAt);
  const block = live.slice(volAt, guardAt);
  assert.match(block, /adjustVolumeGuarded\(0\.1\)/);
  assert.match(block, /adjustVolumeGuarded\(-0\.1\)/);
  assert.match(block, /handleToggleMute\(\)/);
  assert.doesNotMatch(block, /preventDefault/);
});

test('Smart TV: elemento nasce 100%, volume salvo baixo nao estrangula rocker', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /const tvFullVolume = typeof navigator !== "undefined" && isSmartTvUserAgent\(navigator\.userAgent\);/);
  assert.match(modal, /if \(prefs\.volume < 1 && !tvFullVolume\)/);
});

test('brilho segue slider (sem tecla fisica inventada)', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /applyBrightnessRatio/);
  assert.doesNotMatch(read('src/utils/smartTvKeys.ts'), /[Bb]rightness/);
});
