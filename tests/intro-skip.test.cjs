// "Pular abertura/recap" padrão Netflix: sanidade intro/recap, consenso
// multi-fonte (TheIntroDB/IntroDB.app/SkipDB, fetch mockado; PublicMetaDB removido: 401+CORS)
// — sem rede), botão só dentro do segmento, pulo pro end exato,
// anti-seek, auto-skip desligado por padrão e wiring voz/tecla/modal.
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
let prefs;
let layout;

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
        // Sem node_modules: bun empacota (resolve imports relativos).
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
  prefs = await load('src/utils/playerPrefs');
  layout = await load('src/components/player/skipButtonLayout');
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const D = 2700; // episódio 45min
const seg = (startSec, endSec, extra = {}) => ({ startSec, endSec, ...extra });
const source = (name, segments, extra = {}) => ({
  source: name,
  segments: { intro: null, recap: null, credits: null, ...segments },
  ...extra,
});

// ── Sanidade intro/recap (fonte única = sanidade dura) ────────────────────

test('sanidade intro/recap: válido passa; tarde/longo/end fora/divergente caem', () => {
  assert.deepEqual(
    markers.validateSkippableSegment('intro', seg(60, 150), D),
    { kind: 'intro', startSec: 60, endSec: 150 },
  );
  assert.ok(markers.validateSkippableSegment('recap', seg(0, 45), D), 'recap no segundo 0');
  // Intro tardia proporcional (cold open longo, auditoria 2026-12-27):
  // 400s em 45min (15%) vale; 700s (26%) continua fora.
  assert.ok(markers.validateSkippableSegment('intro', seg(400, 490), D), 'intro tardia proporcional vale');
  assert.equal(markers.validateSkippableSegment('intro', seg(700, 790), D), null, 'start tarde demais (>20% da duração)');
  assert.equal(markers.validateSkippableSegment('intro', seg(200, 240), 600), null, 'start >25% de episódio curto');
  assert.equal(markers.validateSkippableSegment('intro', seg(60, 400), D), null, 'segmento longo demais (>300s)');
  assert.equal(markers.validateSkippableSegment('intro', seg(60, 63), D), null, 'segmento curto demais (<5s)');
  assert.equal(markers.validateSkippableSegment('intro', seg(60, D + 10), D), null, 'end além da duração');
  assert.equal(markers.validateSkippableSegment('intro', seg(60, null), D), null, 'sem end não há alvo exato');
  assert.equal(markers.validateSkippableSegment('intro', seg(150, 60), D), null, 'end antes do start');
  assert.equal(
    markers.validateSkippableSegment('intro', seg(60, 150), D, 1800_000),
    null, 'duration_ms da resposta divergente = outro corte',
  );
  assert.ok(markers.validateSkippableSegment('intro', seg(60, 150), D, 2750_000), 'divergência pequena ok');
  assert.equal(markers.validateSkippableSegment('intro', seg(60, 150), NaN), null);
});

// ── Parse/normalização por fonte ──────────────────────────────────────────

