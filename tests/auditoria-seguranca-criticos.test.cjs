/**
 * Guarda dos críticos 1–3 da auditoria de segurança (2026-12-17):
 *  1. XSS refletido via ?audio= no wrapper Saimo (+ irmão embedPlayerProxy).
 *  2. remote-proxy.mjs: RCE (new Function), SSRF em redirect, caches sem
 *     teto e streaming sem backpressure.
 *  3. GET /api/server-blocks: listagem completa aceitava UID cru de admin
 *     sem JWT/e-mail verificado.
 * Leitura estática + comportamento das funções puras extraídas (vm).
 * Sem rede, sem segredo, sem bun.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const net = require('node:net');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** Extrai `function nome(...) {...}` balanceando chaves e avalia no vm. */
function extractFn(src, name, sandbox = {}) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `função ${name} deve existir`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) {
      const code = src.slice(start, i + 1);
      return vm.runInNewContext(`${code}; ${name}`, sandbox);
    }
  }
  throw new Error(`chaves desbalanceadas em ${name}`);
}

// ── 1. XSS refletido Saimo ──────────────────────────────────────────────
test('saimo: ?audio passa por whitelist dub/leg nos dois handlers', () => {
  const src = read('server/routes/saimoRoutes.ts');
  assert.match(src, /export function normalizeSaimoAudio\(raw: unknown\): "dub" \| "leg"/);
  assert.equal((src.match(/normalizeSaimoAudio\(req\.query\.audio\)/g) || []).length, 2,
    'iframe e stream devem normalizar');
  assert.doesNotMatch(src, /String\(req\.query\.audio/);
});

test('saimo: wrapper serializa streamUrl/audioParam com JSON + escape de <', () => {
  const src = read('server/routes/saimoRoutes.ts');
  assert.match(src, /var streamUrl = \$\{scriptJson\(streamUrl\)\};/);
  assert.match(src, /var audioParam = \$\{scriptJson\(audio\)\};/);
  assert.doesNotMatch(src, /var (streamUrl|audioParam) = "\$\{/);
  assert.match(src, /JSON\.stringify\(value\)\.replace\(\/<\/g, "\\\\u003c"\)/);
});

test('embedPlayerProxy: search/href/fallback escapam </script>', () => {
  const src = read('server/services/embedPlayerProxy.ts');
  assert.match(src, /window\.__EMBED_SEARCH__ = \$\{scriptJson\(origSearch\)\}/);
  assert.match(src, /window\.__EMBED_HREF__ = \$\{scriptJson\(origHref\)\}/);
  assert.match(src, /const safe = JSON\.stringify\(url\)\.replace\(\/<\/g/);
  assert.doesNotMatch(src, /__EMBED_SEARCH__ = \$\{JSON\.stringify/);
});

// ── 2. remote-proxy.mjs ─────────────────────────────────────────────────
const remote = read('remote-proxy.mjs');

test('remote-proxy: nenhum new Function/eval sobre HTML do upstream', () => {
  const codeOnly = remote.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(codeOnly, /new Function/);
  assert.doesNotMatch(codeOnly, /(?<![\w.])eval\s*\(/);
  assert.match(remote, /const unpacked = unpackDeanEdwards\(html\);/);
});

test('remote-proxy: unpacker puro desembala sem executar', () => {
  const unpack = extractFn(remote, 'unpackDeanEdwards');
  const payload = "eval(function(p,a,c,k,e,d){}('0 1',2,2,'MDCore.wurl|https://cdn.example/v.mp4'.split('|')))";
  assert.equal(unpack(payload), 'MDCore.wurl https://cdn.example/v.mp4');
  assert.equal(unpack('<html>sem packer</html>'), '');
  assert.equal(unpack(''), '');
});

test('remote-proxy: host MixDrop é rótulo exato, não substring', () => {
  const isMixdropHost = extractFn(remote, 'isMixdropHost');
  assert.equal(isMixdropHost('mixdrop.co'), true);
  assert.equal(isMixdropHost('www.mxdrop.to'), true);
  assert.equal(isMixdropHost('mixdrop.evil.example'), false);
  assert.equal(isMixdropHost('notmixdrop.example'), false);
  assert.equal(isMixdropHost('evil-mixdrop.example'), false);
  assert.doesNotMatch(remote, /host\.includes\("mixdrop\."\)/);
});

test('remote-proxy: IP privado cobre loopback/metadata/CGNAT/ULA', () => {
  const isPrivate = extractFn(remote, 'isPrivateIpAddress', { net });
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1',
    '::ffff:127.0.0.1']) {
    assert.equal(isPrivate(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivate(ip), false, ip);
  }
});

test('remote-proxy: todo fetch passa por redirect validado hop a hop', () => {
  assert.match(remote, /async function fetchWithValidatedRedirects/);
  assert.match(remote, /assertPublicHttpUrl\(current\)/);
  assert.match(remote, /dns\.promises\.lookup\(host, \{ all: true/);
  const codeOnly = remote.replace(/\/\*[\s\S]*?\*\//g, '');
  const bareFetches = codeOnly.match(/(?<![\w.])fetch\(/g) || [];
  assert.equal(bareFetches.length, 1, 'só o fetch interno do helper validado');
  assert.match(remote, /fetchWithValidatedRedirects\(rawUrl/);
  assert.match(remote, /fetchWithValidatedRedirects\(embedUrl/);
  assert.match(remote, /fetchWithValidatedRedirects\(videoDirectUrl/);
});

test('remote-proxy: caches com teto e streaming com backpressure (pipe)', () => {
  assert.match(remote, /LIVE_CACHE_MAX = 500/);
  assert.match(remote, /MIXDROP_CACHE_MAX = 500/);
  assert.match(remote, /setBoundedCache\(liveChunkCache/);
  assert.match(remote, /setBoundedCache\(mixdropDownloadCache/);
  assert.doesNotMatch(remote, /(liveChunkCache|mixdropDownloadCache)\.set\(/);
  assert.match(remote, /stream\.pipe\(res\);/);
  assert.doesNotMatch(remote, /stream\.on\("data"/);
  const setBounded = extractFn(remote, 'setBoundedCache');
  const cache = new Map();
  for (let i = 0; i < 10; i++) {
    setBounded(cache, `k${i}`, { expires: Date.now() + 60000 }, 3, (v) => v.expires);
  }
  assert.equal(cache.size, 3);
  assert.deepEqual([...cache.keys()], ['k7', 'k8', 'k9']);
});

test('remote-proxy: HMAC opcional via REMOTE_PROXY_SECRET assina rewrites', () => {
  assert.match(remote, /REMOTE_PROXY_SECRET/);
  assert.match(remote, /hasValidProxySignature\(req, rawUrl\.trim\(\)\)/);
  assert.match(remote, /hasValidProxySignature\(req, rawUrl\)/);
  assert.ok((remote.match(/signedProxyParams\(/g) || []).length >= 3);
});

test('remote-proxy: fora do deploy/PM2 (decisão de remoção é do dono)', () => {
  const workflow = read('.github/workflows/main.yml');
  const tarLine = workflow.split('\n').find((l) => l.includes('tar -czf')) || '';
  assert.ok(tarLine, 'linha do payload de deploy');
  assert.doesNotMatch(tarLine, /remote-proxy/);
  assert.doesNotMatch(read('ecosystem.config.cjs'), /remote-proxy/);
});

// ── 3. server-blocks ────────────────────────────────────────────────────
test('server-blocks: UID cru nunca vira consulta de administradores', () => {
  const src = read('server/routes/serverBlocks.ts');
  assert.doesNotMatch(src, /doc\(token\)/);
  assert.match(src, /doc\(verifiedUser\.uid\)/);
  assert.match(src, /if \(token\.split\("\."\)\.length !== 3\) return false;/);
  assert.match(src, /!verifiedUser\?\.uid \|\| !verifiedUser\.emailVerified/);
});

test('server-blocks: listagem completa exige admin; ?tmdb_id= segue pública', () => {
  const src = read('server/routes/serverBlocks.ts');
  const getIdx = src.indexOf('router.get("/api/server-blocks"');
  const body = src.slice(getIdx, src.indexOf('router.post', getIdx));
  const tmdbIdx = body.indexOf('blockedServerKeys');
  const authIdx = body.indexOf('isAdminToken(req)');
  assert.ok(tmdbIdx !== -1 && authIdx !== -1 && tmdbIdx < authIdx,
    'leitura pública por título antes da barreira da listagem');
  assert.match(body, /status\(401\)/);
  // Cliente legítimo: painel usa adminFetch (JWT), player usa ?tmdb_id= puro.
  assert.match(read('src/components/ServerBlocksAdmin.tsx'),
    /adminFetch\("\/api\/server-blocks"/);
  assert.match(read('src/services/serverBlocksClient.ts'),
    /\/api\/server-blocks\?tmdb_id=/);
});
