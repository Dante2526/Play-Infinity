const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const root = path.join(__dirname, '..');
const build = esbuild.buildSync({
  entryPoints: [path.join(root, 'src/services/playbackStartup.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  define: { 'import.meta.env.VITE_PROXY_URL': '""' },
});
const m = new Module(__filename, module);
m._compile(build.outputFiles[0].text, __filename);
const api = m.exports;

const identity = 'tv:1100:1:1';
const input = {
  id: '1100', type: 'tv', season: 1, episode: 1,
  keys: ['srv_byse', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_streamtape', 'srv_mixdrop', 'srv_watchplay'],
  preferred: 'srv_byse',
};
// Log 2027-01-01 (Como Eu Conheci Sua Mãe S1E1): Byse warm+listed
// dublado, mas health unavailable/placeholder_media; MixDrop e
// StreamTape warm dublados available; Saimo unknown upstream_502.
const hints = {
  srv_byse: { listed: true, warm: true, audioPriority: 0 },
  srv_streamtape: { listed: true, warm: true, audioPriority: 0 },
  srv_mixdrop: { listed: true, warm: true, audioPriority: 0 },
  srv_saimo: { listed: true, warm: false, audioPriority: 0 },
  srv_saimo_mp4: { listed: true, warm: false, audioPriority: 0 },
};
const health = {
  srv_byse: { state: 'unavailable', reason: 'placeholder_media' },
  srv_streamtape: { state: 'available', reason: 'media_verified' },
  srv_mixdrop: { state: 'available', reason: 'media_verified' },
  srv_saimo_hls: { state: 'unknown', reason: 'upstream_502' },
  srv_saimo_mp4: { state: 'unknown', reason: 'upstream_502' },
  srv_watchplay: { state: 'unknown', reason: 'probe_timeout' },
};
function fixture(hintMap, healthMap) {
  const calls = [];
  return {
    calls,
    fetch: async (raw) => {
      const url = new URL(raw, 'https://test');
      calls.push(url);
      if (url.pathname.endsWith('candidates')) return Response.json({ identity, servers: hintMap });
      const key = url.searchParams.get('servers');
      const item = healthMap[key] || { state: 'unknown' };
      return Response.json({ identity, servers: { [key]: { ...item, checkedAt: Date.now() } } });
    },
  };
}

test('Byse warm placeholder não abre pelo fast-path com alternativa quente dublada', async () => {
  const f = fixture(hints, health);
  const plan = await api.preparePlaybackStartup(input, new AbortController().signal, () => {}, f.fetch);
  assert.notEqual(plan.selected, 'srv_byse');
  assert.ok(['srv_streamtape', 'srv_mixdrop'].includes(plan.selected),
    `selecionado deve ser alternativa provada, veio ${plan.selected}`);
  assert.ok(f.calls.slice(1).some((x) => x.searchParams.get('servers') === 'srv_byse'),
    'Byse quente é sondado antes de abrir');
});

test('Byse warm sem alternativa quente dublada mantém fast-path', async () => {
  const cold = {
    srv_byse: { listed: true, warm: true, audioPriority: 0 },
    srv_streamtape: { listed: true, warm: false, audioPriority: 0 },
    srv_mixdrop: { listed: true, warm: false, audioPriority: 0 },
  };
  const f = fixture(cold, health);
  const plan = await api.preparePlaybackStartup(input, new AbortController().signal, () => {}, f.fetch);
  assert.equal(plan.selected, 'srv_byse');
  assert.equal(f.calls.length, 1, 'fast-path não sonda');
});

test('troca manual explícita pro Byse continua direta mesmo com alternativa quente', async () => {
  const f = fixture(hints, health);
  const plan = await api.preparePlaybackStartup(
    { ...input, userPreferred: true }, new AbortController().signal, () => {}, f.fetch);
  assert.equal(plan.selected, 'srv_byse');
});

test('validação Byse rejeita manifesto placeholder antes de cachear warm', () => {
  const core = fs.readFileSync(path.join(root, 'server/services/byse/core.ts'), 'utf8');
  assert.match(core, /isPlaceholderDuration\(duration\)/);
  assert.match(core, /hlsVariantUrl\(text, candidate\)/);
});

test('health placeholder invalida cache warm do Byse', () => {
  const route = fs.readFileSync(path.join(root, 'server/routes/playbackHealth.ts'), 'utf8');
  assert.match(route, /placeholder_media'\)\{\s*\n(?:.*\n)*?\s*invalidateByseStream\(cached\.fileId,cached\.m3u8\)/);
});

test('transações Firestore ganham retry de contenção nos três irmãos', () => {
  for (const file of ['src/services/playbackHistory.ts', 'src/services/watchedEpisodes.ts']) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(src, /for \(let txAttempt = 0; ; txAttempt\+\+\)/);
    assert.match(src, /txAttempt < 2\) continue/);
  }
  const hq = fs.readFileSync(path.join(root, 'src/services/hqProgressSync.ts'), 'utf8');
  assert.match(hq, /txAttempt >= 2/);
  assert.match(hq, /failed-precondition/);
});