test('parse tolerante: ms, segundos, outro->credits, post-credits ignorado, confidence', () => {
  // TheIntroDB/SkipDB/PublicMetaDB: ms, tipado.
  const a = markers.parseEpisodeSegments({
    duration_ms: 2700000,
    segments: [
      { type: 'recap', start_ms: 0, end_ms: 45000 },
      { type: 'intro', start_ms: 454196, end_ms: 572656 },
      { type: 'outro', start_ms: 2600000, end_ms: 2700000, confidence: 0.92 },
      { type: 'post-credits', start_ms: 2650000, end_ms: 2680000 },
      { type: 'preview', start_ms: 2680000, end_ms: 2700000 },
    ],
  });
  assert.equal(a.segments.recap.startSec, 0);
  assert.equal(a.segments.intro.startSec, 454.196);
  assert.equal(a.segments.credits.startSec, 2600, 'outro vira credits; post-credits não rouba o lugar');
  assert.equal(a.segments.credits.confidence, 0.92);
  assert.deepEqual(a.segments.preview, { startSec: 2680, endSec: 2700 }, 'preview é segmento pulável (auditoria 2026-12-27)');

  // IntroDB.app: segundos, nomeado.
  const b = markers.parseEpisodeSegments({
    intro: { start_sec: 62, end_sec: 148 },
    recap: [{ start_sec: 0, end_sec: 40 }],
    outro: { start_sec: 2595, end_sec: 2700 },
  });
  assert.deepEqual(b.segments.intro, { startSec: 62, endSec: 148 });
  assert.equal(b.segments.credits.startSec, 2595);

  // SkipDB sem match é ignorado; confidence percentual normaliza.
  const c = markers.parseEpisodeSegments({
    segments: [
      { type: 'intro', start_ms: 60000, end_ms: 150000, confidence: 87, match: true },
      { type: 'recap', start_ms: 0, end_ms: 40000, match: false },
    ],
  });
  assert.equal(c.segments.intro.confidence, 0.87);
  assert.equal(c.segments.recap, null);
  // TheIntroDB: start_ms null = segmento desde o início (Black Clover
  // TMDB T2E1 intro null->65030); sem isso o episódio perdia o botão.
  const d = markers.parseEpisodeSegments({
    intro: [{ start_ms: null, end_ms: 65030 }],
    credits: [{ start_ms: 1339291, end_ms: null }],
  });
  assert.deepEqual(d.segments.intro, { startSec: 0, endSec: 65.03 });
  assert.equal(d.segments.credits.startSec, 1339.291);
  assert.equal(markers.parseEpisodeSegments({ segments: [] }), null);
  assert.equal(markers.parseEpisodeSegments('lixo'), null);
});

test('URLs das fontes: TMDB sempre, IMDb quando houver', () => {
  const both = markers.buildMarkerSourceUrls({ tmdbId: 124364, imdbId: 'tt1234567', season: 1, episode: 1, durationSec: D });
  assert.deepEqual(both.map((s) => s.source), ['theintrodb', 'skipdb'], 'IntroDB saiu das diretas: via servidor (extra)');
  assert.match(both[0].url, /api\.theintrodb\.org\/v4\/media\?tmdb_id=124364&season=1&episode=1&duration_ms=2700000/);
  assert.match(both[1].url, /api\.skipdb\.tv\/api\/segments\?imdb_id=tt1234567&season=1&episode=1&duration=2700/);
  assert.ok(!both.some((s) => s.url.includes('api.introdb.app')), 'IntroDB direto era bloqueado por CORS: só via /api/skip-markers/introdb');
  assert.ok(!both.some((s) => s.url.includes('publicmetadb')), 'PublicMetaDB fora: 401 sem API key + CORS vermelho');

  const tmdbOnly = markers.buildMarkerSourceUrls({ tmdbId: 1, season: 2, episode: 3, durationSec: D });
  assert.deepEqual(tmdbOnly.map((s) => s.source), ['theintrodb']);
  const imdbOnly = markers.buildMarkerSourceUrls({ imdbId: 'tt7654321', season: 2, episode: 3, durationSec: D });
  assert.deepEqual(imdbOnly.map((s) => s.source), ['theintrodb', 'skipdb']);
  assert.match(imdbOnly[0].url, /imdb_id=tt7654321/);
  assert.deepEqual(markers.buildMarkerSourceUrls({ season: 1, episode: 1, durationSec: D }), []);
});

// ── Consenso ──────────────────────────────────────────────────────────────

test('consenso: 2 fontes concordando usa mediana; outlier é descartado', () => {
  const result = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }),
    source('introdb', { intro: seg(64, 148) }),
    source('skipdb', { intro: seg(300, 390) }), // outlier divergente
  ], D);
  assert.deepEqual(result.segments.intro, { startSec: 62, endSec: 149 }, 'mediana dos concordantes');
  assert.equal(result.sourcesAgreeing.intro, 2);

  // 3 concordantes: mediana resiste ao valor torto dentro do cluster.
  const three = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }),
    source('introdb', { intro: seg(61, 151) }),
    source('skipdb', { intro: seg(69, 159) }),
  ], D);
  assert.equal(three.segments.intro.startSec, 61);
  assert.equal(three.sourcesAgreeing.intro, 3);
});

