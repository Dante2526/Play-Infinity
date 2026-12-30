/**
 * Near, 2026-12-30: se a verificação já sabe que a cópia é placeholder,
 * o servidor nem aparece no Áudio+Servidor ("ou tem ou não tem").
 * Reacher T1E6: Byse quente (URL em cache) com cópia placeholder de 60s
 * aparecia no seletor sem ninguém conferir duração.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');
function load(entry) {
  const compiled = esbuild.buildSync({ entryPoints: [path.join(__dirname, entry)], bundle: true, platform: 'node', format: 'cjs', write: false });
  const m = new Module(__filename + entry, module);
  m._compile(compiled.outputFiles[0].text, __filename + entry);
  return m.exports;
}
const { selectorEvidenceProbeKeys, filterServersWithContent } = load('../src/utils/playerIntegration.ts');
const { probeHealthMedia } = load('../server/services/playbackHealth.ts');

test('warm sem decisão fresca sonda (Byse/MixDrop/StreamTape/Saimo), frio Byse segue no prewarm', () => {
  const now = Date.now();
  const hints = Object.fromEntries(['srv_byse', 'srv_mixdrop', 'srv_streamtape', 'srv_saimo_mp4']
    .map(k => [k, { listed: true, warm: true }]));
  assert.deepEqual(
    selectorEvidenceProbeKeys(Object.keys(hints), 'srv_vip', hints, {}, now, { forceUnknown: true }),
    Object.keys(hints),
  );
  // Decisão fresca não re-sonda: available fica, unavailable sai.
  const health = {
    srv_byse: { state: 'unavailable', checkedAt: now },
    srv_mixdrop: { state: 'available', checkedAt: now },
  };
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_byse', 'srv_mixdrop'], 'srv_vip', hints, health, now, { forceUnknown: true }),
    [],
  );
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_byse'], 'srv_vip', { srv_byse: { listed: true, warm: false } }, {}, now),
    [],
  );
});

test('placeholder provado sai do seletor, até como ativo; cópia boa provada fica', () => {
  const now = Date.now();
  const servers = ['srv_byse', 'srv_mixdrop', 'srv_streamtape'].map(key => ({ key, label: key }));
  const hints = Object.fromEntries(servers.map(s => [s.key, { listed: true, warm: true }]));
  const health = {
    srv_byse: { state: 'unavailable', checkedAt: now },
    srv_mixdrop: { state: 'available', checkedAt: now },
    srv_streamtape: { state: 'available', checkedAt: now },
  };
  assert.deepEqual(
    filterServersWithContent(servers, 'srv_byse', hints, health).map(s => s.key),
    ['srv_mixdrop', 'srv_streamtape'],
  );
});

test('placeholder MP4 vira unavailable no health (irmãos MixDrop/StreamTape/Saimo)', async () => {
  const ftyp = new Uint8Array(1024);
  ftyp.set([0, 0, 0, 24], 0);
  ftyp.set(new TextEncoder().encode('ftypisom'), 4);
  const fetchFor = (total) => async () => new Response(ftyp, {
    status: 206,
    headers: { 'content-range': `bytes 0-1023/${total}`, 'content-type': 'video/mp4' },
  });
  const signal = new AbortController().signal;
  const placeholder = await probeHealthMedia('http://127.0.0.1/api/md-proxy?x=1', signal, fetchFor(3 * 1024 * 1024));
  assert.equal(placeholder.state, 'unavailable');
  assert.equal(placeholder.reason, 'placeholder_media');
  const real = await probeHealthMedia('http://127.0.0.1/api/md-proxy?x=1', signal, fetchFor(700 * 1024 * 1024));
  assert.equal(real.state, 'available');
});

test('prewarm que não prova mídia rebaixa warm do Byse (listado fica pra cascata)', () => {
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(modal, /warmed !== 'warmed'[\s\S]*?warm: false/);
});
