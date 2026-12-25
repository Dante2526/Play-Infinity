'use strict';
// Harry Potter S1E1 (2026-12-25): episódio só apareceu depois da
// checagem direta. Causa: discovery vazia (só fontes BYSE) virava
// listed=false do trio por 5min, escondendo MixDrop sem sondar.
// Seletor: "ou tem ou não tem" — inconclusivo não lista; branco original.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('discovery vazia é inconclusiva, nunca ausência do trio', () => {
  const route = read('server/routes/playbackHealth.ts');
  assert.doesNotMatch(route, /discoveryNegativeSettled/);
  assert.doesNotMatch(route, /listed:false,audioPriority:2/);
  assert.match(route, /if\(trioKeys\.includes\(key\)\)return\[key,\{warm:false\}\]/);
  assert.match(route, /created\.sources\?\.length\?600000:60000/, 'vazio só 60s');
});

test('caches de título novo não escondem estreia', () => {
  for (const rel of ['server/services/encontreiResolver.ts', 'server/services/vizerResolver.ts']) {
    const src = read(rel);
    assert.match(src, /FRESH_LISTING_TTL_MS = 2 \* 60 \* 1000/, rel);
    assert.match(src, /expires: Date\.now\(\) \+ 60000/, `${rel}: slug sem TMDB expira`);
    assert.doesNotMatch(src, /FreshTmdbCache\.set\(cacheKey, null\)/, rel);
  }
  assert.match(read('server/services/encontreiResolver.ts'), /ENC_NEG_TTL_MS = 60 \* 1000/);
  assert.match(read('server/services/playableBatch.ts'), /PROBE_NEGATIVE_TTL_MS = 2 \* 60 \* 1000/);
  const client = read('src/services/episodeAvailability.ts');
  assert.match(client, /clientPlayableCache = new Map<string, \{ playable: boolean; expires: number \}>/);
  assert.match(client, /isPlayable \? CLIENT_CACHE_TTL : 60000/, 'negativo do cliente expira');
});

test('seletor só prova real, branco, sem Não confirmado', () => {
  const modal = read('src/components/player/AudioSubtitleModal.tsx');
  assert.doesNotMatch(modal, /yellow/);
  assert.match(modal, /bg-white text-black font-bold border-white/);
  assert.match(modal, /focus-visible:ring-white/);
  assert.doesNotMatch(modal, /unconfirmed \? 'Não confirmado'/);
  const integration = read('src/utils/playerIntegration.ts');
  assert.match(integration, /serverContentEvidence\(server\.key, hints, health\) === 'confirmed'/);
  // Unknown fresco respeita TTL; refresh ao abrir força re-sonda.
  assert.match(integration, /state === 'unknown' && !options\.forceUnknown/);
  assert.match(read('src/components/VideoPlayerModal.tsx'), /forceUnknown: true/);
});
