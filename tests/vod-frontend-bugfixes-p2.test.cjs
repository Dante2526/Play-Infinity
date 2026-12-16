// Bugs frontend VOD (prioridade 2 + médias): ended duplicado/tardio,
// troca de episódio com await, watchdog de retomada, avanço duplo,
// filme corrigido, scrub touchcancel/fim, Escape/Voltar em overlays,
// legenda preferida/offset, progresso otimista, timers de frame,
// marcadores, temporada, atalhos atrás de menus, fileId null e
// seletor só-com-conteúdo. Puro + wiring por fonte, sem rede.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
let transition;
let integration;
let markers;
let smartTv;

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
    integration = await load('src/utils/playerIntegration');
    markers = await load('src/services/creditsMarker');
    smartTv = await load('src/utils/smartTvKeys');
  } catch {
    // Sem node_modules/bun (checkout limpo/CI): type-stripping do Node.
    transition = await import(path.join(root, 'src/services/nextEpisodeTransition.ts'));
    integration = await import(path.join(root, 'src/utils/playerIntegration.ts'));
    markers = await import(path.join(root, 'src/services/creditsMarker.ts'));
    smartTv = await import(path.join(root, 'src/utils/smartTvKeys.ts'));
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const modal = () => read('src/components/VideoPlayerModal.tsx');
const skin = () => read('src/components/NetflixPlayerSkin.tsx');

test('#1 ended: duplicado/residual/seek-back não avança nem marca; legítimo aceita', () => {
  const base = {
    alreadyHandled: false, msSinceTransition: 60_000, playbackConfirmed: true,
    seekBackRemainingSec: null, msSinceSeekBack: null, remainingSec: 0,
  };
  assert.equal(transition.shouldAcceptEnded(base), true);
  assert.equal(transition.shouldAcceptEnded({ ...base, alreadyHandled: true }), false, 'duplicado não pula countdown');
  assert.equal(transition.shouldAcceptEnded({
    ...base, msSinceTransition: 300, playbackConfirmed: false,
  }), false, 'residual da troca sem playing confirmado');
  assert.equal(transition.shouldAcceptEnded({
    ...base, seekBackRemainingSec: 600, msSinceSeekBack: 2_000, remainingSec: 600,
  }), false, 'ended tardio após seek p/ trás');
  assert.equal(transition.shouldAcceptEnded({
    ...base, seekBackRemainingSec: 600, msSinceSeekBack: 60_000, remainingSec: 2,
  }), true, 'seek-back antigo e já no fim de novo: aceita');
  assert.equal(transition.shouldAcceptEnded({ ...base, remainingSec: null }), true, 'sem duração: fallback histórico');
  const src = modal();
  assert.match(src, /handledEndedKeyRef\.current === endedKey/);
  assert.match(src, /lastSeekBackRef\.current = \{ at: Date\.now\(\), remainingSec/);
});

test('#2 troca episódio: epoch antes do await e checks após cada await; fechar invalida', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  const epochAt = nav.indexOf('const selectionEpoch = ++serverSelectionEpochRef.current;');
  const awaitAt = nav.indexOf('await getSeasonDetails');
  assert.ok(epochAt > 0 && epochAt < awaitAt, 'epoch sobe antes da consulta de limite');
  assert.match(nav, /await getSeasonDetails\(numericId, season\);\s*\n\s*if \(selectionEpoch !== serverSelectionEpochRef\.current\) return;/);
  assert.ok((nav.match(/selectionEpoch !== serverSelectionEpochRef\.current/g) || []).length >= 6);
  assert.match(modal(), /handleCloseModal = \(\) => \{[\s\S]{0,400}serverSelectionEpochRef\.current\+\+/);
});

test('#3 watchdog retomada não sobrevive troca episódio/servidor', () => {
  const src = modal();
  assert.match(src, /identityAtIntent/);
  assert.match(src, /resumeWatchdogIdentity/);
  assert.match(src, /if \(resumeRef\.current\.timer\) stopResumeWatchdog\(\);/);
});

test('#4 voz/N/clique durante countdown/transição não avança de novo; latch anti-duplo', () => {
  assert.equal(transition.shouldBlockNextAdvance({
    suppressed: true, targetKey: 'a', lastTargetKey: '', lastAdvanceAtMs: 0, nowMs: 1000,
  }), true);
  assert.equal(transition.shouldBlockNextAdvance({
    suppressed: false, targetKey: 'a', lastTargetKey: 'a', lastAdvanceAtMs: 1000, nowMs: 1500,
  }), true, 'clique duplo mesmo alvo');
  assert.equal(transition.shouldBlockNextAdvance({
    suppressed: false, targetKey: 'b', lastTargetKey: 'a', lastAdvanceAtMs: 1000, nowMs: 1500,
  }), false);
  assert.equal(transition.shouldBlockNextAdvance({
    suppressed: false, targetKey: 'a', lastTargetKey: 'a', lastAdvanceAtMs: 1000, nowMs: 1000 + transition.NEXT_ADVANCE_LATCH_MS,
  }), false, 'latch expira p/ retry se navegação falhou');
  const src = skin();
  assert.match(src, /shouldBlockNextAdvance\(\{/);
  // Countdown/latch suprimem o card, não a ordem explícita: ir p/ um
  // episódio só bloqueia p/ guest (nextExplicitNavBlocked); já o
  // avanço (voz/N/clique) bloqueia em transição/guest via
  // nextAdvanceBlocked, com latch anti-duplo acima.
  assert.match(src, /case 'GO_TO_EPISODE': \{[\s\S]{0,300}if \(nextExplicitNavBlocked \?\? nextEpisodePromptSuppressed\) return;/);
  assert.match(src, /suppressed: nextAdvanceBlocked \?\? nextEpisodePromptSuppressed,/);
});

test('#5 filme corrigido de série não volta série ao trocar servidor', () => {
  assert.match(modal(), /\}, \[isOpen, tmdbId, mediaType\]\);/);
  assert.doesNotMatch(modal(), /\[isOpen, tmdbId, mediaType, urlInput\]/);
});

test('scrub: touchcancel cancela sem seek; alvo nunca é duration', () => {
  assert.equal(integration.clampSeekTargetSec(600, 600), 599.5);
  assert.equal(integration.clampSeekTargetSec(9999, 600), 599.5);
  assert.equal(integration.clampSeekTargetSec(-5, 600), 0);
  assert.equal(integration.clampSeekTargetSec(120, 0), 120);
  const scrubber = read('src/hooks/useProgressScrubber.ts');
  assert.match(scrubber, /handleGlobalTouchCancel/);
  assert.doesNotMatch(scrubber, /touchcancel", handleGlobalTouchEnd/);
  assert.match(scrubber, /clampSeekTargetSec\(scrubTimeRef\.current, duration\)/);
});

test('Escape/Voltar TV com overlay fecha só o overlay (focus-trap gerenciado)', () => {
  for (const rel of [
    'src/components/player/AudioSubtitleModal.tsx',
    'src/components/player/EpisodeDrawer.tsx',
    'src/components/player/SpeedMenu.tsx',
  ]) {
    assert.match(read(rel), /useFocusTrap\(dialogRef/, rel);
  }
  assert.match(skin(), /useFocusTrap\(shortcutsHelpRef/);
  const ctx = {
    isSmartTV: true, hasTvFocus: true, focusOnControl: true,
    isEditableTarget: false, isRangeTarget: false, trapActive: true, trapPresent: true, playerOpen: true,
  };
  assert.equal(smartTv.decideRemoteKey({ key: 'Escape' }, ctx).handle, 'ignore');
  assert.equal(smartTv.decideRemoteKey({ key: 'BrowserBack' }, ctx).handle, 'ignore', 'Back físico também é do trap');
  assert.equal(smartTv.decideRemoteKey({ key: 'BrowserBack' }, { ...ctx, trapActive: false }).handle, 'back');
  assert.match(read('src/utils/focusTrap.ts'), /BrowserBack/);
});

test('legenda preferida liga ao abrir; offset zero explícito e por versão', () => {
  const cues = read('src/hooks/useSubtitleCues.ts');
  assert.match(cues, /preferredEnabled \?\? isAnime/);
  assert.match(cues, /subtitleVersionKey/);
  assert.match(cues, /localStorage\.setItem\(subtitleOffsetStorageKey, String\(rounded\)\)/);
  assert.doesNotMatch(cues, /removeItem\(subtitleOffsetStorageKey\)/);
  assert.match(modal(), /preferredSubtitleEnabled=\{playerPrefs\.subtitleLanguage \? playerPrefs\.subtitleEnabled : undefined\}/);
  assert.match(skin(), /subtitleVersionKey: subtitleAlternatives\[activeSubtitleIndex\]\?\.label/);
});

test('progresso: flush pausar/fechar/ocultar; destino otimista não grava', () => {
  const src = skin();
  assert.match(src, /flushProgressRef/);
  assert.match(src, /if \(playerStatus\.paused\) flushProgressRef\.current\(\);/);
  assert.match(src, /pagehide/);
  assert.match(src, /resolveSavePosition\(/);
  assert.match(src, /if \(resolved\.pendingActive\) return;/);
});

test('timers onLoad do frame antigo não revelam o novo; sem-metadados não reinicia', () => {
  const src = modal();
  assert.match(src, /stillCurrentFrame/);
  assert.match(src, /noMetaClockRef\.current\.remaining\(frameClockKey, noMetaLimit\)/);
  assert.match(src, /watchdogClockRef\.current\.remaining\(frameClockKey,\s*providerTimeout\)/);
});

test('marcadores: invalida troca servidor/corte; falha transitória sem cache negativo', async () => {
  const src = modal();
  assert.match(src, /:\$\{selectedServerKey\}:\$\{Number\.isFinite\(duration\)/);
  assert.match(src, /prevMarkerServerRef/);
  markers.clearEpisodeSegmentsMemoryCache();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  let calls = 0;
  const failing = async () => { calls++; throw new Error('rede fora'); };
  const query = { tmdbId: 777, season: 1, episode: 1, durationSec: 2700 };
  await markers.fetchEpisodeSegments(query, { fetcher: failing, storage, now: 1000 });
  await markers.fetchEpisodeSegments(query, { fetcher: failing, storage, now: 2000 });
  assert.equal(calls, 2, 'transitório tenta de novo, sem negativo de 7d');
  // Resposta definitiva vazia: negativo cacheia (não martela).
  markers.clearEpisodeSegmentsMemoryCache();
  let okCalls = 0;
  const empty = async () => { okCalls++; return { ok: true, json: async () => ({ segments: [] }) }; };
  await markers.fetchEpisodeSegments(query, { fetcher: empty, storage, now: 3000 });
  await markers.fetchEpisodeSegments(query, { fetcher: empty, storage, now: 4000 });
  assert.equal(okCalls, 1, 'vazio definitivo cacheia negativo');
});

test('temporada anterior não vaza; total desconhecido não é chute 8', () => {
  const hook = read('src/hooks/useSeasonEpisodes.ts');
  assert.match(hook, /currentSeasonData = seasonData\?\.season_number === season/);
  assert.match(hook, /episodeAvailabilityInfo\?\.season === season/);
  assert.doesNotMatch(hook, /return 8;/);
  assert.match(read('src/services/episodeAvailability.ts'), /season\?: number;/);
  assert.match(modal(), /seasonData\?\.season_number === season \? seasonData\.episodes : undefined/);
});

test('atalhos inativos atrás de menus; fileId null com TTL', () => {
  assert.match(skin(), /if \(showAudioSubtitleModal \|\| showEpisodeDrawer \|\| showSpeedMenu \|\| showShortcutsHelp \|\| modalOverlayOpen\) return;/);
  const fileIds = read('src/hooks/useProviderFileIds.ts');
  assert.match(fileIds, /FILE_ID_NULL_TTL_MS = 60_000/);
  assert.match(fileIds, /isFreshNull\(key\)/);
});

test('seletor só-com-conteúdo: com evidência nunca volta lista completa; skeleton preservado', () => {
  const servers = [
    { key: 'a' }, { key: 'b' }, { key: 'c', internalOnly: true }, { key: 'd' },
  ];
  // Evidência negativa p/ todos menos ativo fora da lista: vazio, não lista completa.
  assert.deepEqual(
    integration.filterServersWithContent(servers, 'zzz', { a: { listed: false }, b: { listed: false } }, {}),
    [],
  );
  // Com conteúdo confirmado (incl. internalOnly StreamTape): só ele + ativo.
  assert.deepEqual(
    integration.filterServersWithContent(servers, 'a', { c: { listed: true } }, {}).map((s) => s.key),
    ['a', 'c'],
  );
  // Sem evidência nenhuma: guarda histórica (visíveis + ativo).
  assert.deepEqual(
    integration.filterServersWithContent(servers, 'a', {}, {}).map((s) => s.key),
    ['a', 'b', 'd'],
  );
  // Hints vazios sem listed booleano não são evidência.
  assert.deepEqual(
    integration.filterServersWithContent(servers, 'a', { b: {} }, {}).map((s) => s.key),
    ['a', 'b', 'd'],
  );
  assert.match(skin(), /if \(serversLoading\) \{\s*\n\s*return \[\];/);
  assert.match(read('src/components/player/AudioSubtitleModal.tsx'), /Nenhum servidor confirmado/);
});
