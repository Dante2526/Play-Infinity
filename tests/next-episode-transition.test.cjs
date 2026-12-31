// Transição de próximo episódio padrão Netflix: limiares adaptativos por
// tempo restante real (sem assumir créditos), marcador de créditos opcional
// (TheIntroDB, mockado — sem rede), cobertura sem spinner nu, plano
// preparado fresco/vencido e telemetria por buckets sem dado sensível.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let transition;
let credits;

before(async () => {
  try {
    const esbuild = require('esbuild');
    const load = async (entry) => {
      const out = await esbuild.build({
        stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false,
      });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    };
    transition = await load('src/services/nextEpisodeTransition');
    credits = await load('src/services/creditsMarker');
  } catch {
    // Sem node_modules (checkout limpo): type-stripping nativo do Node.
    transition = await import(pathToFileURL(path.join(root, 'src/services/nextEpisodeTransition.ts')).href);
    credits = await import(pathToFileURL(path.join(root, 'src/services/creditsMarker.ts')).href);
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const near = (duration, remaining, extra = {}) => ({
  currentTime: duration - remaining, duration, hasTarget: true, autoplayNext: true, ...extra,
});

test('janelas adaptativas bem mais cedo: curto vs longo, com teto e piso', () => {
  // Anime/sitcom ~23min: warm faltando 345s, prepare faltando 207s,
  // card discreto faltando 120s (créditos de 2min já cobertos).
  assert.equal(transition.warmWindowSeconds(23 * 60), 345);
  assert.equal(transition.prepareWindowSeconds(23 * 60), 207);
  assert.equal(transition.nextEpisodePromptWindowSeconds(23 * 60), 120);
  // Longo 60min+: tetos warm 8min / prepare 5min / card 2min.
  assert.equal(transition.warmWindowSeconds(65 * 60), 480);
  assert.equal(transition.prepareWindowSeconds(65 * 60), 300);
  assert.equal(transition.nextEpisodePromptWindowSeconds(65 * 60), 120);
  // Curto 10min: proporcional.
  assert.equal(transition.warmWindowSeconds(600), 150);
  assert.equal(transition.prepareWindowSeconds(600), 90);
  assert.equal(transition.nextEpisodePromptWindowSeconds(600), 60);
  // Curtíssimo 5min: pisos p/ resolução fria caber.
  assert.equal(transition.warmWindowSeconds(300), 120);
  assert.equal(transition.prepareWindowSeconds(300), 60);
  assert.equal(transition.nextEpisodePromptWindowSeconds(300), 45);
  assert.equal(transition.warmWindowSeconds(0), 0);
  assert.equal(transition.warmWindowSeconds(NaN), 0);
  assert.equal(transition.nextEpisodePromptWindowSeconds(NaN), 0);
});

test('decisão de pré-carga por tempo restante real; duration inválida degrada', () => {
  const d = 23 * 60;
  assert.equal(transition.decideNextEpisodePreload(near(d, 600)), 'none');
  assert.equal(transition.decideNextEpisodePreload(near(d, 344)), 'warm');
  assert.equal(transition.decideNextEpisodePreload(near(d, 206)), 'prepare', 'prepare bem antes dos créditos');
  assert.equal(transition.decideNextEpisodePreload(near(d, 120)), 'prepare', 'créditos de 2min: fonte já preparando/pronta');
  assert.equal(transition.decideNextEpisodePreload(near(d, 5)), 'prepare');
  // Renovação: plano fresco não re-prepara; envelhecido 60s renova.
  assert.equal(transition.decideNextEpisodePreload(near(d, 150, { preparedAgeMs: 30_000 })), 'warm');
  assert.equal(transition.decideNextEpisodePreload(near(d, 150, { preparedAgeMs: 59_999 })), 'warm');
  assert.equal(transition.decideNextEpisodePreload(near(d, 150, { preparedAgeMs: 60_000 })), 'prepare', 'renova p/ ticket seguir fresco');
  assert.equal(transition.decideNextEpisodePreload(near(d, 150, { preparedAgeMs: 120_000, prepareInFlight: true })), 'warm', 'em voo não duplica');
  // Pausado/oculto não renova.
  assert.equal(transition.decideNextEpisodePreload(near(d, 150, { preparedAgeMs: 120_000, paused: true })), 'warm');
  assert.equal(transition.decideNextEpisodePreload(near(d, 150, { preparedAgeMs: 120_000, visible: false })), 'none');
  for (const bad of [0, NaN, Infinity, -10]) {
    assert.equal(
      transition.decideNextEpisodePreload({ currentTime: 100, duration: bad, hasTarget: true }),
      'none', `duration ${bad} não pré-carrega por tempo`,
    );
  }
  assert.equal(transition.decideNextEpisodePreload(near(d, 30, { hasTarget: false })), 'none');
  assert.equal(transition.decideNextEpisodePreload(near(d, 30, { visible: false })), 'none');
  // Pausado não prepara (ticket expiraria); só aquece.
  assert.equal(transition.decideNextEpisodePreload(near(d, 30, { paused: true })), 'warm');
  // SaveData/2G conservador: sem warm especulativo, prepare só nos
  // últimos 60s e sem renovação especulativa.
  assert.equal(transition.decideNextEpisodePreload(near(d, 120, { saveData: true })), 'none');
  assert.equal(transition.decideNextEpisodePreload(near(d, 59, { saveData: true })), 'prepare');
  assert.equal(transition.decideNextEpisodePreload(near(d, 30, { saveData: true, preparedAgeMs: 90_000 })), 'none', 'não renova especulativo');
  assert.equal(transition.decideNextEpisodePreload(near(d, 8, { saveData: true, preparedAgeMs: 90_000 })), 'prepare', 'fim iminente renova');
  assert.equal(transition.decideNextEpisodePreload(near(d, 120, { effectiveType: '2g' })), 'none');
});

test('seek p/ longe do fim descarta plano e rearma; dentro da janela mantém', () => {
  const d = 23 * 60;
  assert.equal(transition.shouldDiscardPrepared({ currentTime: d - 30, duration: d, hasPrepared: true }), false);
  assert.equal(transition.shouldDiscardPrepared({ currentTime: d - 300, duration: d, hasPrepared: true }), false, 'dentro do warm: renovação mantém fresco');
  assert.equal(transition.shouldDiscardPrepared({ currentTime: d - 500, duration: d, hasPrepared: true }), true, 'fora do warm+60 descarta');
  assert.equal(transition.shouldDiscardPrepared({ currentTime: 300, duration: d, hasPrepared: true }), true);
  assert.equal(transition.shouldDiscardPrepared({ currentTime: 300, duration: d, hasPrepared: false }), false);
  assert.equal(transition.shouldDiscardPrepared({ currentTime: 300, duration: NaN, hasPrepared: true }), false);
});

test('countdown só nos últimos segundos reais, respeitando autoplay/cancelamento/pausa', () => {
  const d = 23 * 60;
  const base = { duration: d, autoplayNext: true, alreadyCounting: false, dismissed: false, hasTarget: true };
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: d - 80 }), false, 'não sobre créditos presumidos/cena final');
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: d - 10 }), true);
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: d - 3 }), true);
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: d - 5, autoplayNext: false }), false);
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: d - 5, dismissed: true }), false, 'cancelado não reabre');
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: d - 5, paused: true }), false);
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: d - 5, alreadyCounting: true }), false);
  assert.equal(transition.shouldStartCountdown({ ...base, currentTime: 100, duration: Infinity }), false);
});

