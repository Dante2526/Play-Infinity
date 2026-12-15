/**
 * P0 Fire TV (auditoria 2026-12-15), preparação local:
 *  1. Detecção Fire TV genérica AFT<modelo> em todos os irmãos, fonte
 *     única em utils/smartTvKeys (index.html inline repete o padrão).
 *  2. Microfone não pedido na abertura em TV (MainActivity).
 *  3. Banner TV 320x180 + android:banner, sem travar landscape no
 *     manifesto (activity única celular+TV).
 *  4. Media keys no Live (play/pause; FF/RW = troca de canal) +
 *     MediaSession next/prev/seek.
 *  5. Sem AbortSignal.timeout no cliente (ausente em WebView de TV):
 *     createDeadlineSignal de playbackRecovery.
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
  'isSmartTvDevice', 'resolveLiveMediaKey', 'resolveMediaKey',
]);

// --- 1. Detecção AFT genérica ---------------------------------------------

test('fire tv: modelos AFT novos/antigos são TV (AFTK, AFTKA, AFTMM, futuro)', () => {
  const { isFireTvUserAgent, isSmartTvUserAgent, isSmartTvDevice } = tv();
  for (const ua of [
    'Mozilla/5.0 (Linux; Android 11; AFTK Build/RS8300) AppleWebKit/537.36',
    'Mozilla/5.0 (Linux; Android 11; AFTKA Build/RS8300) AppleWebKit/537.36',
    'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36',
    'Mozilla/5.0 (Linux; Android 7.1.2; AFTB Build/NS6294)',
    'Mozilla/5.0 (Linux; Android 14; AFTZZ9 Build/XX) Chrome/120',
    'Dalvik/2.1.0 (Linux; U; Android 11; AFTKRT Build/RS8300)',
  ]) {
    assert.equal(isFireTvUserAgent(ua), true, ua);
    assert.equal(isSmartTvUserAgent(ua), true, ua);
    assert.equal(isSmartTvDevice({ userAgent: ua }), true, ua);
  }
});

test('fire tv: celular/desktop não viram TV por texto parecido', () => {
  const { isFireTvUserAgent, isSmartTvUserAgent } = tv();
  for (const ua of [
    'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    // "after"/"aft" em texto não é token de modelo.
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AfterShot/1.0 aft',
    'Mozilla/5.0 (X11; Linux x86_64; after) Chrome/130',
  ]) {
    assert.equal(isFireTvUserAgent(ua), false, ua);
    assert.equal(isSmartTvUserAgent(ua), false, ua);
  }
});

test('fire tv: irmãos usam a fonte única; nenhum regex AFT parcial sobrou', () => {
  const siblings = {
    'src/App.tsx': /isSmartTvUserAgent\(navigator\.userAgent\)/,
    'src/components/VideoPlayerModal.tsx': /isSmartTvUserAgent\(navigator\.userAgent\)/,
    'src/services/webCastSdk.ts': /isSmartTvUserAgent\(ua\)/,
    'src/services/bysePrewarm.ts': /isSmartTvUserAgent\(input\.userAgent/,
    'src/services/deviceSessionService.ts': /isFireTvUserAgent\(rawUa\)/,
  };
  for (const [rel, pattern] of Object.entries(siblings)) {
    assert.match(read(rel), pattern, rel);
  }
  // Lista parcial antiga não pode voltar em nenhum irmão cliente.
  for (const rel of [...Object.keys(siblings), 'src/utils/smartTvKeys.ts', 'index.html']) {
    const content = read(rel);
    assert.doesNotMatch(content, /AFT\[TSMB\]|aft\[tsmb\]|"aftt"|"aftm"|'aftt'|'aftm'/, rel);
  }
  // index.html (inline, sem import) repete o MESMO padrão AFT genérico.
  const pattern = String.raw`(?:^|[^A-Za-z0-9])AFT[A-Z0-9]+(?=$|[^A-Za-z0-9])`;
  assert.ok(read('index.html').includes(pattern), 'index.html com padrão AFT genérico');
  assert.ok(read('src/utils/smartTvKeys.ts').includes(pattern), 'smartTvKeys com padrão AFT genérico');
});

test('fire tv: prewarm e cast excluem AFTK; sessão nomeia Fire TV', () => {
  const { isSmartTvUserAgent } = tv();
  const { shouldSkipHomeBysePrewarm } = loadProduction(
    'src/services/bysePrewarm.ts', ['shouldSkipHomeBysePrewarm'], { isSmartTvUserAgent },
  );
  const aftk = 'Mozilla/5.0 (Linux; Android 11; AFTK Build/RS8300) Chrome/120';
  assert.equal(shouldSkipHomeBysePrewarm({ userAgent: aftk }), true);
  assert.equal(shouldSkipHomeBysePrewarm({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140' }), false);

  const { isChromiumBrowser } = loadProduction(
    'src/services/webCastSdk.ts', ['isChromiumBrowser'],
    { isSmartTvUserAgent, navigator: { userAgent: aftk } },
  );
  assert.equal(isChromiumBrowser(), false, 'navegador Fire TV não entra no cast web');

  const esbuild = require('esbuild');
  const Module = require('node:module');
  const compiled = esbuild.buildSync({
    entryPoints: [path.join(REPO, 'src/services/deviceSessionService.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
  });
  const m = new Module(__filename, module);
  m._compile(compiled.outputFiles[0].text, __filename);
  const meta = m.exports.detectDeviceMetadata(aftk);
  assert.equal(meta.type, 'tv');
  assert.equal(meta.name, 'Fire TV Stick');
});

// --- 2/3. Nativo: microfone, banner, orientação ---------------------------

test('nativo: microfone na abertura só fora de TV; banner declarado; sem landscape no manifesto', () => {
  const main = read('android/app/src/main/java/com/playinfinity/app/MainActivity.java');
  assert.match(main, /isTelevisionDevice\(\)/);
  assert.match(main, /UI_MODE_TYPE_TELEVISION/);
  assert.match(main, /FEATURE_LEANBACK/);
  assert.match(main, /model\.startsWith\("AFT"\)/);
  assert.match(
    main,
    /if \(!isTelevisionDevice\(\)\s*\n\s*&& ContextCompat\.checkSelfPermission\(this, Manifest\.permission\.RECORD_AUDIO\)/,
    'RECORD_AUDIO na abertura condicionado a não-TV (celular mantém)',
  );

  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.equal((manifest.match(/android:banner="@drawable\/tv_banner"/g) || []).length, 2,
    'banner na application e na MainActivity');
  assert.doesNotMatch(manifest, /screenOrientation/,
    'activity única celular+TV: landscape segue só em runtime no player');

  // O PNG do banner e gerado no prebuild (scripts/generate-tv-banner.cjs):
  // binario nao versionado, o conector do GitHub so aceita texto.
  const bannerScript = read('scripts/generate-tv-banner.cjs');
  assert.match(bannerScript, /tv_banner\.png/);
  assert.match(bannerScript, /320/);
  assert.match(bannerScript, /180/);
});

// --- 4. Media keys + MediaSession do Live ---------------------------------

test('live: media keys play/pause e FF/RW = troca de canal', () => {
  const { resolveLiveMediaKey } = tv();
  assert.equal(resolveLiveMediaKey({ key: 'MediaPlayPause' }), 'toggle-play');
  assert.equal(resolveLiveMediaKey({ key: 'MediaPlay' }), 'play');
  assert.equal(resolveLiveMediaKey({ key: 'MediaPause' }), 'pause');
  assert.equal(resolveLiveMediaKey({ key: 'MediaFastForward' }), 'next-channel');
  assert.equal(resolveLiveMediaKey({ key: 'MediaRewind' }), 'previous-channel');
  // WebView que entrega Unidentified + keyCode Android.
  assert.equal(resolveLiveMediaKey({ key: 'Unidentified', keyCode: 85 }), 'toggle-play');
  assert.equal(resolveLiveMediaKey({ key: 'Unidentified', keyCode: 126 }), 'play');
  assert.equal(resolveLiveMediaKey({ key: 'Unidentified', keyCode: 127 }), 'pause');
  assert.equal(resolveLiveMediaKey({ key: 'Unidentified', keyCode: 90 }), 'next-channel');
  assert.equal(resolveLiveMediaKey({ key: 'Unidentified', keyCode: 89 }), 'previous-channel');
  // Toggle segurado não alterna em loop; FF segurado zappa como seta.
  assert.equal(resolveLiveMediaKey({ key: 'MediaPlayPause', repeat: true }), null);
  assert.equal(resolveLiveMediaKey({ key: 'MediaFastForward', repeat: true }), 'next-channel');
  assert.equal(resolveLiveMediaKey({ key: 'a' }), null);
  assert.equal(resolveLiveMediaKey({ key: 'MediaPlayPause', ctrlKey: true }), null);
});

test('live: fiação das media keys e da MediaSession completa', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  assert.match(modal, /resolveLiveMediaKey\(e\)/);
  assert.match(modal, /mediaAction === 'next-channel'\) handleNextChannel\(\)/);
  assert.match(modal, /channelNavRef\.current = \{ next: handleNextChannel, previous: handlePrevChannel \}/);

  const hook = read('src/hooks/useLiveMiniPlayer.ts');
  for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekforward', 'seekbackward']) {
    assert.match(hook, new RegExp(`setActionHandler\\('${action}',`), action);
    assert.match(hook, new RegExp(`setActionHandler\\('${action}', null\\)`), `${action} limpo no unmount`);
  }
});

// --- 5. AbortSignal.timeout fora do cliente --------------------------------

test('abort: cliente sem AbortSignal.timeout; catálogo Live funciona sem ele', async () => {
  for (const rel of ['src/services/liveCatalogue.ts', 'src/components/AdminLiveChannels.tsx']) {
    const content = read(rel);
    assert.doesNotMatch(content, /AbortSignal\.timeout\(/, rel);
    assert.match(content, /createDeadlineSignal\(/, rel);
  }

  // Deadline manual dispara de verdade (fallback do padrão playbackRecovery).
  const { createDeadlineSignal } = loadProduction(
    'src/services/playbackRecovery.ts', ['createDeadlineSignal'],
  );
  const deadline = createDeadlineSignal(10);
  await new Promise((resolve) => deadline.signal.addEventListener('abort', resolve, { once: true }));
  assert.equal(deadline.timedOut(), true);
  deadline.clear();

  // WebView de TV antiga: AbortSignal.timeout nem existe.
  const esbuild = require('esbuild');
  const Module = require('node:module');
  const output = await esbuild.build({
    entryPoints: [path.join(REPO, 'src/services/liveCatalogue.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    plugins: [{
      name: 'native-fixture',
      setup(p) {
        p.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: 'capacitor', namespace: 'fixture' }));
        p.onLoad({ filter: /.*/, namespace: 'fixture' },
          () => ({ contents: 'export const Capacitor={isNativePlatform:()=>false};' }));
      },
    }],
  });
  const filename = path.join(REPO, 'tests/virtual-fire-tv-live-catalogue.cjs');
  const m = new Module(filename, module);
  m.filename = filename; m.paths = module.paths;
  m._compile(output.outputFiles[0].text, filename);

  const oldFetch = global.fetch;
  const oldTimeout = AbortSignal.timeout;
  try {
    delete AbortSignal.timeout;
    assert.equal(typeof AbortSignal.timeout, 'undefined');
    global.fetch = async (url, init) => {
      assert.equal(url, '/api/live-channels');
      assert.ok(init.signal instanceof AbortSignal, 'fetch recebe sinal com prazo manual');
      return Response.json({
        success: true,
        channels: [{ id: 'c1', name: 'Canal', servers: [{ url: '/api/external-channel?name=1' }] }],
      });
    };
    const channels = await m.exports.fetchLiveCatalogue();
    assert.equal(channels.length, 1);
  } finally {
    global.fetch = oldFetch;
    AbortSignal.timeout = oldTimeout;
  }
});
