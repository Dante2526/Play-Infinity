const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const vm = require('node:vm');

// Prévia do scrub honesta: série só stills do episódio específico (sem
// completar com outros episódios/backdrops), filme só backdrops do título,
// e infra de storyboard real (parser WebVTT + seleção por tempo exato).

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

async function bundle(entry, platform = 'browser') {
  const build = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform,
    format: 'cjs',
    write: false,
  });
  return build.outputFiles[0].text;
}

const TMDB_BUNDLE = bundle('src/services/tmdb.ts');
const STORYBOARD_BUNDLE = bundle('src/components/player/storyboard.ts', 'node');

function loadTmdb() {
  const calls = [];
  const fetchMock = async (url) => {
    const u = String(url);
    calls.push(u);
    const json = (data, ok = true, status = 200) => ({ ok, status, json: async () => data });
    // Episódio específico: 2 stills (+ duplicado e item inválido).
    if (u.includes('/tv/555/season/1/episode/3/images')) {
      return json({ stills: [{ file_path: '/ep3-a.jpg' }, { file_path: '/ep3-b.jpg' }, { file_path: '/ep3-a.jpg' }, { file_path: null }] });
    }
    if (u.includes('/tv/555/season/1/episode/4/images')) return json({ stills: [] });
    if (u.includes('/tv/555/season/1/episode/5/images')) return json({ stills: [{ file_path: '/ep5-only.jpg' }] });
    // Outros episódios da temporada e backdrops da série: NÃO podem entrar.
    if (u.includes('/tv/555/season/1')) {
      return json({ season_number: 1, episodes: [1, 2, 3, 4].map((n) => ({ episode_number: n, still_path: `/other-ep${n}.jpg` })) });
    }
    if (u.includes('/tv/555/images')) return json({ backdrops: [{ file_path: '/series-backdrop.jpg' }] });
    if (u.includes('/tv/555?')) {
      return json({ id: 555, name: 'Série', seasons: [{ season_number: 1, episode_count: 10 }, { season_number: 2, episode_count: 8 }] });
    }
    if (u.includes('/movie/777/images')) return json({ backdrops: [{ file_path: '/movie-a.jpg' }, { file_path: '/movie-b.jpg' }] });
    // Filme com o mesmo id da série: outro título, nunca pode ser usado.
    if (u.includes('/movie/555/images')) return json({ backdrops: [{ file_path: '/wrong-title.jpg' }] });
    return json({}, false, 404);
  };
  const exportsObj = {};
  const mod = { exports: exportsObj };
  const ctx = {
    module: mod,
    exports: exportsObj,
    window: { Capacitor: { isNativePlatform: () => false }, location: { protocol: 'https:' } },
    console,
    Date,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: fetchMock,
  };
  return { calls, mod, ctx };
}

async function loadStoryboard() {
  const exportsObj = {};
  const mod = { exports: exportsObj };
  vm.runInNewContext(await STORYBOARD_BUNDLE, { module: mod, exports: exportsObj, console, URL });
  return mod.exports;
}

test('série: só stills do episódio específico, sem completar com outros episódios/backdrops', async () => {
  const { calls, mod, ctx } = loadTmdb();
  vm.runInNewContext(await TMDB_BUNDLE, ctx);

  const imgs = await mod.exports.getTimelinePreviewImages(555, 'tv', 1, 3);

  assert.deepEqual(Array.from(imgs), [
    'https://image.tmdb.org/t/p/w300/ep3-a.jpg',
    'https://image.tmdb.org/t/p/w300/ep3-b.jpg',
  ]);
  assert.ok(calls.some((u) => u.includes('/tv/555/season/1/episode/3/images')));
  assert.ok(!calls.some((u) => /\/tv\/555\/season\/1(\?|$)/.test(u)), 'não busca stills da temporada');
  assert.ok(!calls.some((u) => u.includes('/tv/555/images')), 'não busca backdrops da série');
  assert.ok(!calls.some((u) => u.includes('/movie/555/images')), 'não busca filme de mesmo id');
});

