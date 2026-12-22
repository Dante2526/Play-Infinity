// Caçada v1.5.110 (2026-12-22) — grupo modal+skin: itens 8, 11, 12, 13,
// 15, 16, 36, 37 + fiação modal de legenda (manual não é desfeita).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let skip;
before(async () => {
  const esbuild = require('esbuild');
  const out = await esbuild.build({
    stdin: { contents: "export * from './src/services/introSkip';", resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const mod = { exports: {} };
  new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
  skip = mod.exports;
});
const modal = () => read('src/components/VideoPlayerModal.tsx');
const skin = () => read('src/components/NetflixPlayerSkin.tsx');

test('8: defaultUrl MixDrop não força sobre plano provado/áudio/explícito', () => {
  const s = modal();
  assert.match(s, /mixdropDedicatedAllowed = targetServerKey === "srv_mixdrop" \|\|\s*\(!startupPlanRef\.current && !hasExplicitUserServer\)/);
  assert.match(s, /isMixdropTarget && mixdropDedicatedAllowed/);
});

test('11: só manual explícita persiste, e só após tocar', () => {
  const s = modal();
  // Troca manual agenda, não grava.
  assert.match(s, /pendingManualPreferenceRef\.current = persistableKey/);
  assert.doesNotMatch(s, /const wasFallback = fallbackAttemptsRef\.current\.size > 0;/);
  // Persistência só na confirmação, casando identidade+chave pendente.
  assert.match(s, /pendingManual\.identity === healthIdentityRef\.current/);
  assert.match(s, /localStorage\.setItem\(preferredServerStorageKey\(tmdbId, isSeries\), pendingManual\.key\)/);
  // Fallback p/ outra fonte descarta a manual que falhou.
  assert.match(s, /pendingManualPreferenceRef\.current\.key !== serverKey/);
  // Nenhuma outra gravação da preferência no modal.
  assert.equal((s.match(/localStorage\.setItem\(preferredServerStorageKey/g) || []).length, 2); // confirmação + clique no já-tocando
});

test('12: retry exclui quem falhou e ordena por áudio/prova', () => {
  const s = modal();
  assert.match(s, /const failedKeys = new Set<string>\(\[\s*\.\.\.fallbackAttemptsRef\.current,/);
  assert.match(s, /!failedKeys\.has\(srv\.key\)/);
  assert.match(s, /audioRank\(a\.key\) - audioRank\(b\.key\) \|\|\s*proofRank\(a\.key\) - proofRank\(b\.key\)/);
  assert.match(s, /knownServerAudio\(key\) === 'dub' \? 0/);
});

test('13: erro duplicado na expansão não vira terminal', () => {
  const s = modal();
  const dup = s.slice(s.indexOf('Erro duplicado no meio do fallback'));
  assert.match(dup.slice(0, 400), /silentFallbackRef\.current\(\);\s*return;/);
  assert.doesNotMatch(s, /Não foi possível iniciar nas fontes disponíveis/);
});

test('15: tracker confere identidade da posição; maratona oferece abertura', () => {
  const tracker = skip.createIntroSkipTracker('ep1');
  const intro = [{ kind: 'intro', startSec: 60, endSec: 150 }];
  // Tick residual do ep. anterior (perto do fim) com key do novo: inerte.
  const stale = skip.observeIntroSkip(tracker, {
    key: 'ep2', positionKey: 'ep1', segments: intro, currentTime: 2600, autoSkipEnabled: false,
  });
  assert.equal(stale.activeSegment, null);
  assert.equal(tracker.key, 'ep1');
  assert.equal(tracker.maxTimeSec, -1);
  // Posição do ep. novo dentro da abertura: oferece.
  const fresh = skip.observeIntroSkip(tracker, {
    key: 'ep2', positionKey: 'ep2', segments: intro, currentTime: 70, autoSkipEnabled: false,
  });
  assert.equal(fresh.activeSegment?.kind, 'intro');
  // Skin passa a identidade do status.
  assert.match(skin(), /positionKey: playerStatus\.identity/);
  assert.match(skin(), /playerStatus\.identity === currentIdentity/);
});

test('16: sem lista confirmada alvo é null; finale não inventa', () => {
  assert.match(read('src/hooks/useSeasonEpisodes.ts'), /episodeListConfirmed/);
  assert.match(modal(), /if \(!nav\.episodeListConfirmed\) return null;/);
  assert.doesNotMatch(modal(), /return \{ season, episode: episode \+ 1, isNextSeason: false \};/);
  assert.doesNotMatch(skin(), /onEpisodeChange\(episode \+ 1\)/);
  assert.doesNotMatch(read('src/hooks/useEpisodeNavigation.ts'), /season \+ 1\)/);
  // Skin recebe o alvo do modal também sem lista (consistência).
  assert.match(modal(), /!episodeListConfirmed \|\| \(typeof navigator/);
});

test('36: seek explícito pro início grava piso 2s sem completed', () => {
  const s = skin();
  assert.match(s, /if \(timeSec < 2 && !explicitSeek\) return;/);
  assert.match(s, /const effectiveTimeSec = timeSec < 2 \? 2 : timeSec;/);
  assert.match(s, /if \(targetSec < 2 && endedIdentityRef\.current === currentIdentityRef\.current\)/);
});

test('37: voz dublado/legendado só com áudio provado', () => {
  const s = skin();
  assert.match(s, /const isDubbed = \(srv: VoiceAudioServer\) => srv\.audio === 'dub';/);
  assert.match(s, /const isSubtitled = \(srv: VoiceAudioServer\) => srv\.audio === 'leg';/);
  assert.doesNotMatch(s, /\/dublado\|dublada\/\.test/);
});

test('legenda: escolha manual no modal não é desfeita pela restauração', () => {
  const s = modal();
  assert.match(s, /manualSubtitleChoiceRef\.current === healthIdentity\) return;/);
  assert.match(s, /onSelectSubtitleAlternative=\{\(idx\) => \{ manualSubtitleChoiceRef\.current = healthIdentity;/);
});
