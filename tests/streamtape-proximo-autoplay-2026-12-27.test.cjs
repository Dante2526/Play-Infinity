// StreamTape próximo episódio não dava play sozinho (relato Near,
// 2026-12-27, recorrente): o PLAY do modal saía uma vez só, no tick de
// metadados; se o autoplay do wrapper morria depois dele, o episódio
// novo ficava pronto e pausado. Correção: garantia de re-PLAY com
// throttle/teto p/ avanço armado + comando explícito de próximo como
// intenção de assistir (não carrega pausa do episódio anterior).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let transition;

before(async () => {
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './src/services/nextEpisodeTransition';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    transition = mod.exports;
  } catch {
    transition = await import(pathToFileURL(path.join(root, 'src/services/nextEpisodeTransition.ts')).href);
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// Tick pausado-pronto do episódio novo após avanço armado, PLAY de
// metadados já gasto: é o sintoma exato do relato.
const symptom = (extra = {}) => ({
  armed: true, targetMatches: true, playbackConfirmed: false,
  intentionalPause: false, pausedReady: false, awaitingGesture: false,
  guest: false, offline: false, documentHidden: false,
  paused: true, durationSec: 1420, readyState: 3,
  metadataPlaySent: true, attempts: 0, msSinceLastSend: 5000, ...extra,
});

test('sintoma: avanço armado + pronto pausado reenvia PLAY', () => {
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom()), true);
});

test('não briga com pausa intencional, capa de gesto, guest ou confirmado', () => {
  for (const extra of [
    { intentionalPause: true }, { pausedReady: true },
    { awaitingGesture: true }, { guest: true },
    { playbackConfirmed: true }, { offline: true },
    { documentHidden: true },
  ]) {
    assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom(extra)), false, JSON.stringify(extra));
  }
});

test('sem avanço armado, alvo errado ou tocando: sem reenvio', () => {
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ armed: false })), false);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ targetMatches: false })), false);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ paused: false })), false);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ paused: undefined })), false);
});

test('só depois do PLAY de metadados e com fonte pronta', () => {
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ metadataPlaySent: false })), false);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ durationSec: null })), false);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ readyState: 1 })), false);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ readyState: null })), false);
});

test('throttle e teto de tentativas', () => {
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({ msSinceLastSend: 300 })), false);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({
    msSinceLastSend: transition.ADVANCE_AUTOPLAY_RESEND_THROTTLE_MS,
  })), true);
  assert.equal(transition.shouldResendAdvanceAutoplayPlay(symptom({
    attempts: transition.ADVANCE_AUTOPLAY_RESEND_MAX,
  })), false);
});

test('simulação: PLAY perdido no metadados, garantia recupera em ~2 ticks', () => {
  // t=0 tick de metadados manda o PLAY único e ele se perde (wrapper
  // aborta); ticks de status a cada 300ms seguem pausado-pronto.
  // lastSentAtMs nasce 0 (epoch) no modal: o 1º reenvio sai já no
  // tick seguinte ao de metadados; o throttle vale entre reenvios.
  let attempts = 0; let lastSentAt = -100000; let sentAt = [];
  for (let t = 300; t <= 6000; t += 300) {
    const send = transition.shouldResendAdvanceAutoplayPlay(symptom({
      attempts, msSinceLastSend: t - lastSentAt,
    }));
    if (send) { attempts += 1; lastSentAt = t; sentAt.push(t); }
    if (attempts >= 2) break; // segundo PLAY pega: tocando desarma
  }
  assert.deepEqual(sentAt, [300, 1500]);
});

test('fiação: comando explícito de próximo é intenção de assistir', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /onSeasonChange\(nextEpisode\.seasonNumber, nextEpisode\.episode_number, \{ autoplayIntent: true \}\)/);
  assert.match(skin, /onEpisodeChange\(nextEpisode\.episode_number, \{ autoplayIntent: true \}\)/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /!autoplayIntent && nextTransitionTriggerRef\.current !== "autoplay"/);
  // Drawer/anterior não ganham intenção: só handlePlayNext passa opts.
  assert.equal((skin.match(/autoplayIntent: true/g) || []).length, 2);
});

test('fiação: garantia armada na troca e reenvio no tick de status', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /advanceAutoplayRef\.current = carry\s*\n\s*\? null/);
  assert.match(modal, /shouldResendAdvanceAutoplayPlay\(\{/);
  assert.match(modal, /metadataPlaySent: metadataPlayAlreadySent/);
  // Tick tocando do episódio velho não desarma a garantia do novo.
  assert.match(modal, /advance\.season === season && advance\.episode === episode\) \{\s*\n\s*advanceAutoplayRef\.current = null;/);
});
