// Hilda Furacão (2027-01-01): título só no Saimo dublado aparecia no
// catálogo, mas a página de detalhes dizia "Temporadas não confirmadas"
// — as rotas da grade só somavam Encontrei+Vizer, enquanto catálogo/
// batch/presença já enxergavam Saimo/AniDigital/MeusAnimes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const evidence = read('server/services/catalogSeasonEvidence.ts');
const lookup = read('server/routes/encontreiLookup.ts');
const checkSeason = read('server/routes/checkSeasonRoutes.ts');

test('evidência compartilhada soma todos os catálogos locais', () => {
  for (const src of [
    'getEncontreiSeasonEpisodes',
    'vizerSeasonEpisodes',
    'getSaimoStore()?.episodeIndex.seasonEpisodes',
    'getAnidigitalStore()?.episodeIndex.seasonEpisodes',
    'getMeusAnimesSeasonEpisodesForUiSeason',
  ]) assert.ok(evidence.includes(src), src);
  for (const src of [
    'getVizerSeriesSeasonsIndex',
    'getEncontreiSeriesSeasonsIndex',
    'getSaimoStore()?.seriesSeasonsIndex',
    'getAnidigitalStore()?.seriesSeasonsIndex',
  ]) assert.ok(evidence.includes(src), src);
  // MeusAnimes confirma temporada da UI mapeada, não a crua dele.
  assert.match(evidence, /getMeusAnimesSeasonEpisodesForUiSeason\(tmdbId, s\)\.length > 0/);
  // Store fora não derruba as demais fontes.
  assert.ok((evidence.match(/catch \{ \/\* segue \*\/ \}/g) || []).length >= 8);
});

test('união ordena, dedupe e descarta inválidos', () => {
  const merge = evidence.slice(evidence.indexOf('export function mergeCatalogNumbers'));
  assert.match(merge, /Number\.isInteger\(n\) && n >= 1 && n <= 9999/);
  assert.match(merge, /\[\.\.\.out\]\.sort\(\(a, b\) => a - b\)/);
});

test('catalog-season e series-seasons-available usam a evidência única', () => {
  assert.match(lookup, /const catalogNumbers = getCatalogSeasonEpisodes\(id, season\);/);
  assert.match(lookup, /const catalogSeasons = getCatalogSeasons\(tmdbId, candidateSeasons\);/);
  // Sem o caminho antigo só-Encontrei/Vizer na grade.
  const catalogSeason = lookup.slice(lookup.indexOf("router.get('/api/catalog-season'"), lookup.indexOf('router.get("/api/series-seasons-available"'));
  assert.ok(!catalogSeason.includes('getVizerEpisodeIndex'), 'catalog-season sem Vizer solto');
  assert.ok(!catalogSeason.includes('getEncontreiSeasonEpisodes'), 'catalog-season sem Encontrei solto');
});

test('check-season usa a evidência única (só-Saimo não nasce inconclusivo)', () => {
  assert.match(checkSeason, /for \(const epNum of getCatalogSeasonEpisodes\(numericId, season\)\)/);
  assert.ok(!checkSeason.includes('getEncontreiSeasonEpisodes'), 'sem Encontrei solto');
});

test('varredura ~8mil: todos os grupos leem do índice que os confirma', () => {
  // só-Saimo / AniDigital / MeusAnimes / sem servidor nomeado (temporada
  // listada num dos cinco índices): getCatalogSeasons soma os cinco.
  for (const src of [
    'getSaimoStore()?.seriesSeasonsIndex',
    'getAnidigitalStore()?.seriesSeasonsIndex',
    'getMeusAnimesStore()?.seriesSeasonsIndex',
    'getEncontreiSeriesSeasonsIndex',
    'getVizerSeriesSeasonsIndex',
  ]) assert.ok(evidence.includes(src), src);
  // MeusAnimes com mapeamento UI vazio cai pra temporada crua listada.
  assert.match(evidence, /uiSeasons\.length > 0 \? uiSeasons : rawSeasons/);
});

test('overlay aplicado nas três rotas da grade (igual ao batch)', () => {
  assert.ok((lookup.match(/applyCatalogOverlay\(\);/g) || []).length >= 3);
  assert.match(checkSeason, /applyCatalogOverlay\(\);/);
});