test('marcador de créditos validado antecipa; prepare mesmo sem autoplay (voz/N)', () => {
  const d = 23 * 60;
  const creditsStartSec = d - 90; // créditos reais de 90s
  assert.equal(
    transition.shouldStartCountdown({
      currentTime: creditsStartSec, duration: d, autoplayNext: true,
      alreadyCounting: false, dismissed: false, hasTarget: true, creditsStartSec,
    }),
    true, 'countdown no início real dos créditos',
  );
  assert.equal(
    transition.decideNextEpisodePreload(near(d, 90, { creditsStartSec })),
    'prepare', 'autoplay: prepara no início dos créditos',
  );
  assert.equal(
    transition.decideNextEpisodePreload(near(d, 90, { creditsStartSec, autoplayNext: false })),
    'prepare', 'sem autoplay prepara igual: renovação mantém fresco p/ voz/N/card',
  );
});

test('card discreto mais cedo: ~2min ou marcador, sem countdown', () => {
  const d = 23 * 60;
  assert.equal(transition.shouldShowNextEpisodePrompt({ currentTime: d - 121, duration: d }), false);
  assert.equal(transition.shouldShowNextEpisodePrompt({ currentTime: d - 120, duration: d }), true);
  assert.equal(transition.shouldShowNextEpisodePrompt({ currentTime: d - 200, duration: d, creditsStartSec: d - 200 }), true, 'marcador antecipa o card');
  assert.equal(transition.shouldShowNextEpisodePrompt({ currentTime: 100, duration: NaN }), false);
  // Countdown automático continua só últimos 10s/marcador.
  assert.equal(transition.shouldStartCountdown({
    currentTime: d - 120, duration: d, autoplayNext: true,
    alreadyCounting: false, dismissed: false, hasTarget: true,
  }), false, 'card aos 2min não pula cena sozinho');
});

