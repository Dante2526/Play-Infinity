const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const skin = read('src/components/NetflixPlayerSkin.tsx');
const subtitleCues = read('src/hooks/useSubtitleCues.ts');
const gestures = read('src/hooks/usePlayerGestures.ts');
const scrubber = read('src/hooks/useProgressScrubber.ts');

// --- Fase 2 (skin): hooks ligados, sem duplicação na skin -------------------

test('hooks da Fase 2 estão ligados na skin e sem implementação duplicada', () => {
  assert.match(skin, /useSubtitleCues\(\{/);
  assert.match(skin, /usePlayerGestures\(\{/);
  assert.match(skin, /useProgressScrubber\(\{/);
  // Implementações saíram da skin
  assert.doesNotMatch(skin, /const \[selectedSubtitle, setSelectedSubtitle\]/);
  assert.doesNotMatch(skin, /const \[vttCues, setVttCues\]/);
  assert.doesNotMatch(skin, /const handleScreenTouchStart =/);
  assert.doesNotMatch(skin, /const \[isScrubbing, setIsScrubbing\]/);
  assert.doesNotMatch(skin, /const getTimeFromEvent = useCallback/);
  assert.doesNotMatch(skin, /const handleProgressBarMouseDown =/);
  assert.doesNotMatch(skin, /getTimelinePreviewImages/);
  assert.doesNotMatch(skin, /parseVtt\(/);
});

test('núcleo postMessage continua na skin (não extraído)', () => {
  assert.match(skin, /const \[playerStatus, setPlayerStatus\] = useState<NetflixPlayerStatus>/);
  assert.match(skin, /const sendCommand = useCallback\(/);
  assert.match(skin, /const handleMessage = \(e: MessageEvent\) => \{/);
  assert.match(skin, /savePlaybackProgress\(\{/);
  // Hooks não falam postMessage por conta própria
  assert.doesNotMatch(subtitleCues, /\.postMessage\(/);
  assert.doesNotMatch(gestures, /\.postMessage\(/);
  assert.doesNotMatch(scrubber, /\.postMessage\(/);
});

// --- Invariantes preservadas nos hooks --------------------------------------

test('useSubtitleCues preserva seleção manual, fetch com timeout, offset e snap', () => {
  assert.match(subtitleCues, /subtitleManuallyChosenRef\.current = true/);
  assert.match(subtitleCues, /playinfinity_sub_offset_tv_/);
  assert.match(subtitleCues, /playinfinity_sub_offset_movie_/);
  assert.match(subtitleCues, /\}, 10000\);/);
  assert.match(subtitleCues, /computeSnapOffsetToSpeech\(vttCues, exactTime, subtitleOffset, 12\)/);
  assert.match(subtitleCues, /findActiveSubtitleText\(vttCues, exactTime, subtitleOffset\)/);
  // Relógio interpolado limita extrapolação a 0.65s
  assert.match(subtitleCues, /Math\.min\(0\.65,/);
});

test('usePlayerGestures preserva zonas, limiar, limites e HUD', () => {
  assert.match(gestures, /touchModeRef\.current = isBrightnessZone \? "brightness" : "volume"/);
  assert.match(gestures, /if \(Math\.abs\(delta\) < 4\) return/);
  assert.match(gestures, /Math\.max\(0\.2, Math\.min\(1\.2, rawB\)\)/);
  assert.match(gestures, /onVolumeChange\(newV\)/);
  assert.match(gestures, /\}, 1200\);/);
  // Volume continua saindo pela skin (sendCommand + status otimista)
  assert.match(skin, /sendCommand\(\{ type: "SET_VOLUME", volume: newV \}\)/);
});

test('useProgressScrubber preserva previews, seek absoluto com resume e transição', () => {
  assert.match(scrubber, /getTimelinePreviewImages\(/);
  assert.match(scrubber, /imgs\.slice\(0, 12\)/);
  assert.equal(
    (scrubber.match(/SEEK_ABSOLUTE", time, resumePlay: shouldResume/g) || []).length,
    2,
    'mouseup e touchend disparam o mesmo seek absoluto',
  );
  assert.match(scrubber, /wasPlayingBeforeScrubRef\.current = !paused/);
  assert.equal((scrubber.match(/\}, 1400\);/g) || []).length, 2);
  assert.match(scrubber, /window\.addEventListener\("touchmove", handleGlobalTouchMove, \{ passive: false \}\)/);
  // Seek otimista continua atualizando o playerStatus na skin
  assert.match(skin, /onSeekOptimistic: \(time\) => setPlayerStatus\(\(p\) => \(\{ \.\.\.p, currentTime: time \}\)\)/);
});
