/**
 * Refatoração Fase 1 (backend, itens 9–10): helpers puros live e de parsing
 * Encontrei/Vizer extraídos para server/utils/* e redirects para
 * server/routes/playerRedirects.ts — sem mudança de comportamento.
 * Funções puras extraídas do fonte real e executadas (sem node_modules).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');

function loadPureFunctions(relPath, names) {
  const src = stripTypeScriptTypes(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
  const chunks = names.map((name) => {
    const decl = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`).exec(src);
    assert.ok(decl, `${name} não encontrada em ${relPath}`);
    let i = decl.index + decl[0].length - 1;
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')' && --depth === 0) { i++; break; }
    }
    const bodyStart = src.indexOf('{', i);
    depth = 0;
    let prev = '';
    for (i = bodyStart; i < src.length; i++) {
      const c = src[i];
      const next = src[i + 1] || '';
      if (c === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '/' && next === '*') { i = src.indexOf('*/', i) + 1; continue; }
      if (c === '"' || c === "'" || c === '`') {
        i++;
        while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; i++; }
        prev = c;
        continue;
      }
      if (c === '/' && '(,=:[!&|?{};'.includes(prev)) {
        i++;
        let inClass = false;
        while (i < src.length) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          else if (src[i] === '/' && !inClass) break;
          i++;
        }
        prev = '/';
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { i++; break; }
      if (!/\s/.test(c)) prev = c;
    }
    return src.slice(decl.index, i).replace('export function', 'function');
  });
  return new Function(`${chunks.join('\n')}\nreturn { ${names.join(', ')} };`)();
}

const live = loadPureFunctions('server/utils/liveHlsPlaylist.ts', [
  'filterLivePlaylistLines', 'extractLiveMasterVariantUrl',
  'resolveLiveSegmentContentType', 'classifyLiveHlsUriTag',
]);
const parsing = loadPureFunctions('server/utils/encontreiParsing.ts', [
  'parseEpisodesListSeason', 'parseVideoboxSearchLinks', 'cleanCatalogFileId',
  'pickMixdrop', 'encNormTitle', 'encSlugMatchesTitle',
]);
// isEncontreiHtmlChallenge tem regex com aspas que confunde o balanceador
// acima; extrai direto até o fechamento da função.
{
  const src = stripTypeScriptTypes(fs.readFileSync(path.join(ROOT, 'server/utils/encontreiParsing.ts'), 'utf8'));
  const start = src.indexOf('function isEncontreiHtmlChallenge');
  const end = src.indexOf('\n}', start) + 2;
  parsing.isEncontreiHtmlChallenge = new Function(
    `${src.slice(start, end)}\nreturn isEncontreiHtmlChallenge;`)();
}

test('liveHlsPlaylist: filtro mantém >=480p e menor variante em canal só SD', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360', 'low.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720', 'hd.m3u8',
    '<html>lixo</html>',
  ];
  assert.deepEqual(live.filterLivePlaylistLines(master), [
    '#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720', 'hd.m3u8',
  ]);
  const sdOnly = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:RESOLUTION=320x240', 'a.m3u8',
    '#EXT-X-STREAM-INF:RESOLUTION=640x360', 'b.m3u8',
  ];
  assert.deepEqual(live.filterLivePlaylistLines(sdOnly), [
    '#EXTM3U', '#EXT-X-STREAM-INF:RESOLUTION=320x240', 'a.m3u8',
  ]);
});

test('liveHlsPlaylist: variante por vidx na ordem filtrada e content-type por extensão', () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nhd.m3u8\n';
  assert.equal(
    live.extractLiveMasterVariantUrl(master, '0', 'https://cdn.example/live/master.m3u8'),
    'https://cdn.example/live/hd.m3u8');
  assert.equal(live.extractLiveMasterVariantUrl(master, '9', 'https://cdn.example/'), '');
  assert.equal(live.resolveLiveSegmentContentType('https://x/init.m4s', 'text/css'), 'video/mp4');
  assert.equal(live.resolveLiveSegmentContentType('https://x/seg.ts', 'text/css'), 'video/MP2T');
  assert.equal(live.resolveLiveSegmentContentType('https://x/seg', 'video/mp4'), 'video/mp4');
});

