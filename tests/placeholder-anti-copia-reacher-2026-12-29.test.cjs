/**
 * Reacher T1E6 (2026-12-29): tela anti-cópia atrás da skin no VOD.
 * A cópia Byse servida era placeholder de 60s (6 segmentos), episódio
 * real 48:41 no Encontrei. Sonda só conferia #EXTM3U/ftyp e marcava
 * media_verified. Agora duração HLS <120s e MP4 <6MB = cópia morta.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function loadPlaceholder() {
  const output = await esbuild.build({
    entryPoints: [path.join(root, 'server/services/placeholderMedia.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const filename = path.join(root, 'tests/virtual-placeholderMedia.cjs');
  const m = new Module(filename, module);
  m.filename = filename; m.paths = module.paths;
  m._compile(output.outputFiles[0].text, filename);
  return m.exports;
}

test('manifesto placeholder de 60s é rejeitado, episódio real passa', async () => {
  const { hlsManifestDurationSeconds, hlsVariantUrl, isPlaceholderDuration } = await loadPlaceholder();
  const placeholder = '#EXTM3U\n' + '#EXTINF:10.0,\nseg.ts\n'.repeat(6) + '#EXT-X-ENDLIST';
  assert.equal(hlsManifestDurationSeconds(placeholder), 60);
  assert.equal(isPlaceholderDuration(60), true);
  assert.equal(isPlaceholderDuration(48 * 60 + 41), false);
  assert.equal(isPlaceholderDuration(11 * 60), false, 'anime curto passa');
  assert.equal(isPlaceholderDuration(null), false, 'sem prova não rejeita');
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=94390\nvariant.m3u8\n';
  assert.equal(hlsManifestDurationSeconds(master), null);
  assert.equal(hlsVariantUrl(master, 'https://cdn.example.com/a/master.m3u8'), 'https://cdn.example.com/a/variant.m3u8');
});

test('MP4 placeholder por tamanho, sem total não rejeita', async () => {
  const { isPlaceholderMp4Size } = await loadPlaceholder();
  const h = (map) => ({ get: (n) => map[n.toLowerCase()] ?? null });
  assert.equal(isPlaceholderMp4Size(h({ 'content-range': 'bytes 0-1023/3000000' })), true);
  assert.equal(isPlaceholderMp4Size(h({ 'content-range': 'bytes 0-1023/700000000' })), false);
  assert.equal(isPlaceholderMp4Size(h({})), false);
});

test('sondas Byse/MixDrop/StreamTape/health usam a guarda', () => {
  assert.match(read('server/services/byse/sources.ts'), /isPlaceholderDuration\(duration\)/);
  assert.match(read('server/routes/mixdrop.ts'), /isPlaceholderMp4Size\(response\.headers, response\.status\)/);
  assert.match(read('server/services/streamtapeSources.ts'), /isPlaceholderMp4Size\(response\.headers, response\.status\)/);
  assert.match(read('server/services/playbackHealth.ts'), /isPlaceholderMp4Size\(response\.headers, response\.status\)/);
});
