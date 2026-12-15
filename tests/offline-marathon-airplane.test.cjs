// Bug #12: maratona offline quebrava em modo avião real — sem rede,
// episodeNumbers=[]/availableSeasons=[season] (fim do Ep.1 = tela
// final, gaveta vazia), reconexão derrubava o vídeo local e o
// prepare do próximo disparava rede mesmo com download tocando.
// Índice puro em profileScope (esbuild -> import direto, sem bun);
// fiação conferida na fonte.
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
const item = (over) => ({
  tmdbId: 42, type: 'series', season: 1, episode: 1,
  hasOfflineBlob: true, profileId: 'principal', ...over,
});

test('índice agrupa temporadas/episódios baixados, ordenado e sem duplicata', () => {
  const index = scope.offlineEpisodeIndexForSeries([
    item({ episode: 2 }), item({ episode: 1 }), item({ episode: 2 }),
    item({ season: 2, episode: 1 }),
    item({ tmdbId: 7, episode: 9 }),
    item({ type: 'movie', episode: 3 }),
    item({ episode: 3, hasOfflineBlob: false }),
    item({ season: 0, episode: 1 }),
    item({ episode: 0 }),
  ], 42, 'principal', false);
  assert.deepEqual(index, { 1: [1, 2], 2: [1] });
});

test('kids só enxerga download do próprio perfil no índice', () => {
  const items = [
    item({ episode: 1, profileId: 'crianca1' }),
    item({ episode: 2, profileId: 'principal' }),
    item({ episode: 3, profileId: undefined }),
  ];
  assert.deepEqual(scope.offlineEpisodeIndexForSeries(items, 42, 'crianca1', true), { 1: [1] });
  assert.deepEqual(scope.offlineEpisodeIndexForSeries(items, 42, 'principal', false), { 1: [1, 2, 3] });
});

test('id inválido/sem itens = índice vazio (nada inventado)', () => {
  assert.deepEqual(scope.offlineEpisodeIndexForSeries([item({})], undefined, 'principal', false), {});
  assert.deepEqual(scope.offlineEpisodeIndexForSeries(null, 42, 'principal', false), {});
  assert.deepEqual(scope.offlineEpisodeIndexForSeries([], 42, 'principal', false), {});
});

test('useSeasonEpisodes mescla baixados em temporadas, lista, total e números', () => {
  const hook = read('src/hooks/useSeasonEpisodes.ts');
  assert.match(hook, /getOfflineEpisodeIndex\(numericId\)/);
  assert.match(hook, /playinfinity:downloads_updated/);
  // Temporadas baixadas entram nos dois ramos (catálogo e TMDB).
  assert.equal((hook.match(/\.\.\.offlineSeasons/g) || []).length, 2);
  // Gaveta: episódio baixado sintetizado/mesclado sem metadado de rede.
  assert.match(hook, /offlineOnly/);
  // episodeNumbers une baixados -> nextEpisodeTarget não retorna null.
  assert.match(hook, /new Set\(\[\.\.\.base, \.\.\.offlineEpisodesThisSeason\]\)/);
});

test('reconexão não derruba vídeo local e prepare não usa rede à toa', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const onlineIdx = modal.indexOf('const handleOnline = () => {');
  assert.ok(onlineIdx > 0);
  const onlineBody = modal.slice(onlineIdx, onlineIdx + 1400);
  assert.match(onlineBody, /if \(isOfflineMediaRef\.current\) \{ setSlow\(false\); return; \}/);
  assert.ok(onlineBody.indexOf('isOfflineMediaRef.current') < onlineBody.indexOf('handleServerSwitch'));
  // Prepare do próximo: sem rede ou próximo já baixado = sem probe.
  // (Tocando download com rede e próximo NÃO baixado, o probe é útil:
  // prepara o streaming do próximo; quem barra é avião/baixado.)
  const prepIdx = modal.indexOf('const prepareNextEpisodeStartup');
  const prepBody = modal.slice(prepIdx, prepIdx + 2200);
  assert.match(prepBody, /navigator\.onLine === false\) return;/);
  assert.match(prepBody, /getOfflineEpisodeIndex\(Number\(id\)\)\[target\.season\]\?\.includes\(target\.episode\)\) return;/);
  assert.ok(prepBody.indexOf('navigator.onLine === false') < prepBody.indexOf('preparePlaybackStartup('),
    'guarda de avião precede qualquer probe de rede');
});

test('tryOfflineEpisode cai pro id resolvido numérico', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /const offlineTmdbId = tmdbId \|\| \(Number\(resolvedId\) > 0 \? Number\(resolvedId\) : undefined\)/);
  assert.match(nav, /tmdbId: offlineTmdbId/);
});

test('gaveta em outra temporada lista baixados sem rede', () => {
  const drawer = read('src/components/player/EpisodeDrawer.tsx');
  assert.match(drawer, /getOfflineEpisodeIndex\(tmdbId\)\[season\]/);
  assert.match(drawer, /browseError && !\(visibleEpisodes && visibleEpisodes\.length > 0\)/);
});
