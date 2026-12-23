// Varredura 2 (v1.5.112), itens 1 e 2: storage em origem opaca não
// persiste entre reload/replace (CSP sandbox sem allow-same-origin =
// sessionStorage é shim em memória, httpSecurity.ts). Nada nosso pode
// depender dele pra guardar anti-loop/posição entre navegações.
//
// Item 1 (ALTO): AV-Sync Auto-Healer do WatchPlayer gravava
// _pi_avsync_state/_pi_avsync_seek_pos e dava location.reload(); o
// reload apagava o shim, reloadCount voltava a 0 e o
// WATCHPLAY_UNAVAILABLE av_sync_persistent_freeze nunca saía — loop
// infinito com posição perdida. Correção (opção A): 2 heals falhados
// emitem UNAVAILABLE direto pro modal, que tem orçamento de reload do
// mesmo servidor (2/5min, playbackRecovery) e fallback preservando a
// posição (resume plan). Restore via sessionStorage removido.
//
// Item 2 (MÉDIO): guarda anti-loop de 5min da re-extração VIP gravava
// timestamp em sessionStorage e dava location.replace(); o timestamp
// sumia e vipRenew=1 nunca era lido. Correção: vipRenewTs na query,
// validado antes do replace. Não interfere na chave de cache de
// extração do backend (host+hash, vipCircuitBreaker.ts).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// --- Item 1: healer escala pro modal, nunca recarrega ----------------