test('consenso: fonte única só com sanidade dura; cluster relaxa com limite', () => {
  // Única e sã: vale (comportamento credits/intro de hoje preservado).
  const single = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150), credits: seg(2600, 2700) }),
  ], D);
  assert.deepEqual(single.segments.intro, { startSec: 60, endSec: 150 });
  assert.equal(single.sourcesAgreeing.intro, 1);
  assert.ok(single.segments.credits);

  // Única e insã (start 700s em 45min): cai.
  const singleBad = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(700, 790) }),
  ], D);
  assert.equal(singleBad.segments.intro, null);
  assert.equal(singleBad.sourcesAgreeing.intro, 0);

  // Duas concordando no start 400s (cold open longo): consenso vale.
  const agreedLate = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(400, 490) }),
    source('publicmetadb', { intro: seg(404, 492) }),
  ], D);
  assert.equal(agreedLate.segments.intro.startSec, 402);
  assert.equal(agreedLate.sourcesAgreeing.intro, 2);

  // Nem consenso salva absurdo (start além do relaxado).
  const agreedAbsurd = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(900, 990) }),
    source('publicmetadb', { intro: seg(904, 992) }),
  ], D);
  assert.equal(agreedAbsurd.segments.intro, null);
});

test('consenso: empate decide confiança/plausibilidade (não apaga marcador)', () => {
  // 1v1 divergente sem confiança: plausibilidade decide (intro típica
  // aos 60s vence a dos 200s) — antes virava sem marcador.
  const divergent = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }),
    source('introdb', { intro: seg(200, 290) }),
  ], D);
  assert.deepEqual(divergent.segments.intro, { startSec: 60, endSec: 150 });
  assert.equal(divergent.sourcesAgreeing.intro, 1);

  // 1v1 com confiança do SkipDB: cluster confiante vence.
  const byConfidence = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(200, 290) }),
    source('skipdb', { intro: seg(60, 150, { confidence: 0.95 }) }),
  ], D);
  assert.deepEqual(byConfidence.segments.intro, { startSec: 60, endSec: 150 });
  assert.equal(byConfidence.sourcesAgreeing.intro, 1);

  // 2v2 divergente sem confiança comparável: plausibilidade decide.
  const tied22 = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }),
    source('publicmetadb', { intro: seg(62, 152) }),
    source('introdb', { intro: seg(200, 290) }),
    source('skipdb', { intro: seg(202, 292) }),
  ], D);
  assert.equal(tied22.segments.intro.startSec, 61);
  assert.equal(tied22.sourcesAgreeing.intro, 2);

  // Fonte com duration_ms de outro corte é descartada inteira.
  const wrongCut = markers.consensusEpisodeSegments([
    source('theintrodb', { intro: seg(60, 150) }, { responseDurationMs: 1800_000 }),
    source('introdb', { intro: seg(200, 290) }),
  ], D);
  assert.deepEqual(wrongCut.segments.intro, { startSec: 200, endSec: 290 }, 'sobra a fonte do corte certo');
});

test('consenso: credits/outro também por consenso, mediana do start', () => {
  const result = markers.consensusEpisodeSegments([
    source('theintrodb', { credits: seg(2600, 2700) }),
    source('introdb', { credits: seg(2594, 2700) }), // outro normalizado no parse
    source('skipdb', { credits: seg(2400, 2700) }), // outlier (cena final, não créditos)
  ], D);
  assert.equal(result.segments.credits.startSec, 2597);
  assert.equal(result.sourcesAgreeing.credits, 2);
});

// ── Fetch paralelo + cache do consenso (mock, sem rede) ──────────────────

