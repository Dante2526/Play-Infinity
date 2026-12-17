// Itens 9-12 (bateria 2026-12-16): Streamberry/Anidigital recriam HLS,
// rewrite com URL efetiva, anime ?t= + Blogger sem ended sintetico,
// offline so NotAllowedError vira mudo/gesto, skin guest + timers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
let esbuild = null;
try { esbuild = require('esbuild'); } catch { /* fallback abaixo */ }
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function load(entry, external = []) {
  // Sem node_modules local, o Bun importa TS direto; no CI (node +
  // deps) segue o padrao esbuild dos demais testes.
  if (typeof Bun !== 'undefined') return require(path.join(root, `${entry}.ts`));
  const out = esbuild.buildSync({
    stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', write: false, external,
  });
  const mod = { exports: {} };
  const stubRequire = (id) => {
    if (id.includes('utils/helpers')) {
      return { isPrivateOrLocalHost: async () => false };
    }
    return require(id);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', out.outputFiles[0].text)(
    stubRequire, mod, mod.exports, path.join(root, entry), root);
  return mod.exports;
}

const streamberry = load('server/services/streamberryResolver', ['../utils/helpers']);
const anidigital = load('server/services/anidigitalResolver');
const recovery = load('src/services/playbackRecovery');

test('9/10 rewrite: query com "/" nao quebra segmento relativo', () => {
  // lastIndexOf("/") caia dentro de ?sig=a/b e resolvia contra lixo.
  const playlist = 'https://cdn.example.com/hls/master.m3u8?sig=abc/def&exp=1';
  const text = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin?k=1"',
    '#EXTINF:6,',
    'seg1.ts',
    '#EXTINF:6,',
    '/abs/seg2.ts',
    '#EXTINF:6,',
    '//other.example.com/seg3.ts',
  ].join('\n');
  for (const rewrite of [
    (t, u) => streamberry.rewriteStreamberryPlaylist(t, u, (abs) => abs),
    (t, u) => anidigital.rewriteAnidigitalPlaylist(t, u, (abs) => abs),
  ]) {
    const out = rewrite(text, playlist);
    assert.ok(out.includes('URI="https://cdn.example.com/hls/key.bin?k=1"'), out);
    assert.ok(out.includes('https://cdn.example.com/hls/seg1.ts'), out);
    assert.ok(out.includes('https://cdn.example.com/abs/seg2.ts'), out);
    assert.ok(out.includes('https://other.example.com/seg3.ts'), out);
    assert.ok(!out.includes('sig=abc'), out);
  }
  // Irmaos server/: nenhum rewrite usa mais basePath via lastIndexOf.
  for (const rel of [
    'server/routes/animeStreamRoutes.ts', 'server/routes/saimoRoutes.ts',
    'server/services/streamberryResolver.ts', 'server/services/anidigitalResolver.ts',
  ]) {
    assert.ok(!/substring\(0,[^)]*lastIndexOf/.test(read(rel)), rel);
  }
  // Anime usa a URL efetiva pos-redirect, nao a crua.
  assert.match(read('server/routes/animeStreamRoutes.ts'),
    /const effectiveUrl = upstreamRes\.url \|\| rawUrl;/);
});

// Roda o wrapper com Hls falso e devolve handles p/ dirigir comandos.
function runWrapper(html) {
  const listeners = {}; const winListeners = {}; const messages = [];
  const parent = { postMessage: (x) => messages.push(x) };
  const v = {
    currentTime: 0, readyState: 1, duration: 3600, paused: false, muted: false,
    volume: 1, buffered: { length: 0 },
    addEventListener: (k, f) => ((listeners[k] ||= []).push(f)),
    canPlayType: () => false,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {},
  };
  const instances = [];
  class FakeHls {
    constructor(opts) { this.opts = opts; this.handlers = {}; this.destroyed = false; instances.push(this); }
    loadSource() {} attachMedia() {}
    on(ev, fn) { this.handlers[ev] = fn; }
    destroy() { this.destroyed = true; }
    startLoad() { this.startLoadCalled = true; }
  }
  FakeHls.isSupported = () => true;
  FakeHls.Events = { MANIFEST_PARSED: 'mp', ERROR: 'err', FRAG_LOADED: 'fl', FRAG_BUFFERED: 'fb' };
  FakeHls.ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
  const window = {
    parent, location: { href: 'https://example.invalid/wrapper' },
    addEventListener: (k, f) => (winListeners[k] = f), Hls: FakeHls,
  };
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  vm.runInNewContext(script, {
    window, document: { getElementById: () => v },
    setInterval: () => 1, clearInterval: () => {},
  });
  return { v, listeners, winListeners, messages, instances, parent,
    cmd: (data) => winListeners.message({ source: parent, data }) };
}

