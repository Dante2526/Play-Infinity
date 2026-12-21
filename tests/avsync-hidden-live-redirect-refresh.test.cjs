// Bug #3: loops initAVSync* sem guarda de aba oculta. Com a aba
// minimizada/oculta o requestVideoFrameCallback para de disparar e
// totalVideoFrames congela mesmo com o audio andando, entao o healer
// detectava "imagem congelada" falsa: nudge/recoverMediaError (engasgo)
// e, no Watch, ate reload/fallback de servidor. Correcao: tick em
// document.hidden reancora as baselines e retorna sem curar; ao voltar,
// frame realmente congelado continua curando.
// Bug #4: liveStreamProxy executava o refresh da variante (!ok) antes de
// tratar redirect 301..308 (fetch manual) e dava continue sem incrementar
// redirects nem guarda de tentativa: variante 302 + master devolvendo
// vidx dinamico a cada fetch = loop infinito martelando master/variante.
// Correcao: redirect nao dispara refresh e refresh e tentativa unica.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const AV_LOOPS = [
  ['server/routes/watchplayerRoutes.ts', 'initAVSyncAutoHealer'],
  ['server/routes/myembedRoutes.ts', 'initAVSyncAutoHealerVIP'],
  ['server/routes/mixdrop.ts', 'initAVSyncMixdrop'],
  ['server/routes/animeStreamRoutes.ts', 'initAVSyncArtHls'],
  ['server/routes/animeStreamRoutes.ts', 'initAVSyncArt2'],
];

function extractIife(src, name) {
  const start = src.indexOf(`(function ${name}() {`);
  assert.notEqual(start, -1, `${name} nao encontrado`);
  const end = src.indexOf('})();', start);
  assert.notEqual(end, -1, `${name} sem fechamento`);
  return src.slice(start, end + '})();'.length);
}

// Roda o IIFE real extraido da rota com video cujo audio anda mas cujo
// frame nunca e apresentado (rVFC nunca chama, totalVideoFrames fixo):
// exatamente o que o navegador faz com a aba oculta.
function runAvLoop(rel, name) {
  const code = extractIife(read(rel), name);
  let nowMs = 1_000_000;
  let tickFn = null;
  const events = { nudges: 0, recover: 0, reload: 0, postMessage: 0 };

  let cur = 100;
  const video = {
    paused: false, ended: false, seeking: false, readyState: 4,
    buffered: { length: 1, start: () => 0, end: () => cur + 30 },
    requestVideoFrameCallback: () => 1, // registrado, nunca apresentado
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 500, droppedFrames: 0 }),
    play: () => Promise.resolve(),
  };
  Object.defineProperty(video, 'currentTime', {
    get: () => cur,
    set: (v) => { events.nudges++; cur = v; },
  });

  const hls = { recoverMediaError: () => { events.recover++; } };
  const documentStub = { hidden: true, querySelector: () => video, addEventListener: () => {} };
  const sandbox = {
    document: documentStub,
    window: {
      artInstance: { video, hls },
      hls,
      parent: { postMessage: () => { events.postMessage++; } },
      location: { reload: () => { events.reload++; } },
      addEventListener: () => {},
    },
    art: { video, hls },
    getVideoElement: () => video,
    piAvsyncIdentity: () => 'test',
    sessionStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    setInterval: (fn) => { tickFn = fn; return 1; },
    clearInterval: () => {},
    setTimeout: (fn) => { fn(); return 1; },
    Date: { now: () => nowMs },
    console: { warn: () => {}, error: () => {}, log: () => {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  assert.equal(typeof tickFn, 'function', `${name} nao registrou interval`);

  const tick = () => { nowMs += 800; cur += 0.8; tickFn(); };
  return { events, documentStub, tick };
}

for (const [rel, name] of AV_LOOPS) {
  test(`#3 ${name}: aba oculta nao cura nem derruba; visivel com frame congelado cura`, () => {
    const { events, documentStub, tick } = runAvLoop(rel, name);

    // 20 ticks oculto (~16s minimizado, audio andando, frame parado)
    for (let i = 0; i < 20; i++) tick();
    assert.deepEqual(events, { nudges: 0, recover: 0, reload: 0, postMessage: 0 },
      `${name} curou/derrubou com a aba oculta: ${JSON.stringify(events)}`);

    // Voltou pra aba e o frame continua congelado de verdade: o healer
    // tem que agir (guarda nao pode matar a deteccao real).
    documentStub.hidden = false;
    for (let i = 0; i < 12 && events.nudges === 0 && events.recover === 0; i++) tick();
    assert.ok(events.nudges > 0 || events.recover > 0,
      `${name} nao curou frame congelado com aba visivel`);
  });
}

test('#3 irmao mixdrop: vigia de freeze da telemetria tambem respeita aba oculta', () => {
  const src = read('server/routes/mixdrop.ts');
  const watcher = src.indexOf('// Vigia de congelamento');
  assert.notEqual(watcher, -1);
  const interval = src.indexOf('setInterval(function() {', watcher);
  const guard = src.indexOf('if (document.hidden)', interval);
  const fatal = src.indexOf('frame_freeze_unrecoverable', interval);
  assert.ok(guard > interval && guard < fatal,
    'guarda document.hidden ausente antes do fatal no vigia de freeze do mixdrop');
});

test('#4 live: redirect nao dispara refresh de variante e refresh e tentativa unica', () => {
  const src = read('server/routes/liveStreamProxy.ts');

  // Guarda de tentativa unica declarada antes do loop de redirects.
  const guardDecl = src.indexOf('let variantRefreshAttempted = false;');
  const loopStart = src.indexOf('while (redirects < MAX_REDIRECTS)');
  assert.ok(guardDecl !== -1 && guardDecl < loopStart, 'variantRefreshAttempted nao declarado antes do loop');

  // Condicao do refresh: exclui status de redirect e exige nao ter tentado.
  assert.match(src,
    /if \(!isRedirectStatus && \(!upstreamRes\.ok \|\| isInvalidManifest\) && !variantRefreshAttempted && masterUrl && vidx/);
  assert.match(src, /const isRedirectStatus = \[301, 302, 303, 307, 308\]\.includes\(upstreamRes\.status\);/);

  // Tentativa marcada antes do fetch do master (mesmo se ele falhar,
  // nao repete) e o continue do refresh continua existindo 1x.
  const mark = src.indexOf('variantRefreshAttempted = true;');
  const masterFetch = src.indexOf('await fetchWithValidatedRedirects(masterUrl');
  assert.ok(mark !== -1 && mark < masterFetch, 'tentativa nao marcada antes do fetch do master');
  assert.equal((src.match(/variantRefreshAttempted = true;/g) || []).length, 1);

  // Redirect segue tratado depois do refresh, incrementando o contador
  // (loop limitado por MAX_REDIRECTS).
  const redirectBranch = src.indexOf('if (isRedirectStatus) {');
  assert.ok(redirectBranch > masterFetch, 'branch de redirect sumiu ou veio antes do refresh');
  assert.match(src.slice(redirectBranch), /redirects\+\+;/);
});
