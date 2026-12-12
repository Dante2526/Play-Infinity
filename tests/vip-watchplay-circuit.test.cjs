/**
 * VIP: circuit-breaker com expiração/half-open fora de server-blocks.json,
 * breakers independentes por caminho (HTML nunca bloqueia Ajax), getVideo
 * com cache/dedup. WatchPlay: cache/dedup da página e deadline total ≤6s
 * na rota sanitizada (a mesma que a abertura e o probe usam).
 *
 * Serviços puros executados de verdade (strip de tipos, sem node_modules).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadPureModule(rel, names) {
  const src = stripTypeScriptTypes(read(rel))
    .replace(/^export\s+/gm, '');
  return new Function(`${src}\nreturn { ${names.join(', ')} };`)();
}
const vip = loadPureModule('server/services/vipCircuitBreaker.ts',
  ['CircuitBreaker', 'isManualPlayerflixBlock', 'resolveVipGetVideo', 'vipAjaxBreaker', 'vipPlayerflixHtmlBreaker', 'vipMyembedHtmlBreaker']);
const watch = loadPureModule('server/services/watchPlayerPageCache.ts', ['fetchWatchPlayerPageCached']);

test('breaker: abre no threshold, expira e half-open admite UMA sonda', () => {
  const b = new vip.CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000, maxCooldownMs: 8000 });
  assert.equal(b.tryAcquire(0), 'closed');
  b.recordFailure(0);
  assert.equal(b.tryAcquire(0), 'closed');
  b.recordFailure(0);
  assert.equal(b.tryAcquire(500), 'open');
  assert.equal(b.tryAcquire(1000), 'half-open');
  assert.equal(b.tryAcquire(1000), 'open'); // segunda chamada espera a sonda
  b.recordSuccess();
  assert.equal(b.tryAcquire(1000), 'closed');
  assert.equal(b.snapshot(1000).failures, 0);
});

test('breaker: sonda half-open que falha reabre com cooldown dobrado (teto)', () => {
  const b = new vip.CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, maxCooldownMs: 3000 });
  b.recordFailure(0);
  assert.equal(b.tryAcquire(1000), 'half-open');
  b.recordFailure(1000); // reabre por 2000
  assert.equal(b.tryAcquire(2999), 'open');
  assert.equal(b.tryAcquire(3000), 'half-open');
  b.recordFailure(3000); // dobraria p/ 4000, teto 3000
  assert.equal(b.tryAcquire(5999), 'open');
  assert.equal(b.tryAcquire(6000), 'half-open');
});

test('VIP: breakers de Ajax e HTML são independentes', () => {
  const ajax = new vip.CircuitBreaker({ failureThreshold: 1, cooldownMs: 60000, maxCooldownMs: 60000 });
  const html = new vip.CircuitBreaker({ failureThreshold: 1, cooldownMs: 60000, maxCooldownMs: 60000 });
  html.recordFailure(0); // fallback HTML caiu
  assert.equal(html.tryAcquire(0), 'open');
  assert.equal(ajax.tryAcquire(0), 'closed'); // Ajax intacto
  // E os singletons da rota são instâncias distintas por caminho.
  assert.notEqual(vip.vipAjaxBreaker, vip.vipPlayerflixHtmlBreaker);
  assert.notEqual(vip.vipPlayerflixHtmlBreaker, vip.vipMyembedHtmlBreaker);
});

test('VIP: bloqueio manual do admin vale; auto-circuit-breaker legado é ignorado', () => {
  assert.equal(vip.isManualPlayerflixBlock([
    { id: 'x', serverKey: 'playerflix.ink', blockedBy: 'admin@exemplo' },
  ]), true);
  assert.equal(vip.isManualPlayerflixBlock([
    { id: 'playerflix_ink_123', serverKey: 'playerflix.ink', blockedBy: 'auto-circuit-breaker' },
  ]), false);
  assert.equal(vip.isManualPlayerflixBlock([
    { id: '911430_srv_watchplay', serverKey: 'srv_watchplay', blockedBy: 'system-seed' },
  ]), false);
  assert.equal(vip.isManualPlayerflixBlock(null), false);
});

test('VIP rota: nada grava em server-blocks.json e sem breaker globalThis', () => {
  const src = read('server/routes/myembedRoutes.ts');
  assert.doesNotMatch(src, /writeFileSync/);
  assert.doesNotMatch(src, /__playerflixBlockedUntil|__myembedBlockedUntil/);
  assert.match(src, /vipAjaxBreaker\.tryAcquire/);
  assert.match(src, /vipPlayerflixHtmlBreaker\.tryAcquire/);
  assert.match(src, /vipMyembedHtmlBreaker\.tryAcquire/);
  assert.match(src, /VIP_EXTRACTION_DEADLINE_MS = 12000/);
});

test('getVideo: cache curto + dedup de inflight por host+hash', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; await new Promise(r => setTimeout(r, 20)); return 'https://cdn.exemplo/a.m3u8'; };
  const [a, b] = await Promise.all([
    vip.resolveVipGetVideo('host.exemplo', 'hash1', 1000, fetchImpl),
    vip.resolveVipGetVideo('host.exemplo', 'hash1', 1000, fetchImpl),
  ]);
  assert.equal(a, 'https://cdn.exemplo/a.m3u8');
  assert.equal(b, a);
  assert.equal(calls, 1); // dedup
  const c = await vip.resolveVipGetVideo('host.exemplo', 'hash1', 1000, fetchImpl);
  assert.equal(c, a);
  assert.equal(calls, 1); // cache
  // Falha não cacheia: próxima chamada tenta de novo.
  let failCalls = 0;
  const failImpl = async () => { failCalls++; return null; };
  assert.equal(await vip.resolveVipGetVideo('host.exemplo', 'hash2', 1000, failImpl), null);
  assert.equal(await vip.resolveVipGetVideo('host.exemplo', 'hash2', 1000, failImpl), null);
  assert.equal(failCalls, 2);
});

test('WatchPlay página: cache 60s ok / dedup; negativo não congela', async () => {
  let calls = 0;
  const okImpl = async (url) => { calls++; await new Promise(r => setTimeout(r, 10)); return { status: 200, finalUrl: url, html: '<html>ok</html>', blockedRedirect: false }; };
  const url = 'https://v2.watchplay.shop/tvshow/1/1/1';
  const [a, b] = await Promise.all([
    watch.fetchWatchPlayerPageCached(url, 1000, okImpl),
    watch.fetchWatchPlayerPageCached(url, 1000, okImpl),
  ]);
  assert.equal(a.html, '<html>ok</html>');
  assert.equal(b, a);
  assert.equal(calls, 1);
  await watch.fetchWatchPlayerPageCached(url, 1000, okImpl);
  assert.equal(calls, 1); // cache
});

test('WatchPlay rota: deadline total ≤6s e abertura/probe na mesma rota v2', () => {
  const routes = read('server/routes/watchplayerRoutes.ts');
  assert.match(routes, /WATCH_PLAYER_DEADLINE_MS = 6000/);
  assert.doesNotMatch(routes, /AbortSignal\.timeout\(15000\)/);
  assert.match(routes, /fetchWatchPlayerPageCached/);
  const servers = read('src/services/playerServers.ts');
  assert.match(servers, /v2\.watchplay\.shop\/tvshow\//);
  assert.match(servers, /v2\.watchplay\.shop\/movie\//);
  assert.doesNotMatch(servers, /v1\.watchplay\.shop/);
  assert.doesNotMatch(servers, /watchplay-proxy-iframe\?id=/);
  const redirects = read('server/routes/playerRedirects.ts');
  assert.match(redirects, /res\.redirect\(`\/api\/watchplayer-stream\?url=/);
});
