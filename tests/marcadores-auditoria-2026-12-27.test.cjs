// Auditoria de marcadores 2026-12-27 — simulações sintéticas de cada furo:
// (1) imdb_id de série só via external_ids do TMDB (não chegava ao player,
//     fontes IMDb nunca consultadas); (2) recap TheIntroDB sem end (60%);
// (3) empate 1x1 sem confidence apagava marcador bom; (4) preview
//     descartado no parse; (5) intro tardia de cold open longo (505s)
//     descartada em fonte única pelo teto fixo de 300s.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let markers;
let skip;
let tmdb;

before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({
        stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false,
      });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      try {
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
        execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
        delete require.cache[tmp];
        return require(tmp);
      } catch {
        return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
      }
    }
  };
  markers = await load('src/services/creditsMarker');
  skip = await load('src/services/introSkip');
  tmdb = await load('src/services/tmdb');
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const D = 2700; // episódio 45min
const seg = (startSec, endSec, extra = {}) => ({ startSec, endSec, ...extra });
const source = (name, segments, extra = {}) => ({
  source: name,
  segments: { intro: null, recap: null, credits: null, preview: null, ...segments },
  ...extra,
});

// ── (2) Recap sem end + intro contígua ────────────────────────────────────

test('recap sem end: parse infere end = start da intro contígua', () => {
  // Shape TheIntroDB: recap end_ms null, intro logo depois.
  const parsed = markers.parseEpisodeSegments({
    segments: [
      { type: 'recap', start_ms: 0, end_ms: null },
      { type: 'intro', start_ms: 45000, end_ms: 135000 },
    ],
  });
  assert.deepEqual(parsed.segments.recap, { startSec: 0, endSec: 45 }, 'end inferido da intro');
  const validated = markers.validateEpisodeSegments(parsed.segments, D);
  assert.deepEqual(validated.recap, { kind: 'recap', startSec: 0, endSec: 45, sourcesAgreeing: 1 });
});

test('recap sem end: intro longe (cold open no meio) não infere; sem intro, sem recap', () => {
  const far = markers.parseEpisodeSegments({
    segments: [
      { type: 'recap', start_ms: 0, end_ms: null },
      { type: 'intro', start_ms: 500000, end_ms: 590000 },
    ],
  });
  assert.equal(far.segments.recap.endSec, null, '500s de "recap" não é contiguidade');
  assert.equal(markers.validateEpisodeSegments(far.segments, 3300).recap, null);

  const alone = markers.consensusEpisodeSegments([
    source('theintrodb', { recap: seg(0, null) }),
  ], D);
  assert.equal(alone.segments.recap, null, 'sem intro contígua não há alvo exato');
});

test('recap sem end: consenso infere entre fontes diferentes', () => {
  const result = markers.consensusEpisodeSegments([
    source('theintrodb', { recap: seg(0, null) }),
    source('introdb', { intro: seg(40, 130) }),
  ], D);
  assert.deepEqual(result.segments.recap, { startSec: 0, endSec: 40 });
  assert.equal(result.sourcesAgreeing.recap, 1);
  assert.deepEqual(result.segments.intro, { startSec: 40, endSec: 130 });
});

// ── (3) Empate 1x1 sem confidence ─────────────────────────────────────────

test('empate 1x1: plausibilidade (duração típica + zona do start) decide', () => {
  // Intro típica aos 60s (fonte menor) vence "intro" aos 200s.
  const byPlausibility = markers.consensusEpisodeSegments([
    source('introdb', { intro: seg(60, 150) }),
    source('theintrodb', { intro: seg(200, 290) }),
  ], D);
  assert.deepEqual(byPlausibility.segments.intro, { startSec: 60, endSec: 150 });
  assert.equal(byPlausibility.sourcesAgreeing.intro, 1);

  // Plausibilidade igual (ambas típicas na zona): prioridade de fonte.
  const bySource = markers.consensusEpisodeSegments([
    source('introdb', { intro: seg(60, 150) }),
    source('theintrodb', { intro: seg(120, 210) }),
  ], D);
  assert.deepEqual(bySource.segments.intro, { startSec: 120, endSec: 210 }, 'TheIntroDB vence no empate plausível');
});

test('empate 1x1: confidence alta decide antes; confidence baixa não rouba', () => {
  const high = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }),
    source('skipdb', { intro: seg(505, 575, { confidence: 0.95 }) }),
  ], 3300);
  assert.deepEqual(high.segments.intro, { startSec: 505, endSec: 575 }, 'SkipDB confiante vence a plausibilidade');

  const low = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }),
    source('skipdb', { intro: seg(200, 290, { confidence: 0.2 }) }),
  ], D);
  assert.deepEqual(low.segments.intro, { startSec: 60, endSec: 150 }, 'confidence 0.2 não vence marcador plausível');
});

