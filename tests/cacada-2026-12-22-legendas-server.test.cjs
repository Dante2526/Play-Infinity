const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Caçada 2026-12-22 — legendas servidor: itens 24 (obra errada), 25 (cache
// HTTP velho no refresh), 26 (escrita não atômica), 27 (forced/parcial),
// 32 (deadline servidor x cliente 15s), 40 (pt-PT como PT-BR).
let helpers;
test.before(async () => {
  helpers = await import('../server/utils/subtitleHelpers.ts');
});

const routeSrc = () => fs.readFileSync(
  path.join(__dirname, '..', 'server', 'routes', 'subtitlesRoutes.ts'), 'utf-8');

// ---- 24: casamento por obra (ano/região/episódio) -------------------------

test('24 filme: remake de outro ano é rejeitado, ano certo vence sem-ano', () => {
  const items = [
    { href: 'subs/1/Dune.1984.1080p.BluRay.html', text: 'Dune.1984.1080p.BluRay' },
    { href: 'subs/2/Dune.1080p.WEB-DL.html', text: 'Dune.1080p.WEB-DL' },
    { href: 'subs/3/Dune.2021.1080p.WEB-DL.html', text: 'Dune.2021.1080p.WEB-DL' },
  ];
  const ranked = helpers.rankSubtitleCatResults(
    items, 'Dune', 'movie', '1', '1', { year: 2021, regions: ['US'] });
  assert.deepEqual(ranked.map((r) => r.href), [
    'subs/3/Dune.2021.1080p.WEB-DL.html',
    'subs/2/Dune.1080p.WEB-DL.html',
  ]);
  // Só o remake disponível = nenhuma (não serve obra errada)
  assert.equal(helpers.rankSubtitleCatResults(
    [items[0]], 'Dune', 'movie', '1', '1', { year: 2021, regions: ['US'] }).length, 0);
  // ±1 ano (festival x lançamento) continua aceito
  assert.equal(helpers.rankSubtitleCatResults(
    [{ href: 'a', text: 'Dune.2020.1080p.WEB-DL' }], 'Dune', 'movie', '1', '1',
    { year: 2021, regions: ['US'] }).length, 1);
  // Continuação numerada é outra obra mesmo com ano plausível
  assert.equal(helpers.rankSubtitleCatResults(
    [{ href: 'a', text: 'Dune.Part.Two.2024.1080p.WEB-DL' }], 'Dune', 'movie', '1', '1',
    { year: 2021, regions: ['US'] }).length, 0);
});

test('24 série: homônima de outro país rejeitada; região certa vence sem-região', () => {
  const items = [
    { href: 'uk', text: 'The.Office.UK.S01E01.1080p.WEB-DL' },
    { href: 'plain', text: 'The.Office.S01E01.1080p.WEB-DL' },
    { href: 'us', text: 'The.Office.US.S01E01.1080p.WEB-DL' },
    { href: 'wrong-ep', text: 'The.Office.US.S01E02.1080p.WEB-DL' },
  ];
  const ranked = helpers.rankSubtitleCatResults(
    items, 'The Office', 'tv', '1', '1', { year: 2005, regions: ['US'] });
  assert.deepEqual(ranked.map((r) => r.href), ['us', 'plain']);
  // Alvo é a britânica: US fora, UK primeiro
  const rankedUk = helpers.rankSubtitleCatResults(
    items, 'The Office', 'tv', '1', '1', { year: 2001, regions: ['GB'] });
  assert.equal(rankedUk[0].href, 'uk');
  assert.ok(!rankedUk.some((r) => r.href === 'us'));
});

test('24 série: ano anterior à estreia rejeitado, ano da temporada penalizado', () => {
  const items = [
    { href: 'old', text: 'Charmed.1998.S01E01.HDTV' },
    { href: 'season-year', text: 'Charmed.2019.S01E01.1080p.WEB-DL' },
    { href: 'exact', text: 'Charmed.2018.S01E01.1080p.WEB-DL' },
    { href: 'plain', text: 'Charmed.S01E01.1080p.WEB-DL' },
  ];
  const ranked = helpers.rankSubtitleCatResults(
    items, 'Charmed', 'tv', '1', '1', { year: 2018, regions: ['US'] });
  assert.deepEqual(ranked.map((r) => r.href), ['exact', 'plain', 'season-year']);
});

test('24 identidade TMDB + query de filme com ano; cache versionado orfana o antigo', () => {
  const id = helpers.subtitleWorkIdentity({
    release_date: '2021-10-22', production_countries: [{ iso_3166_1: 'US' }], runtime: 155,
  }, 'movie');
  assert.deepEqual(id, { year: 2021, regions: ['US'], runtimeMin: 155 });
  const tvId = helpers.subtitleWorkIdentity({
    first_air_date: '2005-03-24', origin_country: ['US'], episode_run_time: [22],
  }, 'tv');
  assert.deepEqual(tvId, { year: 2005, regions: ['US'], runtimeMin: 22 });

  assert.deepEqual(
    helpers.buildSubtitleSearchQueries(
      { original_title: 'Dune', title: 'Dune', release_date: '2021-10-22' }, 'movie', '1', '1'),
    ['Dune 2021']);
  // Série mantém SxxExx sem ano (não esconde release sem ano)
  assert.deepEqual(
    helpers.buildSubtitleSearchQueries(
      { original_name: 'The Office', name: 'The Office', first_air_date: '2005-03-24' }, 'tv', '1', '1'),
    ['The Office S01E01']);

  const base = { mediaType: 'movie', tmdbId: '438631', season: '1', episode: '1', lang: 'pt-BR' };
  assert.equal(helpers.subtitleAlternativeFileName(base, 0),
    `movie_438631_s1_e1_pt-BR_c${helpers.SUBTITLE_CACHE_VERSION}.vtt`);
  assert.notEqual(helpers.subtitleAlternativeFileName(base, 0), 'movie_438631_s1_e1_pt-BR.vtt');
  assert.deepEqual(helpers.staleSubtitleAlternativeFileNames(base, 1), [
    `movie_438631_s1_e1_pt-BR_c${helpers.SUBTITLE_CACHE_VERSION}_v2.vtt`,
    `movie_438631_s1_e1_pt-BR_c${helpers.SUBTITLE_CACHE_VERSION}_v3.vtt`,
  ]);
});

// ---- 25/26: refresh sem cache velho + escrita atômica --------------------

test('25 URL versionada e ETag mudam quando o arquivo é regravado', () => {
  const v1 = helpers.subtitleCacheContentVersion(1_700_000_000_000, 50_000);
  const v2 = helpers.subtitleCacheContentVersion(1_700_000_060_000, 50_000);
  assert.notEqual(v1, v2);
  assert.equal(helpers.subtitleKeyUrl('movie_1_s1_e1_pt-BR_c2.vtt', v1),
    `/api/subtitle-file?key=movie_1_s1_e1_pt-BR_c2.vtt&v=${v1}`);
  assert.notEqual(helpers.subtitleFileEtag(1_700_000_000_000, 50_000),
    helpers.subtitleFileEtag(1_700_000_060_000, 50_000));

  const route = routeSrc();
  assert.match(route, /Cache-Control", "public, no-cache"/, 'subtitle-file revalida');
  assert.doesNotMatch(route, /Cache-Control", "public, max-age=86400"/, 'sem 24h de cache velho');
  assert.match(route, /if-none-match/, 'ETag com 304');
  assert.match(route, /res\.setHeader\("Cache-Control", "no-store"\)/, 'JSON do lookup sem cache HTTP');
  assert.match(route, /buildSubtitleKeyUrl\(k, p\)/, 'URL com versão de conteúdo');
});

test('26 escrita do cache é atômica (tmp no mesmo dir + rename)', () => {
  const route = routeSrc();
  assert.match(route, /function writeFileAtomicSync/);
  assert.match(route, /fs\.writeFileSync\(tmpPath, content/);
  assert.match(route, /fs\.renameSync\(tmpPath, targetPath\)/);
  // Nenhuma escrita direta no caminho final do cache
  assert.doesNotMatch(route, /fs\.writeFileSync\(p, track\.vtt/);
  assert.doesNotMatch(route, /fs\.writeFileSync\(subtitleMetaPath\(p\)/);
  assert.match(route, /writeFileAtomicSync\(p, track\.vtt\)/);
  assert.match(route, /writeFileAtomicSync\(subtitleMetaPath\(p\)/);
});

// ---- 27: forced/parcial penalizado e sinalizado --------------------------

test('27 forced perde p/ qualquer completa nas duas fontes e vem sinalizado', () => {
  const base = 'https://subs5.strem.io/en/download/file/';
  const ranked = helpers.rankOpenSubtitlesV3Entries([
    { lang: 'pob', url: `${base}forced`, subtitleFileName: 'Show.S01E01.WEB-DL.forced.srt', fpsMilli: 23976 },
    { lang: 'por', url: `${base}full25`, subtitleFileName: 'Show.S01E01.HDTV.srt', fpsMilli: 25000 },
  ]);
  assert.equal(ranked[0].url, `${base}full25`, 'completa PT 25fps/HDTV vence forced PT-BR perfeita');
  assert.equal(ranked[1].forced, true);
  // Campo forced declarado sem nome correspondente também penaliza
  const declared = helpers.rankOpenSubtitlesV3Entries([
    { lang: 'pob', url: `${base}a`, subtitleFileName: 'Show.srt', forced: true },
    { lang: 'por', url: `${base}b`, subtitleFileName: 'Show.srt' },
  ]);
  assert.equal(declared[0].url, `${base}b`);
  assert.equal(declared[1].forced, true);

  const links = helpers.rankSubtitleCatDownloadLinks([
    { id: 'download_pt-BR', href: '/subs/1/show.forced-pt-BR.srt' },
    { id: 'download_pt', href: '/subs/1/show-pt.srt' },
  ]);
  assert.equal(links[0].href, 'subs/1/show-pt.srt');
  assert.equal(links[1].forced, true);

  // Busca SubtitleCat: resultado forced não empata com o completo
  const results = helpers.rankSubtitleCatResults([
    { href: 'forced', text: 'Show.S01E01.1080p.WEB-DL.Forced' },
    { href: 'full', text: 'Show.S01E01.1080p.WEB-DL' },
  ], 'Show', 'tv', '1', '1');
  assert.equal(results[0].href, 'full');

  assert.equal(helpers.detectSubtitleForced('movie.signs.songs.srt'), true);
  assert.equal(helpers.detectSubtitleForced('movie.WEB-DL.srt'), false);
  assert.match(helpers.buildSubtitleAlternativeLabel(
    { source: 'subtitlecat', lang: 'pt-BR', forced: true }), /Forçada\/parcial/);
});

test('27 parcial por cobertura: último cue antes da metade do runtime', () => {
  assert.equal(helpers.isSubtitlePartialCoverage(1200, 120), true); // 20min de 2h
  assert.equal(helpers.isSubtitlePartialCoverage(6600, 120), false);
  assert.equal(helpers.isSubtitlePartialCoverage(1200, null), false, 'sem runtime não afirma');
  assert.equal(helpers.isSubtitlePartialCoverage(null, 120), false);
  assert.match(helpers.buildSubtitleAlternativeLabel(
    { source: 'opensubtitles-v3', lang: 'pt-BR', partial: true }), /Parcial/);

  const route = routeSrc();
  assert.match(route, /completenessRank/, 'ordenação completa > parcial > forced');
  assert.match(route, /!collectedTracks\.some\(\(t\) => !t\.forced\)/,
    'SubtitleCat roda quando OpenSubtitles só trouxe forced');
  assert.match(route, /forced: track\.forced === true/, 'forced persiste no sidecar');
});

// ---- 32: deadline servidor cabe no cliente -------------------------------

test('32 deadline do servidor (12s) cabe no cliente (15s) com parcial honesto', () => {
  const route = routeSrc();
  const m = route.match(/SUBTITLE_LOOKUP_DEADLINE_MS = (\d+)/);
  assert.ok(m, 'deadline exportado');
  assert.ok(Number(m[1]) < 15_000, `servidor ${m[1]}ms < cliente 15000ms`);
  assert.ok(Number(m[1]) >= 10_000, 'prazo útil p/ cascata TMDB+fontes');
  assert.match(route, /partial: true/, 'resposta parcial honesta quando coleta é cortada');
  assert.match(route, /recordSubtitleMiss\(cacheKey, reason, "transient"\)/,
    'TMDB lento = miss transitório, não 500/definitivo');
});

// ---- 40: pt-PT não é PT-BR ------------------------------------------------

test('40 pt-PT provado rotula PT-PT; variante desconhecida rotula PT', () => {
  const base = 'https://subs5.strem.io/en/download/file/';
  const ranked = helpers.rankOpenSubtitlesV3Entries([
    { lang: 'pt-pt', url: `${base}ptpt`, subtitleFileName: 'Show.WEB-DL.srt' },
    { lang: 'por', url: `${base}por`, subtitleFileName: 'Show.WEB-DL.srt' },
    { lang: 'pob', url: `${base}pob`, subtitleFileName: 'Show.WEB-DL.srt' },
  ]);
  assert.deepEqual(ranked.map((r) => r.lang), ['pt-BR', 'pt', 'pt-PT']);
  assert.equal(helpers.buildSubtitleAlternativeLabel(
    { source: 'opensubtitles-v3', lang: 'pt-PT' }), 'PT-PT • OpenSubtitles');
  assert.equal(helpers.buildSubtitleAlternativeLabel(
    { source: 'opensubtitles-v3', lang: 'pt' }), 'PT • OpenSubtitles');
  assert.equal(helpers.buildSubtitleAlternativeLabel({ source: '' }), 'Legenda',
    'sem metadado não inventa PT-BR');

  const links = helpers.rankSubtitleCatDownloadLinks([
    { id: 'download_pt-PT', href: '/subs/1/show-pt-PT.srt' },
    { id: 'download_pt', href: '/subs/1/show-pt.srt' },
    { id: 'download_pt-BR', href: '/subs/1/show-pt-BR.srt' },
  ]);
  assert.deepEqual(links.map((l) => l.lang), ['pt-BR', 'pt', 'pt-PT']);

  const route = routeSrc();
  assert.match(route, /lang: orderedTracks\[0\]\.lang/, 'resposta carrega lang real');
  assert.match(route, /\.\.\.\(track\.lang \? \{ lang: track\.lang \} : \{\}\)/,
    'alternativa carrega lang real');
});
