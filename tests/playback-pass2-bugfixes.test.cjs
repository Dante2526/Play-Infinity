const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('Bug 1 (Pass 2): handleExtract aceita /api/anidigital-proxy-iframe e blockedServerKeys usa effectiveMovieId/resolvedId', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  // Fase 1 da refatoração: isBlockedByAdmin/chaves de servidor saíram do
  // modal para src/utils/playerServerKeys.ts.
  const serverKeys = read('src/utils/playerServerKeys.ts');
  assert.match(modal, /cleanUrl\.startsWith\("\/api\/anidigital-proxy-iframe"\)/);
  assert.match(modal, /cleanUrl\.startsWith\("\/api\/anidigital-stream"\)/);
  assert.doesNotMatch(serverKeys, /srv_vidsrc/); // Seriesflix blacklistado/removido
  assert.match(serverKeys, /export function isBlockedByAdmin/);
  assert.doesNotMatch(modal, /srv_vidsrc/);
  assert.match(modal, /effectiveMovieId \? Number\(effectiveMovieId\)/);
});

test('Bug 2 (Pass 2): Seriesflix/vidsrc removido (blacklist) — sem rotas nem entrada na lista', () => {
  assert.ok(!fs.existsSync(path.join(REPO, 'server/routes/vidsrcRoutes.ts')));
  assert.doesNotMatch(read('src/services/playerServers.ts'), /srv_vidsrc/);
  assert.doesNotMatch(read('server.ts'), /vidsrc/);
});

test('Bug 3 (Pass 2): MixDrop passa initialTime ao MSE e mseNative (MixDrop + StreamTape) seek uma vez, play re-tenta', () => {
  const mixdrop = read('server/routes/mixdrop.ts');
  assert.match(mixdrop, /var initialResumeAt = \$\{Math\.max\(0, Number\(req\.query\.t\) \|\| 0\)\};/);
  assert.match(mixdrop, /initialTime:\s*initialResumeAt > 2 \? initialResumeAt : 0/);
  assert.match(mixdrop, /var seekApplied = false;[\s\S]*?var startPlayback = function \(\) \{/);
  // Bateria Drive item 7b: pausa do usuário (userPauseIntent/wasPaused), não só startPaused inicial.
  assert.match(mixdrop, /var userPauseIntent = startPaused;/);
  assert.match(mixdrop, /if \(wasPaused \|\| userPauseIntent\)/);

  const streamtape = read('server/routes/streamtapeRoutes.ts');
  assert.match(streamtape, /var seekApplied = false;[\s\S]*?var startPlayback = function \(\) \{/);
});

test('Bug 4 (Pass 2): Saimo possui idle timeout por chunk e X-Accel-Buffering: no', () => {
  const saimo = read('server/routes/saimoRoutes.ts');
  const bufferingMatches = saimo.match(/X-Accel-Buffering",\s*"no"/g) || [];
  assert.ok(bufferingMatches.length >= 2, 'Saimo HLS segment e MP4 stream devem desativar proxy buffering no Nginx');
  // Idle só esperando byte do upstream (pipeUpstreamToResponse), nunca
  // arm-on-data: backpressure do cliente não derruba segmento saudável.
  assert.match(saimo, /pipeUpstreamToResponse\(nodeStream, res, \{\s*idleMs: 15000,/);
  assert.doesNotMatch(saimo, /nodeStream\.on\("data",\s*armIdle\)/);
  // Playlist lida com teto real (sem Content-Length o arrayBuffer cru
  // baixava sem limite): timer armado na leitura, limpo depois, e
  // excedeu vira 502 — nunca playlist truncada servida.
  assert.match(saimo, /armTimer\(12000\);[\s\S]{0,600}?await readBytesWithCap\(upstream, 4 \* 1024 \* 1024\);\s*clearTimeout\(timer\);/);
  assert.match(saimo, /if \(cappedExceeded\) \{\s*return res\.status\(502\)/);
  assert.doesNotMatch(saimo, /await upstream\.arrayBuffer\(\)/);

});

test('Bug 5 (Pass 2): NetflixPlayerSkin trata seek reverso via seekOriginTimeRef, desmuta em SET_VOLUME e auto-rola gaveta de episódios', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // seekOriginTimeRef é dono do scrubber (useProgressScrubber, Fase 2); a
  // skin consome o ref no handleMessage para o seek reverso.
  assert.match(read('src/hooks/useProgressScrubber.ts'), /const seekOriginTimeRef = useRef<number>\(0\);/);
  assert.match(skin, /seekOriginTimeRef/);
  assert.match(skin, /const seekForward = seekTarget >= seekOrigin;/);
  assert.match(skin, /!seekForward && incomingTime <= seekTarget \+ 1\.5 && incomingTime < seekOrigin - 0\.5/);
  assert.match(skin, /if \(prev\.muted && next > 0\) \{\s*sendCommand\(\{ type: "SET_MUTED", muted: false \}\);/);
  assert.match(read('src/components/player/EpisodeDrawer.tsx'), /scrollWithinContainer\(activeDrawerEpisodeRef\.current, \{ block: \"center\" \}\)/);

  // Novo modelo (auditoria 10): SET_VOLUME manual define
  // muted = (vol === 0) atrás de !preserveMuted — volume 0 muta,
  // >0 desmuta; restore automático não mexe no muted.
  const byse = read('server/services/byse/core.ts');
  assert.match(byse, /if \(d\.type === "SET_VOLUME"[\s\S]{0,200}if \(!d\.preserveMuted\) v\.muted = \(Math\.max\(0, Math\.min\(1, d\.volume\)\) === 0\)/);

  const mixdrop = read('server/routes/mixdrop.ts');
  assert.match(mixdrop, /case "SET_VOLUME":[\s\S]{0,600}if \(!e\.data\.preserveMuted\) \{ mseNativePrefsTouched\.muted = true; art\.muted = \(volVal === 0\); if \(!art\.muted\) \{ manualUnmutePending = (playInFlight|autoPlayInFlight); if \(pendingManualPlay && pendingManualPlay\.el && pendingManualPlay\.el\.isConnected === false\) pendingManualPlay = null; mutedFallbackEngaged = false; autoplayMutedWarningPosted = false; \} else \{ manualUnmutePending = false; mutedFallbackEngaged = false; \} \}/);

  const scrapers = read('server/routes/animeStreamRoutes.ts');
  assert.match(scrapers, /case "SET_VOLUME":[\s\S]{0,360}if \(!e\.data\.preserveMuted\) art\.muted = \(volNext === 0\)/);
});
