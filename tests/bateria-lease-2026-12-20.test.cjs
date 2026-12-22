/**
 * Bateria Near 2026-12-20, frente LEASE itens 1-2:
 * 1) pagehide nunca liberava: postLease aguardava getIdToken e só
 *    depois lia session.leaseId (já zerado síncrono no pagehide) ->
 *    leaseId:"" não remove nada no servidor; fetch keepalive nem
 *    disparava se a página morresse no await. Irmãos: release/
 *    signOut (token trocado no meio), heartbeat/acquire em voo
 *    ressuscitando lease liberado.
 * 2) cast preso: castStartedRef nunca resetava (fim/desconexão/
 *    sair), plugin nativo sem listener de fim, Kids fechando Live,
 *    offline<->online na navegação de episódio sem acquire/release.
 * Lógica real extraída da produção + simulações de sequência +
 * guardas de integração (ordem importa: capturar ANTES de zerar).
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
const server = loadProduction(
  'server/services/playbackLeases.ts',
  ['PLAYBACK_LEASE_TTL_MS', 'PLAYBACK_LEASES_PER_DEVICE_MAX', 'normalizeLeaseProfileId', 'pruneExpiredLeases', 'activeLeaseDevices', 'decideLeaseAcquire', 'decideLeaseRelease'],
  { deriveStatus: sub.deriveStatus, isAdminEmail: sub.isAdminEmail },
);
const client = loadProduction('src/services/playbackLease.ts', [
  'captureLeaseSnapshot',
  'playbackLeaseNeeded',
]);
const cast = loadProduction('src/services/webCastSdk.ts', [
  'isNativeCastEndEvent',
]);

const NOW = 1_700_000_000_000;
function leaseMap(leaseId = 'lease-1', deviceId = 'dev-1') {
  return {
    [leaseId]: {
      leaseId, deviceId, sessionId: 'sess-1', label: 'Celular',
      deviceType: 'mobile', profileId: 'principal', profileName: 'Principal',
      kind: 'vod', startedAt: NOW, lastSeenAt: NOW,
      expiresAt: NOW + server.PLAYBACK_LEASE_TTL_MS,
    },
  };
}

// ── Item 1: pagehide / snapshot ─────────────────────────────────────

test('sequência pagehide: snapshot capturado antes de zerar libera de verdade; leaseId:"" não liberava', () => {
  const session = { leaseId: 'lease-1', sessionId: 'sess-1', kind: 'vod' };
  // Novo caminho: captura corpo+token, DEPOIS zera (bfcache revive).
  const snapshot = client.captureLeaseSnapshot(
    { leaseId: session.leaseId, sessionId: session.sessionId, deviceId: 'dev-1', kind: session.kind },
    'token-abc', 'uid-1', 'uid-1',
  );
  session.leaseId = null;
  assert.equal(snapshot.body.leaseId, 'lease-1', 'snapshot imune ao zeramento posterior');
  assert.equal(snapshot.token, 'token-abc', 'token síncrono em memória, sem await getIdToken');
  const after = server.decideLeaseRelease(leaseMap(), snapshot.body.leaseId, 'dev-1', NOW);
  assert.deepEqual(after, {}, 'release com leaseId real remove a tela na hora');

  // Caminho antigo (prova do bug): corpo lido após o await, já zerado.
  const oldBody = { leaseId: session.leaseId || '' };
  const stuck = server.decideLeaseRelease(leaseMap(), oldBody.leaseId, 'dev-1', NOW);
  assert.equal(Object.keys(stuck).length, 1, 'leaseId:"" mantinha a tela presa até o TTL de 75s');
});

test('snapshot: token de outra conta nunca assina release da sessão antiga (signOut/troca)', () => {
  const body = { leaseId: 'lease-1' };
  assert.equal(client.captureLeaseSnapshot(body, 'tok-novo', 'uid-2', 'uid-1').token, null);
  assert.equal(client.captureLeaseSnapshot(body, 'tok-velho', 'uid-1', 'uid-1').token, 'tok-velho');
  assert.equal(client.captureLeaseSnapshot(body, null, null, 'uid-1').token, null);
  // Mutar o corpo original depois não muda o snapshot.
  const snap = client.captureLeaseSnapshot(body, 't', 'uid-1', 'uid-1');
  body.leaseId = '';
  assert.equal(snap.body.leaseId, 'lease-1');
});

test('integração item 1: pagehide captura antes de zerar e postLease dispara fetch síncrono com snapshot', () => {
  const svc = read('src/services/playbackLease.ts');
  const pagehide = svc.slice(svc.indexOf('"pagehide"'));
  const captureAt = pagehide.indexOf('const snapshot = snapshotSession(session);');
  const nullAt = pagehide.indexOf('session.leaseId = null;');
  assert.ok(captureAt > 0 && nullAt > captureAt, 'capturar payload ANTES de zerar leaseId');
  assert.match(pagehide, /postLease\("release", session, \{ keepalive: true, timeoutMs: 3_000, snapshot \}\)/);
  // Token do snapshot evita o await: fetch keepalive sai no pagehide.
  assert.match(svc, /const token = options\?\.snapshot\n    \? \(snapshot\.token \?\? \(await currentToken\(\)\)\)\n    : await currentToken\(\);/);
  assert.match(svc, /Date\.now\(\) - lastTokenAtMs < 45 \* 60_000/,
    'snapshot só assina com token fresco; acquire/heartbeat renovam');
  assert.match(svc, /body: JSON\.stringify\(snapshot\.body\)/);
  assert.ok(!svc.includes('body: JSON.stringify(leaseRequestBody(session))'),
    'corpo nunca mais é lido depois do await do token');
});

test('irmão release/signOut: releasePlaybackLease captura snapshot antes de soltar a sessão', () => {
  const svc = read('src/services/playbackLease.ts');
  const release = svc.slice(svc.indexOf('export function releasePlaybackLease'));
  const captureAt = release.indexOf('const snapshot = snapshotSession(session);');
  const deleteAt = release.indexOf('sessions.delete(slot);');
  assert.ok(captureAt > 0 && deleteAt > captureAt, 'snapshot antes de delete/signOut');
  assert.match(release, /postLease\("release", session, \{ keepalive: true, timeoutMs: 3_000, snapshot \}\)/);
  // releaseAll (logout/troca de conta) passa pelo mesmo caminho.
  assert.match(svc, /export function releaseAllPlaybackLeases\(\): void \{\n  for \(const slot of \[\.\.\.sessions\.keys\(\)\]\) releasePlaybackLease\(slot\);/);
});

test('irmão sequência: heartbeat/acquire em voo não ressuscita lease liberado (generation + órfão devolvido)', () => {
  const svc = read('src/services/playbackLease.ts');
  // shouldSend reavaliado após await do token, antes do fetch.
  const post = svc.slice(svc.indexOf('async function postLease'));
  assert.ok(post.indexOf('options.shouldSend()') < post.indexOf('await fetch('),
    'guarda de envio antes do fetch');
  assert.match(svc, /session\.generation \+= 1;/, 'pagehide invalida operação em voo');
  assert.match(svc, /shouldSend: \(\) =>\n        sessions\.get\(session\.slot\) === session && session\.generation === generation/);
  assert.match(svc, /shouldSend: \(\) =>\n      sessions\.get\(slot\) === session && session\.generation === generation/);
  // Fetch já saiu e servidor criou lease depois do release: devolve.
  assert.equal((svc.match(/orphanLeaseId/g) || []).length >= 4, true);
  assert.match(svc, /snapshot: snapshotSession\(session, orphanLeaseId\)/);
});

// ── Item 2a: cast preso ─────────────────────────────────────────────

test('Details: fim/desconexão do cast reseta castStartedRef e libera; seletor sem cast não libera pela assinatura', () => {
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /subscribeCastSession\(\(session\) => \{\n        if \(!session\.active && castStartedRef\.current\) \{\n          castStartedRef\.current = false;\n          releasePlaybackLease\("cast"\);/);
  // Dismiss do overlay também reseta (irmão do onRevoked).
  assert.match(details, /onDismiss=\{\(\) => \{\n            setCastScreenPrompt\(null\);\n            castStartedRef\.current = false;\n            releasePlaybackLease\("cast"\);/);
  // onRevoked já resetava (não regredir).
  assert.match(details, /onRevoked: \(active, reason\) => \{\n        castStartedRef\.current = false;/);
});

test('Details: sair (desmontar) só libera seletor sem cast; cast tocando segue na TV', () => {
  const details = read('src/pages/DetailsPage.tsx');
  // Regressão v1.5.106: desmontar encerrava a TV (endCastSession) ao
  // navegar com o filme tocando. Agora só o seletor sem cast libera.
  assert.match(details, /useEffect\(\(\) => \(\) => \{\n    if \(!castStartedRef\.current\) releasePlaybackLease\("cast"\);\n  \}, \[\]\);/);
  const unmount = details.slice(details.indexOf('Sair dos Detalhes (desmontar)'));
  assert.ok(!unmount.slice(0, 900).includes('endCastSession'),
    'desmonte nunca encerra cast iniciado');
});

test('sequência cast: iniciar -> TV desconecta -> seletor seguinte fecha sem transmitir libera', () => {
  // Modelo da sequência com as regras reais do componente:
  // onClose do seletor só libera se !castStarted; assinatura de fim
  // reseta castStarted e libera o lease do cast que acabou.
  let castStarted = false;
  let leaseHeld = false;
  const openSelector = () => { leaseHeld = true; };
  const castStartedNow = () => { castStarted = true; };
  const closeSelector = () => { if (!castStarted) leaseHeld = false; };
  const castSessionInactive = () => {
    if (castStarted) { castStarted = false; leaseHeld = false; }
  };
  openSelector(); castStartedNow(); closeSelector();
  assert.equal(leaseHeld, true, 'cast tocando segura a tela');
  castSessionInactive();
  assert.equal(leaseHeld, false, 'desconexão libera na hora (antes: preso até TTL/heartbeat eterno)');
  assert.equal(castStarted, false, 'started resetado');
  openSelector(); closeSelector();
  assert.equal(leaseHeld, false, 'seletor seguinte sem transmitir libera (antes: castStarted velho segurava)');
});

test('CastModal nativo: bind de fim do plugin + classificação de evento (pausa não encerra)', () => {
  const modal = read('src/components/CastModal.tsx');
  assert.match(modal, /function bindNativeCastDisconnect\(\): void/);
  // Eventos REAIS do plugin (item 2): os nomes antigos nunca eram
  // emitidos; handler unico classifica fim/erro/media update.
  assert.match(modal, /anyCast\.addListener\(eventName, onEvent\(eventName\)\)/);
  assert.match(modal, /\['SESSION_STARTED', 'SESSION_ENDED', 'SESSION_UPDATE', 'MEDIA_UPDATE', 'MEDIA_LOAD'\]/);
  assert.match(modal, /bindNativeCastDisconnect\(\);\n  castMarkSeq \+= 1;\n  publishCastSession/);
  // Web também ouve SESSION_ENDING, não só ENDED/NO_SESSION.
  assert.match(modal, /SESSION_ENDING\|SESSION_ENDED\|NO_SESSION/);

  // Nomes REAIS do plugin; os antigos nunca eram emitidos (item 2).
  assert.equal(cast.isNativeCastEndEvent('SESSION_ENDED', {}), true);
  assert.equal(cast.isNativeCastEndEvent('SESSION_UPDATE', { status: 'disconnected' }), true);
  assert.equal(cast.isNativeCastEndEvent('SESSION_UPDATE', { status: 'stopped' }), true);
  assert.equal(cast.isNativeCastEndEvent('SESSION_UPDATE', { status: 'connected' }), false);
  assert.equal(cast.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'IDLE', idleReason: 'FINISHED' }), true);
  assert.equal(cast.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'PAUSED' }), false,
    'pausado segura a tela, não libera');
  assert.equal(cast.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'BUFFERING' }), false);
  assert.equal(cast.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'IDLE' }), false,
    'IDLE sem motivo de término não encerra sozinho');
  assert.equal(cast.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'PLAYING' }), false);
  assert.equal(cast.isNativeCastEndEvent('sessionEnded', {}), false,
    'nome antigo nao e evento do plugin');
});

// ── Item 2b: Kids fecha Live ────────────────────────────────────────

test('App Kids: fechar Live libera lease explicitamente e abertura pendente re-resolve Kids', () => {
  const app = read('src/App.tsx');
  const kids = app.slice(app.indexOf('Troca p/ perfil criança com Live tocando'));
  assert.match(kids, /liveOpenTokenRef\.current\+\+;\n      releasePlaybackLease\("live"\);\n      setActiveLiveChannel\(null\);/);
  // Irmão: acquire em voo + troca p/ Kids não abre canal adulto.
  assert.match(app, /if \(kidsLiveRef\.current\) \{\n        const resolved = resolveKidsLiveChannel\(channel\);\n        if \(!resolved\) \{\n          releasePlaybackLease\("live"\);\n          return;\n        \}\n        channelToOpen = resolved;/);
  // Rede de segurança pré-existente segue: transição aberto->fechado.
  assert.match(app, /if \(prevLiveOpenRef\.current && !activeLiveChannel\) \{\n      releasePlaybackLease\("live"\);/);
});

// ── Item 2c: offline <-> online na navegação ────────────────────────

test('navegação: episódio offline libera vod; episódio online adquire antes de montar (drawer/autoplay/temporada)', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  const tryOffline = nav.slice(nav.indexOf('const tryOfflineEpisode'));
  const epochAt = tryOffline.indexOf('if (selectionEpoch !== serverSelectionEpochRef.current) return true;');
  const releaseAt = tryOffline.indexOf('releasePlaybackLease("vod");');
  assert.ok(epochAt > 0 && releaseAt > epochAt,
    'release offline só após epoch conferir (navegação velha não libera lease da nova)');
  // Ambos os handlers: offline primeiro, acquire online em seguida.
  assert.match(nav, /if \(await tryOfflineEpisode\(season, newEpisode, selectionEpoch\)\) return;\n  if \(!\(await acquireOnlineLease\(selectionEpoch, \(\) => handleEpisodeChange\(newEpisode\)\)\)\) return;/);
  assert.match(nav, /if \(await tryOfflineEpisode\(newSeason, targetEpisode, selectionEpoch\)\) return;\n  if \(!\(await acquireOnlineLease\(selectionEpoch, \(\) => handleSeasonChange\(newSeason, targetEpisode\)\)\)\) return;/);
  // Barrado não monta stream e devolve retry p/ o overlay.
  assert.match(nav, /if \(lease\.status === "blocked"\) \{[\s\S]*?if \(!onLeaseBlocked\) setError\("Sua conta já está assistindo em outro aparelho\."\);\n    setIsLoading\(false\);\n    onLeaseBlocked\?\.\(lease\.active, lease\.reason, retry\);\n    return false;/);
  assert.match(nav, /onRevoked: \(active, reason\) => onLeaseRevoked\?\.\(active, reason\)/);
  assert.match(nav, /if \(hasPlaybackLeaseSession\("vod"\)\) return true;/,
    'online->online com sessão viva não atrasa a transição');
});

test('modal/App: callbacks de lease atravessam e takeover repete a navegação', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /onLeaseRevoked,\n      onLeaseBlocked,/);
  const app = read('src/App.tsx');
  assert.match(app, /onLeaseRevoked=\{\(active, reason\) => handleLeaseRevoked\("vod", active, reason\)\}/);
  assert.match(app, /onLeaseBlocked=\{handlePlayerLeaseBlocked\}/);
  const handler = app.slice(app.indexOf('const handlePlayerLeaseBlocked'));
  assert.match(handler, /acquirePlaybackLease\("vod", "vod", \{\n        takeover: true,/);
  assert.match(handler, /await retry\(\);/);
});

test('sequência offline<->online: lease acompanha o tipo de reprodução', () => {
  // Regras reais: offline não pede lease; vod streaming pede.
  assert.equal(client.playbackLeaseNeeded({ kind: 'vod', isOfflineLocal: true }), false);
  assert.equal(client.playbackLeaseNeeded({ kind: 'vod', isOfflineLocal: false }), true);

  // Online E1 (lease) -> offline E2 (release) -> online E3 (acquire)
  // -> offline E4 (release): mapa do servidor acompanha.
  let map = leaseMap('lease-e1');
  map = server.decideLeaseRelease(map, 'lease-e1', 'dev-1', NOW); // E2 offline
  assert.deepEqual(map, {}, 'online->offline libera a tela');
  const candidate = {
    ...leaseMap('lease-e3')['lease-e3'],
  };
  const granted = server.decideLeaseAcquire({
    leases: map, candidate, limit: 1, distinctProfiles: false, takeover: false, now: NOW,
  });
  assert.equal(granted.allowed, true, 'offline->online adquire a vaga livre');
  map = server.decideLeaseRelease(granted.leases, 'lease-e3', 'dev-1', NOW); // E4 offline
  assert.deepEqual(map, {}, 'volta p/ offline libera de novo');
});