function runWatchHealer() {
  const src = read('server/routes/watchplayerRoutes.ts');
  const start = src.indexOf('(function initAVSyncAutoHealer() {');
  assert.notEqual(start, -1, 'initAVSyncAutoHealer não encontrado');
  const end = src.indexOf('})();', start);
  const code = src.slice(start, end + '})();'.length);

  let nowMs = 1_000_000;
  let tickFn = null;
  let cleared = 0;
  const events = { nudges: 0, recover: 0, reload: 0, messages: [] };
  let cur = 754;
  const video = {
    paused: false, ended: false, seeking: false, readyState: 4,
    requestVideoFrameCallback: () => 1, // registrado, frame nunca apresentado
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 500, droppedFrames: 0 }),
    play: () => Promise.resolve(),
  };
  Object.defineProperty(video, 'currentTime', {
    get: () => cur,
    set: (v) => { events.nudges++; cur = v; },
  });
  const hls = { recoverMediaError: () => { events.recover++; } };
  const sandbox = {
    document: { hidden: false, querySelector: () => video, addEventListener: () => {} },
    window: {
      artInstance: { video, hls },
      parent: { postMessage: (msg) => { events.messages.push(msg); } },
      location: { href: 'https://play-infinity.stream/api/watchplayer-stream?url=alvo', reload: () => { events.reload++; } },
      addEventListener: () => {},
    },
    getVideoElement: () => video,
    // Shim de origem opaca: memória da carga atual, some no reload.
    sessionStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    setInterval: (fn) => { tickFn = fn; return 1; },
    clearInterval: () => { cleared++; },
    setTimeout: (fn) => { fn(); return 1; },
    Date: { now: () => nowMs },
    console: { warn: () => {}, error: () => {}, log: () => {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  assert.equal(typeof tickFn, 'function', 'healer não registrou interval');
  const tick = () => { nowMs += 800; cur += 0.8; tickFn(); };
  return { events, tick, cleared: () => cleared, storage: sandbox.sessionStorage };
}

test('item 1: freeze persistente emite UNAVAILABLE 1x após 2 heals, sem reload', () => {
  const { events, tick, cleared, storage } = runWatchHealer();
  // Áudio andando, frame congelado por ~24s de ticks.
  for (let i = 0; i < 30; i++) tick();
  assert.equal(events.reload, 0, 'healer nunca recarrega o iframe (loop em origem opaca)');
  assert.equal(events.nudges, 2, 'exatamente 2 heals (nudge) antes de escalar');
  assert.equal(events.recover, 2, 'exatamente 2 recoverMediaError antes de escalar');
  assert.equal(events.messages.length, 1, 'UNAVAILABLE emitido uma única vez');
  assert.equal(events.messages[0].type, 'WATCHPLAY_UNAVAILABLE');
  assert.equal(events.messages[0].reason, 'av_sync_persistent_freeze');
  assert.ok(events.messages[0].playerFrameUrl.includes('watchplayer-stream'));
  assert.ok(cleared() >= 1, 'interval parado após escalar');
  assert.equal(storage._m.size, 0, 'nada gravado em sessionStorage (shim não persiste)');
});

test('item 1: sem restore/contador em storage no watchplayer; CSP intacta', () => {
  const w = read('server/routes/watchplayerRoutes.ts');
  assert.ok(!w.includes('_pi_avsync_state'), 'contador em sessionStorage removido');
  assert.ok(!w.includes('_pi_avsync_seek_pos'), 'posição em sessionStorage removida');
  assert.ok(!w.includes('location.reload'), 'sem reload do wrapper');
  assert.ok(!w.includes('applyAvsyncRestore'), 'restore morto removido');
  // Sandbox de origem opaca não foi enfraquecido pra "consertar" storage.
  const sec = read('server/utils/httpSecurity.ts');
  assert.match(sec, /PROXY_HTML_SANDBOX_CSP = "sandbox allow-scripts allow-presentation";/);
  assert.match(sec, /EMBED_HTML_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-presentation";/);
  // Opção A se apoia no orçamento do modal: 2 reloads/5min do mesmo
  // servidor e depois fallback (posição pelo resume plan do modal).
  const rec = read('src/services/playbackRecovery.ts');
  assert.match(rec, /SAME_SERVER_RELOAD_MAX = 2;/);
  assert.match(rec, /SAME_SERVER_RELOAD_WINDOW_MS = 300_000;/);
});

// --- Item 2: guarda VIP sobrevive ao replace via vipRenewTs ----------

function loadVipRenew(href, nowMs) {
  const src = read('server/routes/myembedRoutes.ts');
  const start = src.indexOf('function vipReextractAfterLongPause() {');
  assert.notEqual(start, -1, 'vipReextractAfterLongPause não encontrada');
  const end = src.indexOf('function vipLongPause()', start);
  const code = src.slice(start, end);
  const replaced = [];
  const sandbox = {
    art: { video: { currentTime: 754.9 } },
    document: { querySelector: () => null },
    location: { href, replace: (u) => { replaced.push(u); } },
    URL,
    Date: { now: () => nowMs },
    isFinite,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${code}\nglobalThis.__renew = vipReextractAfterLongPause;`, sandbox);
  return { renew: sandbox.__renew, replaced };
}

const VIP_URL = 'https://play-infinity.stream/api/myembed-stream?id=123&type=movie';

test('item 2: re-extração grava vipRenewTs+t e a guarda segura o retry pós-replace', () => {
  const now = 1_700_000_000_000;
  const first = loadVipRenew(VIP_URL, now);
  assert.equal(first.renew(), true, 'primeira re-extração após pausa longa acontece');
  assert.equal(first.replaced.length, 1);
  const url = new URL(first.replaced[0]);
  assert.equal(url.searchParams.get('t'), '754', 'posição preservada no t=');
  assert.equal(url.searchParams.get('vipRenewTs'), String(now));
  assert.equal(url.searchParams.get('vipRenew'), null, 'vipRenew morto não volta');

  // Pós-replace: storage zerado (origem opaca), só a URL sobrevive.
  // Retry imediato tem que ser segurado pela guarda de 5min.
  const retry = loadVipRenew(first.replaced[0], now + 60_000);
  assert.equal(retry.renew(), false, 'guarda de 5min segura via vipRenewTs da URL');
  assert.equal(retry.replaced.length, 0);
});

test('item 2: vipRenewTs vencido/lixo/futuro não bloqueia a renovação', () => {
  const now = 1_700_000_000_000;
  for (const ts of [String(now - 300_001), 'lixo', String(now + 3_600_000), '-5', '0']) {
    const { renew, replaced } = loadVipRenew(`${VIP_URL}&vipRenewTs=${ts}`, now);
    assert.equal(renew(), true, `vipRenewTs=${ts} não pode travar a renovação`);
    assert.equal(new URL(replaced[0]).searchParams.get('vipRenewTs'), String(now));
  }
  // Dentro da janela (4min59s) segura.
  const inside = loadVipRenew(`${VIP_URL}&vipRenewTs=${now - 299_000}`, now);
  assert.equal(inside.renew(), false);
});

test('item 2: sem sessionStorage na guarda; cache de extração segue host+hash', () => {
  const m = read('server/routes/myembedRoutes.ts');
  assert.ok(!m.includes('pi_vip_renew_'), 'chave de sessionStorage removida');
  assert.ok(!m.includes('sessionStorage.getItem'), 'guarda não lê sessionStorage');
  assert.ok(!m.includes('sessionStorage.setItem'), 'guarda não grava sessionStorage');
  // vipRenewTs é só da URL do wrapper: rota não lê e a chave do cache
  // de extração continua host+hash (sem poluição por query).
  assert.ok(!m.includes('req.query.vipRenewTs'), 'rota não precisa ler vipRenewTs');
  const breaker = read('server/services/vipCircuitBreaker.ts');
  assert.match(breaker, /const key = `\$\{host\}\/\$\{hash\}`;/);
});
