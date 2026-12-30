/**
 * Byse via Encontrei x via Vizer (2026-12-29, Reacher T1E6): cópias de
 * fontes distintas são arquivos distintos — placeholder de um lado cai
 * pra cópia do outro ainda dentro do Byse. A cópia pinada no
 * liveDiscovered escondia a outra fonte (retorno de 1 cópia só) e o
 * health quente aprovava placeholder HLS sem duração.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function loadExports(contents, name) {
  const output = await esbuild.build({
    stdin: { contents, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-${name}.cjs`);
  const m = new Module(filename, module);
  m.filename = filename; m.paths = module.paths;
  m._compile(output.outputFiles[0].text, filename);
  return m.exports;
}

test('merge: cópias distintas das duas fontes entram, mesma cópia dedupa', async () => {
  const { mergeCatalogueCopies } = await loadExports(
    `export { mergeCatalogueCopies } from './server/services/catalogueSources';`, 'merge-copies');
  const merged = mergeCatalogueCopies([
    { fileId: 'placeholderEnc', source: 'encontrei', audio: 'Dublado' },
    { fileId: 'episodioVizer', source: 'vizer', audio: 'Dublado' },
    null,
  ]);
  assert.deepEqual(merged.map(c => c.fileId), ['placeholderEnc', 'episodioVizer'],
    'placeholder do Encontrei não esconde a cópia do Vizer (e vice-versa)');
  const same = mergeCatalogueCopies([
    { fileId: 'mesmaCopia', source: 'encontrei', audio: '' },
    { fileId: 'mesmaCopia', source: 'vizer', audio: 'Dublado' },
  ]);
  assert.equal(same.length, 1, 'mesmo fileId nas duas fontes é uma cópia só');
  assert.equal(same[0].audio, 'Dublado', 'melhor áudio provado fica');
  const dubbedFirst = mergeCatalogueCopies([
    { fileId: 'leg', source: 'vizer', audio: 'Legendado' },
    { fileId: 'dub', source: 'encontrei', audio: 'Dublado' },
  ]);
  assert.equal(dubbedFirst[0].fileId, 'dub', 'dublado PT-BR primeiro');
});

test('health: manifesto HLS placeholder vira unavailable, episódio passa', async () => {
  const { probeHealthMedia } = await loadExports(
    `export { probeHealthMedia } from './server/services/playbackHealth';`, 'probe-health');
  const manifest = (seconds) => '#EXTM3U\n#EXT-X-VERSION:3\n' +
    Array.from({ length: Math.ceil(seconds / 10) }, () => '#EXTINF:10.0,\nseg.ts').join('\n') +
    '\n#EXT-X-ENDLIST';
  const fetchFor = (body) => async () => new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  const signal = new AbortController().signal;
  const placeholder = await probeHealthMedia('http://127.0.0.1/api/byse-stream?ticket=x', signal, fetchFor(manifest(60)));
  assert.equal(placeholder.state, 'unavailable');
  assert.equal(placeholder.reason, 'placeholder_media');
  const real = await probeHealthMedia('http://127.0.0.1/api/byse-stream?ticket=y', signal, fetchFor(manifest(48 * 60 + 41)));
  assert.equal(real.state, 'available');
  assert.equal(real.reason, 'media_verified');
});

test('fiação: cache live mescla índices e health tenta cada cópia quente', () => {
  const sources = read('server/services/catalogueSources.ts');
  assert.doesNotMatch(sources, /if \(cachedByse\) \{\s*return \[\{ fileId: cachedByse/,
    'pinada não retorna sozinha escondendo a outra fonte');
  assert.match(sources, /mergeCatalogueCopies\(\[\s*\{ fileId: cachedByse/);
  assert.match(sources, /const found = mergeCatalogueCopies\(\[primaryByse, vizerByse\]\)/);
  const health = read('server/routes/playbackHealth.ts');
  assert.match(health, /for\(const cached of warmCopies\)/, 'health tenta cópia a cópia');
  assert.doesNotMatch(health, /map\(getWarmByseStream\)\.find\(Boolean\)/,
    'primeira cópia quente não decide sozinha');
});
