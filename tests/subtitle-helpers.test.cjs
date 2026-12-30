const test = require('node:test');
const assert = require('node:assert/strict');

let helpers;
test.before(async () => {
  helpers = await import('../server/utils/subtitleHelpers.ts');
});

test('rankSubtitleCatResults aceita títulos com ano no nome (Blade Runner 2099, 1917, 1899)', () => {
  const brResults = [
    { href: 'subs/1813/Blade.Runner.2099.S01E01.1080p.WEB.H264-CAKES-HI.html', text: 'Blade.Runner.2099.S01E01.1080p.WEB.H264-CAKES-HI' },
    { href: 'subs/9999/Blade.Runner.2049.2017.1080p.html', text: 'Blade.Runner.2049.2017.1080p' },
  ];
  const rankedBr = helpers.rankSubtitleCatResults(brResults, 'Blade Runner 2099', 'tv', '1', '1');
  assert.equal(rankedBr.length, 1);
  assert.equal(rankedBr[0].href, 'subs/1813/Blade.Runner.2099.S01E01.1080p.WEB.H264-CAKES-HI.html');

  const movie1917 = [
    { href: 'subs/1/1917.2019.1080p.BluRay.html', text: '1917.2019.1080p.BluRay' },
    { href: 'subs/2/Other.Movie.2019.html', text: 'Other.Movie.2019' },
  ];
  const ranked1917 = helpers.rankSubtitleCatResults(movie1917, '1917', 'movie', '1', '1');
  assert.equal(ranked1917.length, 1);
  assert.equal(ranked1917[0].href, 'subs/1/1917.2019.1080p.BluRay.html');
});

test('pickOpenSubtitlesV3Urls prioriza pob (PT-BR) antes de por e bloqueia hosts não confiáveis', () => {
  const urls = helpers.pickOpenSubtitlesV3Urls([
    { lang: 'eng', url: 'https://subs5.strem.io/en/download/file/1' },
    { lang: 'por', url: 'https://subs5.strem.io/en/download/file/2' },
    { lang: 'pob', url: 'https://subs5.strem.io/en/download/file/3' },
    { lang: 'pob', url: 'http://127.0.0.1/evil.srt' },
    { lang: 'pob', url: 'https://evil.example.com/sub.srt' },
  ]);
  assert.deepEqual(urls, [
    'https://subs5.strem.io/en/download/file/3',
    'https://subs5.strem.io/en/download/file/2',
  ]);
});

test('pickOpenSubtitlesV3Urls prefere WEB-DL 23.976fps sobre HDTV 25fps', () => {
  const urls = helpers.pickOpenSubtitlesV3Urls([
    { lang: 'pob', url: 'https://subs5.strem.io/en/download/file/hdtv25', subtitleFileName: 'Show.S01E01.HDTV.srt', fpsMilli: 25000 },
    { lang: 'pob', url: 'https://subs5.strem.io/en/download/file/webdl23', subtitleFileName: 'Show.S01E01.1080p.WEB-DL.srt', fpsMilli: 23976 },
  ]);
  assert.equal(urls[0], 'https://subs5.strem.io/en/download/file/webdl23');
});

test('vttParser busca binária e computeSnapOffsetToSpeech alinham fala em 1 toque', async () => {
  const vtt = await import('../src/utils/vttParser.ts');
  const cues = vtt.parseVtt(
    'WEBVTT\n\n00:00:12.000 --> 00:00:15.000\nSegunda fala\n\n00:00:05.000 --> 00:00:08.000\nPrimeira fala\n'
  );
  // Ordenado por start mesmo se o VTT veio fora de ordem
  assert.equal(cues[0].text, 'Primeira fala');
  assert.equal(vtt.findActiveSubtitleText(cues, 6.2, 0), 'Primeira fala');
  assert.equal(vtt.findActiveSubtitleText(cues, 10.5, 1.8), 'Segunda fala');
  // Ator falou "Segunda fala" em 10.2s, mas cue começava em 12.0s => snap = +1.8s
  assert.equal(vtt.computeSnapOffsetToSpeech(cues, 10.2, 0, 12), 1.8);
});