test('fetch: fontes em paralelo, uma fora do ar não derruba as outras; cache do consenso', async () => {
  markers.clearEpisodeSegmentsMemoryCache();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    if (url.includes('introdb.app')) throw new Error('fonte fora do ar');
    if (url.includes('theintrodb')) {
      return { ok: true, json: async () => ({ segments: [{ type: 'intro', start_ms: 60000, end_ms: 150000 }, { type: 'credits', start_ms: 2600000, end_ms: 2700000 }] }) };
    }
    if (url.includes('skipdb')) {
      return { ok: true, json: async () => ({ segments: [{ type: 'intro', start_ms: 62000, end_ms: 149000, confidence: 0.9 }] }) };
    }
    throw new Error(`url inesperada ${url}`);
  };
  const query = { tmdbId: 42, imdbId: 'tt1234567', season: 1, episode: 2, durationSec: D };
  const result = await markers.fetchEpisodeSegments(query, { fetcher, storage, now: 1000 });
  assert.equal(calls.length, 6, '6 fontes consultadas (3 diretas + AniSkip/PublicMetaDB/IntroHater via servidor)');
  assert.deepEqual(result.intro, { kind: 'intro', startSec: 61, endSec: 149.5, sourcesAgreeing: 2 });
  assert.equal(result.credits.startSec, 2600);
  assert.equal(result.sourcesAgreeing.credits, 1);

  const again = await markers.fetchEpisodeSegments(query, { fetcher, storage, now: 2000 });
  assert.equal(calls.length, 6, 'segunda leitura vem do cache do consenso');
  assert.deepEqual(again.intro, result.intro);

  // Cache guarda sourcesAgreeing (telemetria em buckets, sem ids).
  const stored = JSON.parse([...store.values()][0]);
  const entry = Object.values(stored)[0];
  assert.equal(entry.sourcesAgreeing.intro, 2);
  assert.equal(entry.sourcesAgreeing.credits, 1);
});

test('fetch: todas as fontes falhando = vazio silencioso SEM cache negativo (transitório)', async () => {
  markers.clearEpisodeSegmentsMemoryCache();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  let calls = 0;
  const fetcher = async () => { calls++; throw new Error('rede fora'); };
  const query = { tmdbId: 43, season: 1, episode: 1, durationSec: D };
  const result = await markers.fetchEpisodeSegments(query, { fetcher, storage, now: 1000 });
  assert.equal(result.intro, null);
  assert.equal(result.credits, null);
  assert.equal(calls, 3, 'TMDB: theintrodb + 2 extras via servidor');
  await markers.fetchEpisodeSegments(query, { fetcher, storage, now: 2000 });
  assert.equal(calls, 6, 'falha transitória não grava negativo de 7d: tenta de novo');
});

// ── Botão/anti-seek/auto-skip (tracker puro) ─────────────────────────────

const introSeg = { kind: 'intro', startSec: 60, endSec: 150, sourcesAgreeing: 2 };
const recapSeg = { kind: 'recap', startSec: 0, endSec: 45, sourcesAgreeing: 2 };
const observe = (tracker, currentTime, extra = {}) => skip.observeIntroSkip(tracker, {
  key: 'ep1', segments: [recapSeg, introSeg], currentTime, autoSkipEnabled: false, ...extra,
});

test('botão só dentro do segmento; fora dele some; rótulo por tipo', () => {
  const tracker = skip.createIntroSkipTracker();
  assert.equal(observe(tracker, 10).activeSegment.kind, 'recap');
  assert.equal(skip.skipSegmentLabel('recap'), 'Pular recap');
  assert.equal(observe(tracker, 50).activeSegment, null, 'entre recap e intro: sem botão');
  assert.equal(observe(tracker, 60).activeSegment.kind, 'intro');
  assert.equal(skip.skipSegmentLabel('intro'), 'Pular abertura');
  assert.equal(observe(tracker, 149.5).activeSegment, null, 'folga final de 1s: não pisca no fim');
  assert.equal(observe(tracker, 150).activeSegment, null);
});

test('pulo manual mira o end exato; sem marcador mantém o genérico', () => {
  assert.deepEqual(
    skip.resolveSkipIntroAction({ segments: [recapSeg, introSeg], currentTime: 100, fallbackSeconds: 40 }),
    { type: 'segment', segment: introSeg, targetEndSec: 150 },
  );
  assert.deepEqual(
    skip.resolveSkipIntroAction({ segments: [], currentTime: 100, fallbackSeconds: 40 }),
    { type: 'generic', seconds: 40 },
    'sem marcador: salto genérico atual preservado',
  );
  assert.deepEqual(
    skip.resolveSkipIntroAction({ segments: [introSeg], currentTime: 500, fallbackSeconds: 40 }),
    { type: 'generic', seconds: 40 },
    'fora do segmento: genérico',
  );
});

