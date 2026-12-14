// Bugs #14/#15: convidado da watch party não publica comando na
// própria window online (pendingSeek fantasma travava a sync inicial)
// e MEDIA_ERROR fatal tem teto de recuperação nos wrappers HLS.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('#14 apply* da sala: window só offline, iframe online', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  for (const fn of ['applySeek', 'applyPlay', 'applyPause', 'applyPlaybackRate']) {
    const start = modal.indexOf(`${fn}:`);
    assert.ok(start >= 0, fn);
    const body = modal.slice(start, start + 500);
    assert.match(body, /isOfflineMediaRef\.current/, fn);
    // window.postMessage só dentro do ramo offline (antes do return)
    const winIdx = body.indexOf('window.postMessage');
    const retIdx = body.indexOf('return;');
    assert.ok(winIdx >= 0 && retIdx > winIdx, `${fn}: window sem guarda offline`);
  }
});

test('#14 getLocalState do convidado reporta posição confirmada', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /watchPartyRoleRef\.current === "guest"\s*\n?\s*\? lastKnownTimeRef\.current/);
});

test('#14 switchTitle extrapola desde o recebimento real', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const hook = read('src/hooks/useWatchParty.ts');
  assert.match(modal, /extrapolatedPosition\(room\.state, receivedAtMs, Date\.now\(\)\)/);
  assert.doesNotMatch(modal, /extrapolatedPosition\(room\.state, Date\.now\(\), Date\.now\(\)\)/);
  assert.equal((hook.match(/d\.switchTitle\(currentRoom, roomReceivedAtRef\.current\)/g) || []).length, 2);
});

test('#15 MEDIA_ERROR com teto e reset em FRAG_BUFFERED', () => {
  const files = [
    'server/routes/saimoRoutes.ts',
    'server/services/streamberryResolver.ts',
    'server/services/anidigitalResolver.ts',
    'server/routes/myembedRoutes.ts',
  ];
  for (const file of files) {
    const src = read(file);
    assert.match(src, /hls\._mediaFails = \(hls\._mediaFails \|\| 0\) \+ 1/, file);
    assert.match(src, /hls\._mediaFails > 3/, file);
    assert.match(src, /_mediaFails === 2\) hls\.swapAudioCodec\(\)/, file);
    assert.match(src.slice(src.indexOf('MEDIA_ERROR')), /FRAG_BUFFERED[\s\S]{0,120}_mediaFails = 0/, file);
    // nenhum recoverMediaError solto fora do ramo contado/A-V heal
    const mediaCase = src.slice(src.indexOf('MEDIA_ERROR'));
    assert.ok(mediaCase.indexOf('_mediaFails') < mediaCase.indexOf('hls.recoverMediaError()'), file);
  }
});
