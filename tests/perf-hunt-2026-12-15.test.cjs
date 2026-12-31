const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const Module = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

async function loadBundledTs(relPath) {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, relPath)],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    write: false,
  });
  const virtualName = path.join(ROOT, 'tests', `virtual-perf-${path.basename(relPath, '.ts')}.cjs`);
  const m = new Module(virtualName, module);
  m.filename = virtualName;
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, virtualName);
  return m.exports;
}

test('firebase/storage morto não volta pro bundle inicial', () => {
  assert.equal(/from ["']firebase\/storage["']/.test(read('src/services/firebase.ts')), false);
  assert.equal(/from ["']firebase\/storage["']/.test(read('src/components/ReportBugModal.tsx')), false);
});

test('manualChunks mantém react-dom/scheduler no vendor estável e storage/messaging fora do preload', () => {
  const vite = read('vite.config.ts');
  assert.match(vite, /manualChunks\(id: string\)/);
  assert.match(vite, /react\|react-dom\|scheduler/);
  assert.equal(vite.includes('firestore|storage'), false);
  assert.equal(vite.includes('messaging'), true); // comentário explica a exclusão
  assert.equal(vite.includes('@firebase\\/(app|auth|firestore|util|component|logger|webchannel-wrapper)'), true);
});

test('componentes de fundo são lazy silenciosos; perfil só monta aberto', () => {
  const app = read('src/App.tsx');
  for (const name of ['VirtualRemote', 'BugFeedbackListener', 'NotificationPermissionGate', 'FloatingDownloadWidget', 'TravelExpiryBanner']) {
    assert.match(app, new RegExp(`const ${name} = lazyWithRetry\\([\\s\\S]*?silent: true`));
    assert.equal(app.includes(`import { ${name} }`), false, name);
  }
  assert.match(app, /\{profileSwitcherOpen && \(/);
  assert.match(read('src/components/LoadingStates.tsx'), /if\(this\.props\.silent\)return null;/);
});

test('heartbeat: uma escrita só, pausa oculta sem vídeo e retoma ao voltar', () => {
  const app = read('src/App.tsx');
  const start = app.indexOf('const updatePresence');
  const block = app.slice(start, app.indexOf('// Carrega e atualiza a contagem', start));
  assert.match(block, /buildDeviceSessionPayload\(\)/);
  assert.match(block, /\[`devices\.\$\{device\.id\}`\]: device/);
  assert.equal(block.includes('registerDeviceSession(currentUser.uid)'), false);
  assert.match(block, /document\.hidden/);
  assert.match(block, /visibilitychange/);
  // Login continua registrando o aparelho na hora.
  assert.match(app, /registerDeviceSession\(user\.uid\)/);
});

test('resizeTmdbImageUrl só rebaixa TMDB e preserva o resto', async () => {
  const { resizeTmdbImageUrl } = await loadBundledTs('src/utils/tmdbImage.ts');
  assert.equal(
    resizeTmdbImageUrl('https://image.tmdb.org/t/p/original/abc.jpg', 'w780'),
    'https://image.tmdb.org/t/p/w780/abc.jpg',
  );
  assert.equal(
    resizeTmdbImageUrl('https://image.tmdb.org/t/p/w1280/abc.jpg', 'w500'),
    'https://image.tmdb.org/t/p/w500/abc.jpg',
  );
  // Nunca amplia.
  assert.equal(
    resizeTmdbImageUrl('https://image.tmdb.org/t/p/w342/abc.jpg', 'w780'),
    'https://image.tmdb.org/t/p/w342/abc.jpg',
  );
  // Fora do TMDB / inválido: intacto.
  assert.equal(resizeTmdbImageUrl('https://example.com/t/p/original/x.jpg', 'w500'),
    'https://example.com/t/p/original/x.jpg');
  assert.equal(resizeTmdbImageUrl('', 'w500'), '');
  assert.equal(resizeTmdbImageUrl(undefined, 'w500'), '');
});

test('cards e backdrops não pedem original', () => {
  // TV pede w500 (decode metade); fora da TV segue w780 — nunca original.
  assert.match(read('src/components/ContentRow.tsx'), /resizeTmdbImageUrl\(item\.backdropUrl \|\| item\.imageUrl, cardImageSize\("w780", "w500"\)\)/);
  assert.match(read('src/components/ContinueWatchingRow.tsx'), /resizeTmdbImageUrl\(item\.imageUrl, cardImageSize\("w780", "w500"\)\)/);
  assert.equal(read('src/components/SagasPage.tsx').includes('t/p/original'), false);
  assert.equal(read('src/hooks/useNextMovieInfo.ts').includes('t/p/original'), false);
  assert.equal(read('src/services/favorites.ts').includes('t/p/original'), false);
});

test('gzip: só textual >=1kB, sem range/stream/no-transform', async () => {
  const { shouldCompress, acceptsGzip } = await loadBundledTs('server/utils/compression.ts');
  const base = {
    method: 'GET', acceptEncoding: 'gzip, deflate', contentType: 'application/json; charset=utf-8',
    hasRange: false, statusCode: 200, byteLength: 5000,
  };
  assert.equal(shouldCompress(base), true);
  assert.equal(shouldCompress({ ...base, contentType: 'video/mp4' }), false);
  assert.equal(shouldCompress({ ...base, contentType: 'application/vnd.apple.mpegurl' }), false);
  assert.equal(shouldCompress({ ...base, hasRange: true }), false);
  assert.equal(shouldCompress({ ...base, byteLength: 500 }), false);
  assert.equal(shouldCompress({ ...base, contentEncoding: 'br' }), false);
  assert.equal(shouldCompress({ ...base, cacheControl: 'no-store, no-transform' }), false);
  assert.equal(shouldCompress({ ...base, statusCode: 206 }), false);
  assert.equal(acceptsGzip('gzip;q=0'), false);
  assert.equal(acceptsGzip('deflate'), false);
  assert.equal(acceptsGzip(undefined), false);
});

test('gzip middleware comprime asset, cacheia e não toca binário', async () => {
  const { compressionMiddleware, gzipAssetCacheStats } = await loadBundledTs('server/utils/compression.ts');
  const payload = 'x'.repeat(5000);
  const server = http.createServer((req, res) => {
    compressionMiddleware(req, res, () => {
      if (req.url.startsWith('/assets/')) {
        res.setHeader('Content-Type', 'application/javascript');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.end(payload);
      } else if (req.url === '/api/video') {
        res.setHeader('Content-Type', 'video/mp4');
        res.end(Buffer.alloc(5000, 1));
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ payload }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const get = (urlPath, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ res, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  try {
    const first = await get('/assets/index-abc.js', { 'Accept-Encoding': 'gzip' });
    assert.equal(first.res.headers['content-encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(first.body).toString(), payload);
    assert.ok(first.body.length < payload.length / 5);
    const statsAfterFirst = gzipAssetCacheStats();
    assert.equal(statsAfterFirst.entries, 1);
    assert.ok(statsAfterFirst.bytes <= 12 * 1024 * 1024);

    const second = await get('/assets/index-abc.js', { 'Accept-Encoding': 'gzip' });
    assert.equal(second.res.headers['content-encoding'], 'gzip');
    assert.deepEqual(second.body, first.body);

    const plain = await get('/assets/index-abc.js');
    assert.equal(plain.res.headers['content-encoding'], undefined);
    assert.equal(plain.body.toString(), payload);

    const video = await get('/api/video', { 'Accept-Encoding': 'gzip' });
    assert.equal(video.res.headers['content-encoding'], undefined);
    assert.equal(video.body.length, 5000);

    const json = await get('/api/most-watched', { 'Accept-Encoding': 'gzip' });
    assert.equal(json.res.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(zlib.gunzipSync(json.body).toString()).payload, payload);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('PM2 sobe com o teto de heap que o código pressupõe', () => {
  assert.match(read('ecosystem.config.cjs'), /node_args: "--max-old-space-size=384"/);
  assert.match(read('server.ts'), /app\.use\(compressionMiddleware\);/);
});