test('anti-seek: voltou pra dentro depois de passar/pular não rearma botão nem auto', () => {
  // Assistiu além e voltou manualmente pra dentro da intro.
  const t1 = skip.createIntroSkipTracker();
  observe(t1, 100); // botão oferecido
  const dismissed = observe(t1, 200); // passou do end sem pular
  assert.deepEqual(dismissed.dismissedSegments, ['intro']);
  assert.equal(observe(t1, 100).activeSegment, null, 'voltou: sem botão de novo');
  assert.equal(observe(t1, 100, { autoSkipEnabled: true }).shouldAutoSkip, false, 'voltou: sem auto-skip');
  // Comando manual explícito dentro do segmento continua exato.
  assert.equal(observe(t1, 100).insideSegment.kind, 'intro');

  // Pulou (settled) e voltou: idem.
  const t2 = skip.createIntroSkipTracker();
  observe(t2, 100);
  skip.markIntroSkipSettled(t2, ['intro']);
  assert.equal(observe(t2, 100).activeSegment, null);
  assert.deepEqual(observe(t2, 200).dismissedSegments, [], 'pulado não conta como dismissed');

  // Retomada além do segmento: seek pra dentro depois não oferece.
  const t3 = skip.createIntroSkipTracker();
  observe(t3, 1200);
  assert.equal(observe(t3, 100).activeSegment, null);

  // Marcador chegou atrasado, já depois de passar e voltar: maxTime assenta.
  const t4 = skip.createIntroSkipTracker();
  skip.observeIntroSkip(t4, { key: 'ep1', segments: [], currentTime: 200, autoSkipEnabled: false });
  assert.equal(observe(t4, 100).activeSegment, null);

  // Troca de episódio reseta.
  const next = skip.observeIntroSkip(t4, { key: 'ep2', segments: [introSeg], currentTime: 100, autoSkipEnabled: false });
  assert.equal(next.activeSegment.kind, 'intro');
});

test('auto-skip: desligado por padrão; ligado pula uma vez e encadeia recap->intro', () => {
  // Pref padrão desligada (Netflix mostra botão, não pula sozinho).
  assert.equal(prefs.DEFAULT_PLAYER_PREFS.autoSkipIntro, false);
  assert.equal(prefs.normalizePlayerPrefs({}).autoSkipIntro, false);
  assert.equal(prefs.normalizePlayerPrefs({ autoSkipIntro: 'sim' }).autoSkipIntro, false);
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  prefs.updatePlayerPrefs({ autoSkipIntro: true }, storage);
  assert.equal(prefs.loadPlayerPrefs(storage).autoSkipIntro, true, 'pref persiste');

  // Desligado: só botão, nunca auto.
  const off = skip.createIntroSkipTracker();
  const offObs = observe(off, 100);
  assert.equal(offObs.shouldAutoSkip, false);
  assert.equal(offObs.activeSegment.kind, 'intro');

  // Ligado entrando no recap contíguo à intro: um seek até o fim da intro.
  const contiguous = [
    { kind: 'recap', startSec: 0, endSec: 45 },
    { kind: 'intro', startSec: 45, endSec: 135 },
  ];
  const on = skip.createIntroSkipTracker();
  const onObs = skip.observeIntroSkip(on, { key: 'ep1', segments: contiguous, currentTime: 10, autoSkipEnabled: true });
  assert.equal(onObs.shouldAutoSkip, true);
  assert.deepEqual(onObs.autoSkipTarget, { targetEndSec: 135, kinds: ['recap', 'intro'] });
  // Skin assenta ao pular: tick seguinte (status ainda dentro) não repete.
  skip.markIntroSkipSettled(on, onObs.autoSkipTarget.kinds);
  const again = skip.observeIntroSkip(on, { key: 'ep1', segments: contiguous, currentTime: 10, autoSkipEnabled: true });
  assert.equal(again.shouldAutoSkip, false, 'uma vez por episódio');
});

