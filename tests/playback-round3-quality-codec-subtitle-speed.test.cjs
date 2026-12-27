const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

function loadTs(rel) {
  const compiled = esbuild.buildSync({
    entryPoints: [path.join(__dirname, rel)],
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const m = new Module(__filename + rel, module);
  m._compile(compiled.outputFiles[0].text, __filename + rel);
  return m.exports;
}
const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

const quality = loadTs('../src/services/liveQuality.ts');
const vtt = loadTs('../src/utils/vttParser.ts');
const prefs = loadTs('../src/utils/playerPrefs.ts');
const mse = (() => {
  const fakeModule = { exports: {} };
  new Function('module', 'exports', read('../public/mp4-mse-engine.js'))(fakeModule, fakeModule.exports);
  return fakeModule.exports;
})();

const fakeStorage = () => {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
};

test('qualidade: opções únicas por altura, maior bitrate, desc', () => {
  const levels = [
    { height: 360, bitrate: 800_000 },
    { height: 720, bitrate: 2_500_000 },
    { height: 720, bitrate: 4_000_000 },
    { height: 1080, bitrate: 6_000_000 },
    { height: 0, bitrate: 128_000 },
  ];
  assert.deepEqual(quality.liveQualityOptions(levels), [
    { index: 3, height: 1080, bitrate: 6_000_000 },
    { index: 2, height: 720, bitrate: 4_000_000 },
    { index: 0, height: 360, bitrate: 800_000 },
  ]);
});

test('qualidade: preferência indisponível cai p/ maior que cabe no teto', () => {
  const levels = [{ height: 360 }, { height: 480 }, { height: 1080 }];
  assert.equal(quality.resolvePreferredLevelIndex(levels, null), -1); // Auto
  assert.equal(quality.resolvePreferredLevelIndex(levels, 720), 1); // 480, não 1080
  assert.equal(quality.resolvePreferredLevelIndex(levels, 1080), 2);
  assert.equal(quality.resolvePreferredLevelIndex(levels, 144), 0); // menor disponível
  assert.equal(quality.effectiveQualityHeight(levels, 720), 480);
  assert.equal(quality.resolvePreferredLevelIndex([], 720), -1);
});

test('qualidade: preferência persiste como altura e volta Auto', () => {
  const storage = fakeStorage();
  assert.equal(quality.loadLiveQualityPreference(storage), null);
  quality.saveLiveQualityPreference(720, storage);
  assert.equal(quality.loadLiveQualityPreference(storage), 720);
  quality.saveLiveQualityPreference(null, storage);
  assert.equal(quality.loadLiveQualityPreference(storage), null);
  quality.saveLiveQualityPreference(99999, storage);
  assert.equal(quality.loadLiveQualityPreference(storage), null);
});

test('ABR: estimativa inicial não prende em baixa nem acima do downlink', () => {
  assert.equal(quality.initialAbrEstimateBps(null), 2_500_000);
  assert.equal(quality.initialAbrEstimateBps(10), 7_000_000);
  assert.equal(quality.initialAbrEstimateBps(100), 8_000_000);
  assert.equal(quality.initialAbrEstimateBps(0.5), 800_000);
});

test('codec: HEVC no topo gera cap no maior decodificável; AVC embaixo toca', () => {
  const levels = [
    { height: 480, videoCodec: 'avc1.64001f', audioCodec: 'mp4a.40.2' },
    { height: 720, videoCodec: 'avc1.640020', audioCodec: 'mp4a.40.2' },
    { height: 1080, videoCodec: 'hvc1.1.6.L120', audioCodec: 'ac-3' },
  ];
  const can = (codec) => !/hvc1|ac-3/.test(codec);
  const verdict = quality.playableLevelVerdict(levels, can);
  assert.equal(verdict.capIndex, 1);
  assert.equal(verdict.allUnsupported, false);
  assert.deepEqual(verdict.unsupportedCodecs.sort(), ['ac-3', 'hvc1.1.6.L120']);
});

test('codec: vídeo sem suporte em tudo = trocar; só áudio AC-3 não mata o vídeo', () => {
  const hevcOnly = [{ height: 720, videoCodec: 'hvc1.1.6', audioCodec: 'mp4a.40.2' }];
  assert.equal(quality.playableLevelVerdict(hevcOnly, (c) => !c.startsWith('hvc1')).allUnsupported, true);
  const ac3Only = [{ height: 720, videoCodec: 'avc1.640020', audioCodec: 'ac-3' }];
  const v = quality.playableLevelVerdict(ac3Only, (c) => c !== 'ac-3');
  assert.equal(v.allUnsupported, false);
  assert.equal(v.capIndex, -1);
  // Codec não declarado nunca condena.
  assert.deepEqual(
    quality.playableLevelVerdict([{ height: 720 }], () => false),
    { capIndex: -1, allUnsupported: false, unsupportedCodecs: [] },
  );
});

test('rótulo de qualidade é honesto (Auto mostra altura atual)', () => {
  assert.equal(quality.liveQualityLabel({ preferredHeight: null, currentHeight: 720 }), 'Auto · 720p');
  assert.equal(quality.liveQualityLabel({ preferredHeight: null, maxHeight: 1080 }), 'Auto (até 1080p)');
  assert.equal(quality.liveQualityLabel({ preferredHeight: 720, currentHeight: 480 }), '480p');
});

test('legenda: offset clampado no teto da restauração', () => {
  assert.equal(vtt.clampSubtitleOffset(999), 120);
  assert.equal(vtt.clampSubtitleOffset(-999), -120);
  assert.equal(vtt.clampSubtitleOffset(1.234), 1.23);
  assert.equal(vtt.clampSubtitleOffset('x'), 0);
  const cues = read('../src/hooks/useSubtitleCues.ts');
  assert.match(cues, /clampSubtitleOffset\(computed\)/);
  assert.match(cues, /clampSubtitleOffset\(raw\)/);
});

test('legenda: trocar de versão não apaga offset salvo', () => {
  const modal = read('../src/components/player/AudioSubtitleModal.tsx');
  assert.doesNotMatch(modal, /updateSubtitleOffset\(0\);\s*\n\s*onSelectSubtitleAlternative/);
  assert.match(modal, /onSelectSubtitleAlternative\(idx\)/);
});

test('legenda: cue longa ativa atrás de cues curtas não some; entidades decodificam', () => {
  const cues = [{ start: 0, end: 2000, text: 'placa' }];
  for (let i = 0; i < 50; i++) cues.push({ start: 100 + i * 10, end: 105 + i * 10, text: `fala ${i}` });
  cues.sort((a, b) => a.start - b.start);
  assert.match(vtt.findActiveSubtitleText(cues, 1500, 0), /placa/);
  const parsed = vtt.parseVtt('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n&lt;risos&gt; &#8212; ok\n');
  assert.equal(parsed[0].text, '<risos> — ok');
});

test('velocidade: reaplica só reset da fonte, com graça e throttle', () => {
  const base = { desiredRate: 1.5, reportedRate: 1, nowMs: 10_000, lastUserChangeAtMs: 0, lastReapplyAtMs: 0 };
  assert.equal(prefs.shouldReapplyPlaybackRate(base), true);
  assert.equal(prefs.shouldReapplyPlaybackRate({ ...base, reportedRate: 1.5 }), false);
  assert.equal(prefs.shouldReapplyPlaybackRate({ ...base, lastUserChangeAtMs: 9_500 }), false);
  assert.equal(prefs.shouldReapplyPlaybackRate({ ...base, lastReapplyAtMs: 8_000 }), false);
  assert.equal(prefs.shouldReapplyPlaybackRate({ ...base, desiredRate: 1, reportedRate: 2 }), true);
});

test('velocidade: skin persiste na troca; modal não apaga pref via status', () => {
  const skin = read('../src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /applyUserPlaybackRate/);
  assert.match(skin, /shouldReapplyPlaybackRate/);
  const modal = read('../src/components/VideoPlayerModal.tsx');
  assert.doesNotMatch(modal, /patch\.playbackRate = data\.playbackRate/);
});

test('MSE: dual-audio escolhe mp4a português, não o primeiro inglês/ac-3', () => {
  const parsed = {
    tracks: [
      { handler: 'vide', sampleEntryType: 'hev1', codec: null },
      { handler: 'vide', sampleEntryType: 'avc1', codec: 'avc1.640028' },
      { handler: 'soun', sampleEntryType: 'ac-3', codec: null, language: 'por' },
      { handler: 'soun', sampleEntryType: 'mp4a', codec: 'mp4a.40.2', language: 'eng' },
      { handler: 'soun', sampleEntryType: 'mp4a', codec: 'mp4a.40.2', language: 'por' },
    ],
  };
  const selected = mse.selectedMseTracks(parsed);
  assert.equal(selected[0].sampleEntryType, 'avc1');
  assert.equal(selected[1].language, 'por');
  assert.equal(mse.buildMime(parsed), 'video/mp4; codecs="avc1.640028, mp4a.40.2"');
});

test('Bluetooth: normalizador de áudio sem buffer de playback', () => {
  const boost = read('../server/utils/playerAudioBoost.ts');
  assert.match(boost, /latencyHint: "interactive"/);
  assert.doesNotMatch(boost, /latencyHint: "playback"/);
});

test('Live: troca manual por nextLevel, sem currentLevel nem cap por CSS', () => {
  const live = read('../src/components/LivePlayerModal.tsx');
  assert.match(live, /hls\.nextLevel = idx >= 0 && cap >= 0 \? Math\.min\(idx, cap\) : idx/);
  assert.doesNotMatch(live, /\.currentLevel\s*=/);
  assert.match(live, /capLevelToPlayerSize: false/);
  assert.doesNotMatch(live, /qualityRecoveryInterval/);
  assert.match(live, /qualityMenuProps=/);
});

test('DASH: ClearKey validada e erro DRM/codec com mensagem verdadeira', () => {
  const engine = read('../src/services/liveDashEngine.ts');
  assert.match(engine, /\^\[0-9a-f\]\{32\}\$/);
  assert.match(engine, /proteção DRM \(ClearKey\)/);
  assert.match(engine, /codec de vídeo\/áudio que este aparelho não reproduz/);
  assert.match(engine, /defaultBandwidthEstimate: Math\.min\(initialAbrEstimateBps\(downlinkMbps\), 5_000_000\)/);
});

test('fallback MSE->nativo preserva velocidade nos dois wrappers', () => {
  for (const rel of ['../server/routes/streamtapeRoutes.ts', '../server/routes/mixdrop.ts']) {
    const src = read(rel);
    assert.match(src, /savedRate/);
    assert.match(src, /playbackRate = savedRate/);
    assert.match(src, /mp4-mse-engine\.js\?v=9/);
  }
});
