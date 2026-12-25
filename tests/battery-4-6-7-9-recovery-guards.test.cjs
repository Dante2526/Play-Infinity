// Bateria 2026-12-16 itens 4/6/7/9: MixDrop engolia erro fatal na
// abertura, consumePreparedStartup não sincronizava startupHintsRef,
// setupInitialServer perdia ?t= sem urls[key], timer órfão no Live e
// healers da skin matando download íntegro como corrompido.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const { createMixdropRecovery } = loadProduction(
  'server/services/mixdropRecovery.ts', ['createMixdropRecovery']);

function fakeVideo({ paused = true, src = '' } = {}) {
  const events = new Map();
  return {
    paused, src, ended: false, seeking: false, currentTime: 0, duration: 100,
    readyState: 0, networkState: 2, error: null, loads: 0, pauses: 0,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    addEventListener(name, fn) { events.set(name, [...(events.get(name) || []), fn]); },
    removeEventListener(name, fn) { events.set(name, (events.get(name) || []).filter(f => f !== fn)); },
    emit(name) { for (const fn of [...(events.get(name) || [])]) fn(); },
    pause() { this.pauses++; this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
    load() { this.loads++; },
  };
}

test('4: erro inicial antes do play (video.paused) recarrega e depois fataliza', () => {
  const video = fakeVideo({ paused: true });
  const fatals = [];
  const recovery = createMixdropRecovery(video, {
    sourceUrl: '/api/md-proxy?fixture=1', startPaused: false,
    onFatal: (reason) => fatals.push(reason),
  });
  video.emit('error');
  assert.equal(video.loads, 1, 'primeiro erro recarrega a fonte');
  assert.equal(recovery.holding, true);
  video.emit('error');
  assert.deepEqual(fatals, ['mixdrop_media_error']);
  recovery.destroy();
});

test('4: abertura pausada pedida (startPaused) não recarrega nem fataliza', () => {
  const video = fakeVideo({ paused: true });
  const fatals = [];
  const recovery = createMixdropRecovery(video, {
    sourceUrl: '/api/md-proxy?fixture=1', startPaused: true,
    onFatal: (reason) => fatals.push(reason),
  });
  video.emit('error');
  assert.equal(video.loads, 0);
  assert.deepEqual(fatals, []);
  recovery.destroy();
});

test('4: erro sob MSE não arma holding/reload (fallback nativo é dono)', () => {
  const video = fakeVideo({ paused: true, src: 'blob:fixture' });
  const fatals = [];
  const recovery = createMixdropRecovery(video, {
    sourceUrl: '/api/md-proxy?fixture=1', startPaused: false,
    onFatal: (reason) => fatals.push(reason),
  });
  video.emit('error');
  assert.equal(video.loads, 0);
  assert.equal(recovery.holding, false);
  assert.deepEqual(fatals, []);
  recovery.destroy();
});

test('4: rota passa startPaused p/ a recovery', () => {
  const route = read('server/routes/mixdrop.ts');
  assert.match(route, /createMixdropRecovery\.toString\(\)\}\)\(art\.video, \{\s*sourceUrl: videoUrl,\s*startPaused: startPaused,/);
});

test('6: startupHintsRef sincroniza no render e no consumePreparedStartup', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /const startupHintsRef = useRef\(startupHints\);\s*startupHintsRef\.current = startupHints;/);
  assert.match(modal, /startupHintsRef\.current = \{ identity: plan\.identity, hints: demoteDeniedWarmHints\(plan\.hints, plan\.health \|\| \{\}\) \};\s*setStartupHints\(startupHintsRef\.current\);/);
});

test('7: setupInitialServer reaplica ?t= sem urls[key] (VIP/WatchPlay/closure velha)', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /if \(startupPlanRef\.current\?\.urls\[targetServerKey\]\) \{\s*targetUrl = withResumeTimeParam\(startupPlanRef\.current\.urls\[targetServerKey\], lastKnownTimeRef\.current\);\s*\} else if \(lastKnownTimeRef\.current > 2\) \{[\s\S]*?targetUrl = withResumeTimeParam\(targetUrl, lastKnownTimeRef\.current\);/);
});

test('9-Live: todo reset do contador cancela o timer de backoff', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  // Helper + handleOnline + estável + seleção manual (canal/reload já limpavam inline).
  assert.ok((live.match(/clearSingleServerReloadTimer\(\);/g) || []).length >= 3);
  assert.match(live, /const handleOnline = \(\) => \{[\s\S]*?clearSingleServerReloadTimer\(\);[\s\S]*?setReloadNonce/);
  assert.match(live, /onSelectServer: \(idx, isDead\) => \{\s*freezeReloadsRef\.current = 0;\s*singleServerReloadsRef\.current = 0;\s*clearSingleServerReloadTimer\(\);/);
});

test('9-Offline: healers da skin ignoram srv_download', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /watchPartyGuestRef\.current \|\| activeServerKeyRef\.current === "srv_download"\) return;/);
  assert.match(skin, /const stale = activeServerKey !== "srv_download" &&/);
  assert.match(skin, /if \(!isSyncStale \|\| watchPartyGuest \|\| activeServerKey === "srv_download"\)/);
  assert.match(skin, /activeServerKey !== "srv_download";/);
});
