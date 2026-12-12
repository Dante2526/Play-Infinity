const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('Bug 1 (Pass 2): handleExtract aceita /api/anidigital-proxy-iframe e blockedServerKeys usa effectiveMovieId/resolvedId', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  // Fase 1 da refatoração: isBlockedByAdmin/chaves de servidor saíram do
  // modal para src/utils/playerServerKeys.ts.
  const serverKeys = read('src/utils/playerServerKeys.ts');
  assert.match(modal, /cleanUrl\.startsWith\("\/api\/anidigital-proxy-iframe"\)/);
  assert.match(modal, /cleanUrl\.startsWith\("\/api\/anidigital-stream"\)/);
  assert.match(serverKeys, /key === 'srv_vidsrc'/);
  assert.match(serverKeys, /export function isBlockedByAdmin/);
  assert.match(modal, /serverKey === "srv_vidsrc"/);
  assert.match(modal, /effectiveMovieId \? Number\(effectiveMovieId\)/);
});

test('Bug 2 (Pass 2): Seriesflix (vidsrcRoutes) usa hls.js local, buffered em segundos, fallback mudo correto e ?t=', () => {
  const vidsrc = read('server/routes/vidsrcRoutes.ts');
  assert.match(vidsrc, /<script src="\/api\/byse-hls\.js"><\/script>/);
  assert.match(vidsrc, /buildPlayerAudioNormalizerScript\("video"\)/);
  assert.match(vidsrc, /buffered:bufferedEnd/);
  assert.doesNotMatch(vidsrc, /buffered:video\.buffered&&video\.buffered\.length>0\?\(video\.buffered\.end\(video\.buffered\.length-1\)\/Math\.max/);
  assert.match(vidsrc, /video\.play\(\)[\s\S]{0,180}video\.muted=true[\s\S]{0,160}WATCHPLAY_AUTOPLAY_MUTED/);
  assert.match(vidsrc, /if \(e\.source !== window\.parent\) return;/);
  assert.match(vidsrc, /cmd\.type==='REQUEST_STATUS'/);
  assert.match(vidsrc, /startPosition:initialSeek>0\?initialSeek:-1/);
});

test('Bug 3 (Pass 2): MixDrop passa initialTime ao MSE e mseNative (MixDrop + StreamTape) tem guarda anti-duplo startPlayback', () => {
  const mixdrop = read('server/routes/mixdrop.ts');
  assert.match(mixdrop, /var initialResumeAt = \$\{Math\.max\(0, Number\(req\.query\.t\) \|\| 0\)\};/);
  assert.match(mixdrop, /initialTime:\s*initialResumeAt > 2 \? initialResumeAt : 0/);
  assert.match(mixdrop, /var started = false;\s*var startPlayback = function \(\) \{\s*if \(started\) return;\s*started = true;/);
  assert.match(mixdrop, /if \(startPaused\)/);

  const streamtape = read('server/routes/streamtapeRoutes.ts');
  assert.match(streamtape, /var started = false;\s*var startPlayback = function \(\) \{\s*if \(started\) return;\s*started = true;/);
});

test('Bug 4 (Pass 2): Saimo e VidSrc possuem idle timeout por chunk e X-Accel-Buffering: no', () => {
  const saimo = read('server/routes/saimoRoutes.ts');
  const bufferingMatches = saimo.match(/X-Accel-Buffering",\s*"no"/g) || [];
  assert.ok(bufferingMatches.length >= 2, 'Saimo HLS segment e MP4 stream devem desativar proxy buffering no Nginx');
  assert.match(saimo, /nodeStream\.on\("data",\s*armIdle\)/);
  assert.match(saimo, /armTimer\(12000\);\s*const buf = Buffer\.from\(await upstream\.arrayBuffer\(\)\);\s*clearTimeout\(timer\);/);

  const vidsrc = read('server/routes/vidsrcRoutes.ts');
  assert.match(vidsrc, /X-Accel-Buffering",\s*"no"/);
  // Idle batch2: loop reader.read() com timer só esperando o upstream
  // (não pune backpressure de cliente lento, ao contrário do pipe+data).
  assert.match(vidsrc, /reader\.read\(\),/);
  assert.match(vidsrc, /idleTimer = setTimeout/);
  assert.match(vidsrc, /clearTimeout\(idleTimer\)/);
});

test('Bug 5 (Pass 2): NetflixPlayerSkin trata seek reverso via seekOriginTimeRef, desmuta em SET_VOLUME e auto-rola gaveta de episódios', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // seekOriginTimeRef é dono do scrubber (useProgressScrubber, Fase 2); a
  // skin consome o ref no handleMessage para o seek reverso.
  assert.match(read('src/hooks/useProgressScrubber.ts'), /const seekOriginTimeRef = useRef<number>\(0\);/);
  assert.match(skin, /seekOriginTimeRef/);
  assert.match(skin, /const seekForward = seekTarget >= seekOrigin;/);
  assert.match(skin, /!seekForward && incomingTime <= seekTarget \+ 1\.5 && incomingTime < seekOrigin - 0\.5/);
  assert.match(skin, /if \(prev\.muted && next > 0\) \{\s*sendCommand\(\{ type: "SET_MUTED", muted: false \}\);/);
  assert.match(skin, /activeDrawerEpisodeRef\.current\?\.scrollIntoView\(\{ block: 'center' \}\)/);

  const byse = read('server/services/byse/core.ts');
  assert.match(byse, /if \(d\.type === "SET_VOLUME"[\s\S]{0,120}if \(d\.volume > 0\) v\.muted = false/);

  const mixdrop = read('server/routes/mixdrop.ts');
  assert.match(mixdrop, /case "SET_VOLUME":[\s\S]{0,360}if \(volVal > 0\) art\.muted = false/);

  const scrapers = read('server/routes/animeStreamRoutes.ts');
  assert.match(scrapers, /case "SET_VOLUME":[\s\S]{0,360}if \(volNext > 0\) art\.muted = false/);
});
