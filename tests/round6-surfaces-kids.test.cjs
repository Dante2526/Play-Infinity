// Rodada 6 frente B — superfícies pouco caçadas: perfil criança em
// Live/downloads/detalhes/favoritos/agenda/notificações/busca/home.
// Lógica pura real via _prod-extract (sem bun/esbuild/rede) + guardas
// de fonte nas superfícies (play kids nunca direto ao player).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const scope = loadProduction(
  'src/services/profileScope.ts',
  [
    'DEFAULT_PROFILE_ID',
    'sanitizeProfileId',
    'isAllowedForKids',
    'isLiveChannelAllowedForKids',
    'isDownloadVisibleToProfile',
    'resolveKidsPlaybackGate',
  ],
  {},
);

test('live kids: só Infantil oficial; custom rotulado Infantil fora', () => {
  assert.equal(scope.isLiveChannelAllowedForKids({ category: 'Infantil' }), true);
  assert.equal(scope.isLiveChannelAllowedForKids({ category: 'Infantil', isCustom: true }), false);
  assert.equal(scope.isLiveChannelAllowedForKids({ category: 'Filmes & Séries' }), false);
  assert.equal(scope.isLiveChannelAllowedForKids({ category: 'Esportes' }), false);
  assert.equal(scope.isLiveChannelAllowedForKids(null), false);
});

test('download kids: só do próprio perfil; legado sem dono só adulto', () => {
  assert.equal(scope.isDownloadVisibleToProfile('pkid', 'pkid', true), true);
  assert.equal(scope.isDownloadVisibleToProfile('principal', 'pkid', true), false);
  assert.equal(scope.isDownloadVisibleToProfile(undefined, 'pkid', true), false);
  assert.equal(scope.isDownloadVisibleToProfile('', 'pkid', true), false);
  assert.equal(scope.isDownloadVisibleToProfile(undefined, 'principal', false), true);
  assert.equal(scope.isDownloadVisibleToProfile('pkid', 'principal', false), true);
});

test('gate detalhes kids: pending sem classificação, blocked com metadado ruim', () => {
  const gate = scope.resolveKidsPlaybackGate;
  assert.equal(gate({ kidsProfile: false, allowedByMetadata: false, certificationKnown: false, detailsPending: true }), 'allowed');
  // Incógnito com TMDB a caminho: pending (não bloqueia antes da prova,
  // não reproduz no escuro). Assentado sem classificação: blocked.
  assert.equal(gate({ kidsProfile: true, allowedByMetadata: false, certificationKnown: false, detailsPending: true }), 'pending');
  assert.equal(gate({ kidsProfile: true, allowedByMetadata: false, certificationKnown: false, detailsPending: false }), 'blocked');
  assert.equal(gate({ kidsProfile: true, allowedByMetadata: false, certificationKnown: true, detailsPending: true }), 'blocked');
  assert.equal(gate({ kidsProfile: true, allowedByMetadata: true, certificationKnown: true, detailsPending: true }), 'allowed');
});

test('live page passa tudo por visibleChannels e trava gestão no kids', () => {
  const src = read('src/components/LiveTvPage.tsx');
  assert.match(src, /visibleChannels = useMemo\(\s*\(\) => \(kidsProfile \? filterLiveChannelsForKids\(channels\)/);
  assert.match(src, /return visibleChannels\.filter\(ch => \{/);
  assert.match(src, /if \(kidsProfile && !isLiveChannelAllowedForKids\(channel\)\) return;/);
  assert.match(src, /canManage=\{!kidsProfile\}/);
  assert.doesNotMatch(src, /onPlayChannel\(channel, channelsRef\.current\)/);
});

test('downloads carimbam dono e página/widget/banner filtram no kids', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /profileId: previous\?\.profileId \|\| item\.profileId \|\| readActiveProfileId\(\)/);
  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /visibleHistory = useMemo/);
  assert.match(page, /\{!kidsProfile && \(\s*<button[\s\S]*?Limpar Tudo/);
  assert.match(read('src/components/FloatingDownloadWidget.tsx'), /isDownloadVisibleToProfile\(activeDownload\.profileId/);
  assert.match(read('src/components/TravelExpiryBanner.tsx'), /isDownloadVisibleToProfile\(w\.item\.profileId/);
  assert.match(read('src/services/smartDownloadLogic.ts'), /profileId: typeof item\.profileId/);
});

test('detalhes: gate pending/blocked em play, download, cast e trailer', () => {
  const src = read('src/pages/DetailsPage.tsx');
  assert.match(src, /resolveKidsPlaybackGate\(\{/);
  assert.match(src, /detailsPending: tmdbSettledItemId !== itemId/);
  // CTA principal desabilita por mainCtaBlocked, que inclui kidsPending
  // (e lançamento futuro/temporada sem prova) — pending segue barrado.
  assert.match(src, /const mainCtaBlocked = kidsPending \|\|/);
  assert.match(src, /disabled=\{mainCtaBlocked\}/);
  assert.ok((src.match(/kidsGate !== "allowed"/g) || []).length >= 5);
  assert.match(src, /kidsProfile && !\(isAllowedForKids\(sim as any\) && isKidsSafe\(sim as any\)\)/);
});

test('play kids passa pelos detalhes nas superfícies diretas', () => {
  assert.match(read('src/pages/HomePage.tsx'), /onPlay=\{kidsProfile \? undefined : onPlay\}/);
  assert.match(read('src/pages/HomePage.tsx'), /items=\{catalogFilter\(personalContinueItems\)\}/);
  assert.match(read('src/pages/FavoritesPage.tsx'), /if \(kidsProfile \|\| isDead\) \{ onItemClick\(item\.id, item\); return; \}/);
  assert.match(read('src/pages/UserProfilePage.tsx'), /visibleFavoriteItems = filterForKidsProfile/);
  assert.match(read('src/components/ReleaseCalendarPage.tsx'), /if \(kidsProfile\) \{ handleSeriesClick\(ep\); return; \}/);
  assert.match(read('src/components/NotificationModal.tsx'), /if \(kidsProfile\) \{[\s\S]*?onNavigateToSeries\(notif\.seriesId/);
  const search = read('src/pages/GlobalSearchPage.tsx');
  // Duas superfícies de play direto na busca, ambas desviando kids p/
  // detalhes: sugestões (kidsProfile puro) e card de resultado
  // (kidsProfile ou lançamento futuro).
  assert.match(search, /if \(kidsProfile\) \{ onItemClick\(item\.id, item\); return; \}/);
  assert.match(search, /if \(kidsProfile \|\| \(item\.releaseDate[\s\S]{0,120}?\) \{ onItemClick\(item\.id, item\); return; \}/);
});

test('calendário vazio não sugere catálogo adulto no kids; fileira vazia some', () => {
  const cal = read('src/components/ReleaseCalendarPage.tsx');
  assert.match(cal, /kidsProfile \? allSeries\.filter/);
  assert.match(read('src/components/ContentRow.tsx'), /if \(!items \|\| items\.length === 0\) return null;/);
});

test('cards focáveis respondem Enter/Espaço (TV/teclado)', () => {
  for (const rel of [
    'src/components/ContinueWatchingRow.tsx',
    'src/pages/FavoritesPage.tsx',
    'src/pages/GlobalSearchPage.tsx',
    'src/components/LiveTvPage.tsx',
    'src/components/NotificationModal.tsx',
    'src/components/ReleaseCalendarPage.tsx',
  ]) {
    assert.match(read(rel), /onKeyDown=\{\(e\) => \{[\s\S]{0,80}?e\.key === ['"]Enter['"]/, rel);
  }
});
