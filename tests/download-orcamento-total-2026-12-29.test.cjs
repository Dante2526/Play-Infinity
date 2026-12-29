// v182: resolver de token (12s) ficou fora do orçamento pré-headers.
// Pior caso frio: pool 8 + resolver 12 + headers 15 + peek 8 +
// renovação (12+15+8) = 78s > teto intermediário -> reset sem status
// no S23 (streamtape rede tent.3), curl quente não reproduzia.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('orçamento total pré-headers ~25s com resolver dentro', () => {
  const mix = read('server/routes/mixdrop.ts');
  const tape = read('server/routes/streamtapeRoutes.ts');
  for (const src of [mix, tape]) {
    assert.match(src, /setTimeout\(\(\) => resolve\(null\), 4000\)/); // pool
    assert.match(src, /setTimeout\(\(\) => resolve\((?:null|\{ token: null \})\), 6000\)/); // resolver
  }
  assert.match(mix, /headersTimer = setTimeout\(\(\) => controller\.abort\(\), 10000\)/);
  assert.match(tape, /headerTimeoutMs: 10000/);
  assert.match(tape, /peekTimeoutMs: 5000/);
  // Renovação MixDrop só com fôlego; sem isso 502 honesto.
  assert.match(mix, /Date\.now\(\) - downloadStartedAt > 15000/);
});

test('Carbon: renovação única, pool na sonda (auto-cura), sem attachment em Range', () => {
  const mix = read('server/routes/mixdrop.ts');
  const tape = read('server/routes/streamtapeRoutes.ts');
  const proxy = read('server/services/streamtapeMediaProxy.ts');
  const svc = read('src/services/downloadService.ts');
  const srv = read('server.ts');
  assert.match(mix, /let renewed = false/);
  assert.match(mix, /if \(downloadIdentity && rangeStart === 0\)/);
  assert.doesNotMatch(mix, /!isProbeRange/);
  assert.match(tape, /if \(identity && rangeStart === 0\)/);
  assert.match(mix, /if \(!req\.headers\.range\) res\.setHeader\("Content-Disposition"/);
  assert.match(proxy, /downloadFilename && !req\.headers\.range/);
  assert.match(svc, /timeoutMs: 25000/);
  assert.match(srv, /keepAliveTimeout = 65000/);
});
