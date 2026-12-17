// Caçada de reprodução (rodada sobre v1.5.84 + pacote local):
// 1. Modo avião sem próximo baixado: countdown/tela de fim miravam
//    episódio online (índice offline vazio caía no alvo de rede).
// 2. Preferência manual de servidor só existia p/ série; filme
//    ignorava a troca manual ao reabrir (e a chave colidiria c/ série).
// 3. Gate kids da watch party: verificação assíncrona tardia aplicava
//    título velho por cima da troca mais recente / após sair da sala.
// 4. Live: Escape com gaveta/menu aberto fechava o player; setas
//    zappavam atrás do overlay e com slider focado.
// 5. Próximo filme: troca A->B mantinha nextMovieInfo=B (oferecia ele
//    mesmo) e sequência não lançada ganhava card sem fonte.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
let prefs;
let integration;
before(async () => {
  const load = async (rel) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({
        stdin: { contents: `export * from './${rel.replace(/\.ts$/, '')}';`, resolveDir: root, loader: 'ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false,
      });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      return import(pathToFileURL(path.join(root, rel)).href);
    }
  };
  prefs = await load('src/utils/playerPrefs.ts');
  integration = await load('src/utils/playerIntegration.ts');
});
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const modal = read('src/components/VideoPlayerModal.tsx');
const live = read('src/components/LivePlayerModal.tsx');
const nextMovie = read('src/hooks/useNextMovieInfo.ts');

test('offline sem nada baixado: sem alvo (não cai no episódio online)', () => {
  const base = { season: 1, episode: 3, episodeNumbers: [1, 2, 3, 4], availableSeasons: [1, 2] };
  assert.equal(prefs.nextEpisodeTarget({ ...base, offlineIndex: {} }), null);
  assert.equal(prefs.nextEpisodeTarget({ ...base, offlineIndex: { 1: [3] } }), null);
  assert.deepEqual(
    prefs.nextEpisodeTarget({ ...base, offlineIndex: { 1: [3, 5] } }),
    { season: 1, episode: 5, isNextSeason: false },
  );
  // Sem intenção offline, alvo online continua como antes.
  assert.deepEqual(prefs.nextEpisodeTarget(base), { season: 1, episode: 4, isNextSeason: false });
});

test('modal: alvo offline vale mesmo com índice vazio; tela de fim usa o mesmo alvo', () => {
  assert.match(modal, /if \(useOffline\) \{/);
  assert.match(modal, /offlineIndex: offlineIndex \?\? \{\}/);
  assert.doesNotMatch(modal, /useOffline && offlineIndex && Object\.keys\(offlineIndex\)\.length > 0/);
  assert.match(modal, /isSeries && nextEpisodeNavTarget\(\) &&/);
});

test('preferência de servidor: filme tem chave própria, série mantém a legada', () => {
  assert.equal(integration.preferredServerStorageKey(42, true), 'preferred_server_42');
  assert.equal(integration.preferredServerStorageKey(42, false), 'preferred_server_movie_42');
  assert.notEqual(
    integration.preferredServerStorageKey(42, true),
    integration.preferredServerStorageKey(42, false),
  );
  // Nenhum site do modal volta a gatear a preferência só p/ série nem
  // usa a chave crua (leitura/escrita/reconexão/retry passam pelo helper).
  assert.doesNotMatch(modal, /preferred_server_\$\{tmdbId\}/);
  assert.doesNotMatch(modal, /isSeries && tmdbId && persistableKey/);
  assert.ok((modal.match(/preferredServerStorageKey\(tmdbId, isSeries\)/g) || []).length >= 5);
});

test('watch party kids: só a verificação mais recente aplica, e só como guest', () => {
  assert.match(modal, /const kidsSwitchSeq = \+\+kidsSwitchSeqRef\.current;/);
  assert.match(modal, /if \(kidsSwitchSeq !== kidsSwitchSeqRef\.current\) return;/);
  assert.match(modal, /if \(watchPartyRoleRef\.current !== "guest"\) return;/);
});

test('live: Escape fecha só o overlay; atalhos não agem atrás de menu/gaveta nem em campo', () => {
  assert.match(live, /const overlayOpen = showChannelList \|\| showServerMenu \|\| showQualityMenu \|\| showCastModal;/);
  assert.match(live, /if \(overlayOpen && !resolveLiveMediaKey\(e\)\)/);
  assert.match(live, /active\.isContentEditable/);
});

test('próximo filme: troca limpa a continuação anterior e não oferece não-lançado', () => {
  assert.match(nextMovie, /setNextMovieInfo\(null\);\n    if \(!currentMovieId\) return;/);
  // Não-lançado fora nos dois níveis (coleção oficial e saga local),
  // via helper único isFutureReleaseDate (semântica provada na
  // auditoria front: futuro=true, hoje/passado/ausente=false).
  assert.match(nextMovie, /if \(isFutureReleaseDate\(nextPart\.release_date\)\)/);
  assert.match(nextMovie, /details && isFutureReleaseDate\(details\.release_date\)/);
});
