/** Admin nomeia o aparelho reproduzindo (lease vivo), sem inventar. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const sub = loadProduction('src/utils/subscriptionStatus.ts', ['isAdminEmail', 'deriveStatus']);
const leases = loadProduction('server/services/playbackLeases.ts',
  ['pruneExpiredLeases', 'activeLeaseDevices', 'normalizeLeaseProfileId', 'summarizeAdminPlaybackNow'],
  { deriveStatus: sub.deriveStatus, isAdminEmail: sub.isAdminEmail });
const NOW = 1_700_000_000_000;
const lease = (deviceId, label, expiresAt) => ({
  leaseId: 'x', deviceId, sessionId: 's', label, deviceType: 'desktop',
  profileId: 'principal', profileName: 'Principal', kind: 'vod',
  startedAt: NOW - 60000, lastSeenAt: NOW - 5000, expiresAt,
});
test('só lease vivo entra, expirado fora, sem leaseId/sessionId', () => {
  const out = leases.summarizeAdminPlaybackNow([
    { uid: 'u1', leases: { a: lease('dev_pc', 'Chrome (Windows)', NOW + 30000), b: lease('dev_tv', 'Smart TV', NOW - 1) } },
    { uid: 'u2', leases: { c: lease('dev_tv2', 'Smart TV', NOW - 1) } },
    { uid: 'u3', leases: null },
  ], NOW);
  assert.deepEqual(Object.keys(out), ['u1']);
  assert.equal(out.u1[0].label, 'Chrome (Windows)');
  assert.equal(out.u1[0].leaseId, undefined);
  assert.equal(out.u1[0].sessionId, undefined);
});
test('rota admin + badge/drawer/modal nomeiam aparelho', () => {
  assert.match(read('server/routes/adminOps.ts'), /\/playback-now/);
  assert.match(read('src/services/adminUsersService.ts'), /playback-now/);
  const list = read('src/components/admin/AdminUsersList.tsx');
  assert.match(list, /Assistindo agora · \$\{playbackLabel\}/);
  assert.match(list, /Reproduzindo agora/);
  assert.match(read('src/pages/AdminPage.tsx'), /Assistindo em \$\{\(user\.playbackNowDevices \|\| \[\]\)/);
});