test('cooldown de tentativa: renovação/retry sem martelar, retry curto no fim', () => {
  const base = { lastAttemptAtMs: 100_000, lastAttemptKey: '1:2:srv_byse', targetKey: '1:2:srv_byse' };
  assert.equal(transition.shouldAttemptPrepare({ ...base, nowMs: 130_000, remainingSeconds: 150 }), false);
  assert.equal(transition.shouldAttemptPrepare({ ...base, nowMs: 160_000, remainingSeconds: 150 }), true, 'renova a cada 60s');
  assert.equal(transition.shouldAttemptPrepare({ ...base, nowMs: 116_000, remainingSeconds: 15 }), true, 'perto do fim retry em 15s');
  assert.equal(transition.shouldAttemptPrepare({ ...base, nowMs: 101_000, remainingSeconds: 150, targetKey: '1:3:srv_byse' }), true, 'alvo novo tenta já');
  assert.equal(transition.shouldAttemptPrepare({ nowMs: 1, lastAttemptAtMs: 0, lastAttemptKey: '', targetKey: 'x', remainingSeconds: 150 }), true);
});

test('plano preparado: fresco consome, vencido/alvo errado volta ao startup completo', () => {
  const plan = {
    identity: 'tv:1:1:2', season: 1, episode: 2, selected: 'srv_byse',
    candidates: ['srv_byse', 'srv_mixdrop'], urls: {}, hints: {},
    preferredServerKey: 'srv_byse', preparedAt: 1_000_000,
  };
  assert.equal(transition.canConsumePrepared(plan, { season: 1, episode: 2 }, 1_060_000), true);
  assert.equal(transition.canConsumePrepared(plan, { season: 1, episode: 2 }, 1_076_000), false, 'ticket de 90s não é reusado vencido');
  assert.equal(transition.canConsumePrepared(plan, { season: 1, episode: 3 }, 1_010_000), false);
  assert.equal(transition.canConsumePrepared(null, { season: 1, episode: 2 }, 1_010_000), false);
  assert.equal(transition.canConsumePrepared({ ...plan, selected: 'srv_vip' }, { season: 1, episode: 2 }, 1_010_000), false);
});

test('cobertura: spinner só após 600ms, sem failsafe de tempo e rótulo A seguir', () => {
  assert.equal(transition.shouldShowTransitionSpinner(0, true), false);
  assert.equal(transition.shouldShowTransitionSpinner(599, true), false);
  assert.equal(transition.shouldShowTransitionSpinner(600, true), true);
  assert.equal(transition.shouldShowTransitionSpinner(5000, false), false);
  // Sem expiração: em conexão lenta a imagem segura até playing/erro.
  assert.equal(transition.transitionCoverExpired, undefined);
  assert.equal(transition.TRANSITION_COVER_MAX_MS, undefined);
  assert.match(transition.transitionStageLabel(30_000), /Só mais um instante/);
  assert.equal(transition.transitionCoverLabel(2, 3, 'O Começo'), 'A seguir: S2E3 — O Começo');
  assert.equal(transition.transitionCoverLabel(1, 2), 'A seguir: S1E2');
});

test('retomada do alvo: parcial retoma, concluído/curto começa do início', () => {
  assert.equal(transition.resolveTransitionResumeSeconds(754), 754);
  assert.equal(transition.resolveTransitionResumeSeconds(3), 0);
  assert.equal(transition.resolveTransitionResumeSeconds(null), 0);
  assert.equal(transition.resolveTransitionResumeSeconds(1320, 1380), 0, '>=95% é concluído');
});

test('telemetria por buckets, sem título/id/posição', () => {
  const detail = transition.buildTransitionTelemetry({
    serverKey: 'srv_mixdrop', transitionMs: 2400, outcome: 'playing',
    prepared: true, trigger: 'autoplay', markerUsed: true,
  });
  assert.deepEqual(detail, {
    server: 'srv_mixdrop', transitionBucket: '1-3s', outcome: 'playing',
    prepared: true, trigger: 'autoplay', markerUsed: true,
  });
  assert.equal(transition.transitionMsBucket(500), '<1s');
  assert.equal(transition.transitionMsBucket(45_000), '>20s');
});

