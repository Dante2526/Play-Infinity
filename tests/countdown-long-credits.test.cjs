// Decisão 9 do dono (2026-12-16): countdown/card "A seguir" em créditos
// longos aparece no TEMPO PADRÃO — não espera o crédito inteiro acabar.
// Padrão: warm ~8min, prepare ~4-5min (15%, teto 300s), card ~2min
// e/ou marcador de créditos, voz avança na hora.
// Determinístico: extrai produção via _prod-extract (sem bun/esbuild).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const t = loadProduction('src/services/nextEpisodeTransition.ts', [
  'COUNTDOWN_LEAD_SECONDS', 'REARM_REMAINING_SECONDS', 'SEEK_BACK_JUMP_SECONDS',
  'COUNTDOWN_SEEK_BACK_CONFIRM_TICKS', 'PREPARE_RENEW_MS', 'SLOW_CONNECTION_PREPARE_SECONDS',
  'isValidDuration', 'remainingSeconds',
  'warmWindowSeconds', 'prepareWindowSeconds', 'nextEpisodePromptWindowSeconds',
  'isInCredits', 'shouldShowNextEpisodePrompt', 'shouldRearmNextEpisodePrompt',
  'decideNextEpisodePreload', 'shouldStartCountdown',
  'nextSeekBackStreak', 'isSeekBackConfirmed', 'shouldFreezeCountdown',
  'countdownSecondsForRemaining', 'shouldRearmDismissedCountdown',
  'shouldSuppressSkinNextPrompt', 'decideNextEpisodeInteraction',
]);
const credits = loadProduction('src/services/creditsMarker.ts', ['validateCreditsMarker']);

const start = (duration, currentTime, extra = {}) => t.shouldStartCountdown({
  currentTime, duration, autoplayNext: true, alreadyCounting: false,
  dismissed: false, hasTarget: true, ...extra,
});

test('tempo padrão: warm 8min / prepare ~4-5min / card 2min (tetos)', () => {
  const longo = 65 * 60;
  assert.equal(t.warmWindowSeconds(longo), 480);
  assert.equal(t.prepareWindowSeconds(longo), 300);
  assert.equal(t.nextEpisodePromptWindowSeconds(longo), 120);
  const anime = 23 * 60;
  assert.equal(t.warmWindowSeconds(anime), 345);
  assert.equal(t.prepareWindowSeconds(anime), 207);
  assert.equal(t.nextEpisodePromptWindowSeconds(anime), 120);
});

test('créditos longos COM marcador: countdown no início dos créditos e avança ~10s depois', () => {
  const duration = 45 * 60;
  const creditsStartSec = duration - 360; // créditos de 6min
  // Antes do marcador, sem countdown; no marcador, countdown já.
  assert.equal(start(duration, creditsStartSec - 1, { creditsStartSec }), false);
  assert.equal(start(duration, creditsStartSec, { creditsStartSec }), true);
  assert.equal(
    t.shouldShowNextEpisodePrompt({ currentTime: creditsStartSec, duration, creditsStartSec }),
    true, 'card também no marcador',
  );
  // Simulação de ticks (1s) dentro dos créditos: o streak de seek-back
  // NUNCA confirma (era o bug: confirmava a cada ~3 ticks, congelava/
  // cancelava/reiniciava e só avançava faltando ~12s).
  let streak = 0;
  let previousRemaining = 361;
  let secondsLeft = t.countdownSecondsForRemaining({
    remainingSec: 360, playbackRate: 1, inCredits: true,
  });
  assert.equal(secondsLeft, 10);
  for (let tick = 1; tick <= 10; tick++) {
    const remaining = 360 - tick;
    streak = t.nextSeekBackStreak(streak, remaining, {
      previousRemaining, inCredits: true,
    });
    previousRemaining = remaining;
    assert.equal(streak, 0, `tick ${tick} nos créditos não é seek`);
    assert.equal(t.isSeekBackConfirmed(streak), false);
    assert.equal(t.shouldFreezeCountdown({ seekBackStreak: streak }), false);
    secondsLeft -= 1;
  }
  assert.equal(secondsLeft, 0, 'avança 10s após o marcador');
  assert.equal(previousRemaining, 350, 'faltando 350s de crédito: não esperou acabar');
});