test('abertura/recap curto (<20s): sem botão nem auto; manual exato continua', () => {
  assert.equal(skip.MIN_SKIP_OFFER_SEGMENT_SEC, 20);
  // Title card de poucos segundos (Supernatural/You) e recap curto.
  const shortIntro = { kind: 'intro', startSec: 30, endSec: 38 };
  const shortRecap = { kind: 'recap', startSec: 0, endSec: 19.9 };
  assert.equal(skip.isSkipSegmentOfferable(shortIntro), false);
  assert.equal(skip.isSkipSegmentOfferable(shortRecap), false);
  assert.equal(skip.isSkipSegmentOfferable({ kind: 'intro', startSec: 0, endSec: 20 }), true, 'exatamente 20s oferece');
  assert.equal(skip.isSkipSegmentOfferable(introSeg), true);

  const observeShort = (tracker, currentTime, extra = {}) => skip.observeIntroSkip(tracker, {
    key: 'ep1', segments: [shortRecap, shortIntro], currentTime, autoSkipEnabled: false, ...extra,
  });
  const tracker = skip.createIntroSkipTracker();
  const insideShort = observeShort(tracker, 34);
  assert.equal(insideShort.activeSegment, null, 'abertura curta: sem botão flutuante');
  assert.equal(insideShort.insideSegment.kind, 'intro', 'mas está dentro p/ comando manual');
  assert.equal(observeShort(tracker, 10).activeSegment, null, 'recap curto idem');

  // Auto-skip ligado também não pula segmento curto.
  const autoTracker = skip.createIntroSkipTracker();
  const autoObs = observeShort(autoTracker, 34, { autoSkipEnabled: true });
  assert.equal(autoObs.shouldAutoSkip, false, 'curto não pula sozinho');
  assert.equal(autoObs.autoSkipTarget, null);

  // Nem conta como oferta/dismissed ao passar direto.
  assert.deepEqual(observeShort(tracker, 100).dismissedSegments, []);

  // Comando manual explícito (voz/tecla/genérico) dentro do curto: end exato.
  assert.deepEqual(
    skip.resolveSkipIntroAction({ segments: [shortIntro], currentTime: 34, fallbackSeconds: 40 }),
    { type: 'segment', segment: shortIntro, targetEndSec: 38 },
  );

  // Auto-skip de segmento longo não arrasta o curto contíguo junto.
  const mixed = [
    { kind: 'recap', startSec: 0, endSec: 45 },
    { kind: 'intro', startSec: 45, endSec: 53 },
  ];
  const mixedObs = skip.observeIntroSkip(skip.createIntroSkipTracker(), {
    key: 'ep1', segments: mixed, currentTime: 10, autoSkipEnabled: true,
  });
  assert.deepEqual(mixedObs.autoSkipTarget, { targetEndSec: 45, kinds: ['recap'] }, 'para no fim do recap; title card toca');
});

test('telemetria só buckets: segment/outcome/markerUsed/sourcesAgreeing', () => {
  assert.deepEqual(skip.buildIntroSkipTelemetry('intro', 'skipped', 3), {
    segment: 'intro', outcome: 'skipped', markerUsed: true, sourcesAgreeing: 3,
  });
  assert.deepEqual(skip.buildIntroSkipTelemetry('recap', 'dismissed'), {
    segment: 'recap', outcome: 'dismissed', markerUsed: true, sourcesAgreeing: 1,
  });
  assert.equal(skip.INTRO_SKIP_TELEMETRY_EVENT, 'playinfinity:intro-skip');
});

test('merge: TheIntroDB/consenso tem prioridade; provedor é reserva', () => {
  const provider = skip.providerIntroSegment({ start: 55, end: 140 }, D);
  assert.deepEqual(provider, { kind: 'intro', startSec: 55, endSec: 140 });
  assert.equal(skip.providerIntroSegment({ start: 900, end: 990 }, D), null, 'provedor insano cai');
  const merged = skip.mergeSkipSegments([introSeg, recapSeg], provider);
  assert.deepEqual(merged.map((s) => s.kind), ['recap', 'intro']);
  assert.equal(merged[1].startSec, 60, 'consenso vence o provedor');
  assert.deepEqual(skip.mergeSkipSegments([], provider), [provider]);
});

