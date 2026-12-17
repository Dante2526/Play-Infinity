// Auditoria 10 (servidor): itens 1, 8, 9 e 10-redirect.
// 1: proxy HLS abortava no req 'close' (GET sem body emite close ao ler
//    o pedido no Node 16+) — abort só no res 'close' sem writableEnded.
// 8: piOwnApiUrl igualdade exata perdia sub-rota sob a base (<base>).
// 9: live proxy sem cancelar upstream ao trocar canal; cache de
//    manifesto sem .m3u8 gravado e nunca lido.
// 10: redirect Xtream absoluto https quebrava cliente interno HTTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('item 1: nenhum proxy aborta em req close/aborted; res close com guarda', () => {
  const serverFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts')) serverFiles.push(p);
    }
  };
  walk(path.join(ROOT, 'server'));
  for (const f of serverFiles) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /req\.(once|on)\(['"](close|aborted)['"]/,
      `${path.relative(ROOT, f)} ainda liga abort em req`);
  }
  const watch = read('server/routes/watchplayerRoutes.ts');
  assert.match(watch, /res\.once\("close", \(\) => \{ if \(!res\.writableEnded\) controller\.abort\(\); \}\)/);
  const diag = read('server/routes/diagnostics.ts');
  assert.match(diag, /res\.once\("close", \(\) => \{\s*if \(!res\.writableEnded\) bytesSent = bytesToDownload;/);
  const byse = read('server/routes/byseRoutes.ts');
  assert.match(byse, /const onResClose = \(\) => \{ if \(!res\.writableEnded\) stop\(\); \};/);
  assert.match(read('server/services/mixdropProxy.ts'), /if \(res\.writableEnded\) return;\s*client\.abort\(\);/);
  assert.match(read('server/services/streamtapeMediaProxy.ts'), /if \(res\.writableEnded\) return;[^\n]*\n\s*disconnected = true;/);
  // Irmãos que já estavam certos seguem com o mesmo contrato.
  for (const rel of ['server/routes/streamberryRoutes.ts', 'server/routes/anidigitalRoutes.ts',
    'server/routes/animeStreamRoutes.ts', 'server/routes/saimoRoutes.ts']) {
    assert.match(read(rel), /res\.once(?:\?\.)?\("close", \(\) => \{\s*if \(!res\.writableEnded\)/, rel);
  }
});

test('item 8: piOwnApiUrl casa sub-rota com fronteira /, não irmã parecida', () => {
  const watch = read('server/routes/watchplayerRoutes.ts');
  const m = watch.match(/function piOwnApiUrl\(url\) \{[\s\S]*?\n            \}/);
  assert.ok(m, 'piOwnApiUrl não encontrada');
  const window = { location: { href: 'https://origem.exemplo/api/watchplayer-stream?url=x', origin: 'https://origem.exemplo' } };
  const piOwnApiUrl = new Function('window', `${m[0]}; return piOwnApiUrl;`)(window);
  // Sub-rota sob a base: antes igualdade exata devolvia intacta (ia pro <base>).
  assert.equal(piOwnApiUrl('/api/watchplay-proxy-api/api'),
    'https://origem.exemplo/api/watchplay-proxy-api/api');
  assert.equal(piOwnApiUrl('/api/watch-hls?tok=1'), 'https://origem.exemplo/api/watch-hls?tok=1');
  assert.equal(piOwnApiUrl('/api/watchplay-proxy/api?a=1'),
    'https://origem.exemplo/api/watchplay-proxy/api?a=1');
  // Fronteira: irmã só parecida e path alheio passam intactos.
  assert.equal(piOwnApiUrl('/api/watchplay-proxy-iframe'), '/api/watchplay-proxy-iframe');
  assert.equal(piOwnApiUrl('/api/watch-hlsx'), '/api/watch-hlsx');
  assert.equal(piOwnApiUrl('https://outro.exemplo/api/watch-hls'), 'https://outro.exemplo/api/watch-hls');
});

test('item 9: live proxy aborta upstream no res close e lê o cache que grava', () => {
  const live = read('server/routes/liveStreamProxy.ts');
  // Leitura coerente com a escrita (manifesto provado, com ou sem .m3u8);
  // segmento explícito nunca lê.
  assert.match(live, /const cached = !isExplicitSegment \? liveChunkCache\.get\(cacheKey\) : null;/);
  assert.match(live, /liveChunkCache\.set\(cacheKey, \{/);
  // Abort do cliente combinado com timeout de 12s por hop (redirects ok).
  assert.match(live, /const clientController = new AbortController\(\);\s*res\.once\("close", \(\) => \{\s*if \(!res\.writableEnded\) clientController\.abort\(\);\s*\}\);/);
  assert.match(live, /clientController\.signal\.addEventListener\("abort", \(\) => fetchController\.abort\(\), \{ once: true \}\)/);
  assert.match(live, /const fetchTimeout = setTimeout\(\(\) => fetchController\.abort\(\), 12000\);/);
  assert.match(live, /AbortSignal\.any\(\[clientController\.signal, AbortSignal\.timeout\(8000\)\]\)/);
  // Troca de canal não vira 502 nem warning.
  assert.match(live, /if \(res\.writableEnded \|\| res\.destroyed\) return;/);
});

test('item 10: redirect Xtream relativo, como externalRoutes/saimoLive', () => {
  const iptv = read('server/routes/iptv.ts');
  assert.match(iptv, /res\.redirect\(302, `\/api\/live-stream-proxy\?\$\{params\.toString\(\)\}`\);/);
  assert.doesNotMatch(iptv, /res\.redirect\(`\$\{protocol\}:\/\//);
  assert.match(read('server/routes/externalRoutes.ts'), /target = `\/api\/live-stream-proxy\?/);
  assert.match(read('server/routes/saimoLiveRoutes.ts'), /const targetProxyUrl = `\/api\/live-stream-proxy\?/);
});
