/**
 * Limite de telas simultâneas (pedido do dono 2026-12-17): conta
 * básica logada em celular+notebook+TV livre; só a 2ª reprodução
 * simultânea na mesma conta bloqueia. Plus = 2 telas só em perfis
 * diferentes (decisão do dono 2026-12-17). Lógica real extraída da
 * produção (_prod-extract, sem bun/deps) + guardas de integração.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const sub = loadProduction('src/utils/subscriptionStatus.ts', [
  'ADMIN_EMAILS', 'isAdminEmail', 'parseTrialTimestamp', 'deriveStatus',
]);

const leases = loadProduction(
  'server/services/playbackLeases.ts',
  [
    'SCREEN_LIMIT_BASE',
    'SCREEN_LIMIT_PLUS',
    'SCREEN_LIMIT_VITALICIO',
    'PLAYBACK_LEASE_HEARTBEAT_MS',
    'PLAYBACK_LEASE_TTL_MS',
    'PLAYBACK_LEASES_PER_DEVICE_MAX',
    'screenLimitForUser',
    'normalizeLeaseProfileId',
    'pruneExpiredLeases',
    'activeLeaseDevices',
    'decideLeaseAcquire',
    'decideLeaseRelease',
    'leaseMapUnchanged',
    'cleanText',
    'parseLeaseRequestBody',
  ],
  { deriveStatus: sub.deriveStatus, isAdminEmail: sub.isAdminEmail },
);

const client = loadProduction('src/services/playbackLease.ts', [
  'playbackLeaseNeeded',
]);

const NOW = 1_700_000_000_000;
const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

let seq = 0;
function lease(deviceId, overrides = {}) {
  seq += 1;
  return {
    leaseId: `lease-${seq}`,
    deviceId,
    sessionId: `sess-${seq}`,
    label: `Aparelho ${deviceId}`,
    deviceType: 'mobile',
    profileId: 'principal',
    profileName: 'Principal',
    kind: 'vod',
    startedAt: NOW,
    lastSeenAt: NOW,
    expiresAt: NOW + leases.PLAYBACK_LEASE_TTL_MS,
    ...overrides,
  };
}
function acquire(map, candidate, { limit = 1, distinctProfiles = false, takeover = false, now = NOW } = {}) {
  return leases.decideLeaseAcquire({ leases: map, candidate, limit, distinctProfiles, takeover, now });
}
const plus = { limit: 2, distinctProfiles: true };

test('limites por plano: base/legado/trial=1, Plus=2 perfis distintos, vitalício e admin sem limite', () => {
  assert.equal(leases.SCREEN_LIMIT_BASE, 1);
  assert.equal(leases.SCREEN_LIMIT_PLUS, 2);
  assert.equal(leases.SCREEN_LIMIT_VITALICIO, null);
  assert.deepEqual(
    leases.screenLimitForUser({ plano: 'standard', assinatura: 'ATIVA', dataExpiracao: future }),
    { limit: 1, plan: 'base', distinctProfiles: false },
  );
  assert.deepEqual(leases.screenLimitForUser(null), { limit: 1, plan: 'base', distinctProfiles: false });
  assert.deepEqual(leases.screenLimitForUser({}), { limit: 1, plan: 'base', distinctProfiles: false });
  assert.deepEqual(
    leases.screenLimitForUser({ testeExpiracao: future }),
    { limit: 1, plan: 'base', distinctProfiles: false },
  );
  assert.deepEqual(
    leases.screenLimitForUser({ plano: 'plus', assinatura: 'ATIVA', dataExpiracao: future }),
    { limit: 2, plan: 'plus', distinctProfiles: true },
  );
  // Plus vencido volta p/ base (sem graça pós-vencimento).
  assert.deepEqual(
    leases.screenLimitForUser({ plano: 'plus', assinatura: 'ATIVA', dataExpiracao: past }),
    { limit: 1, plan: 'base', distinctProfiles: false },
  );
  assert.deepEqual(
    leases.screenLimitForUser({ tipoAcesso: 'vitalicio' }),
    { limit: null, plan: 'vitalicio', distinctProfiles: false },
  );
  assert.deepEqual(
    leases.screenLimitForUser(null, sub.ADMIN_EMAILS[0], true),
    { limit: null, plan: 'admin', distinctProfiles: false },
  );
  // E-mail de admin SEM verificação não ganha tela infinita nem
  // vitalício via deriveStatus: vale o plano do doc (base aqui).
  assert.deepEqual(
    leases.screenLimitForUser(null, sub.ADMIN_EMAILS[0]),
    { limit: 1, plan: 'base', distinctProfiles: false },
  );
  assert.deepEqual(
    leases.screenLimitForUser(null, sub.ADMIN_EMAILS[0], false),
    { limit: 1, plan: 'base', distinctProfiles: false },
  );
  assert.deepEqual(
    leases.screenLimitForUser(
      { plano: 'plus', assinatura: 'ATIVA', dataExpiracao: future },
      sub.ADMIN_EMAILS[0], false,
    ),
    { limit: 2, plan: 'plus', distinctProfiles: true },
  );
});

test('heartbeat 25s e TTL 75s', () => {
  assert.equal(leases.PLAYBACK_LEASE_HEARTBEAT_MS, 25_000);
  assert.equal(leases.PLAYBACK_LEASE_TTL_MS, 75_000);
});

test('3 aparelhos logados sem tocar: sem acquire, nenhum lease, nada bloqueia', () => {
  // Login/registro de dispositivo não cria lease: o mapa nasce vazio
  // e o primeiro a tocar entra direto, seja qual for o aparelho.
  for (const device of ['celular', 'notebook', 'tv']) {
    const decision = acquire({}, lease(device));
    assert.equal(decision.allowed, true, device);
  }
});

test('um toca, segundo aparelho bloqueia com o ativo rotulado', () => {
  const first = acquire({}, lease('celular', { label: 'Celular Android (Chrome)' }));
  assert.equal(first.allowed, true);
  const second = acquire(first.leases, lease('notebook', { label: 'Chrome (Windows)' }));
  assert.equal(second.allowed, false);
  assert.equal(second.activeDevices.length, 1);
  assert.equal(second.activeDevices[0].label, 'Celular Android (Chrome)');
  // Bloqueado não grava lease novo.
  assert.equal(Object.keys(second.leases).length, 1);
});

test('mesmo aparelho nunca autobloqueia: reload, abas, VOD+Live', () => {
  let map = acquire({}, lease('celular')).leases;
  // Outra aba (sessão nova, mesmo deviceId).
  let decision = acquire(map, lease('celular'));
  assert.equal(decision.allowed, true);
  map = decision.leases;
  // Live no mesmo aparelho com VOD aberto.
  decision = acquire(map, lease('celular', { kind: 'live' }));
  assert.equal(decision.allowed, true);
  map = decision.leases;
  // Cast do mesmo aparelho.
  decision = acquire(map, lease('celular', { kind: 'cast' }));
  assert.equal(decision.allowed, true);
  // Continua contando 1 aparelho: o segundo device segue bloqueado.
  assert.equal(leases.activeLeaseDevices(decision.leases).length, 1);
  assert.equal(acquire(decision.leases, lease('tv')).allowed, false);
});

test('lease expirado libera a tela (parou/fechou sem release)', () => {
  const first = acquire({}, lease('celular'));
  const later = NOW + leases.PLAYBACK_LEASE_TTL_MS + 1;
  const second = acquire(first.leases, lease('tv', {
    startedAt: later, lastSeenAt: later, expiresAt: later + leases.PLAYBACK_LEASE_TTL_MS,
  }), { now: later });
  assert.equal(second.allowed, true);
  assert.equal(leases.activeLeaseDevices(second.leases).length, 1);
});

test('release libera rápido e só o dono do lease remove', () => {
  const first = acquire({}, lease('celular'));
  const leaseId = Object.keys(first.leases)[0];
  // Outro aparelho não remove lease alheio.
  assert.equal(Object.keys(leases.decideLeaseRelease(first.leases, leaseId, 'tv', NOW)).length, 1);
  const released = leases.decideLeaseRelease(first.leases, leaseId, 'celular', NOW);
  assert.equal(Object.keys(released).length, 0);
  assert.equal(acquire(released, lease('tv')).allowed, true);
});

test('takeover explícito encerra o outro; o primeiro descobre revogado', () => {
  const first = acquire({}, lease('celular'));
  const firstLease = Object.values(first.leases)[0];
  const takeover = acquire(first.leases, lease('notebook'), { takeover: true });
  assert.equal(takeover.allowed, true);
  assert.deepEqual(takeover.revokedDeviceIds, ['celular']);
  // Heartbeat do primeiro (lease sumiu, vaga ocupada): bloqueado =
  // LEASE_REVOKED no servidor, cliente pausa com overlay retomável.
  const heartbeat = acquire(takeover.leases, { ...firstLease, lastSeenAt: NOW + 25_000 });
  assert.equal(heartbeat.allowed, false);
  // "Continuar aqui" do primeiro: takeover de volta funciona.
  const back = acquire(takeover.leases, lease('celular'), { takeover: true });
  assert.equal(back.allowed, true);
  assert.deepEqual(back.revokedDeviceIds, ['notebook']);
});

test('Plus: perfil 1 + perfil 2 simultâneos liberam, até o mesmo conteúdo', () => {
  // Mesmo conteúdo não muda nada: lease não guarda título, só
  // aparelho+perfil. Qualquer dispositivo em cada perfil.
  let map = acquire({}, lease('celular', { profileId: 'p1', profileName: 'Um' }), plus).leases;
  const second = acquire(map, lease('tv', { profileId: 'p2', profileName: 'Dois' }), plus);
  assert.equal(second.allowed, true);
  map = second.leases;
  assert.equal(leases.activeLeaseDevices(map).length, 2);
  // Kids conta como perfil: principal + kids também são 2 perfis.
  let kidsMap = acquire({}, lease('celular', { profileId: 'principal' }), plus).leases;
  kidsMap = acquire(kidsMap, lease('tablet', { profileId: 'kids1', profileName: 'Criança' }), plus).leases;
  assert.equal(leases.activeLeaseDevices(kidsMap).length, 2);
});

test('Plus: mesmo perfil em dois aparelhos bloqueia nomeando perfil/aparelho', () => {
  const first = acquire({}, lease('celular', {
    label: 'Celular Android (Chrome)', profileId: 'p1', profileName: 'Um',
  }), plus);
  const second = acquire(first.leases, lease('notebook', { profileId: 'p1', profileName: 'Um' }), plus);
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'same-profile');
  assert.equal(second.activeDevices[0].profileName, 'Um');
  assert.equal(second.activeDevices[0].label, 'Celular Android (Chrome)');
  assert.equal(Object.keys(second.leases).length, 1);
  // Assistir aqui (takeover) encerra o mesmo perfil e entra.
  const takeover = acquire(first.leases, lease('notebook', { profileId: 'p1' }), { ...plus, takeover: true });
  assert.equal(takeover.allowed, true);
  assert.deepEqual(takeover.revokedDeviceIds, ['celular']);
});

test('Plus: lease vivo escondido atrás de outro perfil do mesmo aparelho não libera same-profile', () => {
  // Aparelho A com 2 leases vivos (abas): p1 antigo + p2 recente.
  // Deduplicar 1 lease/aparelho escondia o p1 e liberava B no p1.
  const aP1 = lease('celular', { profileId: 'p1', profileName: 'Um', startedAt: NOW, lastSeenAt: NOW });
  const aP2 = lease('celular', { profileId: 'p2', profileName: 'Dois', startedAt: NOW + 2000, lastSeenAt: NOW + 2000 });
  const map = { [aP1.leaseId]: aP1, [aP2.leaseId]: aP2 };
  const blocked = acquire(map, lease('notebook', { profileId: 'p1', profileName: 'Um' }), plus);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'same-profile');
  // Overlay nomeia o perfil em conflito, não o da aba mais recente.
  assert.equal(blocked.activeDevices.length, 1);
  assert.equal(blocked.activeDevices[0].profileId, 'p1');
  assert.equal(blocked.activeDevices[0].profileName, 'Um');
  // Perfil diferente de TODOS os leases de A segue liberando (2ª tela).
  assert.equal(acquire(map, lease('notebook', { profileId: 'p3' }), plus).allowed, true);
  // Troca de perfil no próprio aparelho p/ perfil escondido em outro
  // aparelho também barra (não é autobloqueio, é same-profile).
  const own = lease('notebook', { profileId: 'p3', startedAt: NOW, lastSeenAt: NOW });
  const withOwn = { ...map, [own.leaseId]: own };
  const switched = acquire(withOwn, { ...own, profileId: 'p1', lastSeenAt: NOW + 3000 }, plus);
  assert.equal(switched.allowed, false);
  assert.equal(switched.reason, 'same-profile');
  // Renovação do lease que já estava no perfil nunca revoga.
  const renewal = acquire(withOwn, { ...aP1, lastSeenAt: NOW + 3000 }, plus);
  assert.equal(renewal.allowed, true);
});

test('Plus: takeover revoga o aparelho do lease escondido, não o mais antigo deduplicado', () => {
  // A: p1 (antigo) + p2 (recente); C: p3. B entra no p1 com takeover:
  // quem tem que sair é A (conflito), mesmo C sendo "mais antigo" na
  // visão deduplicada por aparelho.
  const aP1 = lease('celular', { profileId: 'p1', startedAt: NOW, lastSeenAt: NOW });
  const aP2 = lease('celular', { profileId: 'p2', startedAt: NOW + 2000, lastSeenAt: NOW + 2000 });
  const cP3 = lease('tv', { profileId: 'p3', startedAt: NOW + 1000, lastSeenAt: NOW + 1000 });
  const map = { [aP1.leaseId]: aP1, [aP2.leaseId]: aP2, [cP3.leaseId]: cP3 };
  const takeover = acquire(map, lease('notebook', { profileId: 'p1' }), { ...plus, takeover: true });
  assert.equal(takeover.allowed, true);
  assert.deepEqual(takeover.revokedDeviceIds, ['celular']);
  const profiles = Object.values(takeover.leases).map((l) => l.profileId).sort();
  assert.deepEqual(profiles, ['p1', 'p3']);
});

test('Plus: terceiro aparelho bloqueia; takeover tira o mesmo perfil antes do mais antigo', () => {
  let map = acquire({}, lease('celular', { startedAt: NOW, profileId: 'p1' }), plus).leases;
  map = acquire(map, lease('tv', { startedAt: NOW + 1000, profileId: 'p2' }), plus).leases;
  // Terceiro em perfil novo: teto de 2.
  const thirdNew = acquire(map, lease('notebook', { profileId: 'p3' }), plus);
  assert.equal(thirdNew.allowed, false);
  assert.equal(thirdNew.reason, 'limit');
  // Terceiro no perfil da TV: mesmo perfil, mesmo com vaga de perfil.
  const thirdSame = acquire(map, lease('notebook', { profileId: 'p2' }), plus);
  assert.equal(thirdSame.allowed, false);
  assert.equal(thirdSame.reason, 'same-profile');
  // Takeover do terceiro no p2 encerra a TV (p2), não o celular (p1
  // mais antigo): sobram p1 + p2, regra dos perfis distintos intacta.
  const takeover = acquire(map, lease('notebook', { profileId: 'p2' }), { ...plus, takeover: true });
  assert.equal(takeover.allowed, true);
  assert.deepEqual(takeover.revokedDeviceIds, ['tv']);
  const profiles = leases.activeLeaseDevices(takeover.leases).map((d) => d.profileId).sort();
  assert.deepEqual(profiles, ['p1', 'p2']);
  // Takeover em perfil novo tira o mais antigo.
  const takeoverNew = acquire(map, lease('notebook', { profileId: 'p3' }), { ...plus, takeover: true });
  assert.deepEqual(takeoverNew.revokedDeviceIds, ['celular']);
});

test('base: perfil diferente NÃO libera segunda tela (perfil criado não é brecha)', () => {
  const first = acquire({}, lease('celular', { profileId: 'principal' }));
  const second = acquire(first.leases, lease('tv', { profileId: 'p2', profileName: 'Dois' }));
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'limit');
});

test('troca de perfil no mesmo aparelho: livre, sem segunda tela nem autobloqueio', () => {
  // Base e Plus: mesmo device troca de perfil e renova o lease.
  for (const opts of [{}, plus]) {
    const first = acquire({}, lease('celular', { profileId: 'p1' }), opts);
    const firstLease = Object.values(first.leases)[0];
    const switched = acquire(first.leases, {
      ...firstLease, profileId: 'p2', profileName: 'Dois', lastSeenAt: NOW + 25_000,
    }, opts);
    assert.equal(switched.allowed, true);
    assert.equal(leases.activeLeaseDevices(switched.leases).length, 1);
    assert.equal(leases.activeLeaseDevices(switched.leases)[0].profileId, 'p2');
  }
  // Plus com outro aparelho no p2: trocar p/ p2 neste aparelho é a
  // 2ª tela no mesmo perfil — bloqueia este, não revoga o outro.
  let map = acquire({}, lease('celular', { profileId: 'p1' }), plus).leases;
  map = acquire(map, lease('tv', { profileId: 'p2' }), plus).leases;
  const ownLease = Object.values(map).find((l) => l.deviceId === 'celular');
  const conflict = acquire(map, { ...ownLease, profileId: 'p2', lastSeenAt: NOW + 25_000 }, plus);
  assert.equal(conflict.allowed, false);
  assert.equal(conflict.reason, 'same-profile');
  // Renovação sem trocar de perfil nunca é revogada pela regra.
  const renewal = acquire(map, { ...ownLease, lastSeenAt: NOW + 25_000 }, plus);
  assert.equal(renewal.allowed, true);
});

test('perfil vazio/legado conta como Principal, nunca curinga', () => {
  assert.equal(leases.normalizeLeaseProfileId(''), 'principal');
  assert.equal(leases.normalizeLeaseProfileId('default'), 'principal');
  assert.equal(leases.normalizeLeaseProfileId(undefined), 'principal');
  assert.equal(leases.normalizeLeaseProfileId('p2'), 'p2');
  // Cliente antigo sem profileId + Plus no Principal: mesmo perfil.
  const first = acquire({}, lease('celular', { profileId: '' }), plus);
  assert.equal(acquire(first.leases, lease('tv', { profileId: 'principal' }), plus).allowed, false);
  assert.equal(acquire(first.leases, lease('tv', { profileId: 'p2' }), plus).allowed, true);
});

test('guest é conta própria: mapa por uid não mistura contas', () => {
  // Cada conta tem seu doc playback_leases/{uid}: o lease do guest
  // não ocupa a vaga do dono e vice-versa.
  const ownerMap = acquire({}, lease('celular')).leases;
  const guestMap = acquire({}, lease('celular')).leases;
  assert.equal(Object.keys(ownerMap).length, 1);
  assert.equal(Object.keys(guestMap).length, 1);
  const server = read('server/services/playbackLeases.ts');
  assert.match(server, /collection\("playback_leases"\)\.doc\(uid\)/);
});

test('offline/download local e trailer não pedem lease', () => {
  assert.equal(client.playbackLeaseNeeded({ kind: 'vod', isOfflineLocal: false }), true);
  assert.equal(client.playbackLeaseNeeded({ kind: 'live', isOfflineLocal: false }), true);
  assert.equal(client.playbackLeaseNeeded({ kind: 'cast', isOfflineLocal: false }), true);
  assert.equal(client.playbackLeaseNeeded({ kind: 'vod', isOfflineLocal: true }), false);
  assert.equal(client.playbackLeaseNeeded({ kind: 'trailer', isOfflineLocal: false }), false);
});

test('parse do corpo: deviceId obrigatório, kind/tipo saneados', () => {
  assert.equal(leases.parseLeaseRequestBody({}), null);
  assert.equal(leases.parseLeaseRequestBody(null), null);
  const parsed = leases.parseLeaseRequestBody({
    deviceId: 'dev_1', kind: 'live', deviceType: 'tv', label: 'Smart TV', takeover: true,
    profileId: 'p2', profileName: 'Dois',
  });
  assert.equal(parsed.profileId, 'p2');
  assert.equal(parsed.profileName, 'Dois');
  assert.equal(parsed.kind, 'live');
  assert.equal(parsed.deviceType, 'tv');
  assert.equal(parsed.takeover, true);
  const weird = leases.parseLeaseRequestBody({ deviceId: 'dev_1', kind: 'x', deviceType: 'y' });
  assert.equal(weird.kind, 'vod');
  assert.equal(weird.deviceType, 'mobile');
  // Cliente antigo sem profileId: vazio segue vazio até a transação
  // (normalizar p/ principal sobrescrevia lease Kids/2º perfil).
  assert.equal(weird.profileId, '');
  assert.equal(
    leases.parseLeaseRequestBody({ deviceId: 'dev_1', profileId: 'default' }).profileId,
    'default',
  );
  const server = read('server/services/playbackLeases.ts');
  assert.match(server, /requestedProfileId/);
  assert.match(server, /ownExisting\?\.profileId/);
});

test('mapa inalterado não escreve: release/409 sem mudança são no-op', () => {
  const first = acquire({}, lease('celular'));
  const map = first.leases;
  const leaseId = Object.keys(map)[0];
  // Release de lease inexistente/alheio: mesmo mapa, sem escrita.
  assert.equal(leases.leaseMapUnchanged(map, leases.decideLeaseRelease(map, 'nada', 'celular', NOW)), true);
  assert.equal(leases.leaseMapUnchanged(map, leases.decideLeaseRelease(map, leaseId, 'tv', NOW)), true);
  // Release do dono muda o mapa: escreve.
  assert.equal(leases.leaseMapUnchanged(map, leases.decideLeaseRelease(map, leaseId, 'celular', NOW)), false);
  // 409 sem poda: mapa idêntico, sem escrita.
  const blocked = acquire(map, lease('tv'));
  assert.equal(blocked.allowed, false);
  assert.equal(leases.leaseMapUnchanged(map, blocked.leases), true);
  // 409 com lease expirado p/ podar: muda, escreve uma vez.
  const expired = lease('tablet', { expiresAt: NOW - 1 });
  const withExpired = { ...map, [expired.leaseId]: expired };
  const blockedPruning = acquire(withExpired, lease('tv'));
  assert.equal(blockedPruning.allowed, false);
  assert.equal(leases.leaseMapUnchanged(withExpired, blockedPruning.leases), false);
  const server = read('server/services/playbackLeases.ts');
  assert.match(server, /if \(!leaseMapUnchanged\(stored, next\)\)/);
  assert.match(server, /if \(!heartbeatFreshEnough && !leaseMapUnchanged\(stored, decision\.leases\)\)/);
  // Admin só com e-mail verificado, do token até a decisão.
  assert.match(server, /user\.emailVerified/);
  assert.match(server, /emailVerified === true && isAdminEmail\(email\)/);
});

test('servidor: transação usuário+leases, Admin SDK, fail-open, sem regra nova', () => {
  const server = read('server/services/playbackLeases.ts');
  assert.match(server, /runTransaction/);
  assert.match(server, /collection\("usuarios"\)/);
  assert.match(server, /collection\("users"\)/);
  assert.match(server, /verifyFirebaseUserToken/);
  assert.match(server, /SCREEN_LIMIT/);
  assert.match(server, /LEASE_REVOKED/);
  assert.match(server, /failOpen: true/);
  assert.match(server, /randomUUID/);
  // Coleção nova nasce negada pelo catch-all: nenhuma regra publicada.
  const rules = read('firestore.rules');
  assert.doesNotMatch(rules, /playback_leases/);
  assert.match(rules, /match \/\{document=\*\*\}/);
  // Rotas autenticadas montadas no server.ts.
  const routes = read('server/routes/playbackLeaseRoutes.ts');
  for (const op of ['acquire', 'heartbeat', 'release', 'takeover']) {
    assert.match(routes, new RegExp(`/api/playback-lease/${op}`));
  }
  assert.match(read('server.ts'), /app\.use\(playbackLeaseRouter\)/);
});

test('cliente: sessão por abertura, heartbeat, release keepalive/pagehide, só 409 bloqueia', () => {
  const svc = read('src/services/playbackLease.ts');
  assert.match(svc, /safeSessionStorage/);
  assert.match(svc, /pagehide/);
  assert.match(svc, /keepalive: true/);
  assert.match(svc, /status === 409/);
  assert.match(svc, /buildDeviceSessionPayload/);
  assert.match(svc, /readActiveProfileId/);
  assert.match(svc, /readActiveProfileName/);
  assert.match(svc, /same-profile/);
  // Heartbeat que readquire vaga recebe UUID novo do servidor e o
  // cliente ATUALIZA o leaseId da resposta (acquire e heartbeat):
  // sem isso criaria um lease novo a cada 25s.
  const leaseIdUpdates = svc.match(/session\.leaseId = result\.data\.leaseId/g) || [];
  assert.ok(leaseIdUpdates.length >= 2, 'acquire e heartbeat atualizam leaseId');
  const heartbeatAt = svc.indexOf('async function heartbeat');
  const heartbeatBody = svc.slice(heartbeatAt, svc.indexOf('function bindLifecycle'));
  assert.match(heartbeatBody, /session\.leaseId = result\.data\.leaseId/);
  assert.match(heartbeatBody, /storeSession\(session\)/);
  // Login/dispositivos intocados: deviceSessionService não conhece lease.
  assert.doesNotMatch(read('src/services/deviceSessionService.ts'), /playbackLease|lease/i);
});

test('gate VOD: acquire depois do download local e antes de montar o player', () => {
  const app = read('src/App.tsx');
  const offlineResolve = app.indexOf('resolveOfflinePlaybackFor({');
  const acquireAt = app.indexOf('acquirePlaybackLease("vod", "vod"');
  const setModal = app.indexOf('setPlayerModal({', acquireAt);
  assert.ok(offlineResolve > 0 && acquireAt > offlineResolve, 'acquire após resolver offline');
  assert.ok(setModal > acquireAt, 'acquire antes de setPlayerModal');
  // Offline isento e libera a vaga; bloqueado vira overlay, não paywall.
  assert.match(app, /isOfflinePlaybackUrl\(resolvedUrl\)\) \{\s*\n\s*releasePlaybackLease\("vod"\)/);
  assert.match(app, /variant: "blocked",\s*\n\s*slot: "vod"/);
});

test('gate Live e cast Detalhes; trailer sem lease', () => {
  const app = read('src/App.tsx');
  assert.match(app, /acquirePlaybackLease\("live", "live"/);
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /acquirePlaybackLease\("cast", "cast"/);
  // Cast só abre pelo gate: setCastUrl(url) uma unica vez; os outros
  // dois sao fechar (onClose) e fechar seletor ao trocar p/ kids fora
  // do gate (item 3 — nao nasce cast adulto p/ crianca).
  assert.equal((details.match(/setCastUrl\(url\)/g) || []).length, 1,
    'abertura so pelo gate com lease');
  assert.equal((details.match(/setCastUrl\(null\)/g) || []).length, 2,
    'fechar + troca p/ kids');
  assert.match(details, /kidsProfile && kidsGate !== "allowed" && castUrl && !castStartedRef\.current[\s\S]{0,200}setCastUrl\(null\);/);
  // Trailer não adquire lease.
  assert.doesNotMatch(details, /trailer[\s\S]{0,200}acquirePlaybackLease/i);
});

test('revogado pausa sem fechar; overlay com os dois botões e foco preso', () => {
  const app = read('src/App.tsx');
  assert.match(app, /handleLeaseRevoked/);
  assert.match(app, /playinfinity:screen-limit-pause/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /screen-limit-pause/);
  assert.match(skin, /screen-limit-resume/);
  // Revogação durante loading/buffering arma a pausa pendente (não
  // toca atrás do aviso) e a retomada a cancela; guest não recebe
  // PLAY local (transporte é do anfitrião) mas a pausa local vale.
  const pauseAt = skin.indexOf('const pauseForScreenLimit');
  const resumeAt = skin.indexOf('const resumeFromScreenLimit');
  const pauseBody = skin.slice(pauseAt, resumeAt);
  assert.match(pauseBody, /durationRef\.current <= 0 \|\| isBufferingRef\.current/);
  assert.match(pauseBody, /pendingPauseRef\.current = \{/);
  assert.match(pauseBody, /screenLimit: true/);
  const resumeBody = skin.slice(resumeAt, skin.indexOf('window.addEventListener("playinfinity:screen-limit-pause"'));
  assert.match(resumeBody, /pendingPauseRef\.current = null/);
  assert.ok(
    resumeBody.indexOf('watchPartyGuestRef.current') < resumeBody.indexOf('sendCommand({ type: "PLAY" })'),
    'guest barrado antes do PLAY',
  );
  assert.match(skin, /!pendingPauseRef\.current\.screenLimit/);
  // Voz GO_TO_EPISODE respeita buracos da lista conhecida.
  assert.match(skin, /knownEpisodes\.includes\(targetEpisode\)/);
  const overlay = read('src/components/ScreenLimitOverlay.tsx');
  assert.match(overlay, /Sua conta já está assistindo em outro aparelho/);
  assert.match(overlay, /Este perfil já está assistindo em outro aparelho/);
  assert.match(overlay, /2 telas em perfis diferentes/);
  assert.match(overlay, /profileName/);
  assert.match(overlay, /Assistir aqui/);
  assert.match(overlay, /Agora não/);
  assert.match(overlay, /Continuar aqui/);
  assert.match(overlay, /useFocusTrap/);
  assert.doesNotMatch(overlay, /PaywallModal|setIsPaywallOpen/);
  // Sem botão de trocar de perfil, o texto não sugere essa ação.
  assert.doesNotMatch(overlay, /trocar de perfil/);
});

test('release ao fechar/logout e pausa do outro player local', () => {
  const app = read('src/App.tsx');
  assert.match(app, /releaseAllPlaybackLeases\(\)/);
  assert.match(app, /releasePlaybackLease\("vod"\)/);
  assert.match(app, /releasePlaybackLease\("live"\)/);
  // Abrir Live pausa VOD local e vice-versa (mesmo aparelho).
  assert.match(app, /pauseLocalPlayback\("vod"\)/);
  assert.match(app, /pauseLocalPlayback\("live"\)/);
});
