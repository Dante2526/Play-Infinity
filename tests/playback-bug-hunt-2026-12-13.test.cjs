// Caçada de bugs de reprodução 2026-12-13: regressões dos confirmados.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let voice; let transition; let markers;
before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({ stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  };
  voice = await load('src/utils/voiceCommandParser');
  transition = await load('src/services/nextEpisodeTransition');
  markers = await load('src/services/creditsMarker');
});
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('voz: negação não executa o oposto; próxima cena não é episódio', () => {
  assert.equal(voice.parseVoiceCommand('não pausa'), null);
  assert.equal(voice.parseVoiceCommand('nao fecha'), null);
  assert.equal(voice.parseVoiceCommand('não pula a abertura'), null);
  assert.equal(voice.parseVoiceCommand('pausa')?.action, 'PAUSE');
  assert.notEqual(voice.parseVoiceCommand('próxima cena')?.action, 'NEXT_EPISODE');
  assert.equal(voice.parseVoiceCommand('próximo episódio')?.action, 'NEXT_EPISODE');
  assert.equal(voice.parseVoiceCommand('próximo')?.action, 'NEXT_EPISODE');
});

test('countdown: seek p/ trás p/ faltando 25s confirma e cancela', () => {
  let streak = 0;
  streak = transition.nextSeekBackStreak(streak, 25, { previousRemaining: 8 });
  streak = transition.nextSeekBackStreak(streak, 24, { previousRemaining: 25 });
  streak = transition.nextSeekBackStreak(streak, 23, { previousRemaining: 24 });
  assert.equal(transition.isSeekBackConfirmed(streak), true);
  assert.equal(transition.nextSeekBackStreak(0, 5), 0, 'perto do fim não cancela');
  assert.equal(
    transition.nextSeekBackStreak(0, 25, { previousRemaining: 26 }), 0,
    'remaining caindo (playback normal) não é seek',
  );
});

test('consenso: ends divergentes não inventam mediana', () => {
  const seg = (startSec, endSec) => ({ startSec, endSec });
  const src = (source, intro) => ({ source, segments: { intro, recap: null, credits: null } });
  const r = markers.consensusEpisodeSegments([
    src('theintrodb', seg(60, 120)),
    src('introdb', seg(62, 240)),
  ], 2700);
  // Sem end concordante o segmento não pode pular p/ 180 (ninguém afirmou).
  assert.ok(!r.segments.intro || r.segments.intro.endSec !== 180);
});

test('wiring: ended espúrio, plano velho, watch party, download web, ticket', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /currentIdentityRef\.current && nearEnd\)/);
  assert.doesNotMatch(skin, /msSinceChange >= 3000 \|\| nearEnd/);
  assert.match(skin, /alreadyMatches\) break/);
  assert.match(skin, /setShowAudioSubtitleModal\(false\)/);
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /startupPlanRef\.current=null;try\{const chosen=await prepareStartup\(season/);
  assert.match(nav, /handleSeasonChange = async \(newSeason: number, targetEpisode = 1\)/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /handleSeasonChange\(targetSeason, targetEpisode\)/);
  const dl = read('src/services/downloadService.ts');
  assert.match(dl, /hasOfflineBlob: false, \/\/ web: download p\/ o SO, sem blob offline provado[\s\S]{0,80}downloadState: \"external\"/);
  const checks = read('server/services/playbackChecks.ts');
  assert.doesNotMatch(checks, /clearTimeout\(timeout\);\n      if \(!res\.ok\)/);
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /peekPrepared\(ticketKey\)/);
  const cat = read('server/services/catalogueSources.ts');
  assert.match(cat, /audioPriority === 1 \? previousFresh\.audioPriority/);
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /stableTicks >= 20/);
});
