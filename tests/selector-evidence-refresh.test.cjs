const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');
const compiled = esbuild.buildSync({ entryPoints: [path.join(__dirname, '../src/utils/playerIntegration.ts')], bundle: true, platform: 'node', format: 'cjs', write: false });
const m = new Module(__filename + '.fixture', module);
m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
const { selectorEvidenceProbeKeys, filterServersWithContent } = m.exports;

test('seletor sonda quem ficou sem prova na abertura (caso Jogos Vorazes O Final)', () => {
  const now = Date.now();
  const keys = ['srv_byse', 'srv_mixdrop', 'srv_streamtape', 'srv_watchplay', 'srv_vip', 'srv_vidara', 'srv_lulu', 'srv_saimo_hls', 'srv_saimo_mp4'];
  // Abertura: só Saimo Turbo provado; resto unprobed/absent sem health.
  const hints = { srv_saimo_mp4: { listed: true }, srv_mixdrop: { listed: false } };
  const probe = selectorEvidenceProbeKeys(keys, 'srv_saimo_mp4', hints, {}, now);
  assert.deepEqual(probe, keys.filter(k => k !== 'srv_saimo_mp4'));
  // Após refresh com health verificado, seletor mostra os provados.
  const health = Object.fromEntries(['srv_mixdrop', 'srv_streamtape', 'srv_watchplay', 'srv_saimo_hls'].map(k => [k, { state: 'available', checkedAt: now }]));
  health.srv_vip = { state: 'unavailable', checkedAt: now };
  const servers = keys.map(key => ({ key, label: key, internalOnly: key === 'srv_streamtape' }));
  const visible = filterServersWithContent(servers, 'srv_saimo_mp4', hints, health).map(s => s.key);
  for (const k of ['srv_mixdrop', 'srv_streamtape', 'srv_watchplay', 'srv_saimo_hls', 'srv_saimo_mp4']) assert.ok(visible.includes(k), k);
  assert.ok(!visible.includes('srv_vip'));
  // Confirmado/unavailable fresco não re-sonda.
  assert.deepEqual(selectorEvidenceProbeKeys(['srv_mixdrop', 'srv_vip'], 'srv_saimo_mp4', hints, health, now), []);
});

test('abrir modal Áudio+Servidor dispara refresh no modal', () => {
  const skin = fs.readFileSync(path.join(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(skin, /onServersModalOpen\?\.\(\)/);
  assert.match(modal, /onServersModalOpen=\{refreshSelectorEvidence\}/);
  assert.match(modal, /selectorEvidenceProbeKeys\(serversRef\.current/);
});

test('unknown fresco respeita TTL; refresh ao abrir força re-sonda', () => {
  const now = Date.now();
  const freshUnknown = { srv_vip: { state: 'unknown', checkedAt: now } };
  assert.deepEqual(selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, freshUnknown, now), []);
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, freshUnknown, now, { forceUnknown: true }),
    ['srv_vip'],
  );
  const expiredUnknown = { srv_vip: { state: 'unknown', checkedAt: now - 21000 } };
  assert.deepEqual(selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, expiredUnknown, now), ['srv_vip']);
  const freshUnavailable = { srv_vip: { state: 'unavailable', checkedAt: now } };
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, freshUnavailable, now, { forceUnknown: true }),
    [],
  );
});
