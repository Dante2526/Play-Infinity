// Item 4 BYSE da bateria:
// (a) Falha de renovação reentrava no gate de renovação: fetch expira em
//     45s, cooldown é 30s desde o início da tentativa, então o catch (e o
//     guard timer, quando o fetch era lento) sempre encontrava o cooldown
//     vencido e renovava de novo — até 8 ciclos (~6min) sem
//     WATCHPLAY_ERROR pro fallback do modal.
// (b) Bloqueio admin srv_byse era empurrado pro exclude, mas o pool só
//     compara exclude com fileIds: a chave nunca casava e o bloqueio era
//     ignorado (inclusive no caminho prepared, que nem passa pelo pool).
// Determinístico: vm com relógio/timers falsos + createByseRouter real
// extraído via _prod-extract com stubs das dependências. Sem rede,
// sem node_modules/esbuild/bun.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'byseRoutes.ts'), 'utf8');

// ---------- (a) renovação injetada, extraída como no teste crítico ----------
function extractRenewalScript() {
  const state = source.match(/var fatalReported = false; var renewalAttempted[^`]*;/);
  assert.ok(state, 'renewal state declaration not found in byseRoutes.ts');
  const stateJs = state[0].replace('${JSON.stringify(resolved.fileId)}', '"copy-a"');
  const start = source.indexOf('`function reportFatal(reason, resume) {') + 1;
  assert.ok(start > 0, 'injected reportFatal not found in byseRoutes.ts');
  const endMarker = '\n        }`);';
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, 'end of injected reportFatal not found');
  const injected = source
    .slice(start, end + '\n        }'.length)
    .replace('${JSON.stringify(renewal)}', '"/api/byse-resolve?id=700003"');
  assert.doesNotMatch(injected, /\$\{/, 'unreplaced template interpolation in extracted JS');
  return stateJs + '\n' + injected + `
      if (fatalReported) return;
      fatalReported = true;
      posted.push(reason);
    }
    ({ reportFatal: reportFatal, state: function () {
      return { renewing: renewing, renewalCount: renewalCount, fatalReported: fatalReported };
    } });`;
}

function makePlayer(fetchImpl) {
  let now = 1000000;
  let timerSeq = 0;
  const timers = new Map();
  const listeners = {};
  const posted = [];
  let fetchCalls = 0;
  const v = {
    currentTime: 100, paused: false, duration: 7200, readyState: 4,
    addEventListener(k, fn, o) { (listeners[k] ||= []).push({ fn, once: !!(o && o.once) }); },
    removeEventListener(k, fn) { listeners[k] = (listeners[k] || []).filter(e => e.fn !== fn); },
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  const sandbox = {
    v, posted, window: {},
    renewing: false, pausedAt: null, pausedPosition: 100, initialSeek: 0,
    desiredPaused: false, appliedInitial: true, streamUrl: '',
    Date: { now: () => now },
    AbortController,
    setTimeout(fn, ms) { const id = ++timerSeq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    startHls() {},
    // Definido no wrapper real (core.ts); renovação chama ele em vez
    // de v.play().catch cego (item 9-BYSE).
    playOrMutedFallback() { v.play(); },
    fetch(...args) { fetchCalls++; return fetchImpl(fetchCalls, ms => { now += ms; }, ...args); },
  };
  const api = vm.runInNewContext(extractRenewalScript(), sandbox);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await new Promise(r => setImmediate(r)); };
  const advance = ms => {
    now += ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      due[1].fn();
    }
  };
  const emit = k => {
    const events = listeners[k] || [];
    listeners[k] = events.filter(e => !e.once);
    for (const e of events) e.fn();
  };
  return { api, v, posted, flush, advance, emit, fetches: () => fetchCalls };
}

const okResponse = n => ({ ok: true, json: async () => ({ proxyUrl: '/api/byse-stream?ticket=' + n, fileId: 'copy-' + n }) });

test('(a) fetch de renovação expirando aos 45s emite fatal direto, sem reentrar no gate', async () => {
  const p = makePlayer((n, advanceClock) => { advanceClock(45000); return Promise.reject(new Error('aborted')); });
  p.api.reportFatal('manifest expired');
  await p.flush();
  assert.equal(p.fetches(), 1, 'uma única tentativa de renovação');
  assert.deepEqual(p.posted, ['manifest expired'], 'WATCHPLAY_ERROR chega ao fallback na primeira falha');
  assert.equal(p.api.state().renewing, false);
});

test('(a) renovação respondendo erro após o cooldown (31s) também emite fatal direto', async () => {
  const p = makePlayer((n, advanceClock) => { advanceClock(31000); return Promise.resolve({ ok: false, json: async () => ({}) }); });
  p.api.reportFatal('manifest expired');
  await p.flush();
  assert.equal(p.fetches(), 1);
  assert.deepEqual(p.posted, ['manifest expired']);
});

test('(a) guard timer após fetch lento (20s + 15s de guard) emite fatal direto', async () => {
  const p = makePlayer((n, advanceClock) => { advanceClock(20000); return Promise.resolve(okResponse(n)); });
  p.api.reportFatal('manifest expired');
  await p.flush();
  assert.equal(p.api.state().renewing, true);
  p.advance(15000); // guard expira sem loadedmetadata; total 35s > cooldown
  await p.flush();
  assert.equal(p.fetches(), 1, 'guard não dispara nova renovação');
  assert.deepEqual(p.posted, ['manifest expired']);
});

test('(a) resume após pausa longa: renovação falha, play não avança, fatal direto', async () => {
  const p = makePlayer((n, advanceClock) => { advanceClock(45000); return Promise.reject(new Error('aborted')); });
  p.api.reportFatal('long pause', true);
  await p.flush();
  assert.deepEqual(p.posted, [], 'ainda tenta retomar a fonte antiga');
  p.advance(6000); // checagem de retomada: currentTime não avançou
  await p.flush();
  assert.equal(p.fetches(), 1);
  assert.deepEqual(p.posted, ['long pause']);
});

test('(a) renovação bem-sucedida segue: expiração posterior renova de novo', async () => {
  const p = makePlayer(n => Promise.resolve(okResponse(n)));
  p.api.reportFatal('first expiry');
  await p.flush();
  p.emit('loadedmetadata');
  assert.deepEqual(p.posted, []);
  p.advance(31000);
  p.api.reportFatal('second expiry');
  await p.flush();
  assert.equal(p.fetches(), 2, 'segunda expiração legítima renova');
  p.emit('loadedmetadata');
  assert.deepEqual(p.posted, []);
  assert.equal(p.v.currentTime, 100, 'posição restaurada');
});

test('(a) fonte renovada morrendo logo após fetch lento cai pro fallback (cooldown do metadata)', async () => {
  const p = makePlayer((n, advanceClock) => { advanceClock(40000); return Promise.resolve(okResponse(n)); });
  p.api.reportFatal('manifest expired');
  await p.flush();
  p.emit('loadedmetadata');
  p.advance(5000);
  p.api.reportFatal('died right after renewal');
  await p.flush();
  assert.equal(p.fetches(), 1, 'sem nova renovação imediata');
  assert.deepEqual(p.posted, ['died right after renewal']);
});

// ---------- (b) bloqueio admin srv_byse ----------
// createByseRouter REAL extraído do fonte; stubs só das dependências
// (pool simula o contrato documentado: exclude casa por fileId).
const { loadProduction } = require('./_prod-extract.cjs');

const blockedById = { 700001: ['srv_byse'], 700002: ['srv_watchplay'] };
const ticketStore = new Map();
let ticketSeq = 0;
const ticketsStub = () => ({
  seal(url, fileId, context) {
    const token = 'ticket-' + (++ticketSeq);
    ticketStore.set(token, { url, fileId, context });
    return token;
  },
  openMedia(token) {
    const media = ticketStore.get(token);
    if (!media) throw new Error('invalid ticket');
    return media;
  },
});

const { createByseRouter } = loadProduction('server/routes/byseRoutes.ts', ['createByseRouter'], {
  Router: () => {
    const routes = [];
    return { routes, get(paths, handler) { routes.push({ paths, handler }); } };
  },
  // Assets same-origin (hash/immutable + compat byse-hls.js) têm teste
  // próprio (player-assets-abr); aqui o stub só cumpre o contrato de
  // registro no router pra createByseRouter montar inteiro.
  registerPlayerAssetRoutes: (router) => {
    router.get('/api/player-assets/:file', () => { throw new Error('not used'); });
    router.get('/api/byse-hls.js', () => { throw new Error('not used'); });
  },
  Readable: { fromWeb: () => { throw new Error('not used'); } },
  createByseSourcePool: () => ({
    // Contrato do pool real (mediaSourcePool.select): exclude por fileId.
    select: async (sources, exclude = []) => {
      const picked = sources.find(s => !exclude.includes(s.fileId));
      return picked ? { ...picked, directUrl: 'https://sprintcdn.test/master.m3u8' } : null;
    },
    refresh() {}, begin: () => () => {}, report() {},
  }),
  resolveByseStream: async () => { throw new Error('not used'); },
  invalidateByseStream: () => {},
  allowedByseMediaUrl: url => typeof url === 'string' && url.startsWith('https://sprintcdn.test/'),
  buildByseWrapperHtml: () => '<script>var fatalReported = false; function reportFatal(reason, resume) { try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: reason }, "*"); } catch (e) {} } WATCHPLAY_STATUS</script>',
  rewriteM3u8: body => body,
  BYSE_USER_AGENT: 'test',
  getByseTickets: ticketsStub,
  buildSilentPlayerErrorPage: ({ reason, exhaustedKey }) => 'WATCHPLAY_ERROR ' + exhaustedKey + ':true ' + reason,
  getByseSources: async () => [],
  getBlockedServerKeysForTmdb: id => new Set(blockedById[id] || []),
  pipeUpstreamToResponse: async () => {},
  setOwnWrapperHtmlHeaders: () => {},
});

function makeHandler() {
  const calls = { sources: 0, resolve: [] };
  const router = createByseRouter({
    tickets: ticketsStub,
    sources: async () => {
      calls.sources++;
      return [
        { fileId: 'copy-a', source: 'vizer', audio: 'Dublado' },
        { fileId: 'copy-b', source: 'vizer', audio: 'Dublado' },
      ];
    },
    resolve: async fileId => {
      calls.resolve.push(fileId);
      return { fileId, m3u8: 'https://sprintcdn.test/master.m3u8', resolvedAt: Date.now(), expiresAt: Date.now() + 600000 };
    },
    fetch: async () => { throw new Error('probe not used by pool stub'); },
  });
  const route = router.routes.find(r => Array.isArray(r.paths) && r.paths.includes('/api/byse-resolve'));
  assert.ok(route, 'rota byse-resolve registrada');
  assert.ok(router.routes.some(r => r.paths === '/api/byse-hls.js'),
    'createByseRouter registra os assets do player (compat byse-hls.js)');
  const call = async (pathName, query) => {
    const req = { query, path: pathName, setTimeout() {}, destroy() {}, socket: { setTimeout() {} } };
    const res = {
      headersSent: false, statusCode: 200, body: undefined,
      setHeader() {}, once() {},
      status(code) { this.statusCode = code; return this; },
      type() { return this; },
      json(body) { this.body = body; return this; },
      send(body) { this.body = body; return this; },
    };
    await route.handler(req, res);
    return res;
  };
  return { call, calls };
}

test('(b) srv_byse bloqueado impede resolver: 404 definitivo sem discovery nem resolução', async () => {
  const { call, calls } = makeHandler();
  const res = await call('/api/byse-resolve', { id: '700001' });
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.success, false);
  assert.equal(res.body.reason, 'byse_no_source');
  assert.equal(calls.sources, 0, 'nem discovery roda');
  assert.deepEqual(calls.resolve, [], 'nem resolução roda');
  const iframe = await call('/api/byse-proxy-iframe', { id: '700001' });
  assert.equal(iframe.statusCode, 404);
  assert.match(iframe.body, /WATCHPLAY_ERROR/);
  assert.match(iframe.body, /byseExhausted/);
});

test('(b) bloqueio de outro servidor não bloqueia o BYSE', async () => {
  const { call } = makeHandler();
  const res = await call('/api/byse-resolve', { id: '700002' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.ok(['copy-a', 'copy-b'].includes(res.body.fileId));
});

test('(b) exclude por fileId continua valendo', async () => {
  const { call } = makeHandler();
  const res = await call('/api/byse-resolve', { id: '700003', exclude: 'copy-a' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.fileId, 'copy-b', 'cópia excluída nunca é re-selecionada');
});

test('(b) prepared não fura o bloqueio srv_byse (e sem bloqueio segue funcionando)', async () => {
  const { call } = makeHandler();
  const blockedTicket = ticketsStub().seal('https://sprintcdn.test/master.m3u8', 'copy-a', 'movie:700001:');
  const blocked = await call('/api/byse-proxy-iframe', { id: '700001', prepared: blockedTicket });
  assert.equal(blocked.statusCode, 404, 'ticket prepared de título bloqueado não entrega player');
  const okTicket = ticketsStub().seal('https://sprintcdn.test/master.m3u8', 'copy-a', 'movie:700003:');
  const ok = await call('/api/byse-proxy-iframe', { id: '700003', prepared: okTicket });
  assert.equal(ok.statusCode, 200);
  assert.match(ok.body, /WATCHPLAY_STATUS/);
  assert.match(ok.body, /renewalFailedFatal/, 'html entregue carrega a correção (a)');
});