test('liveHlsPlaylist: classifyLiveHlsUriTag separa manifesto de binário', () => {
  assert.equal(live.classifyLiveHlsUriTag('#EXT-X-MEDIA:TYPE=AUDIO,URI="a.m3u8"', 'a.m3u8'), 'manifest');
  assert.equal(live.classifyLiveHlsUriTag('#EXT-X-KEY:METHOD=AES-128,URI="k"', 'k'), 'segment');
  assert.equal(live.classifyLiveHlsUriTag('#EXT-X-MAP:URI="init.mp4"', 'init.mp4'), 'segment');
  assert.equal(live.classifyLiveHlsUriTag('#EXT-X-CUSTOM:URI="a.m3u8"', 'a.m3u8'), 'manifest');
});

test('encontreiParsing: temporada, links, fileId, pickMixdrop PT-BR e challenge', () => {
  assert.equal(parsing.parseEpisodesListSeason({ url: 'https://x/serie-2x1-dublado-1/' }), 2);
  assert.equal(parsing.parseEpisodesListSeason({ season: '3' }), 3);
  assert.equal(parsing.parseEpisodesListSeason({}), null);
  assert.deepEqual(
    parsing.parseVideoboxSearchLinks(
      '<a href="/series/online/visao-quest-123/">a</a><a href="/series/online/visao-quest-123/">b</a>',
      'series'),
    [{ slug: 'visao-quest', id: 123 }]);
  assert.equal(parsing.cleanCatalogFileId('hide'), null);
  assert.equal(parsing.cleanCatalogFileId(' abc123 '), 'abc123');
  const picked = parsing.pickMixdrop({
    servers_leg: 'mixdrop=legfile1',
    servers_dub: 'mixdrop=dubfile1&byse=bysefile1',
  });
  assert.equal(picked.audio, 'Dublado');
  assert.equal(picked.mixdrop, 'dubfile1');
  assert.equal(picked.byse, 'bysefile1');
  assert.equal(parsing.isEncontreiHtmlChallenge('<title>Entre no nosso Discord</title>'), true);
  assert.equal(parsing.isEncontreiHtmlChallenge('<a href="/series/online/x-1/">ok</a>'), false);
  assert.equal(parsing.encNormTitle('Visão Quest!'), 'visao quest');
  assert.equal(parsing.encSlugMatchesTitle('vision-quest-dublado', 'VisionQuest'), true);
  assert.equal(parsing.encSlugMatchesTitle('outra-serie-dublado', 'VisionQuest'), false);
});

test('playerRedirects: rotas preservadas e montagem após watchplayer', () => {
  const redirects = fs.readFileSync(path.join(ROOT, 'server/routes/playerRedirects.ts'), 'utf8');
  assert.match(redirects, /router\.get\("\/api\/embedplay-direct"/);
  assert.match(redirects, /res\.status\(403\)\.json/);
  assert.match(redirects, /router\.get\("\/api\/watchplay-proxy-iframe"/);
  assert.match(redirects, /router\.get\("\/api\/vip-proxy-iframe"/);
  // Episódio absoluto só vira T1 sem temporada >1 pedida (S3E60 é real
  // da T3; forçar T1 tocava conteúdo errado) — nas duas rotas.
  assert.equal((redirects.match(/if \(episode > 50 && season <= 1\)/g) || []).length, 2);
  const server = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8');
  const scrapersAt = server.indexOf('app.use(watchplayerRouter);');
  const redirectsAt = server.indexOf('app.use(playerRedirectsRouter);');
  const catalogAt = server.indexOf('app.use(catalogRouter);');
  assert.ok(scrapersAt >= 0 && redirectsAt > scrapersAt && catalogAt > redirectsAt,
    'playerRedirects montado na mesma posição relativa (após watchplayer, antes de catalog)');
  const scrapers = fs.readFileSync(path.join(ROOT, 'server/routes/watchplayerRoutes.ts'), 'utf8');
  assert.ok(!scrapers.includes('router.get("/api/embedplay-direct"'));
  // Fase 4: videoScrapers.ts foi removido; helpers live moram em liveHlsPlaylist
  assert.ok(!fs.existsSync(path.join(ROOT, 'server/routes/videoScrapers.ts')));
  const encontrei = fs.readFileSync(path.join(ROOT, 'server/routes/encontreiLookup.ts'), 'utf8');
  assert.match(encontrei, /export \{ parseEpisodesListSeason, parseVideoboxSearchLinks, cleanCatalogFileId, pickMixdrop, isEncontreiHtmlChallenge, encNormTitle, encSlugMatchesTitle \} from "\.\.\/utils\/encontreiParsing";/);
});
