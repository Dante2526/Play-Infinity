// Brilho/volume no PC: sliders verticais são de tela cheia + servidor
// integrado, sem gate de touch (PC com mouse ficava sem os dois em
// qualquer servidor, ex. Saimo). Volume só aparece onde o wrapper
// realmente controla o elemento (SET_VOLUME/SET_MUTED); brilho é
// overlay CSS da skin. Externo sem controle real segue escondido.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('sliders sem gate touch: PC mouse e celular toque', () => {
  const sliders = read('src/components/player/SkinVerticalSliders.tsx');
  assert.doesNotMatch(sliders, /isTouchDevice/);
  assert.equal((sliders.match(/\{isFullscreen && !isEffectiveExternal && \(/g) || []).length, 2);
  assert.match(sliders, /onMouseDown=\{handleBrightnessMouseDown\}/);
  assert.match(sliders, /onMouseDown=\{handleVolumeMouseDown\}/);
  assert.match(sliders, /onTouchStart=\{handleBrightnessTouchStart\}/);
  assert.match(sliders, /onTouchStart=\{handleVolumeTouchStart\}/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.doesNotMatch(skin, /isTouchDevice=\{isTouchDevice\}/);
  // Brilho é overlay da própria skin (funciona sobre qualquer iframe integrado)
  assert.match(skin, /Camada de Ajuste de Brilho Visual/);
});

test('todo servidor integrado controla volume de verdade no wrapper', () => {
  const wrappers = {
    Byse: 'server/services/byse/core.ts',
    Saimo: 'server/routes/saimoRoutes.ts',
    MixDrop: 'server/routes/mixdrop.ts',
    StreamTape: 'server/routes/streamtapeRoutes.ts',
    VIP: 'server/routes/myembedRoutes.ts',
    'Vidara/Lulu': 'server/services/streamberryResolver.ts',
    AniDigital: 'server/services/anidigitalResolver.ts',
    WatchPlay: 'server/routes/watchplayerRoutes.ts',
    'Offline/nativo': 'server/routes/nativePlayerRoutes.ts',
  };
  for (const [name, file] of Object.entries(wrappers)) {
    const src = read(file);
    assert.match(src, /SET_VOLUME/, `${name} sem SET_VOLUME`);
    assert.match(src, /SET_MUTED/, `${name} sem SET_MUTED`);
  }
  // URLs integradas reconhecidas; desconhecida = externa = sem slider
  const integration = read('src/utils/playerIntegration.ts');
  for (const frag of ['/api/byse-proxy-iframe', '/api/saimo-proxy-iframe', '/api/md-stream',
    '/api/streamtape-proxy-iframe', '/api/myembed-stream', '/api/streamberry-proxy-iframe',
    '/api/anidigital-proxy-iframe', '/api/watchplayer-stream', '/api/native-player']) {
    assert.ok(integration.includes(frag), `integrado sem ${frag}`);
  }
});