test('série sem still do episódio: fallback vazio, sem mistura', async () => {
  const { calls, mod, ctx } = loadTmdb();
  vm.runInNewContext(await TMDB_BUNDLE, ctx);

  const imgs = await mod.exports.getTimelinePreviewImages(555, 'tv', 1, 4);

  assert.deepEqual(Array.from(imgs), []);
  assert.ok(!calls.some((u) => u.includes('/tv/555/images')));
  assert.ok(!calls.some((u) => /\/tv\/555\/season\/1(\?|$)/.test(u)));
});

test('série sem temporada/episódio: vazio, nunca cai no endpoint de filme', async () => {
  const { calls, mod, ctx } = loadTmdb();
  vm.runInNewContext(await TMDB_BUNDLE, ctx);

  assert.deepEqual(Array.from(await mod.exports.getTimelinePreviewImages(555, 'tv')), []);
  assert.deepEqual(Array.from(await mod.exports.getTimelinePreviewImages(555, 'series', 1)), []);
  assert.ok(!calls.some((u) => u.includes('/images')), 'nenhuma busca de imagem sem S/E');
});

test('série com 1 still só: retorna esse still (rotulado na UI, sem fingir timeline)', async () => {
  const { mod, ctx } = loadTmdb();
  vm.runInNewContext(await TMDB_BUNDLE, ctx);

  const imgs = await mod.exports.getTimelinePreviewImages(555, 'tv', 1, 5);
  assert.deepEqual(Array.from(imgs), ['https://image.tmdb.org/t/p/w300/ep5-only.jpg']);
});

test('filme: backdrops do próprio título (ilustrativos, sem timestamp)', async () => {
  const { calls, mod, ctx } = loadTmdb();
  vm.runInNewContext(await TMDB_BUNDLE, ctx);

  const imgs = await mod.exports.getTimelinePreviewImages(777, 'movie');
  assert.deepEqual(Array.from(imgs), [
    'https://image.tmdb.org/t/p/w300/movie-a.jpg',
    'https://image.tmdb.org/t/p/w300/movie-b.jpg',
  ]);
  assert.ok(calls.some((u) => u.includes('/movie/777/images')));
});

test('UI rotula a origem da prévia ilustrativa', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // Frame real do bucket tem prioridade; sem ele, still do episódio
  // segue rotulado como ilustrativo (badge de origem preservado).
  assert.match(skin, /resolveScrubPreview\(realThumbnail, previewThumbnail\)/);
  assert.match(skin, /scrubPreview\.isIllustrative \? \(isSeries \? "Deste episódio" : "Do filme"\) : "Frame real"/);
  assert.match(skin, /isIllustrative=\{scrubPreview\.isIllustrative\}/);
  const card = read('src/components/player/ScrubPreviewCard.tsx');
  assert.match(card, /Imagem ilustrativa/);
  assert.match(card, /sprite\?: StoryboardCue/);
});

const VTT = `WEBVTT - thumbnails

NOTE gerado pelo provedor
linha ignorada

STYLE
::cue { color: lime }

00:00:00.000 --> 00:00:10.000
sprite-1.jpg#xywh=0,0,160,90

cue-2
00:00:10.000 --> 00:00:20.000 align:start
sprite-1.jpg#xywh=160,0,160,90

00:20.000 --> 00:30.500
frames/frame-3.jpg

00:00:30.500 --> 00:00:40.000
https://cdn.example.com/sprite-2.jpg#xywh=pixel:0,90,160,90

00:00:40.000 --> 00:00:40.000
invalida.jpg

00:00:50.000 --> 00:01:00.000
sprite.jpg#xywh=percent:0,0,25,25
`;