test('marcador de créditos longos não é descartado pela sanidade', () => {
  // 45min com créditos de 6min e 60min com 8min: fonte única valida.
  assert.ok(credits.validateCreditsMarker({ startSec: 2700 - 360, endSec: 2700 }, 2700));
  assert.ok(credits.validateCreditsMarker({ startSec: 3600 - 480, endSec: 3600 }, 3600));
  // Divergência continua barrada: 23min com "créditos" de 380s (>25%)
  // e start antes de 70% seguem inválidos.
  assert.equal(credits.validateCreditsMarker({ startSec: 1000, endSec: 1380 }, 1380), null);
  assert.equal(credits.validateCreditsMarker({ startSec: 600, endSec: 1380 }, 1380), null);
});

test('créditos longos SEM marcador: card aos ~2min, countdown não presume créditos', () => {
  const duration = 45 * 60;
  assert.equal(t.shouldShowNextEpisodePrompt({ currentTime: duration - 121, duration }), false);
  assert.equal(t.shouldShowNextEpisodePrompt({ currentTime: duration - 120, duration }), true,
    'card no tempo padrão mesmo com crédito de 6min');
  // Sem marcador não dá p/ distinguir crédito de cena final: countdown
  // automático só nos últimos 10s reais (não corta fim não assistido);
  // card/voz/N avançam na hora a partir dos ~2min.
  assert.equal(start(duration, duration - 120), false);
  assert.equal(start(duration, duration - 10), true);
  // Prepare/warm já rodaram bem antes (voz encontra fonte pronta).
  assert.equal(t.decideNextEpisodePreload({
    currentTime: duration - 300, duration, hasTarget: true, autoplayNext: true,
  }), 'prepare');
});

test('cancelar/dispensar vale dentro dos créditos; rearma só saindo deles', () => {
  const duration = 45 * 60;
  const creditsStartSec = duration - 360;
  // Playback normal p/ frente nos créditos: nenhum streak, sem rearmar.
  let streak = 0;
  let previousRemaining = 350;
  for (let remaining = 349; remaining >= 340; remaining--) {
    streak = t.nextSeekBackStreak(streak, remaining, { previousRemaining, inCredits: true });
    previousRemaining = remaining;
  }
  assert.equal(streak, 0);
  assert.equal(t.shouldRearmDismissedCountdown(340, true), false, 'nos créditos não rearma');
  // Seek p/ trás DENTRO dos créditos também não rearma contra o Cancelar.
  assert.equal(t.nextSeekBackStreak(0, 355, { previousRemaining: 340, inCredits: true }), 0);
  // Seek p/ antes do marcador: salto real confirma e rearma (>30s fora).
  streak = t.nextSeekBackStreak(0, 400, { previousRemaining: 340, inCredits: false });
  streak = t.nextSeekBackStreak(streak, 399, { previousRemaining: 400, inCredits: false });
  streak = t.nextSeekBackStreak(streak, 398, { previousRemaining: 399, inCredits: false });
  assert.equal(t.isSeekBackConfirmed(streak), true);
  assert.equal(t.shouldRearmDismissedCountdown(398, false), true);
  assert.equal(creditsStartSec, duration - 360);
});

test('dispensar card aos 2min (sem marcador) não é desfeito por playback normal', () => {
  // Remaining caindo de 120 p/ 110: sem salto, streak nunca confirma,
  // logo o wiring nunca limpa dismissed/latch sem rewind real.
  let streak = 0;
  let previousRemaining = 121;
  for (let remaining = 120; remaining >= 110; remaining--) {
    streak = t.nextSeekBackStreak(streak, remaining, { previousRemaining, inCredits: false });
    previousRemaining = remaining;
    assert.equal(t.isSeekBackConfirmed(streak), false);
  }
  assert.equal(streak, 0);
});

