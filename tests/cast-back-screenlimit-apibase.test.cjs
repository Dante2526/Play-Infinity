/**
 * Itens 1/9/10 (pós v1.5.106):
 * 1) Voltar nos Detalhes derrubava o filme tocando na TV: cleanup de
 *    desmonte chamava releasePlaybackLease("cast") + endCastSession()
 *    com cast iniciado. Checker do heartbeat apontava p/ ref do
 *    componente (morto no desmonte).
 * 9) Fechar o ScreenLimitOverlay após bloqueio offline->online na
 *    troca de episódio deixava 2ª tela de erro no VideoPlayerModal.
 * 10) CastModal omitia getApiBaseUrl() em /api/find-cast-source,
 *    /api/md-stream e nas absolutizações (Web Video Caster/web):
 *    no nativo local batia em capacitor://localhost.
 * Guardas de integração + simulações de sequência das regras reais.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ── Item 1 ──────────────────────────────────────────────────────────

test('item1: checker do lease cast é o estado de módulo, registrado em markCastStarted', () => {
  const modal = read('src/components/CastModal.tsx');
  assert.match(modal, /export function getCastSessionState\(\): CastSessionState \{\n  return castSessionState;\n\}/);
  const mark = modal.slice(modal.indexOf('function markCastStarted'));
  assert.match(mark, /setPlaybackLeaseStillActive\("cast", \(\) => castSessionState\.active\);/);
  // Fim externo derruba o estado de módulo (checker cai sozinho).
  assert.match(modal, /SESSION_ENDING\|SESSION_ENDED\|NO_SESSION/);
  // Fim externo publica o estado inativo completo (publishCastEnded).
  assert.match(modal, /function publishCastEnded\(error: string \| null = null\): void \{[\s\S]*?publishCastSession\(\{ \.\.\.INACTIVE_CAST_STATE, error \}\);/);
  assert.match(modal, /const INACTIVE_CAST_STATE[^=]*= \{\s*active: false, isLive: false, url: null, title: null, startedAtMs: null,/);
  // Heartbeat libera quando o checker cai: lease não fica preso.
  const lease = read('src/services/playbackLease.ts');
  assert.match(lease, /if \(session\.stillActive && !session\.stillActive\(\)\) \{\n    releasePlaybackLease\(session\.slot\);/);
});

test('item1: Details não registra checker de ref nem encerra cast no desmonte', () => {
  const details = read('src/pages/DetailsPage.tsx');
  assert.ok(!details.includes('setPlaybackLeaseStillActive("cast", () => castStartedRef.current)'),
    'checker de ref morto era a raiz do lease preso/encerramento');
  assert.match(details, /onCastStarted=\{\(\) => \{\n              castStartedRef\.current = true;/);
  assert.match(details, /useEffect\(\(\) => \(\) => \{\n    if \(!castStartedRef\.current\) releasePlaybackLease\("cast"\);\n  \}, \[\]\);/);
  // Reabrir seletor com cast tocando não zera o checker de módulo.
  assert.match(details, /if \(!castStartedRef\.current\) setPlaybackLeaseStillActive\("cast", null\);/);
  // Encerramentos legítimos seguem: revogação no Details.
  assert.match(details, /onRevoked: \(active, reason\) => \{[\s\S]*?\.then\(\(m\) => m\.endCastSession\(\)\)/);
});

test('item1 sequência: cast -> Voltar (desmonte) -> TV segue; SESSION_ENDED libera no heartbeat', () => {
  // Modelo das regras reais: estado de módulo + checker + heartbeat.
  const moduleState = { active: false };
  let leaseHeld = false;
  let checker = null;
  let castStartedRef = false;
  const openSelector = () => { leaseHeld = true; if (!castStartedRef) checker = null; };
  const markCastStarted = () => { moduleState.active = true; checker = () => moduleState.active; };
  const onCastStarted = () => { castStartedRef = true; };
  const closeSelector = () => { if (!castStartedRef) leaseHeld = false; };
  const unmountDetails = () => { if (!castStartedRef) leaseHeld = false; };
  const heartbeat = () => { if (checker && !checker()) leaseHeld = false; };

  openSelector(); markCastStarted(); onCastStarted(); closeSelector();
  assert.equal(leaseHeld, true, 'cast tocando segura a tela');
  unmountDetails(); // Voltar p/ navegar
  assert.equal(moduleState.active, true, 'TV não é encerrada ao navegar');
  heartbeat();
  assert.equal(leaseHeld, true, 'heartbeat mantém enquanto a TV toca');
  moduleState.active = false; // SESSION_ENDED sem Details montada
  heartbeat();
  assert.equal(leaseHeld, false, 'fim do cast libera sem lease preso');

  // Irmão: seletor aberto sem iniciar + desmonte libera.
  castStartedRef = false; checker = null;
  openSelector(); unmountDetails();
  assert.equal(leaseHeld, false, 'seletor sem cast não prende a tela');
});

// ── Item 9 ──────────────────────────────────────────────────────────

test('item9: dismiss do bloqueio offline->online fecha o modal; abertura normal não', () => {
  const app = read('src/App.tsx');
  assert.match(app, /closePlayerOnDismiss\?: boolean;/);
  // Só o handler de dentro do player marca a flag.
  assert.equal((app.match(/closePlayerOnDismiss: true/g) || []).length, 1);
  const handler = app.slice(app.indexOf('const handlePlayerLeaseBlocked'));
  assert.match(handler, /closePlayerOnDismiss: true,/);
  const dismiss = app.slice(app.indexOf('const handleScreenLimitDismiss'));
  assert.match(dismiss, /if \(prompt\.variant === "blocked"\) \{\n      \/\/ Não tocou: limpa a sessão barrada[\s\S]*?releasePlaybackLease\(prompt\.slot\);[\s\S]*?if \(prompt\.closePlayerOnDismiss && prompt\.slot === "vod"\) closePlayerModal\(\);\n      return;\n    \}/);
  // Revogado segue fechando o player pausado (não regredir).
  assert.match(dismiss, /if \(prompt\.slot === "vod"\) closePlayerModal\(\);\n    else if \(prompt\.slot === "live"\) closeLiveChannel\(\);/);
  // Takeover intacto: repete a navegação pendente.
  const takeover = app.slice(app.indexOf('const handleScreenLimitTakeover'));
  assert.match(takeover, /const pending = screenLimitPendingRef\.current;[\s\S]*?const opened = pending \? await pending\(\) : false;/);
});

test('item9: sem erro duplicado atrás do overlay (setError só sem handler)', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /if \(!onLeaseBlocked\) setError\("Sua conta já está assistindo em outro aparelho\."\);\n    setIsLoading\(false\);\n    onLeaseBlocked\?\.\(lease\.active, lease\.reason, retry\);/);
});

// ── Item 10 ─────────────────────────────────────────────────────────

test('item10: CastModal usa getApiBaseUrl/castBaseOrigin em todos os irmãos', () => {
  const modal = read('src/components/CastModal.tsx');
  assert.match(modal, /function castBaseOrigin\(\): string \{\n  return getApiBaseUrl\(\) \|\| window\.location\.origin;\n\}/);
  assert.match(modal, /fetchWithTimeout\(`\$\{getApiBaseUrl\(\)\}\$\{baseMixdrop\}&format=json`\)/);
  assert.match(modal, /fetchWithTimeout\(`\$\{getApiBaseUrl\(\)\}\/api\/find-cast-source\?\$\{qs\}`, 25000\)/);
  // Web Video Caster (external), web cast (2x) e nativo: mesma base.
  assert.match(modal, /const absoluteUrl = new URL\(finalUrl, castBaseOrigin\(\)\)\.href;/);
  assert.match(modal, /absoluteDirectUrl = new URL\(directUrl, castBaseOrigin\(\)\)\.href;/);
  assert.match(modal, /const absoluteUrl = new URL\(directUrl, castBaseOrigin\(\)\)\.href;/);
  assert.match(modal, /preResolvedUrl = directUrl \? new URL\(directUrl, castBaseOrigin\(\)\)\.href : null;/);
  // Nenhuma absolutização crua contra a origem local sobrou.
  assert.ok(!modal.includes('new URL(finalUrl, window.location.origin)'));
  assert.ok(!modal.includes('new URL(directUrl, window.location.origin)'));
  assert.ok(!modal.includes('fetchWithTimeout(`/api/'));
  // QR/copiar link: origem pública no nativo, href na web.
  assert.match(modal, /`\$\{getApiBaseUrl\(\)\}\$\{window\.location\.pathname\}\$\{window\.location\.search\}\$\{window\.location\.hash\}`/);
});

test('item10 sequência: resolução de URL no nativo local e na web', () => {
  const resolve = (apiBase, origin, url) => new URL(url, apiBase || origin).href;
  // Nativo bundle local: relativo vira público (TV/app externo busca).
  assert.equal(
    resolve('https://play-infinity.stream', 'capacitor://localhost', '/api/md-stream?url=x'),
    'https://play-infinity.stream/api/md-stream?url=x');
  // Web: base vazia, origem da página.
  assert.equal(
    resolve('', 'https://play-infinity.stream', '/api/md-stream?url=x'),
    'https://play-infinity.stream/api/md-stream?url=x');
  // URL já absoluta (CDN) não é reescrita.
  assert.equal(
    resolve('https://play-infinity.stream', 'capacitor://localhost', 'https://cdn.example/v.mp4'),
    'https://cdn.example/v.mp4');
});