test('score: PT-BR 25fps/HDTV perde p/ PT 23.976 (penalidade acima do bônus de idioma)', () => {
  const base = 'https://subs5.strem.io/en/download/file/';
  // PT-BR 25fps WEB-DL x PT 23.976 sem release
  let urls = helpers.pickOpenSubtitlesV3Urls([
    { lang: 'pob', url: `${base}pob25`, subtitleFileName: 'Show.S01E01.WEB-DL.25fps.srt', fpsMilli: 25000 },
    { lang: 'por', url: `${base}por23976`, subtitleFileName: 'Show.S01E01.srt', fpsMilli: 23976 },
  ]);
  assert.equal(urls[0], `${base}por23976`);
  // PT-BR HDTV 23.976 x PT sem metadados
  urls = helpers.pickOpenSubtitlesV3Urls([
    { lang: 'pob', url: `${base}pobhdtv`, subtitleFileName: 'Show.S01E01.HDTV.srt', fpsMilli: 23976 },
    { lang: 'por', url: `${base}porplain`, subtitleFileName: 'Show.S01E01.srt' },
  ]);
  assert.equal(urls[0], `${base}porplain`);
  // PT-BR 23.976 WEB-DL continua vencendo PT (idioma manda sem drift)
  urls = helpers.pickOpenSubtitlesV3Urls([
    { lang: 'por', url: `${base}porweb`, subtitleFileName: 'Show.S01E01.WEB-DL.srt', fpsMilli: 23976 },
    { lang: 'pob', url: `${base}pobweb`, subtitleFileName: 'Show.S01E01.WEB-DL.srt', fpsMilli: 23976 },
  ]);
  assert.equal(urls[0], `${base}pobweb`);
  // fps parseado do nome quando o campo vem ausente + metadados p/ rótulo
  const ranked = helpers.rankOpenSubtitlesV3Entries([
    { lang: 'pob', url: `${base}nome25`, subtitleFileName: 'Show.S01E01.HDTV.25fps.srt' },
  ]);
  assert.equal(ranked[0].fpsMilli, 25000);
  assert.equal(ranked[0].release, 'HDTV');
  assert.equal(
    helpers.buildSubtitleAlternativeLabel({ source: 'opensubtitles-v3', lang: ranked[0].lang, release: ranked[0].release, fpsMilli: ranked[0].fpsMilli }),
    'PT-BR • OpenSubtitles • HDTV • 25fps',
  );
});

test('SubtitleCat: mesmo critério fps/release na busca e nos links de download', () => {
  const ranked = helpers.rankSubtitleCatResults([
    { href: 'subs/1/Show.S01E01.HDTV.25fps.html', text: 'Show.S01E01.HDTV.25fps' },
    { href: 'subs/2/Show.S01E01.1080p.WEB-DL.23.976fps.html', text: 'Show.S01E01.1080p.WEB-DL.23.976fps' },
  ], 'Show', 'tv', '1', '1');
  assert.equal(ranked[0].href, 'subs/2/Show.S01E01.1080p.WEB-DL.23.976fps.html');

  // PT 23.976 vence PT-BR 25fps também nos links .srt da página de detalhe
  const links = helpers.rankSubtitleCatDownloadLinks([
    { id: 'download_pt-BR', href: '/subs/1/show.25fps-pt-BR.srt' },
    { id: 'download_pt', href: '/subs/1/show.23.976fps-pt.srt' },
  ]);
  assert.equal(links[0].href, 'subs/1/show.23.976fps-pt.srt');
  assert.equal(links[0].lang, 'pt');
  assert.equal(links[1].fpsMilli, 25000);
  // Sem drift, PT-BR continua primeiro
  assert.deepEqual(helpers.pickSubtitleCatDownloadLinks([
    { id: 'download_pt', href: '/subs/1/show-pt.srt' },
    { id: 'download_pt-BR', href: '/subs/1/show-pt-BR.srt' },
  ]), ['subs/1/show-pt-BR.srt', 'subs/1/show-pt.srt']);
});

test('metadados de timing: último cue, assinatura de dedupe e prune de obsoletas', () => {
  const vttA = 'WEBVTT\n\n00:00:05.000 --> 00:00:08.000\nUm\n\n00:40:00.000 --> 00:40:04.500\nFim\n';
  const vttMesmaSync = 'WEBVTT\n\n00:00:05.100 --> 00:00:08.000\nOutro texto\n\n00:40:00.200 --> 00:40:04.400\nFim diferente\n';
  const vtt25 = 'WEBVTT\n\n00:00:04.800 --> 00:00:07.700\nUm\n\n00:38:22.000 --> 00:38:26.000\nFim\n';
  const stats = helpers.subtitleTimingStats(vttA);
  assert.equal(stats.cueCount, 2);
  assert.equal(stats.lastCueEndSec, 2404.5);
  assert.equal(helpers.subtitleTimingSignature(vttA), helpers.subtitleTimingSignature(vttMesmaSync));
  assert.notEqual(helpers.subtitleTimingSignature(vttA), helpers.subtitleTimingSignature(vtt25));

  // Refresh com 1 versão apaga _v2/_v3 obsoletos (não ressuscita na leitura)
  const base = { mediaType: 'tv', tmdbId: '123', season: '1', episode: '2', lang: 'pt-BR' };
  // _c2: chave versionada — cache de criterio antigo de casamento
  // (legenda de outra obra, item 24) nao e mais lido.
  assert.deepEqual(helpers.staleSubtitleAlternativeFileNames(base, 1), [
    'tv_123_s1_e2_pt-BR_c2_v2.vtt',
    'tv_123_s1_e2_pt-BR_c2_v3.vtt',
  ]);
  assert.deepEqual(helpers.staleSubtitleAlternativeFileNames(base, 3), []);
  assert.equal(helpers.subtitleAlternativeFileName(base, 0), 'tv_123_s1_e2_pt-BR_c2.vtt');
});