// ── TheIntroDB (mockado, sem rede) ────────────────────────────────────────

test('URL do marcador: TMDB+season+episode+duration_ms; IMDb fallback; sem id = null', () => {
  const url = credits.buildCreditsMarkerUrl({ tmdbId: 42, season: 2, episode: 3, durationSec: 1380 });
  assert.match(url, /^https:\/\/api\.theintrodb\.org\/v4\/media\?/);
  assert.match(url, /tmdb_id=42/);
  assert.match(url, /season=2/);
  assert.match(url, /episode=3/);
  assert.match(url, /duration_ms=1380000/);
  assert.match(credits.buildCreditsMarkerUrl({ imdbId: 'tt1234567', season: 1, episode: 1, durationSec: 600 }), /imdb_id=tt1234567/);
  assert.equal(credits.buildCreditsMarkerUrl({ season: 1, episode: 1, durationSec: 600 }), null);
});

test('parse tolerante: segments/credits/data; escolhe créditos finais', () => {
  const a = credits.parseCreditsMarker({
    duration_ms: 1380000,
    segments: [
      { type: 'intro', start_ms: 0, end_ms: 60000 },
      { type: 'credits', start_ms: 1290000, end_ms: 1380000 },
    ],
  });
  assert.deepEqual(a.marker, { startSec: 1290, endSec: 1380 });
  assert.equal(a.responseDurationMs, 1380000);
  const b = credits.parseCreditsMarker({ data: { credits: [{ start_ms: 1200000, end_ms: null }] } });
  assert.deepEqual(b.marker, { startSec: 1200, endSec: null });
  assert.equal(credits.parseCreditsMarker(null), null);
  assert.equal(credits.parseCreditsMarker({ segments: [] }), null);
  assert.equal(credits.parseCreditsMarker('lixo'), null);
});

test('sanidade: cedo demais, longo demais, end incoerente e duração divergente invalidam', () => {
  const d = 1380;
  assert.ok(credits.validateCreditsMarker({ startSec: 1290, endSec: 1380 }, d));
  assert.equal(credits.validateCreditsMarker({ startSec: 600, endSec: 1380 }, d), null, 'antes de 70%');
  assert.equal(credits.validateCreditsMarker({ startSec: 1000, endSec: 1380 }, d), null, 'créditos de 380s > teto');
  assert.equal(credits.validateCreditsMarker({ startSec: 1290, endSec: 1200 }, d), null, 'end antes do start');
  assert.equal(credits.validateCreditsMarker({ startSec: 1290, endSec: 1500 }, d), null, 'end além da duração');
  assert.equal(credits.validateCreditsMarker({ startSec: 1400, endSec: null }, d), null, 'start fora da duração');
  assert.equal(credits.validateCreditsMarker({ startSec: 1290, endSec: 1380 }, d, 900000), null, 'duration_ms divergente');
  assert.ok(credits.validateCreditsMarker({ startSec: 1290, endSec: 1380 }, d, 1400000), 'divergência pequena ok');
  assert.equal(credits.validateCreditsMarker({ startSec: 1290, endSec: 1380 }, NaN), null);
});

