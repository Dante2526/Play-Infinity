const test = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const path = require('node:path');

function loadFn() {
  const entry = path.resolve(__dirname, '..', 'server', 'routes', 'encontreiLookup.ts');
  const out = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', '__dirname', out.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
    entry,
    path.dirname(entry)
  );
  return mod.exports.parseEpisodesListSeason;
}

const parseEpisodesListSeason = loadFn();

test('extrai temporada corretamente da URL do Vizer (-2x1-, -6x10-) mesmo sem campo e.season', () => {
  assert.equal(
    parseEpisodesListSeason({
      number: '1',
      url: 'https://www.vizer.center/episodios/online/big-little-lies-2x1-dublado-91138/',
    }),
    2
  );
  assert.equal(
    parseEpisodesListSeason({
      number: '10',
      url: 'https://www.vizer.center/episodios/online/serie-teste-6x10-dublado-12345/',
    }),
    6
  );
});

test('usa e.season / e.season_number quando presente', () => {
  assert.equal(parseEpisodesListSeason({ number: '1', season: '3' }), 3);
  assert.equal(parseEpisodesListSeason({ number: '1', season_number: 4 }), 4);
});

test('retorna null (não 1) quando nem campo nem URL informam temporada', () => {
  assert.equal(parseEpisodesListSeason({ number: '1', url: 'https://encontrei.me/ep-999/' }), null);
});
