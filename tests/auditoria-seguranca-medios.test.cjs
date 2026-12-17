// Auditoria de segurança — médios 7-10.
// 7: guest de watch party não grava progresso (ended incluso) e banner
//    de autoplay mudo reseta ao trocar de título no mesmo S:E.
// 8: wrappers sem listener duplicado nem interval sem cleanup pagehide.
// 9: new URL com entrada externa nunca estoura (JSX/handler/modal).
// 10: inflight TMDB com identidade, redirects com id validado/encodado,
//     navegação marcando com perfil da sessão + créditos, cache de
//     prefixo com teto, placeholder sem segredo padrão, worker sem
//     cachear erro/bloqueio como 200.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const count = (src, re) => (src.match(re) || []).length;

test('7: ended da skin não grava progresso de guest; save contínuo idem', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // Save contínuo já tinha guard; o ended gravava direto sem ele.
  assert.match(skin, /const saveSnapshotPosition = [\s\S]{0,400}?if \(watchPartyGuestRef\.current\) return;/);
  assert.match(skin, /if \(!watchPartyGuestRef\.current && snap\.mediaId && isValidSavePosition\(snap\.duration, snap\.duration\)/);
  // Nenhum savePlaybackProgress da skin fora desses dois caminhos guardados.
  assert.equal(count(skin, /savePlaybackProgress\(\{/g), 2);
  // Irmão no modal: ended já guardado por isPartyGuest.
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /if \(!isPartyGuest && endedSaveDuration > 2/);
  assert.match(modal, /if \(!isPartyGuest && isSeries && resolvedId\) \{\s*markEpisodeWatched/);
});

test('7: banner autoplay mudo reseta por título (mediaId), não só S:E', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /setAutoplayMutedBanner\(false\);\s*setPlayerStatus\(\(p\) => \(\{ \.\.\.p, muted: false \}\)\);\s*\}, \[episode, season, mediaId\]\);/);
  assert.doesNotMatch(skin, /\}, \[episode, season\]\);/);
});

test('8: myembed VIP sem ended duplicado; intervals nomeados com pagehide', () => {
  const src = read('server/routes/myembedRoutes.ts');
  assert.equal(count(src, /art\.on\("video:ended", notifyEnded\)/g), 1);
  for (const name of ['_vipStatusInterval', 'myembedSeekStallWatchdog', 'vipStreamWatchdog',
    'fastFailInterval', '_initialSeekPoll', 'vipDomScanInterval', 'vipAdScanInterval', 'vipAvHealerInterval']) {
    assert.match(src, new RegExp(`clearInterval\\(${name}\\)`), name);
  }
});

