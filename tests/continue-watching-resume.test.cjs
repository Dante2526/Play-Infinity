// Continue Assistindo: título limpo e temporadas disponíveis.
// Religado à produção (antes reimplementava stripSeriesEpisodeSuffix e
// simulava availableSeasons/formatHistoryItem localmente — passava mesmo
// com a produção quebrada). A função pura é extraída do fonte real e
// executada; hook/componente React (sem função pura exportada) são
// verificados por wiring sobre o fonte real.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const { stripSeriesEpisodeSuffix } = loadProduction(
  'src/services/playbackHistory.ts',
  ['stripSeriesEpisodeSuffix'],
);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('stripSeriesEpisodeSuffix (produção) remove rótulos de temporadas e episódios', () => {
  assert.equal(stripSeriesEpisodeSuffix('Lupin - T4:E1 Capítulo 1'), 'Lupin');
  assert.equal(stripSeriesEpisodeSuffix('Lupin - T4:E3'), 'Lupin');
  assert.equal(stripSeriesEpisodeSuffix('Lupin - S04E01'), 'Lupin');
  assert.equal(stripSeriesEpisodeSuffix('Lupin - Temporada 4'), 'Lupin');
  assert.equal(stripSeriesEpisodeSuffix('Lupin - Season 4'), 'Lupin');
  assert.equal(stripSeriesEpisodeSuffix('Lupin - 4ª Temporada'), 'Lupin');
  assert.equal(stripSeriesEpisodeSuffix('Stranger Things - Episódio 1'), 'Stranger Things');
  assert.equal(stripSeriesEpisodeSuffix('Naruto Shippuden - Ep 500'), 'Naruto Shippuden');
  assert.equal(stripSeriesEpisodeSuffix('Breaking Bad'), 'Breaking Bad');
  assert.equal(stripSeriesEpisodeSuffix(''), '');
  assert.equal(stripSeriesEpisodeSuffix(undefined), '');
});

test('availableSeasons (useSeasonEpisodes): temporada pedida entra e guard anti-reset existe', () => {
  const hook = read('src/hooks/useSeasonEpisodes.ts');
  // Temporada solicitada (initialSeason/season) é candidata legítima mesmo
  // se o TMDB ainda não a conhece (ex.: Lupin T4 com TMDB só até T3).
  assert.match(hook, /const requestedSeasons = \[\s*\.\.\.\(initialSeason && initialSeason > 0 \? \[initialSeason\] : \[\]\),\s*\.\.\.\(season && season > 0 \? \[season\] : \[\]\)/);
  // Catálogo verificado respondeu: só provadas + baixadas. A solicitada
  // só entra enquanto catalogSeasons é null (sincronizando/inconclusivo);
  // depois ela mantinha temporada fantasma sem fonte na gaveta.
  assert.match(hook, /const combined = Array\.from\(new Set\(\[\.\.\.catalogSeasons, \.\.\.offlineSeasons\]\)\)/);
  assert.doesNotMatch(hook, /combined = Array\.from\(new Set\(\[[^\]]*requestedSeasons/);
  // Sem catálogo ainda: só solicitadas/baixadas — lista do TMDB
  // mostrava temporada sem fonte que sumia depois (Sweetpea T2).
  assert.match(hook, /const baseList = Array\.from\(new Set\(\[\.\.\.requestedSeasons, \.\.\.offlineSeasons\]\)\)/);
  // Guard: enquanto catalogSeasons === null, não força downgrade p/ T1.
  assert.match(hook, /if \(!isOpen \|\| !isSeries \|\| catalogSeasons === null\) return;/);
  assert.match(hook, /if \(availableSeasons\.length > 0 && !availableSeasons\.includes\(season\)\)/);
});

test('formatHistoryItem (HomePage): título limpo via produção e playerUrl com season/episode', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /import \{[^}]*stripSeriesEpisodeSuffix[^}]*\} from "\.\.\/services\/playbackHistory"/);
  assert.match(home, /const cleanTitle = isSeriesItem\s*\?\s*\(stripSeriesEpisodeSuffix\(item\.title/);
  assert.match(
    home,
    /const resolvedPlayerUrl = isSeriesItem && \(item\.tmdbId \|\| item\.id\) && effectiveSeason && effectiveEpisode\s*\?\s*`https:\/\/v1\.watchplay\.shop\/tvshow\/\$\{item\.tmdbId \|\| item\.id\}\/\$\{effectiveSeason\}\/\$\{effectiveEpisode\}`/,
  );
  // E a função real produz o título esperado para o caso Lupin T4.
  assert.equal(stripSeriesEpisodeSuffix('Lupin - T4:E1 Capítulo 1'), 'Lupin');
});
