/**
 * Refatoração Fase 2 (modal): useSubtitleLookup, useSeasonEpisodes e
 * useProviderFileIds extraídos de VideoPlayerModal.tsx sem mudança de
 * comportamento. Wiring + invariantes dos blocos movidos; o núcleo
 * (troca de servidor/fallback/watchdogs/postMessage) permanece no modal.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const modal = read('src/components/VideoPlayerModal.tsx');
const provider = read('src/hooks/useProviderFileIds.ts');
const subtitle = read('src/hooks/useSubtitleLookup.ts');
const season = read('src/hooks/useSeasonEpisodes.ts');

test('modal chama os três hooks na ordem original dos blocos', () => {
  const iProvider = modal.indexOf('useProviderFileIds({');
  const iSubtitle = modal.indexOf('useSubtitleLookup({');
  const iSeason = modal.indexOf('useSeasonEpisodes({');
  assert.ok(iProvider > 0 && iSubtitle > iProvider && iSeason > iSubtitle);
  assert.match(modal, /import \{ useProviderFileIds \} from "\.\.\/hooks\/useProviderFileIds";/);
  assert.match(modal, /import \{ useSubtitleLookup \} from "\.\.\/hooks\/useSubtitleLookup";/);
  assert.match(modal, /import \{ useSeasonEpisodes \} from "\.\.\/hooks\/useSeasonEpisodes";/);
});

test('useProviderFileIds: chaves tv:/movie:, in-flight e anti-reuso preservados', () => {
  assert.match(provider, /`tv:\$\{lookupId\}:\$\{season\}:\$\{episode\}`/);
  assert.match(provider, /`movie:\$\{lookupId\}`/);
  assert.match(provider, /mixdropLookupInflightRef\.current\.has\(key\)/);
  assert.match(provider, /if \(!refresh && key in mixdropFileIdsRef\.current\) return mixdropFileIdsRef\.current\[key\];/);
  assert.match(provider, /findEpisode\(lookupId, s, e, refresh/);
  assert.match(provider, /findMovieByTmdbId\(lookupId, refresh/);
  // refs atualizados antes do render pros chamadores aguardando
  assert.match(provider, /mixdropFileIdsRef\.current = \{ \.\.\.mixdropFileIdsRef\.current, \[key\]: result \};/);
  assert.doesNotMatch(modal, /mixdropLookupInflightRef/);
  assert.doesNotMatch(modal, /findEpisode\(/);
});

test('useSubtitleLookup: busca PT-BR com abort, alternativas e retry', () => {
  assert.match(subtitle, /lang: "pt-BR"/);
  assert.match(subtitle, /fetch\(`\$\{apiBase\}\/api\/subtitles\?\$\{params\}`, \{ signal: controller\.signal \}\)/);
  assert.match(subtitle, /subtitleRefreshRef\.current = true;/);
  assert.match(subtitle, /handleSelectSubtitleAlternative/);
  assert.match(subtitle, /controller\.abort\(\)/);
  assert.doesNotMatch(modal, /\/api\/subtitles\?/);
});

test('useSeasonEpisodes: filtro definitivo, total por maior número e Nixplay', () => {
  assert.match(season, /eav\.verifiedFromCatalog/);
  assert.match(season, /maxEpisodeNumber\(filteredSeasonEpisodes\)/);
  assert.match(season, /nixplayTotalEpisodes > maxOther/);
  assert.match(season, /knownSeasonCounts/);
  assert.match(season, /getAvailableEpisodes\(numericId, season, totalEpCount\)/);
  assert.doesNotMatch(modal, /const filteredSeasonEpisodes = useMemo/);
  assert.doesNotMatch(modal, /const availableSeasons = useMemo/);
});

test('núcleo permanece no modal (não extraído)', () => {
  assert.match(modal, /handleServerSwitch/);
  assert.match(modal, /handleSilentFallback/);
  assert.match(modal, /handlePlayerWindowMessages/);
  assert.match(modal, /prepareStartup/);
});