test('fetch mockado: sucesso valida e cacheia; falha transitória NÃO vira negativo', async () => {
  credits.clearCreditsMarkerMemoryCache();
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  let calls = 0;
  const okFetcher = async () => {
    calls++;
    return {
      ok: true,
      json: async () => ({ segments: [{ type: 'credits', start_ms: 1290000, end_ms: 1380000 }] }),
    };
  };
  const query = { tmdbId: 42, season: 1, episode: 2, durationSec: 1380 };
  const marker = await credits.fetchCreditsMarker(query, { fetcher: okFetcher, storage, now: 1000 });
  assert.deepEqual(marker, { startSec: 1290, endSec: 1380 });
  const again = await credits.fetchCreditsMarker(query, { fetcher: okFetcher, storage, now: 2000 });
  assert.deepEqual(again, marker);
  assert.equal(calls, 3, 'TMDB: theintrodb + extras via servidor; segunda leitura vem do cache');

  credits.clearCreditsMarkerMemoryCache();
  let failCalls = 0;
  const failFetcher = async () => { failCalls++; throw new Error('rede fora'); };
  const q2 = { tmdbId: 43, season: 1, episode: 1, durationSec: 1380 };
  assert.equal(await credits.fetchCreditsMarker(q2, { fetcher: failFetcher, storage, now: 1000 }), null);
  assert.equal(await credits.fetchCreditsMarker(q2, { fetcher: failFetcher, storage, now: 2000 }), null);
  assert.equal(failCalls, 6, 'falha transitória não grava negativo de 7d: tenta de novo');
  // Vazio definitivo (HTTP ok, sem segmento) cacheia negativo por 7 dias.
  credits.clearCreditsMarkerMemoryCache();
  let emptyCalls = 0;
  const emptyFetcher = async () => { emptyCalls++; return { ok: true, json: async () => ({ segments: [] }) }; };
  assert.equal(await credits.fetchCreditsMarker(q2, { fetcher: emptyFetcher, storage, now: 3000 }), null);
  assert.equal(await credits.fetchCreditsMarker(q2, { fetcher: emptyFetcher, storage, now: 4000 }), null);
  assert.equal(emptyCalls, 3, 'negativo definitivo cacheado não martela');
  assert.equal(
    await credits.fetchCreditsMarker(q2, { fetcher: emptyFetcher, storage, now: 3000 + 8 * 24 * 3600 * 1000 }),
    null,
  );
  assert.equal(emptyCalls, 6, 'negativo vencido tenta a fonte de novo');
});

// ── Wiring (padrão string-based do repo) ──────────────────────────────────

