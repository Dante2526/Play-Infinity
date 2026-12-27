/**
 * Refatoração Fase 4 (resolvers encontrei): resolver Vizer, resolver
 * Encontrei e fontes/status de catálogo extraídos de encontreiLookup.ts
 * sem mudança de comportamento. O encontreiLookup ficou só com as rotas
 * e re-exporta os nomes públicos.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('resolver Vizer vive em vizerResolver.ts com estado próprio', () => {
  const vizer = read('server/services/vizerResolver.ts');
  const enc = read('server/routes/encontreiLookup.ts');
  for (const fn of ['checkVizerSeason', 'resolveVizerEpisode', 'resolveVizerMovie', 'ensureVizerFreshContent']) {
    assert.match(vizer, new RegExp(`export async function ${fn}\\(`), `${fn} deve estar em vizerResolver`);
    assert.ok(!new RegExp(`(export )?async function ${fn}\\(`).test(enc), `${fn} não deve ser definido no encontreiLookup`);
  }
  // Estado de fresh/known-sets/caches acompanhou o resolver (singleton único)
  for (const name of ['vizerSeasonCache', '_vizerEpisodesListCache', '_vizerFreshInflight', '_vizerKnownSerieIds', '_vizerKnownMovieIds', '_tmdbToVizerMovieIdMap']) {
    assert.ok(vizer.includes(name), `${name} deve viver em vizerResolver`);
    assert.ok(!enc.includes(`const ${name}`) && !enc.includes(`let ${name}`), `${name} não deve restar no encontreiLookup`);
  }
  // TTLs preservados
  assert.match(vizer, /VIZER_SEASON_TTL = 30 \* 60 \* 1000/);
  assert.match(vizer, /VIZER_FRESH_LISTING_TTL_MS = 2 \* 60 \* 1000/);
  // Sem ciclo: vizerResolver não importa o resolver do encontrei
  assert.ok(!vizer.includes('encontreiResolver'), 'vizerResolver não pode importar encontreiResolver');
  // Índices vêm do catalogueStore (dono único)
  assert.match(vizer, /from "\.\/catalogueStore";/);
});

test('resolver Encontrei vive em encontreiResolver.ts com breaker/in-flight próprios', () => {
  const resolver = read('server/services/encontreiResolver.ts');
  const enc = read('server/routes/encontreiLookup.ts');
  for (const fn of ['resolveEncontreiEpisode', 'resolveEncontreiMovie', 'ensureEncontreiFreshContent']) {
    assert.match(resolver, new RegExp(`export async function ${fn}\\(`), `${fn} deve estar em encontreiResolver`);
    assert.ok(!new RegExp(`(export )?async function ${fn}\\(`).test(enc), `${fn} não deve ser definido no encontreiLookup`);
  }
  assert.match(resolver, /export function getEncontreiResolverStatus\(/);
  for (const name of ['_encCookieDownUntil', '_encInflight', '_encNeg', '_encHtmlChallengeUntil', '_encFreshInflight', '_encKnownSerieIds', '_encKnownMovieIds']) {
    assert.ok(resolver.includes(name), `${name} deve viver em encontreiResolver`);
    assert.ok(!enc.includes(`const ${name}`) && !enc.includes(`let ${name}`), `${name} não deve restar no encontreiLookup`);
  }
  // TTLs/breaker preservados
  assert.match(resolver, /ENC_NEG_TTL_MS = 60 \* 1000/);
  assert.match(resolver, /ENC_BREAKER_MS = 10 \* 60 \* 1000/);
  assert.match(resolver, /ENC_FRESH_LISTING_TTL_MS = 2 \* 60 \* 1000/);
  // Dependência cruzada vira import entre services (sem ciclo de volta)
  assert.match(resolver, /import \{ ensureVizerFreshContent \} from "\.\/vizerResolver";/);
  assert.match(resolver, /await ensureVizerFreshContent\(kind, title\);/);
});

test('fontes/status vivem em catalogueSources.ts', () => {
  const sources = read('server/services/catalogueSources.ts');
  const enc = read('server/routes/encontreiLookup.ts');
  for (const fn of ['getVizerCatalogStatus', 'getEncontreiCatalogStatus', 'getByseSources', 'getPlaybackCataloguePresence']) {
    assert.ok(sources.includes(`function ${fn}(`), `${fn} deve estar em catalogueSources`);
    assert.ok(!new RegExp(`(export )?(async )?function ${fn}\\(`).test(enc), `${fn} não deve ser definido no encontreiLookup`);
  }
  assert.match(sources, /export const getStreamtapeSources =/);
  assert.match(sources, /export const getMixdropSources =/);
  // Caches de fontes acompanharam (singleton único). Item 2: o
  // liveDiscovered e a presença registrada viraram caches compartilhados
  // achatados (título:provider / título:servidor); os Maps locais
  // antigos não podem voltar — worker divergiria do outro.
  for (const name of ['catalogueMediaSourcePending', 'catalogueMediaSourceCache',
                      'liveDiscoveredShared', 'recordedPresenceShared']) {
    assert.ok(sources.includes(`const ${name}`), `${name} deve viver em catalogueSources`);
    assert.ok(!enc.includes(name), `${name} não deve restar no encontreiLookup`);
  }
  assert.match(sources, /const liveDiscoveredShared = createSharedFileCache</);
  assert.match(sources, /const recordedPresenceShared = createSharedFileCache</);
  for (const name of ['_liveDiscoveredServers', '_recordedPresence']) {
    assert.ok(!sources.includes(name), `${name} local não deve voltar ao catalogueSources`);
    assert.ok(!enc.includes(name), `${name} não deve restar no encontreiLookup`);
  }
  // Fontes consomem os dois resolvers e o fresh dos dois lados
  assert.match(sources, /from "\.\/encontreiResolver";/);
  assert.match(sources, /from "\.\/vizerResolver";/);
});

test('encontreiLookup ficou só com rotas e re-exporta os nomes públicos', () => {
  const enc = read('server/routes/encontreiLookup.ts');
  for (const route of ['/api/catalog-season', '/api/series-seasons-available', '/api/check-playable-batch', '/api/encontrei-lookup', '/api/downloads-catalog']) {
    assert.ok(enc.includes(route), `${route} deve continuar no encontreiLookup`);
  }
  assert.match(enc, /export default router;/);
  assert.match(enc, /export \{ checkVizerSeason, resolveVizerEpisode, resolveVizerMovie \} from "\.\.\/services\/vizerResolver";/);
  assert.match(enc, /export \{ resolveEncontreiEpisode, resolveEncontreiMovie, getEncontreiResolverStatus \} from "\.\.\/services\/encontreiResolver";/);
  assert.match(enc, /export \{ getVizerCatalogStatus, getEncontreiCatalogStatus, getStreamtapeSources, getMixdropSources, getByseSources, getPlaybackCataloguePresence \} from "\.\.\/services\/catalogueSources";/);
  // A rota catalog-season lê o breaker vigente via getter
  assert.match(enc, /Date\.now\(\) >= getEncCookieDownUntil\(\)/);
});

test('consumidores importam direto dos services novos', () => {
  assert.match(read('server/routes/byseRoutes.ts'), /getByseSources \} from '\.\.\/services\/catalogueSources'/);
  assert.match(read('server/routes/mixdrop.ts'), /getMixdropSources \} from "\.\.\/services\/catalogueSources"/);
  assert.match(read('server/routes/streamtapeRoutes.ts'), /getStreamtapeSources \} from "\.\.\/services\/catalogueSources"/);
  assert.match(read('server/routes/playbackHealth.ts'), /from '\.\.\/services\/catalogueSources'/);
  assert.match(read('server/routes/adminOps.ts'), /getEncontreiResolverStatus \} from "\.\.\/services\/encontreiResolver"/);
  assert.match(read('server/routes/adminOps.ts'), /from "\.\.\/services\/catalogueSources"/);
  assert.match(read('server/services/adminSentinel.ts'), /getEncontreiResolverStatus \} from "\.\/encontreiResolver"/);
  assert.match(read('server/services/adminSentinel.ts'), /getVizerCatalogStatus, getEncontreiCatalogStatus \} from "\.\/catalogueSources"/);
});

test('encontreiResolver: once dedup + negative cache e status do breaker', async () => {
  const src = stripTypeScriptTypes(read('server/services/encontreiResolver.ts'))
    .replace(/^import[\s\S]*?from "[^"]+";$/gm, '')
    .replace(/^export /gm, '');
  const stubs = `
    const loadCatalogs = () => {};
    const getEncontreiMovieIndex = () => new Map();
    const getEncontreiEpisodeIndex = () => new Map();
    const getEncontreiSeriesSeasonsIndex = () => new Map();
    const getEncontreiCatalog = () => null;
    const _tmdbToSerieIdMap = new Map();
    const parseEpisodesListSeason = () => 1;
    const parseVideoboxSearchLinks = () => [];
    const pickMixdrop = () => null;
    const isEncontreiHtmlChallenge = () => false;
    const encNormTitle = (s) => String(s || '').toLowerCase();
    const encSlugMatchesTitle = () => false;
    const ensureVizerFreshContent = async () => {};
  `;
  const api = new Function(`${stubs}\n${src}\nreturn { once, getEncontreiResolverStatus, getEncCookieDownUntil };`)();

  // Dedup: duas chamadas concorrentes com a mesma chave = uma execução
  let calls = 0;
  const slow = async () => { calls++; await new Promise(r => setTimeout(r, 10)); return 'ok'; };
  const [a, b] = await Promise.all([api.once('k1', slow), api.once('k1', slow)]);
  assert.equal(a, 'ok');
  assert.equal(b, 'ok');
  assert.equal(calls, 1);

  // Negative cache: falha (null) não re-executa dentro do TTL
  let failCalls = 0;
  const fail = async () => { failCalls++; return null; };
  assert.equal(await api.once('k2', fail), null);
  assert.equal(await api.once('k2', fail), null);
  assert.equal(failCalls, 1);

  // Status sem cookie: breaker inativo, contadores refletem o negative cache
  const prevCookie = process.env.ENCONTREI_COOKIE;
  delete process.env.ENCONTREI_COOKIE;
  try {
    const status = api.getEncontreiResolverStatus();
    assert.equal(status.cookieConfigured, false);
    assert.equal(status.breakerActive, false);
    assert.equal(status.breakerUntil, 0);
    assert.equal(api.getEncCookieDownUntil(), 0);
    assert.equal(status.negativeCacheCount, 1);
    assert.equal(status.inflightCount, 0);
  } finally {
    if (prevCookie !== undefined) process.env.ENCONTREI_COOKIE = prevCookie;
  }
});