test('cluster insano não apaga marcador bom do cluster seguinte', () => {
  // 2 fontes concordando num start absurdo (outra versão) + 1 fonte boa.
  const result = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(900, 990) }),
    source('introdb', { intro: seg(904, 992) }),
    source('skipdb', { intro: seg(60, 150) }),
  ], D);
  assert.deepEqual(result.segments.intro, { startSec: 60, endSec: 150 });
  assert.equal(result.sourcesAgreeing.intro, 1);
});

// ── (4) Preview como segmento pulável ─────────────────────────────────────

test('preview: parse, sanidade de reta final e consenso', () => {
  const parsed = markers.parseEpisodeSegments({
    segments: [
      { type: 'intro', start_ms: 60000, end_ms: 150000 },
      { type: 'preview', start_ms: 2600000, end_ms: 2680000 },
    ],
  });
  assert.deepEqual(parsed.segments.preview, { startSec: 2600, endSec: 2680 });

  assert.ok(markers.validateSkippableSegment('preview', seg(2600, 2680), D));
  assert.equal(markers.validateSkippableSegment('preview', seg(1000, 1080), D), null, 'preview no meio não é prévia');
  assert.equal(markers.validateSkippableSegment('preview', seg(2600, null), D), null, 'sem end não pula');

  const consensus = markers.consensusEpisodeSegments([
    source('theintrodb', { preview: seg(2600, 2680), credits: seg(2520, 2600) }),
  ], D);
  assert.deepEqual(consensus.segments.preview, { startSec: 2600, endSec: 2680 });
  const validated = markers.validateEpisodeSegments(consensus.segments, D, null, consensus.sourcesAgreeing);
  assert.equal(validated.preview.kind, 'preview');
  assert.equal(validated.sourcesAgreeing.preview, 1);
});

test('preview: botão oferecido, nunca auto-pula, label e comando manual', () => {
  assert.equal(skip.skipSegmentLabel('preview'), 'Pular prévia');
  const segments = skip.mergeSkipSegments([
    { kind: 'intro', startSec: 60, endSec: 150 },
    { kind: 'preview', startSec: 2600, endSec: 2680 },
  ]);
  assert.deepEqual(segments.map((s) => s.kind), ['intro', 'preview']);

  const tracker = skip.createIntroSkipTracker('ep1');
  const obs = skip.observeIntroSkip(tracker, {
    key: 'ep1', segments, currentTime: 2620, autoSkipEnabled: true,
  });
  assert.equal(obs.activeSegment.kind, 'preview', 'botão aparece mesmo com auto-skip ligado');
  assert.equal(obs.shouldAutoSkip, false, 'prévia não auto-pula (pref é pular abertura)');
  assert.equal(tracker.offered.preview, true);

  const action = skip.resolveSkipIntroAction({ segments, currentTime: 2620, fallbackSeconds: 40 });
  assert.equal(action.type, 'segment');
  assert.equal(action.targetEndSec, 2680);
});

// ── (5) Intro tardia proporcional à duração ───────────────────────────────

test('intro tardia: 505s em episódio longo vale em fonte única; tetos seguem', () => {
  // Stranger Things: cold open longo, intro aos ~505s, episódio ~55min.
  assert.ok(markers.validateSkippableSegment('intro', seg(505, 575), 3300), '505/3300 = 15% vale');
  const single = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(505, 575) }),
  ], 3300);
  assert.deepEqual(single.segments.intro, { startSec: 505, endSec: 575 });
  assert.equal(single.sourcesAgreeing.intro, 1);

  assert.equal(markers.validateSkippableSegment('intro', seg(505, 575), 1380), null, '505s em anime de 23min não é abertura');
  assert.equal(markers.validateSkippableSegment('intro', seg(700, 790), D), null, '700/2700 = 26% continua fora');
  assert.equal(markers.validateSkippableSegment('intro', seg(650, 720), 3600), null, 'teto absoluto de 600s');
  assert.ok(markers.validateSkippableSegment('intro', seg(290, 380), 1380), 'anime segue no teto clássico de 300s');
  // Recap não afrouxou: recap tardio continua cena, não recap.
  assert.equal(markers.validateSkippableSegment('recap', seg(400, 460), D), null);
});

// ── (1) imdb_id de série via external_ids ─────────────────────────────────