test('wiring: modal prepara antes do swap, cobre a transição e não re-proba com plano fresco', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  const overlay = read('src/components/player/ModalLoadingOverlay.tsx');
  const skin = read('src/components/NetflixPlayerSkin.tsx');

  assert.match(modal, /maybeNearEndRef\.current\(incomingTime, incomingDuration, isPaused, data\.buffering === true/, 'tick de perto-do-fim no status c/ buffering+rate');
  assert.match(modal, /preparePlaybackStartup\(\s*\{ id, type: 'tv', season: target\.season/, 'probe do próximo em background');
  assert.match(modal, /fetchEpisodeSegments\(markerQuery\)/, 'marcadores por consenso multi-fonte, assíncrono');
  assert.match(modal, /countdownDismissedForRef/, 'cancelar não reabre no ended');
  assert.match(modal, /transitionLabel=\{transitionCover/, 'cobertura A seguir no overlay');
  // Supressão do card centralizada em decideNextEpisodeInteraction
  // (latch/countdown/guest/transição), não pelo tick; avanço explícito
  // só bloqueia em transição/guest, navegação explícita só p/ guest.
  assert.match(modal, /decideNextEpisodeInteraction\(\{[\s\S]{0,500}autoplayNext: isSeries && playerPrefs\.autoplayNext,[\s\S]{0,200}latchKey: nextCardLatchKey,[\s\S]{0,200}transitioning: Boolean\(transitionCover\),[\s\S]{0,80}guest: watchParty\.role === \"guest\",/, 'decisão de interação enxerga toggle, latch, transição e guest');
  assert.match(modal, /nextEpisodePromptSuppressed=\{nextEpisodeInteraction\.promptSuppressed\}/, 'card da skin suprimido de forma estável (latch/guest), não pelo tick');
  assert.match(modal, /nextAdvanceBlocked=\{nextEpisodeInteraction\.advanceBlocked\}/, 'avanço bloqueado só em transição/guest');
  assert.match(modal, /nextExplicitNavBlocked=\{nextEpisodeInteraction\.explicitNavBlocked\}/, 'navegação explícita bloqueada só p/ guest');
  assert.match(modal, /onNextEpisodePromptDismissed=/, 'dispensar card da skin não reabre countdown');
  assert.match(skin, /onNextEpisodePromptDismissed\?: \(\) => void/, 'prop opcional de dispensa');
  assert.doesNotMatch(modal, /isPaused === true && autoplayCountdownRef\.current\) setAutoplayCountdown\(null\)/, 'pausa congela countdown, não derruba p/ alternar cards');
  assert.match(modal, /TRANSITION_TELEMETRY_EVENT/, 'telemetria por evento custom');
  assert.match(nav, /consumePreparedStartup\?\.\(season,newEpisode\)/, 'swap consome plano preparado');
  assert.match(nav, /beginEpisodeTransition\?\.\(season, newEpisode\)/, 'drawer/manual também cobre');
  assert.match(nav, /resolveEpisodeResumeTime\?\.\(season, newEpisode\)/, 'posição do alvo, não do anterior');
  assert.match(overlay, /shouldShowTransitionSpinner/, 'spinner só após o limiar');
  assert.doesNotMatch(overlay, /transitionCoverExpired|COVER_MAX/, 'cobertura sem failsafe que revele preto');
  assert.match(overlay, /CoverBackdrop/, 'imagem com cadeia de fallback sobre gradiente');
  assert.match(overlay, /aria-live="polite"/);
  assert.match(skin, /nextEpisodePromptSuppressed\?: boolean/, 'prop opcional, contrato preservado');
  assert.match(modal, /shouldAttemptPrepare\(/, 'renovação com cooldown no wiring');
  assert.match(modal, /preparedAgeMs:/, 'decisão enxerga idade do plano');
  assert.match(modal, /creditsStartSec=\{isSeries \? creditsStartSec : null\}/, 'marcador chega à skin p/ card (só série: filme não herda créditos de episódio)');
  assert.match(skin, /shouldShowNextEpisodePrompt\(/, 'card discreto na janela nova');
  assert.match(skin, /case "next-episode": handlePlayNextRef\.current/, 'tecla N usa o mesmo caminho (plano preparado)');
  assert.match(skin, /case 'NEXT_EPISODE':[\s\S]{0,120}handlePlayNextRef\.current\(\)/, 'voz próximo episódio usa o plano preparado');
  // Sem iframe oculto: nenhum segundo <iframe> de pré-carga no modal.
  assert.equal((modal.match(/<iframe/g) || []).length, 1, 'um único iframe (sem pré-carga oculta)');
});

test('card único anti-piscada: latch suprime skin, pausa congela, seek-back exige confirmação', () => {
  const { nextSeekBackStreak, isSeekBackConfirmed, shouldFreezeCountdown, shouldSuppressSkinNextPrompt } = transition;
  // Remaining grande sozinho NÃO é seek (créditos longos/playback
  // normal): streak só nasce de salto real de remaining.
  let streak = 0;
  streak = nextSeekBackStreak(streak, 600, { previousRemaining: 601 });
  assert.equal(streak, 0, 'playback normal longe do fim não inicia streak');
  // Um tick espúrio com salto não confirma; voltar p/ perto do fim zera.
  streak = nextSeekBackStreak(streak, 600, { previousRemaining: 8 });
  assert.equal(isSeekBackConfirmed(streak), false, 'tick isolado não cancela countdown');
  streak = nextSeekBackStreak(streak, 5, { previousRemaining: 600 });
  assert.equal(streak, 0, 'voltou p/ perto do fim: streak zera');
  streak = nextSeekBackStreak(nextSeekBackStreak(nextSeekBackStreak(0, 600, { previousRemaining: 8 }), 590, { previousRemaining: 600 }), 580, { previousRemaining: 590 });
  assert.equal(isSeekBackConfirmed(streak), true, 'seek p/ trás sustentado confirma');
  // Dentro dos créditos nunca há streak (countdown legítimo roda).
  assert.equal(nextSeekBackStreak(0, 240, { previousRemaining: 100, inCredits: true }), 0);
  assert.equal(nextSeekBackStreak(2, null), 0, 'remaining inválido não confirma');
  // Pausa/buffering congela a conta em vez de derrubar o card.
  assert.equal(shouldFreezeCountdown({ paused: true }), true);
  assert.equal(shouldFreezeCountdown({ paused: false, seekBackStreak: 1 }), true, 'seek não confirmado congela');
  assert.equal(shouldFreezeCountdown({ paused: false, seekBackStreak: 0 }), false);
  // Supressão estável: latch deste episódio segura mesmo sem countdown
  // ativo (cancelado/dispensado não reabre o card da skin).
  const base = { countdownActive: false, latchKey: '3:3', currentKey: '3:3' };
  assert.equal(shouldSuppressSkinNextPrompt(base), true, 'latch suprime após cancelar');
  assert.equal(shouldSuppressSkinNextPrompt({ ...base, currentKey: '3:4' }), false, 'outro episódio libera');
  assert.equal(shouldSuppressSkinNextPrompt({ countdownActive: true, currentKey: '3:3' }), true);
  assert.equal(shouldSuppressSkinNextPrompt({ countdownActive: false, currentKey: '3:3', endScreen: true }), true, 'tela de fim não duplica');
  assert.equal(shouldSuppressSkinNextPrompt({ countdownActive: false, currentKey: '3:3' }), false, 'sem latch/countdown o card discreto aparece');
});
