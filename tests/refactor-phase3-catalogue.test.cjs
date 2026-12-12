/**
 * Refatoração Fase 3 (catálogos encontrei): estado de catálogo, loadCatalogs,
 * applyCatalogPatches e getEncontreiSeasonEpisodes extraídos para
 * server/services/catalogueStore.ts sem mudança de comportamento.
 * Singleton de módulo preservado: um único dono dos índices; encontreiLookup
 * acessa via acessores e re-exporta getEncontreiSeasonEpisodes.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('estado de catálogo vive só no catalogueStore (dono único)', () => {
  const store = read('server/services/catalogueStore.ts');
  const enc = read('server/routes/encontreiLookup.ts');
  for (const decl of [
    'let _encontreiMovieIndex',
    'let _encontreiEpisodeIndex',
    'let _encontreiSeriesSeasonsIndex',
    'let _vizerMovieIndex',
    'let _vizerEpisodeIndex',
    'let _vizerSeriesSeasonsIndex',
    'let _lastCatalogCheckMs',
    'let _catalogsBootstrapped',
    'const CATALOG_STAT_CHECK_INTERVAL_MS = 5000',
    'export function loadCatalogs(',
    'export function applyCatalogPatches(',
    'export function getEncontreiSeasonEpisodes(',
    'export const tmdbToSerieIdMap',
    'export const verifiedSeasonsCache',
  ]) {
    assert.ok(store.includes(decl), `${decl} deve viver em catalogueStore`);
    assert.ok(!enc.includes(decl), `${decl} não deve restar no encontreiLookup`);
  }
  // Semântica de reload por mtime preservada (guard de 5s + bootstrap)
  assert.match(store, /if \(!forceCheck && _catalogsBootstrapped && \(now - _lastCatalogCheckMs\) < CATALOG_STAT_CHECK_INTERVAL_MS\)/);
});

test('encontreiLookup usa acessores e re-exporta getEncontreiSeasonEpisodes', () => {
  const enc = read('server/routes/encontreiLookup.ts');
  assert.match(enc, /export \{ getEncontreiSeasonEpisodes \} from "\.\.\/services\/catalogueStore";/);
  assert.match(enc, /from "\.\.\/services\/catalogueStore";/);
  for (const accessor of [
    'getEncontreiMovieIndex()',
    'getEncontreiEpisodeIndex()',
    'getEncontreiSeriesSeasonsIndex()',
    'getVizerMovieIndex()',
    'getVizerEpisodeIndex()',
    'getVizerSeriesSeasonsIndex()',
    'getEncontreiCatalog()',
    'getVizerCatalog()',
    'getVizerSqliteStore()',
  ]) {
    assert.ok(enc.includes(accessor), `encontreiLookup deve usar ${accessor}`);
  }
  // Mapas compartilhados entram por alias (objeto único, usos verbatim)
  assert.match(enc, /tmdbToSerieIdMap as _tmdbToSerieIdMap/);
  assert.match(enc, /verifiedSeasonsCache as _verifiedSeasonsCache/);
  // Resolvers e fontes/status saíram na Fase 4; o encontreiLookup só
  // re-exporta os nomes públicos (imports existentes preservados)
  for (const fn of ['checkVizerSeason', 'getByseSources', 'getMixdropSources', 'getStreamtapeSources']) {
    assert.ok(enc.includes(fn), `${fn} deve continuar re-exportado pelo encontreiLookup`);
  }
  assert.match(enc, /from "\.\.\/services\/vizerResolver";/);
  assert.match(enc, /from "\.\.\/services\/catalogueSources";/);
});

test('catalogueStore: patches e acessores preservam o comportamento (sem catálogo em disco)', () => {
  // Carrega o módulo com imports SQLite stubados como indisponíveis e cwd
  // vazio: nenhum JSON/SQLite é encontrado, índices ficam Maps e só os
  // patches de catálogo são aplicados — igual ao caminho sem snapshot.
  const src = stripTypeScriptTypes(read('server/services/catalogueStore.ts'))
    .replace(/^import[\s\S]*?from "[^"]+";$/gm, '')
    .replace(/^export /gm, '');
  const stubs = `
    const isSqliteAvailable = () => false;
    const findVizerDb = () => null;
    const openVizerSqlite = () => null;
    const isEncontreiSqliteAvailable = () => false;
    const findEncontreiDb = () => null;
    const openEncontreiSqlite = () => null;
    class SqliteMovieIndex {}
    class SqliteEpisodeIndex {}
    class SqliteSeriesSeasonsIndex {}
  `;
  const factory = new Function('fs', 'path', `${stubs}\n${src}\nreturn {
    loadCatalogs, applyCatalogPatches, getEncontreiSeasonEpisodes,
    getEncontreiMovieIndex, getEncontreiEpisodeIndex, getEncontreiSeriesSeasonsIndex,
    getVizerMovieIndex, getVizerEpisodeIndex, getVizerSeriesSeasonsIndex,
    getEncontreiCatalog, getVizerCatalog, getVizerSqliteStore,
    tmdbToSerieIdMap, verifiedSeasonsCache,
  };`);
  const store = factory(fs, path);

  const prevCwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-store-'));
  try {
    process.chdir(tmp);
    // Patch de catálogo (Carrie 288673 T1) entra nos dois índices
    assert.deepEqual(
      [...store.getEncontreiSeasonEpisodes(288673, 1)].sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    assert.equal(store.tmdbToSerieIdMap.get(288673), 82940);
    assert.ok(store.getVizerEpisodeIndex().has('288673:1:1'));
    assert.ok(store.getEncontreiEpisodeIndex().has('288673:1:8'));
    assert.deepEqual(store.getVizerSeriesSeasonsIndex().get(288673), [1]);
    assert.deepEqual(store.getEncontreiSeriesSeasonsIndex().get(288673), [1]);
    // Sem snapshot: catálogos brutos nulos, sem store SQLite, filmes vazios
    assert.equal(store.getVizerCatalog(), null);
    assert.equal(store.getEncontreiCatalog(), null);
    assert.equal(store.getVizerSqliteStore(), null);
    assert.equal(store.getVizerMovieIndex().size, 0);
    assert.equal(store.getEncontreiMovieIndex().size, 0);
    // Acessores devolvem o mesmo objeto (singleton, sem cópia de índice)
    assert.equal(store.getVizerEpisodeIndex(), store.getVizerEpisodeIndex());
    assert.equal(store.getEncontreiEpisodeIndex(), store.getEncontreiEpisodeIndex());
    // loadCatalogs repetido dentro da janela de 5s é no-op; patches idempotentes
    store.loadCatalogs();
    store.applyCatalogPatches();
    assert.deepEqual(
      [...store.getEncontreiSeasonEpisodes(288673, 1)].sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    assert.deepEqual(store.getEncontreiSeasonEpisodes(999999999, 1), []);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