test('parser WebVTT: sprite #xywh, imagem única, relativo, NOTE/STYLE e inválidas', async () => {
  const { parseStoryboardVtt } = await loadStoryboard();
  const cues = parseStoryboardVtt(VTT, 'https://cdn.example.com/storyboard/thumbs.vtt');

  assert.equal(cues.length, 4);
  assert.deepEqual({ ...cues[0] }, {
    start: 0, end: 10, url: 'https://cdn.example.com/storyboard/sprite-1.jpg', x: 0, y: 0, w: 160, h: 90,
  });
  assert.deepEqual({ ...cues[1] }, {
    start: 10, end: 20, url: 'https://cdn.example.com/storyboard/sprite-1.jpg', x: 160, y: 0, w: 160, h: 90,
  });
  // MM:SS.mmm + imagem inteira (sem recorte), resolvida contra a base.
  assert.deepEqual({ ...cues[2] }, {
    start: 20, end: 30.5, url: 'https://cdn.example.com/storyboard/frames/frame-3.jpg',
  });
  assert.deepEqual({ ...cues[3] }, {
    start: 30.5, end: 40, url: 'https://cdn.example.com/sprite-2.jpg', x: 0, y: 90, w: 160, h: 90,
  });
  assert.deepEqual(Array.from(parseStoryboardVtt('')), []);
  assert.deepEqual(Array.from(parseStoryboardVtt('não é vtt')), []);
});

test('normalizeStoryboardCues: valida JSON, extrai #xywh, ordena e descarta inválidas', async () => {
  const { normalizeStoryboardCues } = await loadStoryboard();
  const cues = normalizeStoryboardCues([
    { start: 10, end: 20, url: 'b.jpg', x: 160, y: 0, w: 160, h: 90, sheetWidth: 1280, sheetHeight: 720 },
    { start: 0, end: 10, url: 'a.jpg#xywh=0,0,160,90' },
    { start: 20, end: 20, url: 'zero.jpg' },
    { start: 30, end: 40, url: '' },
    { start: 40, end: 50, url: 'c.jpg', x: -1, y: 0, w: 160, h: 90 },
    { start: 'x', end: 60, url: 'd.jpg' },
    null,
  ], 'https://cdn.example.com/sb/');

  assert.equal(cues.length, 2);
  assert.deepEqual({ ...cues[0] }, { start: 0, end: 10, url: 'https://cdn.example.com/sb/a.jpg', x: 0, y: 0, w: 160, h: 90 });
  assert.deepEqual({ ...cues[1] }, {
    start: 10, end: 20, url: 'https://cdn.example.com/sb/b.jpg', x: 160, y: 0, w: 160, h: 90, sheetWidth: 1280, sheetHeight: 720,
  });
  assert.deepEqual(Array.from(normalizeStoryboardCues(null)), []);
  assert.deepEqual(Array.from(normalizeStoryboardCues({})), []);
});

test('seleção por tempo exato: boundaries, gap, antes/depois e fim da última cue', async () => {
  const { parseStoryboardVtt, selectStoryboardCue } = await loadStoryboard();
  const cues = parseStoryboardVtt(VTT, 'https://cdn.example.com/storyboard/thumbs.vtt');

  assert.equal(selectStoryboardCue(cues, 0), cues[0], 'start inclusivo');
  assert.equal(selectStoryboardCue(cues, 9.999), cues[0]);
  assert.equal(selectStoryboardCue(cues, 10), cues[1], 'end exclusivo: boundary é da próxima');
  assert.equal(selectStoryboardCue(cues, 20), cues[2]);
  assert.equal(selectStoryboardCue(cues, 30.5), cues[3]);
  assert.equal(selectStoryboardCue(cues, 40), cues[3], 'fim da última cue inclusivo (hover em 100%)');
  assert.equal(selectStoryboardCue(cues, 40.001), null, 'depois do fim: sem frame');
  assert.equal(selectStoryboardCue(cues, -1), null);
  assert.equal(selectStoryboardCue(cues, NaN), null);
  assert.equal(selectStoryboardCue([], 5), null);

  const gapped = [
    { start: 10, end: 20, url: 'a.jpg' },
    { start: 30, end: 40, url: 'b.jpg' },
  ];
  assert.equal(selectStoryboardCue(gapped, 5), null, 'antes da primeira');
  assert.equal(selectStoryboardCue(gapped, 25), null, 'gap entre cues');
  assert.equal(selectStoryboardCue(gapped, 20), null, 'end exclusivo sem próxima colada');
});
