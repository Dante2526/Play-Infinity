const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('motion fora do boot: App/Home/modal de erro sem import estatico', () => {
  for (const f of ['src/App.tsx', 'src/pages/HomePage.tsx', 'src/components/GlobalErrorModal.tsx']) {
    assert.doesNotMatch(read(f), /from ["'](motion|framer-motion)/, f);
  }
});

test('essencial primeiro: UI de fundo so em idle depois da home', () => {
  const app = read('src/App.tsx');
  assert.match(app, /deferredUiReady/);
  assert.match(app, /requestIdleCallback/);
  assert.match(app, /deferredUiReady && viewState\.type !== 'admin'[\s\S]{0,120}VirtualRemote/);
  assert.match(app, /deferredUiReady && currentUser/);
});

test('servicos pos-mount/clique via dynamic import, nao no parse inicial', () => {
  const app = read('src/App.tsx');
  for (const mod of ['smartDownloads', 'pushNotifications', 'playbackStartup', 'watchPartyLogic', 'referralService', 'hqProgressSync', 'webCastSdk']) {
    assert.doesNotMatch(app, new RegExp(`^import .*services/${mod}`, 'm'), mod);
    assert.match(app, new RegExp(`import\\(["']\\./services/${mod}["']\\)`), mod);
  }
});

test('lucide sem chunk forcado (icone de pagina lazy fora do preload)', () => {
  assert.doesNotMatch(read('vite.config.ts'), /return 'vendor_icons'/);
});

test('seta na TV antiga sem getComputedStyle em cadeia', () => {
  const src = read('src/utils/focusTrap.ts');
  // so o uso isolado fora da navegacao; a cadeia por seta nao pode voltar
  assert.ok((src.match(/window\.getComputedStyle\(/g) || []).length <= 1);
});

test('CSS TV: foco instantaneo, sem entrada/shimmer/snap', () => {
  const css = read('src/index.css');
  assert.match(css, /html\.is-smart-tv button,[\s\S]{0,200}transition: none !important/);
  assert.match(css, /html\.is-smart-tv \.pi-site-skeleton/);
  assert.match(css, /scroll-snap-type: none !important/);
});

test('imagens de card menores na TV', () => {
  assert.match(read('src/utils/tmdbImage.ts'), /cardImageSize/);
  assert.match(read('src/components/ContentRow.tsx'), /cardImageSize\("w780", "w500"\)/);
  assert.match(read('src/components/ContentRow.tsx'), /cardImageSize\("w500", "w342"\)/);
  assert.match(read('src/components/ContinueWatchingRow.tsx'), /cardImageSize\("w780", "w500"\)/);
});

test('wrappers principais: hls com hash/cache imutavel + teto de buffer', () => {
  for (const f of ['server/routes/saimoRoutes.ts', 'server/services/anidigitalResolver.ts', 'server/services/streamberryResolver.ts', 'server/services/byse/core.ts']) {
    const src = read(f);
    assert.match(src, /HLS_PLAYER_ASSET_URL/, f);
    assert.doesNotMatch(src, /src="\/api\/byse-hls\.js"/, f);
  }
  for (const f of ['server/routes/saimoRoutes.ts', 'server/services/anidigitalResolver.ts', 'server/services/streamberryResolver.ts']) {
    assert.match(read(f), /backBufferLength: 30/, f);
  }
});

test('player: prewarm proximo episodio nao compete com buffer inicial', () => {
  assert.match(read('src/components/VideoPlayerModal.tsx'), /\}, 45000\);/);
  assert.doesNotMatch(read('src/components/VideoPlayerModal.tsx'), /^import Hls /m);
});
