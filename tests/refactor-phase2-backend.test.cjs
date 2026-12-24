/**
 * Refatoração Fase 2 (backend): live-stream-proxy, rotas anime e checks
 * VIP/WatchPlayer extraídos sem mudança de comportamento.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('rotas anime vivem em animeStreamRoutes.ts e saíram do videoScrapers', () => {
  const anime = read('server/routes/animeStreamRoutes.ts');
  const scrapers = read('server/routes/watchplayerRoutes.ts');
  for (const route of ['/api/anime/hls-proxy', '/api/vixsrc-stream', '/api/anime-stream']) {
    assert.ok(anime.includes(`router.get("${route}"`), `${route} deve estar em animeStreamRoutes`);
    assert.ok(!scrapers.includes(`router.get("${route}"`), `${route} não deve restar em videoScrapers`);
  }
  // Contrato HTTP preservado: erro do anime-stream redireciona pro watchplayer
  assert.match(anime, /res\.redirect\(`\/api\/watchplayer-stream\?url=\$\{encodeURIComponent\(wpTarget\)\}/); // + ?t= preservado (item10)
  assert.match(anime, /export default router;/);
});

test('live-stream-proxy vive em liveStreamProxy.ts e saiu do videoScrapers', () => {
  const live = read('server/routes/liveStreamProxy.ts');
  const scrapers = read('server/routes/watchplayerRoutes.ts');
  assert.ok(live.includes('router.get("/api/live-stream-proxy"'));
  assert.ok(!scrapers.includes('router.get("/api/live-stream-proxy"'));
  // Estado só via caches importados (singletons), sem Map local novo
  assert.match(live, /from "\.\.\/utils\/caches"/);
  assert.match(live, /export default router;/);
  // Fase 4: watchplayer saiu do videoScrapers (removido) pra watchplayerRoutes
  for (const route of ['/api/watchplayer-stream']) {
    assert.ok(scrapers.includes(`router.get("${route}"`), `${route} deve estar em watchplayerRoutes`);
  }
  assert.ok(!fs.existsSync(path.join(ROOT, 'server/routes/videoScrapers.ts')));
});

test('server.ts monta os routers novos na mesma posição relativa', () => {
  const server = read('server.ts');
  const idx = (s) => {
    const i = server.indexOf(s);
    assert.ok(i >= 0, `esperado encontrar ${s} em server.ts`);
    return i;
  };
  assert.ok(idx('app.use(paymentsRouter);') < idx('app.use(animeStreamRouter);'));
  assert.ok(idx('app.use(animeStreamRouter);') < idx('app.use(watchplayerRouter);'));
  assert.ok(idx('app.use(watchplayerRouter);') < idx('app.use(liveStreamProxyRouter);'));
  assert.ok(idx('app.use(liveStreamProxyRouter);') < idx('app.use(playerRedirectsRouter);'));
  assert.ok(idx('app.use(playerRedirectsRouter);') < idx('app.use(catalogRouter);'));
});

test('checks VIP/WatchPlayer vivem em playbackChecks.ts com re-export do encontreiLookup', () => {
  const checks = read('server/services/playbackChecks.ts');
  const enc = read('server/routes/encontreiLookup.ts');
  for (const fn of ['checkVipSeason', 'checkVipMovie', 'verifyWatchPlayerHtmlHasLiveStream', 'checkWatchPlayerMovie']) {
    assert.match(checks, new RegExp(`export async function ${fn}\\(`), `${fn} deve estar em playbackChecks`);
    assert.ok(!new RegExp(`export async function ${fn}\\(`).test(enc), `${fn} não deve ser definido no encontreiLookup`);
  }
  assert.match(enc, /export \{ checkVipSeason, checkVipMovie, verifyWatchPlayerHtmlHasLiveStream, checkWatchPlayerMovie \} from "\.\.\/services\/playbackChecks";/);
  // Item 2: check assentado vive num único cache compartilhado entre
  // workers (só o booleano, chave namespaced por tipo); in-flight segue
  // local (Promise não se compartilha). Os Maps locais por check não
  // podem voltar — worker divergiria do outro.
  assert.ok(checks.includes('const checkShared = createSharedFileCache<boolean>('),
    'checkShared deve viver em playbackChecks');
  for (const name of ['vipSeasonInFlight', 'vipMovieInFlight', 'watchPlayerMovieInFlight',
                      'vipSeasonKey', 'vipMovieKey', 'watchMovieKey']) {
    assert.ok(checks.includes(`const ${name} =`), `${name} deve viver em playbackChecks`);
    assert.ok(!enc.includes(`const ${name} =`), `${name} não deve restar no encontreiLookup`);
  }
  for (const name of ['vipSeasonCache', 'vipMovieCache', 'watchPlayerMovieCache']) {
    assert.ok(!checks.includes(`const ${name}`), `${name} local não deve voltar ao playbackChecks`);
    assert.ok(!enc.includes(`const ${name}`), `${name} não deve restar no encontreiLookup`);
  }
});

test('verifyWatchPlayerHtmlHasLiveStream preserva o comportamento', async () => {
  // playbackChecks importa sharedFileCache/httpSecurity (check assentado
  // compartilhado + leitura com teto): avalia as dependências reais
  // junto, sem os import/export, em vez de stubar o comportamento novo.
  // O const checkShared roda na avaliação do módulo, então
  // createSharedFileCache precisa estar no escopo (em teste o arquivo
  // fica desligado e vira Map em memória); fs/path são os imports que o
  // sharedFileCache perdeu no strip.
  const stripModule = (rel) => stripTypeScriptTypes(read(rel))
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '');
  const src = [
    stripModule('server/services/sharedFileCache.ts'),
    stripModule('server/utils/httpSecurity.ts'),
    stripModule('server/services/playbackChecks.ts'),
  ].join('\n');
  const fn = new Function('fs', 'path', `${src}; return verifyWatchPlayerHtmlHasLiveStream;`)(fs, path);
  assert.equal(await fn('<html>sem stream</html>', 1000), false);
  const html = `<html><body>${' '.repeat(300)}<script>createMyPlayer({url:"https://cdn.exemplo/playlist.m3u8"});</script></body></html>`;
  const origFetch = global.fetch;
  global.fetch = async () => ({ status: 200, headers: new Headers(), text: async () => '#EXTM3U\n' });
  try {
    assert.equal(await fn(html, 1000), true);
    // Corpo da playlist acima do teto de leitura não prova stream vivo.
    global.fetch = async () => ({ status: 200, headers: new Headers(), text: async () => '#EXTM3U\n' + 'x'.repeat(600 * 1024) });
    assert.equal(await fn(html, 1000), false);
  } finally {
    global.fetch = origFetch;
  }
});