// ── Posição do botão: dentro do vídeo, fora da barra preta ───────────────

test('layout: pillarbox/letterbox somam a barra; cover/stretch e 16:9 exato não', () => {
  const { skipButtonInsets } = layout;
  // Celular ultrawide (2048x945) + vídeo 16:9: barra lateral ~184px.
  const ultrawide = skipButtonInsets({ containerWidth: 2048, containerHeight: 945, videoWidth: 1920, videoHeight: 1080 });
  assert.equal(ultrawide.rightPx, Math.round((2048 - 945 * (16 / 9)) / 2) + 32);
  assert.ok(ultrawide.rightPx > 180, 'botão sai da barra preta lateral');
  assert.equal(ultrawide.bottomPx, 128);
  // 4:3 na mesma tela: barra maior, botão mais pra esquerda ainda.
  const classic = skipButtonInsets({ containerWidth: 2048, containerHeight: 945, videoWidth: 1440, videoHeight: 1080 });
  assert.ok(classic.rightPx > ultrawide.rightPx);
  // TV 16:9 + vídeo 16:9: sem barra, margem padrão.
  assert.deepEqual(
    skipButtonInsets({ containerWidth: 1920, containerHeight: 1080, videoWidth: 1920, videoHeight: 1080 }),
    { rightPx: 32, bottomPx: 128 },
  );
  // Letterbox: filme 21:9 em tela 16:9 sobe acima da barra inferior.
  const letter = skipButtonInsets({ containerWidth: 1920, containerHeight: 1080, videoWidth: 2560, videoHeight: 1080 });
  assert.equal(letter.rightPx, 32);
  assert.ok(letter.bottomPx > 128, 'acima da barra preta inferior');
  // Cover/stretch preenchem a tela: sem barra pra compensar.
  assert.deepEqual(
    skipButtonInsets({ containerWidth: 2048, containerHeight: 945, videoWidth: 1440, videoHeight: 1080, aspectRatio: 'cover' }),
    { rightPx: 32, bottomPx: 128 },
  );
  // Sem dimensões do vídeo: assume 16:9 (tira da barra em ultrawide).
  assert.equal(
    skipButtonInsets({ containerWidth: 2048, containerHeight: 945 }).rightPx,
    ultrawide.rightPx,
  );
  // Container desconhecido/mobile estreito: margens históricas.
  assert.deepEqual(skipButtonInsets({ containerWidth: 0, containerHeight: 0 }), { rightPx: 16, bottomPx: 112 });
  assert.deepEqual(
    skipButtonInsets({ containerWidth: 390, containerHeight: 844, videoWidth: 1920, videoHeight: 1080 }),
    { rightPx: 16, bottomPx: Math.round((844 - 390 / (16 / 9)) / 2) + 16 },
  );
});

test('layout: barra manda na direita; mobile centraliza entre avancar e barra', () => {
  const { alignSkipButtonToProgressBar, centeredSkipBottomInset } = layout;
  assert.deepEqual(
    alignSkipButtonToProgressBar({ rightPx: 32, bottomPx: 128 }, { rightInsetPx: 94, bottomInsetPx: 124 }),
    { rightPx: 94, bottomPx: 124 },
  );
  // Pillarbox (Naruto 4:3): fallback nao empurra pra esquerda/cima.
  assert.deepEqual(
    alignSkipButtonToProgressBar({ rightPx: 216, bottomPx: 200 }, { rightInsetPx: 59, bottomInsetPx: 120, centeredBottomInsetPx: 96 }),
    { rightPx: 59, bottomPx: 96 },
  );
  assert.deepEqual(alignSkipButtonToProgressBar({ rightPx: 32, bottomPx: 128 }, null), { rightPx: 32, bottomPx: 128 });
  assert.equal(centeredSkipBottomInset({ containerHeight: 412, forwardBottomPx: 240, progressTopPx: 307, buttonHeightPx: 48 }), 115);
  assert.equal(centeredSkipBottomInset({ containerHeight: 360, forwardBottomPx: 250, progressTopPx: 290, buttonHeightPx: 48 }), 72);
  assert.equal(centeredSkipBottomInset({ containerHeight: 412, forwardBottomPx: 307, progressTopPx: 307, buttonHeightPx: 48 }), null);
});