for (const [name, build] of [
  ['streamberry', () => streamberry.buildStreamberryWrapperHtml('/api/x?u=1', 0, 'dub', 'Vidara HD')],
  ['anidigital', () => anidigital.buildAnidigitalWrapperHtml('/api/x?u=1', 0, 'leg')],
]) {
  test(`9 ${name}: NETWORK_ERROR fatal recria HLS na posicao (sem startLoad)`, () => {
    const w = runWrapper(build());
    assert.equal(w.instances.length, 1);
    w.v.currentTime = 900;
    w.instances[0].handlers.err(null, { fatal: true, type: 'networkError', details: 'fragLoadError' });
    assert.equal(w.instances.length, 2, 'recriou instancia');
    assert.equal(w.instances[0].destroyed, true);
    assert.ok(!w.instances[0].startLoadCalled, 'startLoad reusaria URL expirada');
    assert.equal(w.instances[1].opts.startPosition, 900);
    // Segunda falha seguida sem FRAG_LOADED: fatal, sem loop de recriacao.
    w.instances[1].handlers.err(null, { fatal: true, type: 'networkError', details: 'fragLoadError' });
    assert.equal(w.instances.length, 2);
    assert.ok(w.messages.some((m) => m.type === 'WATCHPLAY_ERROR'));
  });

  test(`9 ${name}: SEEK_RELATIVE/SEEK clamp em [0, duration] e pagehide destroi`, () => {
    const w = runWrapper(build());
    w.v.currentTime = 3590;
    w.cmd({ type: 'SEEK_RELATIVE', seconds: 60 });
    assert.equal(w.v.currentTime, 3600);
    w.cmd({ type: 'SEEK_RELATIVE', seconds: -99999 });
    assert.equal(w.v.currentTime, 0);
    w.cmd({ type: 'SEEK_ABSOLUTE', time: 99999 });
    assert.equal(w.v.currentTime, 3600);
    assert.equal(typeof w.winListeners.pagehide, 'function');
    w.winListeners.pagehide();
    assert.equal(w.instances[0].destroyed, true);
  });
}

test('9 irmaos: pagehide destroy em todos os wrappers com HLS proprio', () => {
  for (const rel of [
    'server/routes/saimoRoutes.ts', 'server/routes/animeStreamRoutes.ts',
    'server/routes/myembedRoutes.ts', 'server/routes/watchplayerRoutes.ts',
    'server/services/streamberryResolver.ts', 'server/services/anidigitalResolver.ts',
    'server/services/byse/core.ts',
  ]) {
    assert.match(read(rel), /pagehide/, rel);
  }
  // SEEK_RELATIVE sem clamp nao resta nos wrappers de video direto.
  assert.ok(!read('server/services/byse/core.ts')
    .includes('v.currentTime = Math.max(0, v.currentTime + d.seconds)'));
});

test('10 anime: ?t= lido nas duas rotas e preservado no redirect', () => {
  const src = read('server/routes/animeStreamRoutes.ts');
  assert.equal((src.match(/parseResumeTimeParam\(req\.query\.t\)/g) || []).length, 2);
  assert.equal((src.match(/var initialSeek = \$\{initialSeekSec\}/g) || []).length, 2);
  assert.ok((src.match(/resumeTimeQuery\(req\.query\.t\)/g) || []).length >= 5);
  // SEEK do modal cancela o seek inicial pendente.
  assert.ok((src.match(/_initialSeekPending = false;/g) || []).length >= 6);
});

test('10 Blogger: sem duracao inventada nem ended sintetico', () => {
  const src = read('server/routes/animeStreamRoutes.ts');
  assert.ok(!src.includes('var dur = 1440'));
  assert.ok(!src.includes('endedSent'));
  assert.match(src, /var dur = 0;/);
  // O unico WATCHPLAY_VIDEO_ENDED do arquivo fora dos Artplayer reais
  // nao existe: blogger nao posta ended por relogio.
  const blogger = src.slice(src.indexOf('blogger-frame'), src.indexOf('directStream?.streamUrl'));
  assert.ok(!blogger.includes('WATCHPLAY_VIDEO_ENDED'), 'blogger sem ended sintetico');
  assert.match(blogger, /var curTime = \$\{initialSeekSec\};/);
});

test('11 offline: teto de 3s e irmaos so NotAllowedError vira mudo/gesto', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  assert.ok(!src.includes('vid.play().catch(() => {});'), 'catch vazio do teto de 3s');
  const region = src.slice(src.indexOf('onSeeked='), src.indexOf(') : (', src.indexOf('onLoadedMetadata=')));
  assert.equal((region.match(/err\?\.name !== "NotAllowedError"/g) || []).length, 3);
  assert.equal((region.match(/err2\?\.name === "NotAllowedError"\) setAwaitingGesture\(true\)/g) || []).length, 3);
});

test('12 sync-stale: guest nunca recebe probe/nudge/fallback', () => {
  const base = { paused: false, documentHidden: false, externalPlayer: false };
  assert.equal(recovery.nextSyncStaleAction({ ...base, elapsedMs: 0, actionsTaken: 0 }), 'probe');
  for (const [elapsedMs, actionsTaken] of [[0, 0], [8000, 1], [18000, 2]]) {
    assert.equal(
      recovery.nextSyncStaleAction({ ...base, elapsedMs, actionsTaken, guest: true }), null);
  }
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /guest: watchPartyGuestRef\.current/);
  assert.match(skin, /if \(!isSyncStale \|\| watchPartyGuest \|\| activeServerKey === "srv_download"\)/);
  // Healers irmaos com guard guest.
  assert.match(skin, /if \(watchPartyGuestRef\.current \|\| activeServerKeyRef\.current === "srv_download"\) return;\n\s+if \(reasonStr\.includes\("frame_freeze"\)\)/);
  assert.match(skin, /const performSeekRecovery = useCallback\(\(state: OptimisticSeekState\) => \{\n\s+if \(watchPartyGuestRef\.current\) return;/);
});

test('12 timers da skin: cleanup identidade/servidor/unmount', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const block = skin.slice(skin.indexOf('actionUnconfirmedTimerRef = useRef'),
    skin.indexOf('const requestActionConfirmation'));
  assert.match(block, /clearTimeout\(actionUnconfirmedTimerRef\.current\)/);
  assert.match(block, /clearTimeout\(seekTransitionTimerRef\.current\)/);
  assert.match(block, /\[currentIdentity, activeServerKey/);
  assert.match(skin, /lockTimerRef/);
  const controls = read('src/hooks/useControlsVisibility.ts');
  assert.match(controls, /useEffect\(\(\) => \(\) => \{\n\s+if \(hideTimerRef\.current\) clearTimeout/);
});
