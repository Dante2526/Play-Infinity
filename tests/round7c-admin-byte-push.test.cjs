const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function compileService(relPath) {
  const output = await esbuild.build({
    stdin: { contents: `export * from './${relPath}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-${path.basename(relPath, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('pushPayload: clique sem url cai na home, nunca /admin; tag/url propagam', async () => {
  const push = await compileService('server/services/pushPayload');
  const plain = push.buildPushPayload('Oi', 'corpo', ['t1']);
  assert.equal(plain.data.url, '/');
  assert.equal(plain.webpush.fcmOptions.link, 'https://play-infinity.stream/');
  const ep = push.buildPushPayload('Novo', 'corpo', ['t1'], {
    type: 'new_episode', tmdbId: '42', url: '/?pushTmdbId=42', tag: 'new_episode_42',
  });
  assert.equal(ep.data.url, '/?pushTmdbId=42');
  assert.equal(ep.webpush.fcmOptions.link, 'https://play-infinity.stream/?pushTmdbId=42');
  assert.equal(ep.android.notification.tag, 'new_episode_42');
  assert.equal(ep.webpush.notification.tag, 'new_episode_42');
  // url externa/absoluta não vira destino de clique
  const evil = push.buildPushPayload('Oi', 'corpo', ['t1'], { url: 'https://evil.example' });
  assert.equal(evil.data.url, '/');
});

test('isDeadFcmTokenError: só código que prova morte do token poda', async () => {
  const push = await compileService('server/services/pushPayload');
  assert.equal(push.isDeadFcmTokenError({ code: 'messaging/registration-token-not-registered' }), true);
  assert.equal(push.isDeadFcmTokenError({ code: 'messaging/invalid-registration-token' }), true);
  // payload malformado / credencial do servidor NÃO podem podar todo mundo
  assert.equal(push.isDeadFcmTokenError({ code: 'messaging/invalid-argument' }), false);
  assert.equal(push.isDeadFcmTokenError({ code: 'messaging/mismatched-credential' }), false);
  assert.equal(push.isDeadFcmTokenError({ code: 'messaging/internal-error' }), false);
  assert.equal(push.isDeadFcmTokenError(null), false);
});

test('quiet hours de marketing 22h-08h America/Sao_Paulo; primária do cluster', async () => {
  const push = await compileService('server/services/pushPayload');
  // 2026-12-13T02:00Z = 23h do dia 12 em SP (UTC-3)
  assert.equal(push.isMarketingQuietHours(new Date('2026-12-13T02:00:00Z')), true);
  // 2026-12-13T15:00Z = 12h em SP
  assert.equal(push.isMarketingQuietHours(new Date('2026-12-13T15:00:00Z')), false);
  // 2026-12-13T10:30Z = 07h30 em SP
  assert.equal(push.isMarketingQuietHours(new Date('2026-12-13T10:30:00Z')), true);
  assert.equal(push.isPrimaryPushInstance({}), true);
  assert.equal(push.isPrimaryPushInstance({ NODE_APP_INSTANCE: '0' }), true);
  assert.equal(push.isPrimaryPushInstance({ NODE_APP_INSTANCE: '1' }), false);
});

test('watchers de push só rodam na primária (sem push duplicado no cluster)', () => {
  for (const f of ['server/services/catalogWatcher.ts', 'server/services/newReleasesWatcher.ts', 'server/services/dunningWatcher.ts']) {
    assert.match(read(f), /isPrimaryPushInstance\(\)/, f);
  }
});

test('catalogWatcher: dublado+legendado do mesmo episódio conta 1', async () => {
  const catalog = await compileService('server/services/catalogWatcher');
  const { counts } = catalog.countEpisodesWithOverlay([
    { tmdb_id: 10, serie_id: 1, season: 1, episode: 1 },
    { tmdb_id: 10, serie_id: 1, season: 1, episode: 1 },
    { tmdb_id: 10, serie_id: 1, season: 1, episode: 2 },
  ], [{ tmdb_id: 10, season: 1, episode: 2 }, { tmdb_id: 10, season: 1, episode: 3 }]);
  assert.equal(counts[10], 3);
});

test('audiência episódio novo: negou/dispensou não recebe; legado sem campo recebe', async () => {
  const audience = await compileService('server/services/newEpisodeAudience');
  const doc = (data) => ({ id: Math.random().toString(), data: { favoritos: [7], fcmToken: 'tok', ...data } });
  assert.equal(audience.selectNewEpisodeRecipients([doc({ notifPermission: 'denied' })], 7).tokens.length, 0);
  assert.equal(audience.selectNewEpisodeRecipients([doc({ notifPermission: 'dismissed' })], 7).tokens.length, 0);
  assert.equal(audience.selectNewEpisodeRecipients([doc({})], 7).tokens.length, 1);
  assert.equal(audience.selectNewEpisodeRecipients([doc({ notifPermission: 'granted' })], 7).tokens.length, 1);
  // quem não assiste/favorita continua fora
  assert.equal(audience.selectNewEpisodeRecipients([{ id: 'x', data: { favoritos: [9], fcmToken: 't' } }], 7).tokens.length, 0);
});

test('diffReleases: id duplicado no catálogo não infla lançamento', async () => {
  const releases = await compileService('server/services/newReleasesWatcher');
  const diff = releases.diffReleases([1, 2, 2, 3], [5, 5], { movieIds: [1], seriesIds: [], lastPushAt: 0 });
  assert.deepEqual(diff.newMovieIds, [2, 3]);
  assert.deepEqual(diff.newSeriesIds, [5]);
});

test('server-blocks: blockedBy nunca carrega token; lista completa exige admin', async () => {
  const blocks = await compileService('server/routes/serverBlocks');
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImFkbWluQGV4ZW1wbG8ifQ.assinatura';
  assert.equal(blocks.sanitizeBlockedBy(jwt), 'admin');
  assert.equal(blocks.sanitizeBlockedBy('system-seed'), 'system-seed');
  assert.equal(blocks.sanitizeBlockedBy('admin@exemplo.com'), 'admin@exemplo.com');
  const src = read('server/routes/serverBlocks.ts');
  assert.doesNotMatch(src, /blockedBy:\s*req\.header/);
  assert.match(src, /lista completa é do painel: exige admin/);
  assert.match(read('src/components/ServerBlocksAdmin.tsx'), /adminFetch\("\/api\/server-blocks"/);
});

test('guarda anti-catástrofe: dispensado conta e denominador desconhecido segura', async () => {
  const shared = await compileService('server/services/sentinelShared');
  const mk = (n, source) => Array.from({ length: n }, (_, i) => ({
    id: `channel:c${source}${i}`, category: 'tv', level: 'error', title: 'x', message: 'y',
    detectedAt: 1, metadata: { channelId: `c${source}${i}`, source, sourceLabel: source },
  }));
  const confirmed = (alerts) => Object.fromEntries(alerts.map((a) => [a.id, 1000]));
  // 8 de 10 confirmados, mas 5 dispensados: guarda enxerga 8/10 e segura
  const alerts = mk(8, 'fonte-a');
  const held = shared.selectAutoRemovalTargets(alerts, confirmed(alerts), {
    sourceTotals: { 'fonte-a': 10 },
    dismissedAlertIds: alerts.slice(0, 5).map((a) => a.id),
  });
  assert.equal(held.heldSources.length, 1);
  assert.equal(held.targets.length, 0);
  // denominador desconhecido com 12 confirmados: segura no escuro não remove
  const alerts2 = mk(12, 'fonte-b');
  const held2 = shared.selectAutoRemovalTargets(alerts2, confirmed(alerts2), { sourceTotals: {} });
  assert.equal(held2.heldSources.length, 1);
  assert.equal(held2.targets.length, 0);
  // 2 de 100: remove normal
  const alerts3 = mk(2, 'fonte-c');
  const ok = shared.selectAutoRemovalTargets(alerts3, confirmed(alerts3), { sourceTotals: { 'fonte-c': 100 } });
  assert.equal(ok.targets.length, 2);
  assert.equal(ok.heldSources.length, 0);
});

test('Byte: push só marca notificado se entregou; tokens admin em lotes de 500', () => {
  const src = read('server/services/adminSentinel.ts');
  assert.match(src, /if \(massSent > 0\)/);
  assert.match(src, /tokens\.slice\(i, i \+ 500\)/);
  assert.doesNotMatch(src, /unregistered\|invalid/);
  assert.match(src, /arrayUnion\(\.\.\.add\)/);
  assert.match(src, /arrayRemove\(\.\.\.remove\)/);
});

test('health: homepage/403 não é verde; verde exige mídia provada', () => {
  const src = read('server/routes/adminOps.ts');
  assert.match(src, /NAO_CONFIRMADO/);
  assert.match(src, /lookup\?\.available === true && hasMedia/);
  assert.match(read('src/components/AdminHealthMonitor.tsx'), /SEM PROVA/);
});

test('SW: padrão home, tag por série, clique entrega destino', () => {
  const sw = read('public/firebase-messaging-sw.js');
  assert.doesNotMatch(sw, /\|\| "\/admin"/);
  assert.match(sw, /new_episode_\$\{data\.tmdbId\}/);
  assert.match(sw, /playinfinity:push-click/);
  const client = read('src/services/pushNotifications.ts');
  assert.match(client, /notificationActionPerformed/);
  assert.match(client, /pushTmdbId/);
});

test('admin push manual: confirmação, verdade de entrega e permissão', () => {
  const ui = read('src/components/AdminPushNotifications.tsx');
  assert.match(ui, /ConfirmModal/);
  assert.match(ui, /data\.sent\} de \$\{data\.count\}/);
  const route = read('server/routes/adminOps.ts');
  assert.match(route, /skippedNoPermission/);
  assert.doesNotMatch(route, /unregistered\|invalid/);
});

test('editar usuário: Plus 17 preservado e falha de Auth não vira sucesso', () => {
  const src = read('src/components/admin/AdminEditUserModal.tsx');
  assert.match(src, /"17\.00"/);
  assert.match(src, /R\$ 17,00 \(Plus\)/);
  assert.match(src, /wantsAuthChange && !oldPass/);
  assert.match(src, /arrayUnion\(entry\)/);
});

test('Byte UI: sem status/stale não é 100% Online nem número inventado', () => {
  const src = read('src/components/AdminMascotWidget.tsx');
  assert.match(src, /statusUnknown/);
  assert.match(src, /statusStale/);
  assert.doesNotMatch(src, /channelsTotal \|\| 39/);
  assert.doesNotMatch(src, /activeAdmins \|\| 1/);
});
