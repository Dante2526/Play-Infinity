// Bateria Play Infinity — itens 1, 6 (parte Watch) e 11 (parte Watch):
// 1) <base href> do Watch sequestrava URL nossa relativa à raiz
//    (/api/watch-hls, /api/watchplay-proxy-api): fetch/XHR/loadSource/src
//    resolvem contra document.baseURI. Base mantida (asset relativo
//    fora de /assets depende dela); URL nossa sai absoluta na nossa
//    origem (HOME_URL, piOwnApiUrl/piWatchProxySource, guarda
//    fetch/XHR, token embutido, opção de player, legenda).
// 6) autoStartTimer de 6s abortava a re-assinatura 401/403 (janela de
//    30s) e a abertura com aba oculta; evento 'offline' derrubava
//    stream com buffer via WATCHPLAY_UNAVAILABLE imediato.
// 11) ?t= repassado pelo playerRedirects era ignorado pelo wrapper:
//    seek inicial uma vez, sem brigar com SEEK da skin nem com o
//    restore do AV Sync.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'server/routes/watchplayerRoutes.ts'), 'utf8');
const ORIGIN = 'https://app.example';

// Extrai uma function declaration do script injetado (contagem de
// chaves ignorando strings/comentário de linha) pra rodar o código
// real em vm, sem depender de build.
function extractFunction(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} não encontrado`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    const ch = src[i];
    const prev = src[i - 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && prev !== '\\') inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && prev !== '\\') inDouble = false;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') { inLineComment = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      // O script injetado vive num template literal da rota: '\\.' no
      // fonte é '\.' no HTML servido. Simula esse cozimento.
      if (depth === 0) return src.slice(start, i + 1).replace(/\\\\/g, '\\');
    }
  }
  throw new Error(`${name} sem fechamento`);
}

function makeContext(extra = {}) {
  const context = {
    console,
    URL,
    URLSearchParams,
    window: {
      location: {
        origin: ORIGIN,
        href: `${ORIGIN}/api/watchplayer-stream?url=https%3A%2F%2Fv2.watchplay.shop%2Fmovie%2F1&t=120`,
        search: '?url=https%3A%2F%2Fv2.watchplay.shop%2Fmovie%2F1&t=120',
        pathname: '/api/watchplayer-stream',
      },
    },
    document: { hidden: false },
    sessionStorage: { getItem: () => null, removeItem: () => {} },
    ...extra,
  };
  context.globalThis = context;
  return vm.createContext(context);
}

function loadOwnApi() {
  const context = makeContext();
  vm.runInContext(
    `${extractFunction('piOwnApiUrl')}\n${extractFunction('piWatchProxySource')}\n` +
    'globalThis.__api = { piOwnApiUrl, piWatchProxySource };',
    context,
  );
  return context.__api;
}

// --- Item 1: base sequestra relativo à raiz; URL nossa absoluta -----

test('1: relativo à raiz resolveria contra o <base> do Watch (sequestro)', () => {
  const resolved = new URL('/api/watch-hls?tok=abc', 'https://v2.watchplay.shop/');
  assert.equal(resolved.hostname, 'v2.watchplay.shop');
  const resolvedApi = new URL('/api/watchplay-proxy-api', 'https://v2.watchplay.shop/');
  assert.equal(resolvedApi.hostname, 'v2.watchplay.shop');
});

test('1: piOwnApiUrl absolutiza URL nossa e não toca nas demais', () => {
  const { piOwnApiUrl } = loadOwnApi();
  assert.equal(piOwnApiUrl('/api/watch-hls?tok=abc'), `${ORIGIN}/api/watch-hls?tok=abc`);
  assert.equal(piOwnApiUrl('/api/watchplay-proxy-api'), `${ORIGIN}/api/watchplay-proxy-api`);
  // Já sequestrada pelo base (host do Watch + path nosso): volta pra VPS.
  assert.equal(
    piOwnApiUrl('https://v2.watchplay.shop/api/watch-hls?tok=abc'),
    `${ORIGIN}/api/watch-hls?tok=abc`,
  );
  assert.equal(piOwnApiUrl(`${ORIGIN}/api/watch-hls?tok=abc`), `${ORIGIN}/api/watch-hls?tok=abc`);
  // Asset/upstream e terceiro com path parecido: intactos.
  assert.equal(piOwnApiUrl('https://v2.watchplay.shop/assets/player.js'), 'https://v2.watchplay.shop/assets/player.js');
  assert.equal(piOwnApiUrl('https://evil.example/api/watch-hls?tok=abc'), 'https://evil.example/api/watch-hls?tok=abc');
  assert.equal(piOwnApiUrl('/assets/player.js'), '/assets/player.js');
});

test('1: piWatchProxySource devolve proxy absoluto na nossa origem', () => {
  const { piWatchProxySource } = loadOwnApi();
  assert.equal(piWatchProxySource('/api/watch-hls?tok=abc'), `${ORIGIN}/api/watch-hls?tok=abc`);
  const fromCdn = piWatchProxySource('https://v2.watchplay.shop/st/playlist.m3u8?x=1');
  assert.ok(fromCdn.startsWith(`${ORIGIN}/api/watch-hls?u=`), fromCdn);
  assert.equal(piWatchProxySource('https://other.example/movie.mp4'), 'https://other.example/movie.mp4');
});

test('1: rewrites de HOME_URL geram URL absoluta (código real da rota)', () => {
  const lines = src.split('\n').filter((line) =>
    line.includes('html = html.replace') && line.includes('HOME_URL'));
  assert.ok(lines.length >= 4, 'rewrites de HOME_URL presentes');
  const context = makeContext({
    html: "var HOME_URL = 'https://v2.watchplay.shop';"
      + ' fetch(`${HOME_URL}/api`);'
      + " $.post(HOME_URL + '/api', {});"
      + ' $.post(HOME_URL + "/api/extra", {});',
  });
  vm.runInContext(lines.join('\n'), context);
  assert.ok(context.html.includes("var HOME_URL = (window.__PI_OWN_ORIGIN__ || window.location.origin) + '/api/watchplay-proxy';"), context.html);
  assert.ok(context.html.includes('${window.__PI_OWN_ORIGIN__ || window.location.origin}/api/watchplay-proxy-api'), context.html);
  assert.ok(context.html.includes("(window.__PI_OWN_ORIGIN__ || window.location.origin) + '/api/watchplay-proxy-api'"), context.html);
  assert.ok(context.html.includes('(window.__PI_OWN_ORIGIN__ || window.location.origin) + "/api/watchplay-proxy-api/extra"'), context.html);
  assert.ok(!context.html.includes("HOME_URL = '/api/watchplay-proxy'"), context.html);
});

test('1: <base> mantida logo após <head> (com atributos) + CSP/sanitizador', () => {
  const line = src.split('\n').find((l) => l.includes('<base href=') && l.includes('html.replace'));
  assert.ok(line, 'injeção de base presente');
  const context = makeContext({ html: '<head lang="pt-BR"><title>x</title>' });
  vm.runInContext(line, context);
  assert.equal(
    context.html,
    '<head lang="pt-BR"><base href="https://v2.watchplay.shop/"><title>x</title>',
  );
  // Sanitizador mantém base do Watch (a nossa é a primeira e vence) e
  // a CSP trava base-uri no host do Watch.
  assert.match(src, /includes\("watchplay\.shop"\) \? tag : ""/);
  assert.match(src, /base-uri https:\/\/v2\.watchplay\.shop/);
  // Assets /assets já absolutos; base fica pros relativos restantes.
  assert.match(src, /src="https:\/\/v2\.watchplay\.shop\/assets\//);
});

test('1: token embutido no HTML final absoluto; ?u= injetado intacto', () => {
  const line = src.split('\n').find((l) => l.includes('html.replace') && l.includes('watch-hls\\?tok='));
  assert.ok(line, 'absolutização do token presente');
  const context = makeContext({
    requestOrigin: ORIGIN,
    html: 'url:"/api/watch-hls?tok=abc" src=\'/api/watch-hls?tok=def\''
      + " x = (window.__PI_OWN_ORIGIN__ || window.location.origin) + '/api/watch-hls?u=' + y;",
  });
  vm.runInContext(line, context);
  assert.ok(context.html.includes(`url:"${ORIGIN}/api/watch-hls?tok=abc"`), context.html);
  assert.ok(context.html.includes(`src='${ORIGIN}/api/watch-hls?tok=def'`), context.html);
  assert.ok(context.html.includes("(window.__PI_OWN_ORIGIN__ || window.location.origin) + '/api/watch-hls?u='"), context.html);
  assert.ok(!context.html.includes(`${ORIGIN}${ORIGIN}`), context.html);
});

test('1: irmãos — guarda fetch/XHR, opção de player e legenda', () => {
  assert.match(src, /guardedFetch[\s\S]*?piOwnApiUrl\(input\)/);
  assert.match(src, /XMLHttpRequest\.prototype\.open = function\(method, url\) \{[\s\S]*?piOwnApiUrl\(url\)/);
  // Clique na opção reabre pela rota same-origin preservando ?t=.
  assert.match(src, /'\/api\/watchplayer-stream\?url=' \+ encodeURIComponent\(resolvedChoice\.toString\(\)\)/);
  assert.match(src, /if \(resumeT > 2\) choiceTarget \+= '&t=' \+ resumeT;/);
  // Legenda relativa à raiz absolutiza contra a NOSSA origem e só
  // aceita http(s) same-origin (javascript:/data:/externa recusadas).
  assert.match(src, /new URL\(e\.data\.url, window\.__PI_OWN_ORIGIN__ \|\| window\.location\.origin\)/);
  assert.match(src, /_subUrl\.protocol !== 'https:' && _subUrl\.protocol !== 'http:'\) \|\| _subUrl\.origin !== \(window\.__PI_OWN_ORIGIN__ \|\| window\.location\.origin\)\) return;/);
  // Origem opaca: VTT via fetch CORS -> Blob URL (track direto pra
  // nossa origem morre no default-src 'self' do CSP sandbox).
  assert.match(src, /fetch\(_subUrl\.href, \{ credentials: 'omit' \}\)/);
  assert.match(src, /track\.src = blobUrl;/);
  assert.doesNotMatch(src, /track\.src = _subUrl\.href;/);
  assert.doesNotMatch(src, /window\.location\.origin \+ e\.data\.url/);
});

// --- Item 6: timer respeita resign/hidden; offline não mata ---------

test('6: autoStart não conta nem dispara durante resign pendente/hidden', () => {
  assert.match(src, /var piAutoStartHeld = !!window\.__piWatchResignRetryPending \|\| document\.hidden;/);
  assert.match(src, /if \(!piAutoStartHeld\) tries\+\+;/);
  assert.match(src, /else if \(window\.__piWatchResignRetryPending && tries > 50\) tries = 50;/);
  assert.match(src, /if \(!piUserPaused && !piAutoStartHeld && tries > 40 &&/);
  assert.match(src, /if \(!piAutoStartHeld && tries > 100\) \{/);
  // AV Sync healer (outro emissor de UNAVAILABLE) também espera.
  assert.match(src, /if \(document\.hidden \|\| window\.__piWatchResignRetryPending\) \{/);
});

test('6: offline não emite UNAVAILABLE, com ou sem buffer', () => {
  const start = src.indexOf("window.addEventListener('offline'");
  assert.notEqual(start, -1);
  const end = src.indexOf('// Monitor e Auto-Healer', start);
  assert.notEqual(end, -1);
  const handler = src.slice(start, end);
  assert.ok(!handler.includes('WATCHPLAY_UNAVAILABLE'), handler);
  assert.ok(!handler.includes('network_offline'), handler);

  for (const bufferedEnd of [130, 100]) {
    const posted = [];
    let statusSent = 0;
    let offlineFn = null;
    const video = {
      currentTime: 100,
      buffered: { length: 1, start: () => 90, end: () => bufferedEnd },
    };
    const context = makeContext({
      getVideoElement: () => video,
      sendPlayerStatus: () => { statusSent++; },
    });
    context.window.addEventListener = (name, fn) => { if (name === 'offline') offlineFn = fn; };
    context.window.parent = { postMessage: (msg) => posted.push(msg) };
    vm.runInContext(handler, context);
    assert.equal(typeof offlineFn, 'function');
    offlineFn();
    assert.deepEqual(posted, [], `bufferedEnd=${bufferedEnd} não derruba o stream`);
    assert.equal(statusSent, 1, 'só telemetria de status');
  }
});

// --- Item 11: ?t= posiciona na carga --------------------------------

function loadInitialSeek({ t = 120, explicit = false, restoreRaw = null } = {}) {
  const context = makeContext({
    initialResumeTime: t,
    piInitialSeekDone: t <= 2,
    piExplicitSeekReceived: explicit,
    piAvsyncIdentity: () => 'url:alvo',
    sessionStorage: { getItem: () => restoreRaw, removeItem: () => {} },
  });
  context.window.artInstance = { seek: 0 };
  vm.runInContext(
    `${extractFunction('piAvsyncRestorePending')}\n${extractFunction('applyInitialResumeSeek')}\n` +
    'globalThis.__seek = { applyInitialResumeSeek, done: () => piInitialSeekDone };',
    context,
  );
  return { context, ...context.__seek };
}

const fakeVideo = (over = {}) => ({
  readyState: 3,
  duration: 3600,
  currentTime: 0,
  play: () => Promise.resolve(),
  ...over,
});

test('11: wrapper lê req.query.t e injeta o seek inicial', () => {
  assert.match(src, /typeof req\.query\.t === "string" \? Number\(req\.query\.t\) : NaN/);
  assert.ok(src.includes('var initialResumeTime = ${initialResumeTime};'));
  // Aplica no tick do autoStart e na rede de segurança de status.
  assert.ok((src.match(/applyInitialResumeSeek\(v\);/g) || []).length >= 2);
  // SEEK/SEEK_RELATIVE explícitos cancelam o pendente.
  assert.ok((src.match(/piExplicitSeekReceived = true;/g) || []).length >= 2);
});

test('11: seek inicial pousa uma vez no t pedido', () => {
  const { context, applyInitialResumeSeek, done } = loadInitialSeek({ t: 120 });
  const v = fakeVideo();
  applyInitialResumeSeek(v);
  assert.equal(v.currentTime, 120);
  assert.equal(context.window.artInstance.seek, 120);
  assert.equal(done(), true);
  v.currentTime = 0;
  applyInitialResumeSeek(v);
  assert.equal(v.currentTime, 0, 'segunda chamada não re-seeka');
});

test('11: sem metadados espera; já passou do t não rebobina', () => {
  const waiting = loadInitialSeek({ t: 120 });
  const v1 = fakeVideo({ readyState: 0, duration: NaN });
  waiting.applyInitialResumeSeek(v1);
  assert.equal(v1.currentTime, 0);
  assert.equal(waiting.done(), false, 'continua pendente até ter metadados');

  const passed = loadInitialSeek({ t: 120 });
  const v2 = fakeVideo({ currentTime: 300 });
  passed.applyInitialResumeSeek(v2);
  assert.equal(v2.currentTime, 300);
  assert.equal(passed.done(), true);
});

test('11: t no fim/além da duração não pula pro ended', () => {
  const { applyInitialResumeSeek, done } = loadInitialSeek({ t: 3599 });
  const v = fakeVideo();
  applyInitialResumeSeek(v);
  assert.equal(v.currentTime, 0);
  assert.equal(done(), true);
});

test('11: SEEK explícito e restore do AV Sync vencem o t', () => {
  const explicit = loadInitialSeek({ t: 120, explicit: true });
  const v1 = fakeVideo();
  explicit.applyInitialResumeSeek(v1);
  assert.equal(v1.currentTime, 0);

  // Restore pendente vence o t MAS não marca done (auditoria 10,
  // item 2): marcar done aqui era o bug — se o restore fosse
  // descartado, ninguém posicionava e voltava a 0:00.
  const restoreRaw = JSON.stringify({ pos: 300, identity: 'url:alvo', at: Date.now() });
  const restore = loadInitialSeek({ t: 120, restoreRaw });
  const v2 = fakeVideo();
  restore.applyInitialResumeSeek(v2);
  assert.equal(v2.currentTime, 0, 'restore mais recente posiciona, não o t');
  assert.equal(restore.done(), false, 'pending não encerra o seek inicial');

  // Restore descartado (some do sessionStorage): o ?t= ainda posiciona.
  restore.context.sessionStorage.getItem = () => null;
  restore.applyInitialResumeSeek(v2);
  assert.equal(v2.currentTime, 120, 'restore descartado: ?t= posiciona');
  assert.equal(restore.done(), true);

  // Restore aplicado (_piAvsyncRestoreApplied): aí sim encerra sem
  // seekar pro t por cima da posição restaurada.
  const applied = loadInitialSeek({ t: 120, restoreRaw });
  const v3 = fakeVideo({ currentTime: 300 });
  applied.context.window._piAvsyncRestoreApplied = true;
  applied.applyInitialResumeSeek(v3);
  assert.equal(v3.currentTime, 300, 'restore aplicado vence o t');
  assert.equal(applied.done(), true);
});