// ── Wiring (padrão string-based do repo) ──────────────────────────────────

test('wiring: skin botão flutuante/voz/tecla/auto; modal consenso+prefs; toggle no menu', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const modal = read('src/components/VideoPlayerModal.tsx');
  const speedMenu = read('src/components/player/SpeedMenu.tsx');

  assert.match(skin, /observeIntroSkip\(introSkipTrackerRef\.current/, 'tracker anti-seek na skin');
  assert.match(skin, /activeSkipSegment && !autoSkipIntroEnabled/, 'botão flutuante só no segmento, sem auto');
  assert.match(skin, /skipSegmentLabel\(activeSkipSegment\.kind\)/, 'rótulo Pular abertura/recap');
  // Visual Netflix + posição dentro do vídeo (fora da barra preta).
  assert.match(skin, /skipButtonInsets\(\{/, 'insets calculados pela barra preta real');
  assert.match(skin, /videoWidth: playerStatus\.videoWidth/, 'dimensões do vídeo no cálculo');
  assert.match(skin, /alignSkipButtonToProgressBar\(skipInsets, progressBarInsets\)/, 'botao alinhado a barra de progresso real');
  assert.match(skin, /rootRect\.right - barRect\.right/, 'borda direita no fim da barra');
  assert.match(skin, /rootRect\.bottom - barRect\.top \+ 8/, 'base logo acima da timeline');
  assert.match(skin, /env\(safe-area-inset-right/, 'fallback mantem safe-area');
  assert.match(skin, /rounded-none border-2 border-white bg-black\/50/, 'retângulo Netflix: borda branca, fundo translúcido');
  assert.match(skin, /uppercase tracking-\[0\.18em\]/, 'caixa alta espaçada');
  assert.match(skin, /hover:bg-white hover:text-black focus-visible:bg-white focus-visible:text-black/, 'hover/foco inverte');
  assert.match(skin, /min-h-\[44px\]/, 'alvo de toque >= 44px');
  assert.doesNotMatch(skin, /bottom-28 sm:bottom-32 right-4 sm:right-8/, 'sem âncora fixa na borda da tela');
  assert.match(skin, /motion-reduce:animate-none/, 'reduced-motion respeitado');
  assert.match(skin, /sendCommand\(\{ type: "SEEK_ABSOLUTE", time: targetEndSec \}\)/, 'seek pro end exato');
  assert.match(skin, /resolveSkipIntroAction\(/, 'manual decide segmento exato vs genérico');
  assert.match(skin, /case 'SKIP_INTRO':\s*\n\s*handleSkipIntroAction\(\)/, 'voz pular abertura usa o mesmo caminho exato');
  assert.match(skin, /case "skip-intro": setHasSkippedThisEpisode\(true\); handleSkipIntroAction\(\)/, 'tecla S idem');
  assert.match(skin, /emitIntroSkipTelemetry\(kind, outcome/, 'telemetria buckets no pulo');
  assert.match(skin, /autoSkipIntro=\{isSeries && canControlTransport \? autoSkipIntroEnabled : undefined\}/, 'toggle só em série e p/ quem controla transporte (guest não)');

  assert.match(modal, /fetchEpisodeSegments\(markerQuery\)/, 'modal busca o consenso multi-fonte');
  assert.match(modal, /skipSegments=\{effectiveSkipSegments\}/, 'segmentos chegam à skin');
  assert.match(modal, /autoSkipIntro=\{playerPrefs\.autoSkipIntro\}/, 'pref chega à skin');
  assert.match(modal, /onAutoSkipIntroChange=\{\(enabled\) => updatePrefs\(\{ autoSkipIntro: enabled \}\)\}/, 'toggle persiste');
  assert.match(modal, /providerIntroSegment\(introMarkerRef\.current/, 'introMarker do provedor como reserva');

  assert.match(speedMenu, /Pular abertura\/recap automaticamente/, 'toggle no menu do player');
  assert.match(speedMenu, /checked=\{autoSkipIntro\}/);
});
