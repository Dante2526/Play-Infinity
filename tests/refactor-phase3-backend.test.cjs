/**
 * Refatoração Fase 3 (backend): /api/check-season e /api/myembed-stream
 * extraídos de videoScrapers.ts sem mudança de comportamento; o cache de
 * prefixo funcional do WatchPlayer virou singleton em server/utils/caches.ts,
 * compartilhado entre watchplayer (escrita) e check-season (leitura).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('check-season vive em checkSeasonRoutes.ts e saiu do videoScrapers', () => {
  const check = read('server/routes/checkSeasonRoutes.ts');
  const scrapers = read('server/routes/watchplayerRoutes.ts');
  assert.ok(check.includes('router.get("/api/check-season"'));
  assert.ok(!scrapers.includes('router.get("/api/check-season"'));
  // Contrato preservado e mais estrito: 400 sem parâmetros inválidos
  // (tmdbId numérico, season/count inteiros dentro da faixa).
  assert.match(check, /!\/\^\[1-9\]\\d\{0,9\}\$\/.test\(tmdbId\)/);
  assert.match(check, /res\.status\(400\)\.json\(\{ success: false, error: "Parâmetros inválidos\." \}\)/);
  assert.match(check, /export default router;/);
});

test('myembed-stream vive em myembedRoutes.ts e saiu do videoScrapers', () => {
  const myembed = read('server/routes/myembedRoutes.ts');
  const scrapers = read('server/routes/watchplayerRoutes.ts');
  assert.ok(myembed.includes('router.get("/api/myembed-stream"'));
  assert.ok(!scrapers.includes('router.get("/api/myembed-stream"'));
  // Handler verbatim: assinatura do proxy e erro 500 preservados
  assert.ok(myembed.includes('?tok=${createOpaqueProxyToken(m3u8Source)}'));
  assert.match(myembed, /Erro ao processar stream do MyEmbed/);
  assert.match(myembed, /export default router;/);
  // Fase 4: watchplayer vive em watchplayerRoutes; videoScrapers removido
  assert.ok(read('server/routes/watchplayerRoutes.ts').includes('router.get("/api/watchplayer-stream"'));
  assert.ok(!fs.existsSync(path.join(ROOT, 'server/routes/videoScrapers.ts')));
});

test('watchPlayerWorkingPrefixCache é singleton único em caches.ts', () => {
  const caches = read('server/utils/caches.ts');
  const scrapers = read('server/routes/watchplayerRoutes.ts');
  const check = read('server/routes/checkSeasonRoutes.ts');
  // Uma única declaração do Map, no caches.ts
  assert.equal((caches.match(/export const watchPlayerWorkingPrefixCache = new Map/g) || []).length, 1);
  assert.ok(!scrapers.includes('new Map<string, { prefix: string; timestamp: number }>'));
  assert.ok(!check.includes('new Map<string, { prefix: string; timestamp: number }>'));
  // TTL de 24h preservado
  assert.match(caches, /WATCH_PLAYER_WORKING_PREFIX_TTL_MS = 24 \* 60 \* 60 \* 1000/);
  // Os dois lados importam do mesmo singleton
  for (const src of [scrapers, check]) {
    assert.match(src, /watchPlayerWorkingPrefixCache[^;]*from "\.\.\/utils\/caches"/s);
  }
  // Watchplayer escreve (bounded: teto de entradas no mesmo singleton),
  // check-season lê
  assert.match(scrapers, /setBoundedMapEntry\(watchPlayerWorkingPrefixCache, seriesId, \{ prefix: matchedWinner\[1\], timestamp: Date\.now\(\) \}, 1000\)/);
  assert.match(check, /watchPlayerWorkingPrefixCache\.get\(tmdbId\)/);
});

test('server.ts monta checkSeason/myembed na mesma posição relativa', () => {
  const server = read('server.ts');
  const idx = (s) => {
    const i = server.indexOf(s);
    assert.ok(i >= 0, `esperado encontrar ${s} em server.ts`);
    return i;
  };
  // Ordem interna original do videoScrapers: watchplayer → check-season →
  // myembed, tudo após anime e antes do live-stream-proxy
  assert.ok(idx('app.use(animeStreamRouter);') < idx('app.use(watchplayerRouter);'));
  assert.ok(idx('app.use(watchplayerRouter);') < idx('app.use(checkSeasonRouter);'));
  assert.ok(idx('app.use(checkSeasonRouter);') < idx('app.use(myembedRouter);'));
  assert.ok(idx('app.use(myembedRouter);') < idx('app.use(liveStreamProxyRouter);'));
  assert.ok(idx('app.use(liveStreamProxyRouter);') < idx('app.use(playerRedirectsRouter);'));
});
