/** Itens 3-4: temporada forçada, cast direto, offline aspect/capa, native-player. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('WatchPlayer: episódio >50 só força T1 sem temporada >1 pedida', () => {
  const src = read('src/services/playerServers.ts');
  assert.match(src, /const watchSeason = ep > 50 && requestedSeason <= 1 \? 1 : requestedSeason;/);
  assert.doesNotMatch(src, /const watchSeason = ep > 50 \? 1/);
});

test('cast: tv normaliza pra series e rota só devolve fonte direta ou erro honesto', () => {
  const cast = read('server/routes/cast.ts');
  assert.match(cast, /rawMediaType === "tv" \? "series" : rawMediaType/);
  assert.match(cast, /resolveStreamberryProviderStream/);
  assert.match(cast, /url: `\/api\/streamberry-hls\?/);
  assert.match(cast, /Sem fonte direta pra cast/);
  assert.doesNotMatch(cast, /watchplay\.shop|myfilmes\.vip/);
  const modal = read('src/components/CastModal.tsx');
  assert.match(modal, /&name=\$\{encodeURIComponent\(title \|\| ''\)\}/);
});

test('offline: aspect igual ao iframe e capa segura até seek de retomada pousar', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /objectFit: aspectRatio === "cover" \? "cover" : aspectRatio === "stretch" \? "fill" : "contain"/);
  assert.match(modal, /offlineResumeSeekPendingRef/);
  // onPlay não revela/confirma enquanto o seek de retomada não pousa
  // nem sob pausa intencional (play espúrio não confirma).
  assert.match(modal, /if \(offlineResumeSeekPendingRef\.current \|\| hasIntentionalPause\(\)\) return;\s*\n\s*setPlayerSkinReady\(true\);/);
  // Capa (overlay) segura sem playbackConfirmed, mas pausa intencional
  // confirmada pronta (pausedReady) libera sem fingir reprodução.
  assert.match(modal, /\(\(!playbackConfirmedRef\.current && !pausedReady\) \|\| !iframeVisible\)/);
  assert.match(modal, /onSeeked=\{\(e\) => \{/);
  // Seek pousou: limpa o pending e só toca se era pra tocar e não há
  // pausa intencional vigente.
  assert.match(modal, /onSeeked=\{\(e\) => \{\s*\n\s*if \(!offlineResumeSeekPendingRef\.current\) return;\s*\n\s*offlineResumeSeekPendingRef\.current = false;[\s\S]{0,200}if \(offlinePlayAfterSeekRef\.current && !hasIntentionalPause\(\)\)/);
});

test('native-player: ended, t= inicial, REQUEST_STATUS, buffering, buffered em segundos', () => {
  const src = read('server/routes/nativePlayerRoutes.ts');
  assert.match(src, /WATCHPLAY_VIDEO_ENDED/);
  assert.match(src, /const initialTime = Math\.max\(0, Math\.floor\(Number\(req\.query\.t\) \|\| 0\)\);/);
  assert.match(src, /cmd\.type === 'REQUEST_STATUS'/);
  assert.match(src, /buffering: \(video\.readyState < 2/);
  assert.match(src, /buffered: video\.buffered && video\.buffered\.length > 0 \? video\.buffered\.end\(video\.buffered\.length - 1\) : 0,/);
  assert.doesNotMatch(src, /buffered:.*\* 100/);
  assert.match(src, /video\.addEventListener\('waiting', sendStatus\)/);
  assert.match(src, /video\.addEventListener\('canplay', sendStatus\)/);
});