test('imdb external_ids: expõe imdb_id top-level só de TV, sem sobrescrever', () => {
  const tv = tmdb.exposeTmdbImdbId({
    id: 66732, name: 'Stranger Things', overview: '', poster_path: '', backdrop_path: '',
    vote_average: 0, genres: [], external_ids: { imdb_id: 'tt4574334' },
  });
  assert.equal(tv.imdb_id, 'tt4574334');

  const movie = tmdb.exposeTmdbImdbId({ id: 1, imdb_id: 'tt0000001', external_ids: { imdb_id: 'tt9999999' } });
  assert.equal(movie.imdb_id, 'tt0000001', 'top-level existente vence');

  assert.equal(tmdb.exposeTmdbImdbId({ id: 2, external_ids: { imdb_id: null } }).imdb_id, undefined);
  assert.equal(tmdb.exposeTmdbImdbId({ id: 3, external_ids: { imdb_id: 'lixo' } }).imdb_id, undefined);
  assert.equal(tmdb.exposeTmdbImdbId(null), null);
});

test('imdb external_ids: query de detalhes TV pede external_ids; propagação até o modal', () => {
  const tmdbSrc = read('src/services/tmdb.ts');
  assert.match(tmdbSrc, /content_ratings,external_ids/, 'append external_ids em TV');
  assert.match(tmdbSrc, /exposeTmdbImdbId\(outcome\.data\)/, 'detalhes expõem imdb_id');
  assert.match(tmdbSrc, /exposeTmdbImdbId\(alt\.data\)/, 'crossDetails também');

  // DetailsPage já propagava details.imdb_id -> item.imdbId -> onPlay;
  // o furo era o campo nunca vir em série.
  assert.match(read('src/pages/DetailsPage.tsx'), /imdbId: details\.imdb_id \|\| prev\.imdbId/);

  // Modal: chamador sem imdbId (hero/continuar) usa os detalhes da série
  // que ele já busca; markerKey inclui o imdb p/ re-consultar com as
  // fontes IMDb quando ele chega.
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /const markerImdbId = imdbId \|\| \(seriesDetails/);
  assert.match(modal, /imdbId: markerImdbId \|\| null/);
  assert.match(modal, /mergeSkipSegments\(\[segments\.recap, segments\.intro, segments\.preview\]\)/);
  assert.match(modal, /kind === "preview" \? "Prévia pulada"/);

  // Skin: botão da prévia aparece mesmo com auto-skip ligado.
  assert.match(read('src/components/NetflixPlayerSkin.tsx'),
    /\(!autoSkipIntroEnabled \|\| activeSkipSegment\.kind === "preview"\)/);
});

test('imdb: com imdb_id as fontes diretas + IntroDB via servidor; cache sem IMDb não bloqueia', () => {
  const withImdb = markers.buildMarkerSourceUrls({ tmdbId: 66732, imdbId: 'tt4574334', season: 1, episode: 1, durationSec: 3300 });
  assert.deepEqual(withImdb.map((u) => u.source), ['theintrodb', 'skipdb'], 'diretas; IntroDB/IntroHater vão pelo extra via servidor');
  const without = markers.buildMarkerSourceUrls({ tmdbId: 66732, imdbId: null, season: 1, episode: 1, durationSec: 3300 });
  assert.deepEqual(without.map((u) => u.source), ['theintrodb']);

  markers.clearEpisodeSegmentsMemoryCache();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const raw = { intro: seg(505, 575), recap: null, credits: null, preview: null };
  // Consenso calculado SEM imdb (só TheIntroDB)...
  markers.writeEpisodeSegmentsCache(
    { tmdbId: 66732, imdbId: null, season: 1, episode: 1, durationSec: 3300 },
    raw, null, 1000, storage, { intro: 1, recap: 0, credits: 0, preview: 0 },
  );
  // ...não serve p/ query COM imdb (IntroDB/SkipDB ainda não foram ouvidos).
  assert.equal(markers.readEpisodeSegmentsCache(
    { tmdbId: 66732, imdbId: 'tt4574334', season: 1, episode: 1, durationSec: 3300 }, 2000, storage,
  ), undefined);
  // E o contrário reusa: entrada com IMDb serve query sem imdb.
  markers.writeEpisodeSegmentsCache(
    { tmdbId: 66732, imdbId: 'tt4574334', season: 1, episode: 1, durationSec: 3300 },
    raw, null, 3000, storage, { intro: 2, recap: 0, credits: 0, preview: 0 },
  );
  const hit = markers.readEpisodeSegmentsCache(
    { tmdbId: 66732, imdbId: null, season: 1, episode: 1, durationSec: 3300 }, 4000, storage,
  );
  assert.equal(hit.intro.startSec, 505);
});
