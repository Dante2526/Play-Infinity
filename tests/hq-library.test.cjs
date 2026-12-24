/** Biblioteca HQ própria: ingestão CBZ segura + gate/ticket + guia. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'); const fs = require('node:fs'); const os = require('node:os');
const zlib = require('node:zlib');
const Module = require('node:module'); const esbuild = require('esbuild'); const express = require('express');
const root = path.resolve(__dirname, '..'); const nativeFetch = global.fetch;
let api, server, base, rootDir, library;

// JPEG mínimo válido por magic bytes (conteúdo não é decodificado).
const jpeg = (seed) => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, seed), Buffer.from([0xff, 0xd9]),
]);

function crc32(buffer) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c;
    });
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const locals = []; const centrals = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = entry.data;
    const method = entry.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.externalAttrs ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

global.__hqAuthorize = async () => ({
  ok: true, uid: 'plus-user', kind: 'plus', accessUntil: null, activatedNow: false,
});

before(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-library-'));
  const out = await esbuild.build({
    stdin: {
      contents: [
        "export { createHqRouter, createHqLibraryAdminRouter } from './server/routes/hqRoutes';",
        "export { createHqNowService } from './server/services/hqNow';",
        "export { createHqLibraryService } from './server/services/hqLibrary';",
      ].join('\n'),
      resolveDir: root, loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /hqTrial$/ }, (a) => ({ path: a.path, namespace: 's' }));
      b.onLoad({ filter: /.*/, namespace: 's' }, () => ({
        contents: 'export const authorizeHqRead=async(req,opts)=>global.__hqAuthorize(req,opts);',
        loader: 'js',
      }));
    } }],
  });
  const m = new Module(path.join(root, 'tests/virtual-hq-library.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-hq-library.cjs'); m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename); api = m.exports;
  library = api.createHqLibraryService({
    rootDir, unrarBin: null, sevenZipBin: null, pdftoppmBin: null,
  });
  const service = api.createHqNowService({
    fetchFn: async () => { throw new Error('upstream fora (fixture)'); },
    cacheDir: path.join(rootDir, 'cache'),
  });
  const app = express();
  app.use(api.createHqLibraryAdminRouter(library));
  app.use(api.createHqRouter({
    service, library,
    getSettings: async () => ({ enabled: true, trialEnabled: true, jonEnabled: false, mangaEnabled: false }),
  }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(rootDir, { recursive: true, force: true });
});

const getJson = async (p) => {
  const res = await nativeFetch(base + p);
  return { res, body: await res.json() };
};

test('upload CBZ: extrai ordenado, guarda fora do cache e lê via ticket', async () => {
  const cbz = makeZip([
    { name: 'pasta/002.jpg', data: jpeg(2) },
    { name: 'pasta/001.jpg', data: jpeg(1), method: 0 },
    { name: 'ComicInfo.xml', data: Buffer.from('<xml/>') },
    { name: '__MACOSX/._001.jpg', data: jpeg(9) },
  ]);
  const params = new URLSearchParams({
    seriesName: 'The Boys: Dear Becky', kind: 'comics', publisherName: 'Dynamite',
    chapterName: 'Capítulo 1', number: '1', order: '1', collectionKey: 'the-boys-dear-becky',
  });
  const res = await nativeFetch(`${base}/api/admin/hq-library/upload?${params}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent('Dear Becky 01.cbz') },
    body: cbz,
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.chapter.pageCount, 2);
  assert.equal(body.chapter.seriesId, 'local:comics:the-boys-dear-becky');
  assert.equal(body.stats.tools.cbr, false);
  assert.equal(body.stats.tools.pdf, false);

  // Série/busca/guia enxergam a biblioteca própria.
  const series = await getJson('/api/hq/series/' + encodeURIComponent(body.chapter.seriesId));
  assert.equal(series.body.series.provider, 'local');
  assert.equal(series.body.series.chapters.length, 1);
  const chapterId = series.body.series.chapters[0].id;
  const search = await getJson('/api/hq/search?q=' + encodeURIComponent('Querida Becky'));
  assert.ok(search.body.items.some((item) => item.provider === 'local'));
  const guide = await getJson('/api/hq/collection/the-boys');
  const becky = guide.body.collection.entries.find((entry) => entry.key === 'the-boys-dear-becky');
  assert.equal(becky.sourceStatus, 'available');
  assert.equal(becky.provider, 'local');
  assert.equal(becky.chapterCount, 1);

  // Ticket + página: ordem natural (001 antes de 002), sem URL externa.
  const ticketRes = await nativeFetch(`${base}/api/hq/chapter/${encodeURIComponent(chapterId)}/ticket`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const ticket = await ticketRes.json();
  assert.equal(ticketRes.status, 200, JSON.stringify(ticket));
  assert.equal(ticket.chapter.provider, 'local');
  assert.equal(ticket.chapter.pages.length, 2);
  const page = await nativeFetch(base + ticket.chapter.pages[0]);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'image/jpeg');
  const bytes = Buffer.from(await page.arrayBuffer());
  assert.ok(bytes.equals(jpeg(1)));
  // Ticket de outro capítulo não lê esta página.
  const wrong = await nativeFetch(
    `${base}/api/hq/page/${encodeURIComponent('local:00000000-0000-4000-8000-000000000000')}/1?ticket=${encodeURIComponent(ticket.ticket)}`,
  );
  assert.equal(wrong.status, 401);
});

test('segurança: zip-slip, symlink, imagem falsa e bomba são recusados', async () => {
  const input = { seriesName: 'Teste', originalName: 'x.cbz' };
  await assert.rejects(
    library.ingest(makeZip([{ name: '../evil.jpg', data: jpeg(1) }]), input),
    /insegura/,
  );
  await assert.rejects(
    library.ingest(makeZip([{ name: 'link.jpg', data: jpeg(1), externalAttrs: (0o120777 << 16) >>> 0 }]), input),
    /simbólico/,
  );
  await assert.rejects(
    library.ingest(makeZip([{ name: '001.jpg', data: Buffer.from('<script>alert(1)</script>') }]), input),
    /Nenhuma página/,
  );
  const bomb = makeZip([{ name: '001.jpg', data: Buffer.concat([jpeg(1), Buffer.alloc(1024 * 1024)]) }]);
  await assert.rejects(library.ingest(bomb, input), /compressão suspeita|teto/);
  await assert.rejects(
    library.ingest(Buffer.from('Rar!\x1a\x07\x00resto'), { seriesName: 'Teste', originalName: 'x.cbr' }),
    /unrar ou 7z/,
  );
  await assert.rejects(
    library.ingest(Buffer.from('%PDF-1.7 resto'), { seriesName: 'Teste', originalName: 'x.pdf' }),
    /pdftoppm/,
  );
  assert.equal(library.listChapters().filter((c) => c.seriesName === 'Teste').length, 0);
});

test('apagar remove do disco e da vitrine', async () => {
  const list = await getJson('/api/admin/hq-library');
  assert.equal(list.body.chapters.length, 1);
  const id = list.body.chapters[0].id;
  const res = await nativeFetch(`${base}/api/admin/hq-library/${id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.equal(fs.existsSync(path.join(rootDir, 'chapters', id)), false);
  const guide = await getJson('/api/hq/collection/the-boys');
  const becky = guide.body.collection.entries.find((entry) => entry.key === 'the-boys-dear-becky');
  assert.equal(becky.sourceStatus, 'no-source');
});
