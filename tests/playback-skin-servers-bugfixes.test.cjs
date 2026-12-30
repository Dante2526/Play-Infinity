const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const express = require('express');
const esbuild = require('esbuild');

const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('Bug 1: handleSkipIntro/handleUndoSkip não duplicam salto em servidores integrados e sendCommand isola variantes legadas', () => {
  // Fase 4: skip intro saiu do modal para src/hooks/useEpisodeNavigation.ts.
  const modal = read('src/hooks/useEpisodeNavigation.ts');
  const skipStart = modal.indexOf('const handleSkipIntro =');
  const skipEnd = modal.indexOf('const handleChangeSkipDuration =');
  assert.ok(skipStart !== -1 && skipEnd > skipStart);
  const skipBlock = modal.slice(skipStart, skipEnd);

  // SEEK_RELATIVE só é enviado para players externos; nunca em paralelo com SKIP_INTRO na window
  assert.match(skipBlock, /if \(isExternalPlayer\)\s*\{\s*iframeRef\.current\.contentWindow\.postMessage\(\{\s*type:\s*"SEEK_RELATIVE"/);
  assert.doesNotMatch(skipBlock, /window\.postMessage\(\{\s*type:\s*"SEEK_RELATIVE"/);

  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const cmdStart = skin.indexOf('const sendCommand = useCallback');
  const cmdEnd = skin.indexOf('const pausedByWakeRef = useRef');
  assert.ok(cmdStart !== -1 && cmdEnd > cmdStart);
  const cmdBlock = skin.slice(cmdStart, cmdEnd);

  assert.match(cmdBlock, /isEffectiveExternal\s*&&\s*\(\s*command\.type === "SEEK_ABSOLUTE"/);
  assert.match(cmdBlock, /isEffectiveExternal\s*&&\s*command\.type === "SET_VOLUME"/);
  assert.match(cmdBlock, /isEffectiveExternal\s*&&\s*command\.type === "SET_MUTED"/);
  assert.match(skin, /const handleSkipIntroAction = useCallback\(/);
});

test('Bug 2: wrappers Saimo, StreamTape, AnimesDigital e BYSE preservam initialSeek, validam window.parent e tratam TOGGLE_PLAY/REQUEST_STATUS', () => {
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.doesNotMatch(saimo, /if \(initialSeek > 0\)\s*\{\s*var appliedInitial/);
  assert.match(saimo, /startPosition:\s*initialSeek > 0 \? initialSeek : -1/);
  assert.match(saimo, /WATCHPLAY_AUTOPLAY_MUTED/);
  assert.match(saimo, /if \(event\.source !== window\.parent \|\| !event\.data\) return;/);
  assert.match(saimo, /d\.type === "TOGGLE_PLAY"/);
  assert.match(saimo, /d\.type === "REQUEST_STATUS"/);
  assert.match(saimo, /appliedInitial = false;/);

  const streamtape = read('server/routes/streamtapeRoutes.ts');
  assert.doesNotMatch(streamtape, /if \(initialSeek > 0\)\s*\{\s*var appliedInitial/);
  assert.match(streamtape, /if \(event\.source !== window\.parent \|\| !event\.data\) return;/);
  assert.match(streamtape, /d\.type === "TOGGLE_PLAY"/);
  assert.match(streamtape, /d\.type === "REQUEST_STATUS"/);
  assert.match(streamtape, /appliedInitial = false;/);

  const anidigital = read('server/services/anidigitalResolver.ts');
  assert.match(anidigital, /buildPlayerAudioNormalizerScript\("v"\)/);
  assert.match(anidigital, /startPosition:\s*initialSeek > 0 \? initialSeek : -1/);
  assert.match(anidigital, /if \(event\.source !== window\.parent \|\| !event\.data\) return;/);
  assert.match(anidigital, /d\.type === "TOGGLE_PLAY"/);
  assert.match(anidigital, /d\.type === "REQUEST_STATUS"/);

  const byse = read('server/services/byse/core.ts');
  assert.match(byse, /if \(d\.type === "REQUEST_STATUS"\) sendStatus\(\);/);
});

test('Bug 3: playbackHealth envia tmdb_id e nome higienizado para /api/anidigital-lookup e iframeUrl', async () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const prepStart = modal.indexOf('const prepareStartup = async');
  const prepBlock = modal.slice(prepStart, prepStart + 900);
  assert.match(prepBlock, /cleanName\s*=\s*title \? title\.split\(/);
  assert.match(prepBlock, /name:\s*cleanName/);

  const output = await esbuild.build({
    stdin: { contents: `export { default as router } from './server/routes/playbackHealth';`, loader: 'ts', resolveDir: REPO },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
  });
  const filename = path.join(REPO, 'tests/virtual-playback-health-anidigital.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);

  const app = express();
  app.use(compiled.exports.router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const nativeFetch = global.fetch;
  const seenUrls = [];
  global.fetch = async (raw) => {
    const u = new URL(raw);
    seenUrls.push(u);
    if (u.pathname === '/api/anidigital-lookup') {
      return Response.json({ available: true, streamUrl: '/api/anidigital-stream?u=ok&sig=abc' });
    }
    return new Response('#EXTM3U\n' + '#EXTINF:6,\nseg.ts\n'.repeat(500) + '#EXT-X-ENDLIST', {
      status: 200,
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
  };
  try {
    const res = await nativeFetch(
      `${base}/api/playback-health?id=95479&type=tv&s=2&e=5&name=${encodeURIComponent('Jujutsu Kaisen - T2:E5')}&servers=srv_anidigital`
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.servers.srv_anidigital.state, 'available');
    const lookupUrl = seenUrls.find((u) => u.pathname === '/api/anidigital-lookup');
    assert.ok(lookupUrl, 'deve consultar /api/anidigital-lookup');
    assert.equal(lookupUrl.searchParams.get('tmdb_id'), '95479');
    assert.equal(lookupUrl.searchParams.get('name'), 'Jujutsu Kaisen');
    const iframeUrl = new URL(body.servers.srv_anidigital.iframeUrl, 'https://local');
    assert.equal(iframeUrl.searchParams.get('tmdb_id'), '95479');
    assert.equal(iframeUrl.searchParams.get('name'), 'Jujutsu Kaisen');
  } finally {
    global.fetch = nativeFetch;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug 4: NetflixPlayerSkin bloqueia iframe same-origin desmontado e reseta flags ao trocar servidor', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const trustStart = skin.indexOf('const isTrustedMessageOrigin = useCallback');
  const trustEnd = skin.indexOf('useEffect(() => {\r\n    setHasSkippedThisEpisode') !== -1
    ? skin.indexOf('useEffect(() => {\r\n    setHasSkippedThisEpisode')
    : skin.indexOf('useEffect(() => {\n    setHasSkippedThisEpisode');
  assert.ok(trustStart !== -1 && trustEnd > trustStart);
  const trustBlock = skin.slice(trustStart, trustEnd);

  assert.match(trustBlock, /if \(!currentFrameWindow && source === window && origin === window\.location\.origin\)/);
  assert.match(trustBlock, /if \(origin === window\.location\.origin\)\s*\{\s*return false;\s*\}/);
  // Reset ao trocar de servidor: as flags transitórias voltam ao estado
  // inicial dentro do efeito de activeServerKey (resets novos da retomada
  // após pausa longa podem ficar entre elas, mas nenhum pode sumir).
  const resetStart = skin.indexOf('// Ao alternar de servidor no mesmo conteúdo');
  // Deps podem incluir callbacks estáveis do seek otimista
  // (cancelOptimisticSeek); o gatilho continua sendo activeServerKey.
  const resetEnd = skin.indexOf('}, [activeServerKey', resetStart);
  assert.ok(resetStart !== -1 && resetEnd > resetStart);
  const resetBlock = skin.slice(resetStart, resetEnd);
  assert.match(resetBlock, /setAutoplayMutedBanner\(false\);/);
  assert.match(resetBlock, /setIsSyncStale\(false\);/);
  assert.match(resetBlock, /setIsSeekingTransition\(false\);/);
  assert.match(resetBlock, /resumeRef\.current = null;/);
  assert.match(resetBlock, /setResumeCover\(null\);/);
  assert.match(resetBlock, /pausedSinceRef\.current = 0;/);
  // Seek otimista pendente também é cancelado ao trocar de servidor.
  assert.match(resetBlock, /cancelOptimisticSeek\(\);/);
});

test('Bug 5: ponte local de vídeo offline passa source: window, aplica resume seek e trata autoplay bloqueado', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(
    modal,
    /window\.dispatchEvent\(new MessageEvent\("message",\s*\{\s*data,\s*origin:\s*window\.location\.origin,\s*source:\s*window\s*\}\)\)/
  );
  assert.match(
    modal,
    /if \(isOfflineMediaRef\.current\)\s*\{\s*window\.postMessage\(\{\s*type:\s*"SEEK_ABSOLUTE",\s*time:\s*target,\s*piInternalResume:\s*true\s*\},\s*"\*"\);/
  );
  const localVideoStart = modal.indexOf('ref={localVideoRef}');
  const localVideoEnd = modal.indexOf('<iframe', localVideoStart);
  assert.ok(localVideoStart !== -1 && localVideoEnd > localVideoStart);
  const localVideoBlock = modal.slice(localVideoStart, localVideoEnd);
  assert.match(localVideoBlock, /WATCHPLAY_AUTOPLAY_MUTED/);
  assert.match(localVideoBlock, /setIsLoading\(false\);\s*setIframeVisible\(true\);\s*playbackConfirmedRef\.current = true;/);
});
