const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function loadHelper() {
  const output = await esbuild.build({
    stdin: {
      contents: `export { shouldConsultVizerLive } from './server/services/catalogueSources';`,
      resolveDir: root, loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-encontrei-primario.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('gate: Vizer live só quando primário não resolveu dublado', async () => {
  const { shouldConsultVizerLive } = await loadHelper();
  // Primário dublado provado: Vizer (domínio instável) não segura lookup.
  assert.equal(shouldConsultVizerLive({ audio: 'Dublado' }, false), false);
  // Primário ausente: descoberta de estreia/episódio fundo entra.
  assert.equal(shouldConsultVizerLive(null, false), true);
  // Primário legendado/desconhecido: busca de dublado PT-BR continua.
  assert.equal(shouldConsultVizerLive({ audio: 'Legendado' }, false), true);
  assert.equal(shouldConsultVizerLive({ audio: '' }, false), true);
  // Cópia local do Vizer já indexada: entra sem rede.
  assert.equal(shouldConsultVizerLive(null, true), false);
  // Refresh explícito sempre re-descobre.
  assert.equal(shouldConsultVizerLive({ audio: 'Dublado' }, true, true), true);
});

test('fiação: lookup e Byse consultam Encontrei antes do gate do Vizer', () => {
  const src = read('server/services/catalogueSources.ts');
  assert.match(src, /const primary = await runLookup\(lookups\[0\]\)/);
  assert.match(src, /shouldConsultVizerLive\(primary, Boolean\(vizerIndexId\), refresh\)/);
  assert.match(src, /const primaryByse = await runSource\('encontrei'\)/);
  assert.match(src, /shouldConsultVizerLive\(primaryByse, Boolean\(vizerEntryByse\), refresh\)/);
  // Nada de Promise.all dos dois catálogos segurando o lookup.
  assert.doesNotMatch(src, /Promise\.all\(\(\['encontrei', 'vizer'\]/);
});

test('downloads-catalog: Encontrei conta primeiro, Vizer só completa', () => {
  const src = read('server/routes/encontreiLookup.ts');
  const encMovies = src.indexOf('for (const m of getEncontreiCatalog().movies');
  const vizMovies = src.indexOf('getVizerSqliteStore().movieIndex.forEachBaseWithMixdrop(addMovie)');
  assert.ok(encMovies > 0 && vizMovies > encMovies, 'filmes: Encontrei antes do Vizer');
  assert.match(src, /const inEncontrei = getEncontreiEpisodeIndex\(\)\.has/);
  assert.match(src, /addEpisode\(ep, !inEncontrei\)/);
});

test('Sentinela: Vizer é warning de descoberta, Encontrei vazio é erro', () => {
  const src = read('server/services/adminSentinel.ts');
  assert.match(src, /system:encontrei_catalog_empty/);
  assert.match(src, /Catálogo primário Encontrei está vazio/);
  assert.doesNotMatch(src, /level: isDomainChange \? "error"/);
  assert.match(src, /só descoberta/);
  assert.match(src, /validação automática/);
});

test('painel: card do Vizer declara papel de descoberta', () => {
  const src = read('server/routes/adminOps.ts');
  assert.match(src, /Fonte de descoberta \(estreia\/episódio fundo\); catálogo primário é o Encontrei\./);
});