test('8: nenhum interval sem nome/cleanup nos wrappers (exceto saimo)', () => {
  const wrappers = [
    'server/routes/myembedRoutes.ts',
    'server/routes/nativePlayerRoutes.ts',
    'server/routes/mixdrop.ts',
    'server/routes/animeStreamRoutes.ts',
    'server/routes/streamtapeRoutes.ts',
    'server/routes/watchplayerRoutes.ts',
  ];
  for (const rel of wrappers) {
    const src = read(rel);
    for (const line of src.split('\n')) {
      if (!line.includes('setInterval(')) continue;
      assert.match(line, /=\s*setInterval\(/, `${rel}: interval sem nome: ${line.trim()}`);
    }
    assert.match(src, /pagehide/, `${rel}: sem cleanup pagehide`);
  }
  // Native: re-init não duplica listeners.
  const native = read('server/routes/nativePlayerRoutes.ts');
  assert.match(native, /if \(_nativeInitDone\) \{ video\.src = src; return; \}/);
  assert.match(native, /clearInterval\(_nativeStatusInterval\)/);
  assert.match(native, /clearInterval\(_nativeFreezeInterval\)/);
});

test('9: new URL externo protegido (Live JSX, VideoPlayerModal, CastModal)', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.doesNotMatch(live, /streamUrl=\{new URL\(/);
  assert.match(live, /const safeAbsoluteStreamUrl = \(raw: string\): string => \{\s*try \{ return new URL\(raw, 'https:\/\/play-infinity\.stream'\)\.href; \} catch \{ return ''; \}/);
  assert.match(live, /streamUrl=\{safeAbsoluteStreamUrl\(streamUrl\)\}/);

  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /let currentIframeOrigin: string \| null = null;\s*try \{\s*currentIframeOrigin = iframeRef\.current\?\.src\s*\? new URL\(iframeRef\.current\.src, window\.location\.origin\)\.origin/);

  const cast = read('src/components/CastModal.tsx');
  assert.match(cast, /let absoluteDirectUrl = "";\s*try \{ absoluteDirectUrl = new URL\(directUrl, window\.location\.origin\)\.href; \} catch \{ absoluteDirectUrl = ""; \}/);
  assert.match(cast, /if \(!absoluteDirectUrl \|\| \(!isLive && !isDirectCastUrl\(absoluteDirectUrl\)\)\)/);
});

test('10: inflight TMDB só apaga a própria promise (identidade)', () => {
  const src = read('server/routes/tmdbProxy.ts');
  assert.match(src, /if \(_tmdbProxyInflight\.get\(cacheKey\) === inflight\) \{\s*_tmdbProxyInflight\.delete\(cacheKey\);\s*\}/);
  assert.doesNotMatch(src, /\} finally \{\s*_tmdbProxyInflight\.delete\(cacheKey\);/);
});

test('10: redirects validam id, encodam e clampam temporada/episódio', () => {
  const src = read('server/routes/playerRedirects.ts');
  assert.match(src, /const validRedirectId = \(raw: unknown\): string \| null => \{/);
  assert.match(src, /\^\[A-Za-z0-9_-\]\{1,64\}\$/);
  assert.equal(count(src, /if \(!id\) return res\.status\(400\)/g), 2);
  assert.match(src, /encodeURIComponent\(id\)/);
  assert.doesNotMatch(src, /myembed-stream\?id=\$\{id\}/);
  assert.match(src, /const clampSeasonEpisode = \(raw: unknown\): number =>/);
  assert.equal(count(src, /clampSeasonEpisode\(s\)/g), 2);
  assert.equal(count(src, /clampSeasonEpisode\(e\)/g), 2);
});

test('10: navegação marca assistido com perfil da sessão e créditos', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /sessionProfileIdRef\?: \{ current: string \}/);
  assert.match(nav, /creditsStartSecRef\?: \{ current: \{ startSec: number \| null \} \}/);
  assert.equal(count(nav, /markEpisodeWatched\(resolvedId, season, episode, true, sessionProfileIdRef\?\.current\)/g), 2);
  assert.equal(count(nav, /\{ creditsStartSeconds: creditsStartSecRef\?\.current\.startSec \}/g), 2);
  assert.doesNotMatch(nav, /markEpisodeWatched\(resolvedId, season, episode, true\);/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /sessionProfileIdRef,\s*creditsStartSecRef: creditsMarkerRef,/);
});

test('10: cache de prefixo WatchPlayer tem teto no próprio Map', () => {
  const src = read('server/utils/caches.ts');
  assert.match(src, /export const WATCH_PLAYER_WORKING_PREFIX_MAX_ENTRIES = 1000;/);
  assert.match(src, /while \(watchPlayerWorkingPrefixCache\.size >= WATCH_PLAYER_WORKING_PREFIX_MAX_ENTRIES\)/);
});

test('10: placeholder do webhook não expõe segredo padrão', () => {
  const src = read('src/components/WebhookPanelModal.tsx');
  assert.match(src, /placeholder="Informe sua chave secreta\.\.\."/);
  assert.doesNotMatch(src, /placeholder="[^"]*padrão:/);
});

test('10: worker não cacheia erro/bloqueio nem promove hit a 200', async () => {
  const src = read('worker/superflix-proxy.js');
  assert.match(src, /if \(upstream\.ok && !isCFBlocked\) \{/);
  assert.match(src, /status: cached\.status \|\| 200/);
  assert.match(src, /status: isCFBlocked && upstream\.ok \? 502 : upstream\.status/);

  const worker = (await import(pathToFileURL(path.join(ROOT, 'worker/superflix-proxy.js')).href)).default;
  const realFetch = globalThis.fetch;
  let calls = 0;
  try {
    // Erro upstream: não cacheia (segunda chamada busca de novo) e
    // mantém o status de erro.
    globalThis.fetch = async () => { calls += 1; return new Response('erro', { status: 503 }); };
    const urlErro = 'https://worker.test/api/proxy?url=' + encodeURIComponent('https://vizer.autos/erro');
    let res = await worker.fetch(new Request(urlErro), {}, {});
    assert.equal(res.status, 503);
    res = await worker.fetch(new Request(urlErro), {}, {});
    assert.equal(res.status, 503);
    assert.equal(calls, 2, 'erro não pode vir do cache');

    // Challenge com 200 vira 502 e também não cacheia.
    globalThis.fetch = async () => { calls += 1; return new Response('Just a moment...', { status: 200 }); };
    const urlCf = 'https://worker.test/api/proxy?url=' + encodeURIComponent('https://vizer.autos/cf');
    res = await worker.fetch(new Request(urlCf), {}, {});
    assert.equal(res.status, 502);
    const before = calls;
    res = await worker.fetch(new Request(urlCf), {}, {});
    assert.equal(calls, before + 1, 'bloqueio não pode vir do cache');

    // Sucesso cacheia e o hit preserva status/conteúdo.
    globalThis.fetch = async () => { calls += 1; return new Response('ok', { status: 200 }); };
    const urlOk = 'https://worker.test/api/proxy?url=' + encodeURIComponent('https://vizer.autos/ok');
    res = await worker.fetch(new Request(urlOk), {}, {});
    assert.equal(res.status, 200);
    const callsOk = calls;
    res = await worker.fetch(new Request(urlOk), {}, {});
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
    assert.equal(calls, callsOk, 'sucesso deve vir do cache');
  } finally {
    globalThis.fetch = realFetch;
  }
});
