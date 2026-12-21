// Decisões do dono (2026-12-16): 2 kids sem classificação fora,
// 4 venceu cortou (sem graça), 8 download sem piso de velocidade
// (aguarda e retoma), 10 Saimo dublado morto pode cair pra legendado.
// Lógica pura real via _prod-extract (sem bun/esbuild/rede) + guardas
// de fonte nas superfícies.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const scope = loadProduction(
  'src/services/profileScope.ts',
  ['KIDS_MAX_CERTIFICATION_AGE', 'certificationAge', 'knownKidsCertificationAge', 'isAllowedForKids', 'resolveKidsPlaybackGate'],
  {},
);

test('2 kids: sem classificação conhecida não entra em nenhuma forma', () => {
  assert.equal(scope.isAllowedForKids({ genres: ['Animação', 'Família'] }), false);
  assert.equal(scope.isAllowedForKids({ genre_ids: [16, 10751] }), false);
  assert.equal(scope.isAllowedForKids({ certification: null, title: 'Desenho' }), false);
  assert.equal(scope.isAllowedForKids({ certification: 'NR' }), false);
  assert.equal(scope.isAllowedForKids({ rating: '8.5 ★' }), false);
  assert.equal(scope.isAllowedForKids({ certification: 'L' }), true);
  assert.equal(scope.isAllowedForKids({ certification: '12' }), true);
  assert.equal(scope.isAllowedForKids({ certification: 'TV-Y7' }), true);
  assert.equal(scope.isAllowedForKids({ certification: '14' }), false);
  assert.equal(scope.isAllowedForKids({ rating: 'L' }), true);
  assert.equal(scope.isAllowedForKids({ adult: true, certification: 'L' }), false);
});

test('2 kids: gate pending só com TMDB a caminho; assentado sem classificação bloqueia', () => {
  const gate = scope.resolveKidsPlaybackGate;
  assert.equal(gate({ kidsProfile: true, allowedByMetadata: false, certificationKnown: false, detailsPending: true }), 'pending');
  assert.equal(gate({ kidsProfile: true, allowedByMetadata: false, certificationKnown: false, detailsPending: false }), 'blocked');
  assert.equal(gate({ kidsProfile: true, allowedByMetadata: true, certificationKnown: true, detailsPending: false }), 'allowed');
  assert.equal(gate({ kidsProfile: false, allowedByMetadata: false, certificationKnown: false, detailsPending: false }), 'allowed');
});

