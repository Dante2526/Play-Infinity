// Bug #7: próximo episódio / abertura ignoravam downloads salvos.
// Decisão pura em profileScope (loader esbuild -> import direto,
// sem bun); fiação conferida na fonte dos dois caminhos.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let scope;

before(async () => {
  const entry = 'src/services/profileScope';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    scope = mod.exports;
  } catch {
    scope = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('adulto toca qualquer download pronto, inclusive legado sem dono', () => {
  assert.equal(scope.canPlayDownloadOffline({ hasOfflineBlob: true, profileId: 'outro' }, 'principal', false), true);
  assert.equal(scope.canPlayDownloadOffline({ hasOfflineBlob: true }, 'principal', false), true);
});

test('kids só toca download do próprio perfil', () => {
  assert.equal(scope.canPlayDownloadOffline({ hasOfflineBlob: true, profileId: 'crianca1' }, 'crianca1', true), true);
  assert.equal(scope.canPlayDownloadOffline({ hasOfflineBlob: true, profileId: 'principal' }, 'crianca1', true), false);
  assert.equal(scope.canPlayDownloadOffline({ hasOfflineBlob: true }, 'crianca1', true), false);
});

test('sem blob pronto não toca offline (segue streaming)', () => {
  assert.equal(scope.canPlayDownloadOffline({ hasOfflineBlob: false, profileId: 'principal' }, 'principal', false), false);
  assert.equal(scope.canPlayDownloadOffline(null, 'principal', false), false);
  assert.equal(scope.canPlayDownloadOffline(undefined, 'principal', false), false);
});

test('troca de episódio consulta offline antes do probe e atualiza proteção', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /resolveOfflinePlaybackFor/);
  assert.match(nav, /setOfflinePlaybackInUse\(offline\.id\)/);
  assert.match(nav, /setOfflinePlaybackInUse\(null\)/);
  // Nos dois handlers, a consulta vem antes de prepareStartup.
  const epIdx = nav.indexOf('tryOfflineEpisode(season, newEpisode');
  const seasonIdx = nav.indexOf('tryOfflineEpisode(newSeason, targetEpisode');
  assert.ok(epIdx > 0 && seasonIdx > epIdx);
  assert.ok(nav.indexOf('prepareStartup(season,newEpisode') > epIdx);
  assert.ok(nav.indexOf('prepareStartup(newSeason,targetEpisode') > seasonIdx);
});

test('abertura pelo App resolve offline do alvo antes de abrir o modal', () => {
  const app = read('src/App.tsx');
  const idx = app.indexOf('await resolveOfflinePlaybackFor({');
  assert.ok(idx > 0);
  assert.ok(app.indexOf('setPlayerModal({') > idx);
  assert.match(app, /resolvedUrl = offline\.url/);
});

test('blob corrompido devolve null pra cair no streaming', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /export async function resolveOfflinePlaybackFor/);
  assert.match(svc, /validateDownloadedBody\(\{/);
  assert.match(svc, /stored\.blob\.size <= 1024\) return null/);
  assert.match(svc, /canPlayDownloadOffline\(item, readActiveProfileId\(\), readActiveProfileKind\(\) === "kids"\)/);
});
