/**
 * Caçada 2026-12-22 — App/Live/Detalhes/Home: itens 3, 4 (race Live),
 * 5/6 (integração cast), 7 (deep link), 17, 18, 19, 22, 34 (App),
 * 35, 40. Funções reais via _prod-extract; wiring por fonte onde o
 * comportamento depende de React/plugin (sem aparelho nesta suíte).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const app = read('src/App.tsx');
const live = read('src/components/LivePlayerModal.tsx');
const details = read('src/pages/DetailsPage.tsx');
const home = read('src/pages/HomePage.tsx');
const nextMovie = read('src/hooks/useNextMovieInfo.ts');

const pure = loadProduction('src/hooks/useNextMovieInfo.ts', [
  'sourceProofVerdict',
  'isNextValidationFresh',
  'kidsDownloadProofAllows',
  'NEXT_SOURCE_PROOF_TTL_MS',
  'NEXT_SOURCE_ABSENT_TTL_MS',
]);

// ── 17/35: prova de fonte exata ─────────────────────────────────────
test('item17/35: veredito exige episódio/filme exato, inconclusivo é null', () => {
  const data = { items: [{ id: 10, type: 'tv', season: 2, episode: 3 }] };
  assert.equal(pure.sourceProofVerdict(data, 10, 'tv', 2, 3), true);
  assert.equal(pure.sourceProofVerdict(data, 10, 'tv', 2, 4), false,
    'T2E3 com fonte não prova o T2E4');
  assert.equal(pure.sourceProofVerdict(data, 10, 'movie'), false);
  assert.equal(pure.sourceProofVerdict({ playableSeriesIds: [10] }, 10, 'tv', 2, 3), null,
    'resposta antiga sem episódio exato não prova série');
  assert.equal(pure.sourceProofVerdict({ playableMovieIds: [7] }, 7, 'movie'), true);
  assert.equal(pure.sourceProofVerdict(null, 7, 'movie'), null);
  assert.equal(pure.sourceProofVerdict('lixo', 7, 'movie'), null);
});

test('item17: validação expira (provada 1h, ausente 10min)', () => {
  assert.equal(pure.NEXT_SOURCE_PROOF_TTL_MS, 60 * 60 * 1000);
  assert.equal(pure.NEXT_SOURCE_ABSENT_TTL_MS, 10 * 60 * 1000);
  assert.equal(pure.isNextValidationFresh(2000, 1000), true);
  assert.equal(pure.isNextValidationFresh(1000, 1000), false);
  assert.equal(pure.isNextValidationFresh(null, 1000), false);
  assert.match(home, /verifyExactSourceProof\(\{[\s\S]{0,200}season: next\.season, episode: next\.episode/);
  assert.match(home, /isNextValidationFresh\(validation\.expiresAt, Date\.now\(\)\)/);
  assert.match(details, /nextEpisodeProven/);
  assert.match(details, /resumeTarget\.kind === 'next-episode' && nextEpisodeProven/);
});

test('item35: saga só anuncia com fonte e abre retomando, sem servidor herdado', () => {
  assert.equal((nextMovie.match(/verifyExactSourceProof/g) || []).length >= 3, true);
  assert.match(nextMovie, /proven !== true/);
  assert.match(nextMovie, /proven === true\) \{/);
  const play = nextMovie.slice(nextMovie.indexOf('const handlePlayNextMovie'));
  assert.doesNotMatch(play, /\n        0,\n        false,/,
    'posição 0 explícita forçava do zero');
  assert.doesNotMatch(play, /selectedServerKey\n      \)/,
    'servidor do filme atual não é herdado pela sequência');
});

// ── 19: download kids offline ───────────────────────────────────────
test('item19: só download do próprio kids com classificação provada ≤12', () => {
  const base = {
    downloadProfileId: 'kids-1', activeProfileId: 'kids-1',
    registeredProfileId: 'kids-1', registeredCertificationAge: 10,
  };
  assert.equal(pure.kidsDownloadProofAllows(base), true);
  assert.equal(pure.kidsDownloadProofAllows({ ...base, registeredCertificationAge: null }), false,
    'sem classificação provada continua fora');
  assert.equal(pure.kidsDownloadProofAllows({ ...base, registeredCertificationAge: 14 }), false);
  assert.equal(pure.kidsDownloadProofAllows({ ...base, downloadProfileId: 'adulto' }), false);
  assert.equal(pure.kidsDownloadProofAllows({ ...base, registeredProfileId: 'outro' }), false);
  assert.match(app, /rememberKidsDownloadCert\(ownDownload\.id, certification/);
  assert.match(details, /kidsDownloadProven/);
});

// ── 3: cast não escapa de plano/kids/vencimento ─────────────────────
test('item3: Detalhes barra cast sem plano/kids antes e depois do lease', () => {
  assert.match(details, /canStartPlayback\(\{/);
  assert.match(details, /if \(!castPlanAllowed\(\)\) \{\s*\n\s*onRequirePlan\?\.\(\);/);
  assert.match(details, /Trocou p\/ kids ou o plano venceu durante o acquire/);
  assert.match(app, /onRequirePlan=\{\(\) => openPaywallRef\.current\(\)\}/);
});

test('item3: vencimento e troca p/ kids encerram o cast no App', () => {
  assert.match(app, /mesmo corte p\/ o cast/);
  assert.match(app, /if \(!castSessionUi\.active\) return;/);
  assert.match(app, /trocar p\/ perfil criança encerra cast VOD/);
  assert.match(app, /releasePlaybackLease\("cast"\);\s*\n\s*endCastSessionBestEffort\(\);/);
});

// ── 5/6: legenda, controles, erro ───────────────────────────────────
test('item5/6: Detalhes passa subtitleUrl/wanted e controla a TV', () => {
  assert.match(details, /subtitleUrl=\{castSubtitle\.url\}/);
  assert.match(details, /subtitleWanted=\{castSubtitle\.wanted\}/);
  assert.match(details, /\/api\/subtitles\?/);
  assert.match(details, /controlCastMedia\(paused \? 'play' : 'pause'\)/);
  assert.match(details, /castSessionUi\.subtitleWarning/);
  assert.match(details, /castSessionUi\.error/);
});

test('item6: Live play/pause agem na TV; volume avisa honesto', () => {
  assert.match(live, /controlCastMedia\(action\)/);
  assert.match(live, /castPausedRef\.current \? 'play' : 'pause'/);
  assert.match(live, /O volume da transmissão é pelo controle da TV/);
  assert.match(live, /session\.subtitleWarning/);
  assert.match(app, /castSessionUi\.error \|\| castSessionUi\.subtitleWarning/);
});

// ── 4/7: race Live e deep link ──────────────────────────────────────
test('item4: retry do cast Live só se canal/URL ainda atuais', () => {
  assert.match(live, /const stillCurrent = \(\) => castActiveRef\.current/);
  assert.match(live, /channelIdRef\.current === reloadChannelId/);
  assert.match(live, /if \(ok \|\| !stillCurrent\(\)\)/);
});

test('item7: App consome deep link após login pelos gates; Live passa liveChannelId', () => {
  assert.match(app, /parseCastDeepLink\(window\.location\.search\)/);
  assert.match(app, /if \(\(!currentUser && !isDevEnvironment\) \|\| castLinkConsumedRef\.current\) return;/);
  assert.match(app, /openLiveChannel\(official,/);
  assert.match(app, /await openPlayer\(/);
  assert.match(live, /liveChannelId=\{channel\.id\}/);
});

// ── 18: fonte atual ─────────────────────────────────────────────────
test('item18: corte segue fonte atual (lease=streaming, download em uso=offline)', () => {
  assert.match(app, /hasPlaybackLeaseSession\("vod"\)\) setVodCurrentSource\("streaming"\)/);
  assert.match(app, /getOfflinePlaybackInUse\(\)\) setVodCurrentSource\("offline"\)/);
  assert.match(app, /if \(vodCurrentSource === "offline"\) return;/);
  assert.doesNotMatch(app, /if \(isOfflinePlaybackUrl\(playerModal\.url\)\) return;/);
});

// ── 22: servidores frescos sem interromper ───────────────────────────
test('item22: fresco fica pendente e aplica em reload/erro/zap', () => {
  assert.match(app, /servidores frescos na prop \(modal segura/);
  assert.match(live, /pendingFreshServersRef\.current = \{ channelId: channel\.id, servers: channel\.servers \}/);
  assert.match(live, /applyFreshServersRef\.current\(\)/);
  assert.match(live, /reload aplica servidores\/token frescos/);
  assert.match(live, /force: true,/);
});

// ── 34: logout ──────────────────────────────────────────────────────
test('item34: logout/troca/revogação cancelam e apagam; boot offline preserva', () => {
  assert.match(app, /clearDownloadHistory\(\);/);
  assert.match(app, /if \(hadSessionThisRun\) clearDownloadsOnLogout\(\);/);
  assert.match(app, /teardownPlaybackForAccountChange\(\);\s*\n\s*setCurrentUser\(null\);\s*\n\s*clearDownloadsOnLogout\(\);/);
  assert.match(app, /Boot offline SEM sessão nunca chama isto/);
});

// ── 40: canal atual / limpar importados ─────────────────────────────
test('item40: clicar canal atual não reinicia; limpar importados fecha custom ativo', () => {
  assert.match(live, /clicar no canal atual não reinicia/);
  assert.match(app, /clicar no canal já ativo não reinicia/);
  assert.match(app, /Limpar Importados.*apaga o storage custom/);
  assert.match(app, /closeActiveCustomChannel\(\)/);
  assert.match(app, /getCustomChannels\(\)/);
});

// ── sidecar offline ─────────────────────────────────────────────────
test('sidecar: escritor unico e downloadService.syncOfflineSidecar; App delega', () => {
  // App NAO grava o arquivo direto (segundo escritor sobrescrevia sem
  // fileName commitado): so dispara a sincronizacao.
  assert.doesNotMatch(app, /downloads\/playinfinity-offline-meta\.json/);
  assert.match(app, /await syncOfflineSidecar\(\);/);
  assert.match(app, /playinfinity:downloads_updated/);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /export function syncOfflineSidecar\(\): Promise<void>/);
  assert.match(svc, /path: `downloads\/\$\{OFFLINE_SIDECAR_FILE_NAME\}`/);
  assert.match(svc, /activeProfile: \{ id: readActiveProfileId\(\), kind: readActiveProfileKind\(\) \}/);
});