test('2 kids: superfícies usam o filtro estrito (home/busca/provider/sagas/favoritos/similares)', () => {
  assert.match(read('src/hooks/useKidsProfile.ts'), /isAllowedForKids\(item\) && isKidsSafe\(item\)/);
  for (const rel of [
    'src/pages/ProviderPage.tsx',
    'src/pages/FavoritesPage.tsx',
    'src/pages/GlobalCatalogPage.tsx',
    'src/pages/GlobalSearchPage.tsx',
    'src/components/SagasPage.tsx',
    'src/pages/UserProfilePage.tsx',
  ]) {
    assert.match(read(rel), /filterForKidsProfile/, rel);
  }
  assert.match(read('src/pages/HomePage.tsx'), /isAllowedForKids\(item\) && isKidsSafe\(item\)/);
  assert.match(read('src/pages/DetailsPage.tsx'), /isAllowedForKids\(\{\s*\n\s*certification,/);
  assert.match(read('src/pages/DetailsPage.tsx'), /isAllowedForKids\(sim as any\)/);
  // Notificações e histórico: sem classificação conhecida, fora do kids
  // Notificações: predicado extraído p/ filterKidsVisibleNotifications
  // (mesmo filtro estrito, reusado no badge/marcar-lido); modal usa ele.
  assert.match(read('src/components/NotificationModal.tsx'), /filterKidsVisibleNotifications\(notifications, getAllCatalogItems\(\)\)/);
  assert.match(read('src/services/notifications.ts'), /hasProof && isAllowedForKids\(candidate\) && isKidsSafe\(candidate\)/);
  assert.match(read('src/components/ProfileHistorySettings.tsx'), /visibleItems[\s\S]*?isAllowedForKids\(catalog as any\)/);
  // Favorito resolvido pelo TMDB carrega a classificação dos detalhes
  assert.match(read('src/services/favorites.ts'), /certification: extractTmdbCertification\(details\)/);
});

const sub = loadProduction(
  'src/utils/subscriptionStatus.ts',
  [
    'ADMIN_EMAILS', 'isAdminEmail', 'parseTrialTimestamp', 'deriveStatus',
    'hasConfirmedPlaybackAccess', 'canStartPlayback', 'playbackCutDecision',
    'SUBSCRIPTION_CACHE_KEY', 'SUBSCRIPTION_CACHE_TTL_MS', 'readCachedSubscription',
  ],
  { safeLocalStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
);

test('4 sem graça: vencido não é premium nem por 1ms; corte imediato confirmado', () => {
  const justExpired = new Date(Date.now() - 1000).toISOString();
  const status = sub.deriveStatus({ assinatura: 'ATIVA', dataExpiracao: justExpired, plano: 'plus' });
  assert.equal(status.isPremium, false);
  const base = { subscriptionLoading: false, isPremium: false, isTrialActive: false, isDevEnvironment: false };
  assert.equal(sub.canStartPlayback(base), false);
  assert.equal(sub.playbackCutDecision({ ...base, accessState: 'confirmed' }), 'cut-now');
  assert.equal(sub.playbackCutDecision({ ...base, accessState: 'unverified' }), 'wait-unverified');
  assert.equal(sub.playbackCutDecision({ ...base, isPremium: true, accessState: 'confirmed' }), 'keep');
  // App: sem concessão de sessão Live, sem tolerância de 8s
  const app = read('src/App.tsx');
  assert.doesNotMatch(app, /liveSessionGranted/);
  assert.doesNotMatch(app, /accessState === "unverified" \? 60000 : 8000/);
  assert.match(app, /playbackCutDecision\(\{/);
});

test('4 reconciliação PIX preservada (não é graça)', () => {
  assert.match(read('src/services/subscriptionReconcile.ts'), /reconcile-subscription/);
  assert.match(read('src/App.tsx'), /reconcileSubscription\(\)/);
});

const dl = loadProduction(
  'src/services/downloadService.ts',
  ['DOWNLOAD_STALL_TIMEOUT_MS', 'DOWNLOAD_STALL_MAX_RETRIES', 'downloadRetryDelayMs', 'isRetryableDownloadError'],
  {},
);

test('8 download: stall/rede retoma com backoff; erro definitivo não', () => {
  assert.equal(dl.isRetryableDownloadError({ name: 'DownloadStallError' }), true);
  assert.equal(dl.isRetryableDownloadError({ name: 'AbortError' }), true);
  assert.equal(dl.isRetryableDownloadError({ name: 'DownloadNetworkError' }), true);
  assert.equal(dl.isRetryableDownloadError({ name: 'Error' }), false);
  assert.ok(dl.downloadRetryDelayMs(0) < dl.downloadRetryDelayMs(1));
  assert.equal(dl.downloadRetryDelayMs(99), 60000);
  assert.ok(dl.DOWNLOAD_STALL_MAX_RETRIES >= 5);
  const svc = read('src/services/downloadService.ts');
  // Retomada agendada sem apagar registro; cancelar bumpa geração e o
  // timer confere a geração antes de ressuscitar.
  assert.match(svc, /Rede lenta — aguardando para retomar/);
  assert.match(svc, /stallRetryAttempt: attempt \+ 1/);
  assert.match(svc, /if \(downloadGenerations\.get\(id\) !== generation\) return;[\s\S]{0,200}triggerDirectDownload/);
  // Sem prazo total no fallback sem reader (velocidade baixa não cancela)
  assert.doesNotMatch(svc, /DOWNLOAD_STALL_TIMEOUT_MS \* 4/);
});

const saimo = loadProduction(
  'server/routes/saimoRoutes.ts',
  ['saimoLegFallbackAllowed'],
  {},
);

test('10 Saimo: leg só com dub comprovadamente morto, nunca transitório', () => {
  assert.equal(saimo.saimoLegFallbackAllowed({ sawDefinitiveFailure: true, sawTransientFailure: false }), true);
  assert.equal(saimo.saimoLegFallbackAllowed({ sawDefinitiveFailure: true, sawTransientFailure: true }), false);
  assert.equal(saimo.saimoLegFallbackAllowed({ sawDefinitiveFailure: false, sawTransientFailure: false }), false);
  assert.equal(saimo.saimoLegFallbackAllowed({ sawDefinitiveFailure: true, sawTransientFailure: false, midRange: true }), false);
  const routes = read('server/routes/saimoRoutes.ts');
  assert.match(routes, /legFallbackSet/);
  assert.match(routes, /X-PlayInfinity-Saimo-Audio/);
  // Health: dub unavailable confirmado sonda leg e sinaliza audio leg
  const health = read('server/routes/playbackHealth.ts');
  assert.match(health, /result\.state === 'unavailable' && dubUrls\.length && legUrls\.length/);
  assert.match(health, /audio: 'leg' as PlaybackHealthAudio/);
});

test('10 cascata: legendado é último recurso, dublado vivo/inconclusivo vence', () => {
  const startup = read('src/services/playbackStartup.ts');
  assert.match(startup, /legFallback/);
  assert.match(startup, /\.\.\.legFallback\.filter\(k => !eligibleSet\.has\(k\)/);
  // Ordem por áudio: dub unknown antes de leg available; dub
  // unavailable confirmado perde pra leg (orderStartupCandidates real)
  const order = loadProduction(
    'src/services/playbackStartup.ts',
    ['orderStartupCandidates'],
    { normalizePlaybackHealth: (h) => h },
  );
  const hints = {
    srv_mixdrop: { listed: true, warm: true, audioPriority: 0 },
    srv_lulu: { listed: true, warm: true, audioPriority: 2 },
  };
  assert.deepEqual(
    order.orderStartupCandidates(['srv_lulu', 'srv_mixdrop'], { srv_mixdrop: { state: 'unknown' }, srv_lulu: { state: 'available' } }, hints),
    ['srv_mixdrop', 'srv_lulu'],
  );
  assert.deepEqual(
    order.orderStartupCandidates(['srv_mixdrop', 'srv_lulu'], { srv_mixdrop: { state: 'unavailable' }, srv_lulu: { state: 'available' } }, hints),
    ['srv_lulu', 'srv_mixdrop'],
  );
});
