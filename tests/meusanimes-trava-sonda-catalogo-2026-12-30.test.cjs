/**
 * Trava da sonda MeusAnimes (Near, 2026-12-30): sem o catálogo SQLite
 * presente e não-vazio, nada sonda — resolver não chama modo live, peek
 * não lista presença, health sai do seletor sem lookup e o admin não
 * prova reprodução nem busca o site. Com o .db, a trava abre sozinha.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const esbuild = require('esbuild');
const sqlite3 = (() => { try { return require('node:sqlite'); } catch { return null; } })();

const root = path.resolve(__dirname, '..');

async function compile() {
  const output = await esbuild.build({
    stdin: {
      contents: `
        export { isMeusAnimesCatalogReady } from './server/services/meusanimesSqliteStore';
        export { resolveMeusAnimesStream, peekMeusAnimesCache } from './server/services/meusanimesResolver';
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-meusanimes-trava.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function buildTempDb(dbPath, { empty = false } = {}) {
  const db = new sqlite3.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE movies (tmdb_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, slug TEXT);
    CREATE TABLE episodes (
      tmdb_id INTEGER NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
      payload TEXT NOT NULL, slug TEXT,
      PRIMARY KEY (tmdb_id, season, episode)
    );
    CREATE TABLE serie_ids (tmdb_id INTEGER PRIMARY KEY, serie_id INTEGER NOT NULL);
    INSERT INTO meta(key,value) VALUES('schema_version','1');
  `);
  if (!empty) {
    const payload = JSON.stringify({ title: 'Teste', dub: { url: 'https://www.blogger.com/video.g?token=x' } });
    db.prepare('INSERT INTO episodes(tmdb_id,season,episode,payload,slug) VALUES(73223,2,1,?,?)').run(payload, 'teste');
  }
  db.close();
}

test('sem catálogo: resolver não sonda (zero fetch) e peek não lista presença', async () => {
  const mod = await compile();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-trava-'));
  const prevCwd = process.cwd();
  const prevFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; throw new Error('não devia sondar'); };
  try {
    process.chdir(dir);
    assert.equal(mod.isMeusAnimesCatalogReady(), false);
    const res = await mod.resolveMeusAnimesStream({ tmdbId: 73223, name: 'Black Clover', type: 'tv', season: 2, episode: 1 });
    assert.equal(res.sourceUrl, null);
    assert.equal(res.reason, 'catalog_missing');
    assert.equal(fetches, 0, 'nenhum lookup ao vivo sem catálogo');
    assert.equal(mod.peekMeusAnimesCache({ tmdbId: 73223, name: 'Black Clover', type: 'tv', season: 2, episode: 1 }), null);
  } finally {
    globalThis.fetch = prevFetch;
    process.chdir(prevCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('catálogo vazio não abre a trava; com episódio, abre sozinha', { skip: !sqlite3 }, async () => {
  const mod = await compile();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-trava-db-'));
  const prevCwd = process.cwd();
  try {
    fs.mkdirSync(path.join(dir, 'data'));
    const dbPath = path.join(dir, 'data', 'meusanimes-catalog.db');
    buildTempDb(dbPath, { empty: true });
    process.chdir(dir);
    assert.equal(mod.isMeusAnimesCatalogReady(), false, 'db vazio segue travado');
    fs.rmSync(dbPath);
    buildTempDb(dbPath);
    assert.equal(mod.isMeusAnimesCatalogReady(), true, 'db com episódio abre a trava sem restart');
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('irmãos: health sai sem lookup e admin não prova sem catálogo', () => {
  const health = fs.readFileSync(path.join(root, 'server/routes/playbackHealth.ts'), 'utf8');
  assert.match(health, /srv_meusanimes'\) \{\s*\n(?:.*\n)*?\s*if \(!isMeusAnimesCatalogReady\(\)\) return \{ state: 'unavailable', reason: 'catalog_missing' \};/);
  const admin = fs.readFileSync(path.join(root, 'server/routes/adminOps.ts'), 'utf8');
  assert.match(admin, /target\.serverKey === "srv_meusanimes" && !isMeusAnimesCatalogReady\(\)/);
  assert.match(admin, /sonda travada até o catálogo existir/);
});
