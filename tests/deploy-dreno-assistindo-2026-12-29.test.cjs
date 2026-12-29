const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
test('dreno do deploy cobre conexão longa de quem assiste (60s)', () => {
  const lifecycle = fs.readFileSync(path.join(root, 'server/utils/serverLifecycle.ts'), 'utf8');
  const eco = fs.readFileSync(path.join(root, 'ecosystem.config.cjs'), 'utf8');
  assert.match(lifecycle, /DEFAULT_DRAIN_TIMEOUT_MS = 60 \* 1000/);
  assert.match(eco, /configuredDrain : 60 \* 1000/);
  // kill_timeout do PM2 continua maior que o dreno
  assert.match(eco, /kill_timeout: drainTimeout \+ 30000/);
  // rolling: 2 instâncias cluster, worker novo serve enquanto velho drena
  assert.match(eco, /instances: 2/);
  assert.match(eco, /exec_mode: "cluster"/);
});
test('reload silencioso nunca com player aberto ou download vivo', () => {
  const banner = fs.readFileSync(path.join(root, 'src/components/WebUpdateBanner.tsx'), 'utf8');
  assert.match(banner, /playerOpen: hasOpenPlayer\(\)/);
  assert.match(banner, /downloadInFlight: hasDownloadInFlight\(\)/);
});
