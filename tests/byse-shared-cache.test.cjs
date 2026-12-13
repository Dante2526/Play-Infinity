const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

test('BYSE shared cache syncs resolved streams between simulated cluster workers', async () => {
  process.env.TEST_SHARED_CACHE = '1';
  const root = path.resolve(__dirname, '..');
  // Isolamento: o core resolve o cache compartilhado a partir de
  // process.cwd() na carga do módulo. Rodar com cwd num tmp exclusivo
  // (antes do _compile) isola este arquivo do data/byse-resolve-cache.json
  // real e do outro teste que usa o mesmo cache em paralelo — sem tocar
  // no produto nem apagar/restaurar arquivo real.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'byse-shared-cache-'));
  const cacheFile = path.join(tmpDir, 'data', 'byse-resolve-cache.json');
  assert.ok(!cacheFile.startsWith(root), 'cache de teste fora do repo');

  const out = await esbuild.build({
    stdin: {
      contents: "export * from './server/services/byse/core';",
      resolveDir: root,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false
  });

  const prevCwd = process.cwd();
  process.chdir(tmpDir);
  const worker1File = path.join(root, 'tests/worker1.cjs');
  const worker1 = new Module(worker1File, module);
  worker1.filename = worker1File;
  worker1.paths = module.paths;
  worker1._compile(out.outputFiles[0].text, worker1File);

  const worker2File = path.join(root, 'tests/worker2.cjs');
  const worker2 = new Module(worker2File, module);
  worker2.filename = worker2File;
  worker2.paths = module.paths;
  worker2._compile(out.outputFiles[0].text, worker2File);
  process.chdir(prevCwd);

  // Directly seed an entry into cache file to simulate worker 1 writing it
  const dummyResolved = {
    fileId: 'cluster_test_file_123',
    m3u8: 'https://r66nv9ed.com/test.m3u8',
    resolvedAt: Date.now(),
    expiresAt: Date.now() + 600000
  };
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify({ [dummyResolved.fileId]: dummyResolved }));

  // Worker 2 should be able to see it via getWarmByseStream
  const warm = worker2.exports.getWarmByseStream(dummyResolved.fileId);
  assert.ok(warm, 'Worker 2 should find warm stream in shared cache');
  assert.equal(warm.fileId, dummyResolved.fileId);
  assert.equal(warm.m3u8, dummyResolved.m3u8);

  // Clean up: só o tmp deste teste (nunca o cache real do repo).
  delete process.env.TEST_SHARED_CACHE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
