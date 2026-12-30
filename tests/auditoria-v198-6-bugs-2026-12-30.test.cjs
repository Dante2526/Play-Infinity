const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
async function compile() {
  const output = await esbuild.build({
    stdin: { contents: `
      export { isSameFamilySuccessor } from './server/services/byteAutoRepair';
      export { isPlaceholderMp4Size } from './server/services/placeholderMedia';
      export { parseEpisodeFromSeriesPiece, findSeriesPiecesForTitle, normalizeSaimoTitle } from './server/services/saimoLiveResolver';
      export { mapUiSeasonToMeusAnimes } from './server/services/meusanimesResolver';
    `, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-auditoria-v198.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('1 SSRF: sucessor so registravel estrito; subdominio de terceiro fora', async () => {
  const api = await compile();
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://oxeanimes.net/'), true);
  assert.equal(api.isSameFamilySuccessor('https://vizer.futbol', 'https://vizer.loan/'), true);
  assert.equal(api.isSameFamilySuccessor('https://mangalivre.to', 'https://mangalivre.lat/'), true);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://oxeanimes.evil.com/'), false);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://oxeanimes.127.0.0.1.nip.io/'), false);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://sub.oxeanimes.net/'), false);
  assert.match(read('server/services/hqProviders.ts'), /isPrivateOrLocalHost\(candidate\.hostname\)/);
  assert.match(read('server/routes/adminOps.ts'), /isPrivateOrLocalHost\(dest\.hostname\)/);
});

test('2 signal compartilhado desacoplado + abort sem breaker/cache', () => {
  const meus = read('server/services/meusanimesResolver.ts');
  assert.match(meus, /resolveLive\(\{ \.\.\.effectiveOpts, signal: undefined \}\)/);
  assert.match(meus, /combineAbortSignals\(undefined, 9000\)/);
  assert.match(meus, /if \(!opts\.signal\?\.aborted\) \{/);
  assert.match(meus, /waitMeusShared|waitBloggerShared/);
  const saimo = read('server/services/saimoLiveResolver.ts');
  assert.match(saimo, /fetchTextLive\(`\$\{base\}\/fichas\.txt`, 8 \* 1024 \* 1024\)/);
  assert.match(saimo, /if \(!externalSignal\?\.aborted\) breaker\.recordTransientFailure/);
});

test('3 placeholder 206 sem total nao rejeita; 200 pequeno e range total pequeno rejeitam', async () => {
  const api = await compile();
  const h = (o) => ({ get: (n) => o[n.toLowerCase()] ?? null });
  assert.equal(api.isPlaceholderMp4Size(h({ 'content-range': 'bytes 0-1023/*', 'content-length': '1024' }), 206), false);
  assert.equal(api.isPlaceholderMp4Size(h({ 'content-length': '1024' }), 206), false);
  assert.equal(api.isPlaceholderMp4Size(h({ 'content-length': '1024' }), 200), true);
  assert.equal(api.isPlaceholderMp4Size(h({ 'content-range': 'bytes 0-1023/3000000', 'content-length': '1024' }), 206), true);
  assert.equal(api.isPlaceholderMp4Size(h({ 'content-range': 'bytes 0-1023/700000000' }), 206), false);
  for (const p of ['server/services/playbackHealth.ts', 'server/routes/mixdrop.ts', 'server/services/streamtapeSources.ts']) {
    assert.match(read(p), /isPlaceholderMp4Size\(response\.headers, response\.status\)/);
  }
});

test('4 Saimo titulo do match, nao da ultima serie; norm vazia nao casa', async () => {
  const api = await compile();
  const piece = ['@Serie Certa', '1\t2\tdub\t0:abc', '@Outra Serie Depois', '1\t2\tdub\t0:xyz'].join('\n');
  const item = api.parseEpisodeFromSeriesPiece(piece, 42, 1, 2, ['https://cdn.example/'], new Map([[api.normalizeSaimoTitle('Serie Certa'), 42]]));
  assert.equal(item.title, 'Serie Certa');
  const idx = ['\tfoo\t7', 'Naruto\tfoo\t3'].join('\n');
  assert.deepEqual(api.findSeriesPiecesForTitle(idx, api.normalizeSaimoTitle('Naruto')), [3]);
});

test('5 temporadas extras MeusAnimes projetam sequencial M2->T5 M3->T6', async () => {
  const api = await compile();
  const ui = new Map([[1, 51], [2, 51], [3, 52], [4, 16]]);
  const ma = new Map([[1, 170], [2, 13], [3, 12]]);
  assert.equal(api.mapUiSeasonToMeusAnimes(ui, ma, 5, 1).season, 2);
  assert.equal(api.mapUiSeasonToMeusAnimes(ui, ma, 6, 1).season, 3);
});

test('6 body cancel em !ok e FD sqlite fecha ao substituir', () => {
  const meus = read('server/services/meusanimesResolver.ts');
  assert.ok((meus.match(/res\.body\?\.cancel/g) || []).length >= 3);
  assert.match(read('server/services/saimoLiveResolver.ts'), /res\.body\?\.cancel/);
  assert.match(read('server/services/meusanimesSqliteStore.ts'), /if \(_cached\) \{ _cached\.store\.close\(\); _cached = null; \}/);
});