test('seleção por duração: último cue que encaixa vence; diferença pequena não troca', async () => {
  const sync = await import('../src/utils/subtitleSync.ts');
  // Stream 42min: alt 25fps acaba ~100s cedo demais; alt 23.976 encaixa
  const alts = [{ lastCueEndSec: 2360 }, { lastCueEndSec: 2460 }];
  assert.equal(sync.chooseSubtitleAlternativeForDuration(alts, 2520, 0), 1);
  assert.deepEqual(sync.rankSubtitleAlternativesByDuration(alts, 2520), [1, 0]);
  // Ambas dentro da tolerância de créditos: mantém a ordem do servidor
  assert.equal(sync.chooseSubtitleAlternativeForDuration(
    [{ lastCueEndSec: 2440 }, { lastCueEndSec: 2470 }], 2520, 0), 0);
  // Sem metadados na atual: não troca às cegas
  assert.equal(sync.chooseSubtitleAlternativeForDuration(
    [{}, { lastCueEndSec: 2460 }], 2520, 0), 0);
});

test('drift: escala 25->23.976 realinha o fim; auto pelo fps; snap respeita escala', async () => {
  const sync = await import('../src/utils/subtitleSync.ts');
  const vtt = await import('../src/utils/vttParser.ts');
  assert.equal(sync.subtitleScaleForMode('auto', 25000), 23.976 / 25);
  assert.equal(sync.subtitleScaleForMode('auto', 24000), 23.976 / 24);
  assert.equal(sync.subtitleScaleForMode('auto', 23976), 1);
  assert.equal(sync.subtitleScaleForMode('auto', null), 1);
  assert.equal(sync.subtitleScaleForMode('none', 25000), 1);
  assert.equal(sync.subtitleScaleForMode('25-to-23976', null), 23.976 / 25);

  // Cue final da legenda 25fps em 2400s; no stream 23.976 a fala é ~2502s
  const cues = vtt.parseVtt('WEBVTT\n\n00:40:00.000 --> 00:40:04.000\nFala final\n');
  assert.equal(vtt.findActiveSubtitleText(cues, 2503, 0), null);
  assert.equal(
    vtt.findActiveSubtitleText(cues, 2503, 0, sync.SUBTITLE_SCALE_25_TO_23976),
    'Fala final',
  );
  // Snap com escala: offset resultante alinha cue ao instante escalado
  const snapped = vtt.computeSnapOffsetToSpeech(cues, 2500, 0, 12, sync.SUBTITLE_SCALE_25_TO_23976);
  assert.ok(Math.abs((2500 * sync.SUBTITLE_SCALE_25_TO_23976 + snapped) - 2400) < 0.11);
});

test('offset por servidor e propagação de temporada só p/ offset pequeno', async () => {
  const sync = await import('../src/utils/subtitleSync.ts');
  const base = { isSeries: true, id: 123, season: 1, episode: 2, versionSuffix: '_vabc' };
  const saimo = sync.subtitleOffsetStorageKey({ ...base, serverKey: 'srv_saimo_hls' });
  const byse = sync.subtitleOffsetStorageKey({ ...base, serverKey: 'srv_byse' });
  assert.notEqual(saimo, byse);
  assert.match(saimo, /_srv_srv_saimo_hls$/);
  assert.notEqual(
    sync.subtitleSeasonOffsetStorageKey({ ...base, serverKey: 'srv_saimo_hls' }),
    sync.subtitleSeasonOffsetStorageKey({ ...base, serverKey: 'srv_byse' }),
  );
  assert.equal(sync.shouldPropagateOffsetToSeason(2.5), true);
  assert.equal(sync.shouldPropagateOffsetToSeason(-3), true);
  assert.equal(sync.shouldPropagateOffsetToSeason(12), false);
  assert.equal(sync.shouldPropagateOffsetToSeason(0), false);
  assert.equal(sync.seasonOffsetToRestore('2.5'), 2.5);
  assert.equal(sync.seasonOffsetToRestore('45'), null);
  assert.equal(sync.seasonOffsetToRestore(null), null);
});

test('servidor com legenda própria não recebe externa automática (hardsub/embutida)', async () => {
  const sync = await import('../src/utils/subtitleSync.ts');
  // AnimesDigital legendado = hardsub; desconhecido = conservador; dublado = externa livre
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_anidigital', audio: 'leg' }), true);
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_anidigital', audio: 'unknown' }), true);
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_anidigital', audio: 'dub' }), false);
  // Saimo legendado = faixa embutida; desconhecido não apaga a externa
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_saimo_hls', audio: 'leg' }), true);
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_saimo_hls', audio: 'unknown' }), false);
  // Anime direto com subtitle do provedor
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_consumet', hasEmbeddedSubtitle: true }), true);
  // Legendado genérico é só áudio original, sem PT no stream: a
  // externa auto-liga (Near, 2026-12-30).
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_byse', audio: 'leg' }), false);
  assert.equal(sync.serverProvidesOwnSubtitle({ serverKey: 'srv_byse', audio: 'dub' }), false);
});