test('rewind curto cancela a conta mas não rearma; rewind p/ >30s rearma', () => {
  const run = (from, to) => {
    let streak = t.nextSeekBackStreak(0, to, { previousRemaining: from });
    streak = t.nextSeekBackStreak(streak, to - 1, { previousRemaining: to });
    streak = t.nextSeekBackStreak(streak, to - 2, { previousRemaining: to - 1 });
    return streak;
  };
  assert.equal(t.isSeekBackConfirmed(run(8, 25)), true, 'seek confirmado cancela countdown');
  assert.equal(t.shouldRearmDismissedCountdown(23), false, 'faltando <=30s não rearma');
  assert.equal(t.isSeekBackConfirmed(run(8, 60)), true);
  assert.equal(t.shouldRearmDismissedCountdown(58), true, 'faltando >30s fora dos créditos rearma');
  // Tick espúrio isolado não cancela.
  let streak = t.nextSeekBackStreak(0, 600, { previousRemaining: 8 });
  streak = t.nextSeekBackStreak(streak, 7, { previousRemaining: 600 });
  assert.equal(streak, 0);
});

test('autoplay desligado não cobre os créditos: card aparece, sem countdown', () => {
  const duration = 45 * 60;
  const creditsStartSec = duration - 360;
  assert.equal(start(duration, creditsStartSec, { creditsStartSec, autoplayNext: false }), false);
  assert.equal(
    t.shouldShowNextEpisodePrompt({ currentTime: creditsStartSec, duration, creditsStartSec }),
    true, 'card discreto continua (dispensável, sem cobrir os créditos)',
  );
  // E a fonte segue preparada p/ voz/N mesmo sem autoplay.
  assert.equal(t.decideNextEpisodePreload({
    currentTime: creditsStartSec, duration, hasTarget: true,
    autoplayNext: false, creditsStartSec,
  }), 'prepare');
});

test('buffering/velocidade não cortam o fim não assistido', () => {
  const duration = 45 * 60;
  const creditsStartSec = duration - 360;
  assert.equal(start(duration, creditsStartSec, { creditsStartSec, buffering: true }), false);
  assert.equal(start(duration, creditsStartSec, { creditsStartSec, paused: true }), false);
  assert.equal(t.shouldFreezeCountdown({ buffering: true }), true);
  // 10s de crédito a 0,5x = 20s de parede; a 2x = 5s.
  assert.equal(t.countdownSecondsForRemaining({ remainingSec: 360, playbackRate: 0.5, inCredits: true }), 20);
  assert.equal(t.countdownSecondsForRemaining({ remainingSec: 360, playbackRate: 2, inCredits: true }), 5);
});

test('voz explícita não é bloqueada por countdown/latch/tela de fim', () => {
  const interaction = t.decideNextEpisodeInteraction({
    countdownActive: true, latchKey: '1:1:2', currentKey: '1:1:2', endScreen: true,
  });
  assert.equal(interaction.promptSuppressed, true);
  assert.equal(interaction.advanceBlocked, false, 'voz/N avança na hora nos créditos');
  assert.equal(interaction.explicitNavBlocked, false);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /case 'NEXT_EPISODE':[\s\S]{0,160}handlePlayNextRef\.current\(\)/,
    'voz próximo episódio sem gate de tempo restante');
});

test('wiring: modal prova seek por salto e passa inCredits ao rearmar', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /nextSeekBackStreak\(seekBackStreakRef\.current, remaining, \{\s*\n\s*previousRemaining,\s*\n\s*inCredits,\s*\n\s*\}\)/);
  assert.match(modal, /shouldRearmDismissedCountdown\(remaining, inCredits\)/);
  assert.match(modal, /prevRemainingRef\.current = \{ key: nextEpisodeIdentityKey, remaining \}/);
  // Filme de saga: card nos últimos 120s (tempo padrão), sem countdown.
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /remainingTime <= 120 && remainingTime > 2 && playedPercent >= 90/);
  // Episódio final/sem alvo: sem countdown, tela de fim no ended.
  assert.match(modal, /const target = isSeries \? nextEpisodeNavTargetRef\.current\(\) : null;/);
});
