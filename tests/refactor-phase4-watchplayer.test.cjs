/**
 * Refatoração Fase 4 (watchplayer): GET /api/watchplayer-stream extraído de
 * videoScrapers.ts para watchplayerRoutes.ts sem mudança de comportamento;
 * videoScrapers.ts removido (nenhum importador restava — helpers live já
 * moravam em server/utils/liveHlsPlaylist.ts). O cache de prefixo continua
 * o singleton de server/utils/caches.ts, compartilhado com check-season.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('watchplayer-stream vive em watchplayerRoutes.ts e videoScrapers foi removido', () => {
  const wp = read('server/routes/watchplayerRoutes.ts');
  assert.ok(wp.includes('router.get("/api/watchplayer-stream"'));
  assert.match(wp, /export default router;/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'server/routes/videoScrapers.ts')),
    'videoScrapers.ts não deve existir após a Fase 4');
  // Duas rotas do Watch neste arquivo: a página sanitizada e o proxy
  // HLS (playlist/segmentos pela VPS, 15/12/2026). Nenhuma outra.
  assert.equal((wp.match(/router\.get\(/g) || []).length, 2);
  assert.ok(wp.includes('router.get("/api/watch-hls"'));
});

test('contratos do handler preservados (verbatim)', () => {
  const wp = read('server/routes/watchplayerRoutes.ts');
  // Validação de URL + 403
  assert.match(wp, /validateSafeUrl\(targetUrl\)/);
  assert.match(wp, /res\.status\(403\)\.send\(`Acesso bloqueado por segurança:/);
  // Cache-Control e fallback seguro
  assert.match(wp, /Cache-Control", "no-cache, no-store, must-revalidate"/);
  assert.match(wp, /WATCHPLAY_UNAVAILABLE", reason: "stream_error"/);
  // Sondagem paralela de prefixos e timeouts. O timeout fixo de 15s por
  // chamada foi substituído (item 4 WatchPlay) por deadline TOTAL de 6s:
  // cada fetch usa o orçamento restante, nunca 15s soltos somando ~27s.
  assert.match(wp, /Promise\.any\(alternateVariants\.map\(probeVariant\)\)/);
  assert.match(wp, /WATCH_PLAYER_DEADLINE_MS = 6000/);
  assert.match(wp, /AbortSignal\.timeout\(Math\.max\(300, pageDeadlineAt - Date\.now\(\)\)\)/);
  assert.doesNotMatch(wp, /AbortSignal\.timeout\(15000\)/);
});

test('watchPlayerWorkingPrefixCache continua singleton importado de caches.ts', () => {
  const wp = read('server/routes/watchplayerRoutes.ts');
  const check = read('server/routes/checkSeasonRoutes.ts');
  for (const src of [wp, check]) {
    assert.match(src, /watchPlayerWorkingPrefixCache[^;]*from "\.\.\/utils\/caches"/s);
    assert.ok(!src.includes('new Map<string, { prefix: string; timestamp: number }>'),
      'nenhuma cópia local do Map');
  }
  // Watchplayer escreve o prefixo aprendido (bounded, mesmo singleton);
  // check-season lê
  assert.match(wp, /setBoundedMapEntry\(watchPlayerWorkingPrefixCache, seriesId, \{ prefix: matchedWinner\[1\], timestamp: Date\.now\(\) \}, 1000\)/);
  assert.match(check, /watchPlayerWorkingPrefixCache\.get\(tmdbId\)/);
});

test('server.ts monta watchplayerRouter na mesma posição relativa', () => {
  const server = read('server.ts');
  const idx = (s) => {
    const i = server.indexOf(s);
    assert.ok(i >= 0, `esperado encontrar ${s} em server.ts`);
    return i;
  };
  assert.match(server, /import watchplayerRouter from "\.\/server\/routes\/watchplayerRoutes";/);
  assert.ok(!server.includes('videoScrapers'));
  // Ordem interna original: anime → watchplayer → check-season → myembed →
  // live-stream-proxy → redirects → catalog
  assert.ok(idx('app.use(animeStreamRouter);') < idx('app.use(watchplayerRouter);'));
  assert.ok(idx('app.use(watchplayerRouter);') < idx('app.use(checkSeasonRouter);'));
  assert.ok(idx('app.use(checkSeasonRouter);') < idx('app.use(myembedRouter);'));
  assert.ok(idx('app.use(myembedRouter);') < idx('app.use(liveStreamProxyRouter);'));
  assert.ok(idx('app.use(liveStreamProxyRouter);') < idx('app.use(playerRedirectsRouter);'));
  assert.ok(idx('app.use(playerRedirectsRouter);') < idx('app.use(catalogRouter);'));
});
