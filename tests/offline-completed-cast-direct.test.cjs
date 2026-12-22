/**
 * Bugs #1/#2 (validação de achados de outro agente):
 *  #1 Offline travado ao reabrir download >=95%: pending de seek de
 *     retomada sobrevivia ao alvo 0 de resolveResumeTarget e bloqueava
 *     PLAY/TOGGLE_PLAY; onLoadedMetadata seekava p/ a posição crua
 *     (créditos) e a corrida dos dois loadedmetadata podia tocar do 0.
 *  #2 Cast: /api/streamberry-hls (playlist #EXTM3U) rotulado video/mp4;
 *     isDirectCastUrl aceitava wrapper HTML *-stream como mídia direta.
 * Determinístico, sem bun: funções reais via _prod-extract + import .ts.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

let guards;
before(async () => {
  guards = await import(pathToFileURL(path.join(REPO, 'src/hooks/playerProgressGuards.ts')).href);
});

// --- #1: alvo de retomada ---------------------------------------------------

test('offline >=95% frio: alvo é 0 (reassistir), não os créditos', () => {
  assert.deepEqual(
    guards.resolveResumeTarget({ savedTimeSec: 1900, savedDurationSec: 2000, actualDurationSec: 2000, cold: true }),
    { targetSec: 0, proportional: false, completed: true },
  );
  // Restam <60s com >=50% também conclui.
  assert.equal(
    guards.resolveResumeTarget({ savedTimeSec: 1950, savedDurationSec: 2000, actualDurationSec: 2000, cold: true }).targetSec,
    0,
  );
  // Quente (troca de servidor na mesma sessão) NÃO zera: clamp perto do fim.
  assert.ok(
    guards.resolveResumeTarget({ savedTimeSec: 1900, savedDurationSec: 2000, actualDurationSec: 2000, cold: false }).targetSec > 2,
  );
});

test('modal: alvo <=2 limpa o pending offline e seeka p/ o alvo antes do PLAY', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const branch = modal.slice(
    modal.indexOf('} else if (target <= 2 && (resumeTargetBeforeUpdate > 2'),
    modal.indexOf('if (isOfflineMediaRef.current) {\n            window.postMessage({ type: "PLAY" }'),
  );
  assert.ok(branch.length > 0, 'ramo alvo<=2 do metadata existe');
  assert.match(branch, /offlineResumeSeekPendingRef\.current = false;/);
  assert.match(branch, /offlinePlayAfterSeekRef\.current = false;/);
  assert.match(branch, /window\.postMessage\(\{ type: "SEEK_ABSOLUTE", time: target, piInternalResume: true \}, "\*"\);/);
  // O PLAY do metadata vem DEPOIS do ramo que limpa o pending.
  assert.ok(modal.indexOf('} else if (target <= 2') <
    modal.indexOf('window.postMessage({ type: "PLAY" }, "*");\n          } else if (isPaused !== false)'));
});

test('modal: onLoadedMetadata usa resolveResumeTarget e não toca por cima de pending', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const start = modal.indexOf('onLoadedMetadata={(e) => {');
  const handler = modal.slice(start, modal.indexOf('/>', start) > 0 ? modal.indexOf('/>', start) : start + 8000); // handler cresceu (item11)
  assert.match(handler, /resolveResumeTarget\(\{/);
  assert.match(handler, /savedTimeSec: resumePlan \? resumePlan\.savedTimeSec : lastKnownTimeRef\.current/);
  assert.match(handler, /cold: resumePlan\?\.cold \?\? false/);
  // Concluído: limpa pending sem seek de retomada.
  assert.match(handler, /resumeTarget <= 2 && lastKnownTimeRef\.current > 2/);
  // Corrida duplo loadedmetadata: pending alheio segura o play do 0:00;
  // após o seek só toca se não houver pausa intencional vigente
  // (pausado-pronto libera a capa sem autoplay por cima da pausa).
  assert.match(handler, /if \(offlineResumeSeekPendingRef\.current\) \{\s*\n\s*offlinePlayAfterSeekRef\.current = !hasIntentionalPause\(\);\s*\n\s*return;\s*\n\s*\}/);
  // Idem ao armar o pending neste handler: play pós-seek condicionado.
  assert.match(handler, /offlineResumeSeekPendingRef\.current = true;\s*\n\s*offlinePlayAfterSeekRef\.current = !hasIntentionalPause\(\);/);
  // E o play direto (sem pending) também respeita a pausa intencional.
  assert.match(handler, /if \(vid && vid\.paused && !hasIntentionalPause\(\)\)/);
  // Não seeka mais p/ a posição crua salva.
  assert.doesNotMatch(handler, /const resumeTarget = lastKnownTimeRef\.current;/);
});

test('modal: teto de 3s nos dois caminhos de seek e PAUSE cancela play agendado', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  // Status (SEEK_ABSOLUTE postado) + onLoadedMetadata (currentTime direto).
  assert.equal((modal.match(/offlineResumeSeekPendingRef\.current = false;/g) || []).length >= 4, true);
  assert.match(modal, /case "PAUSE":[\s\S]{0,200}offlinePlayAfterSeekRef\.current = false;/);
  // PLAY/TOGGLE_PLAY continuam respeitando o pending (capa sem flash do 0).
  assert.match(modal, /case "PLAY":\s*\n\s*if \(offlineResumeSeekPendingRef\.current \|\| offlinePendingSeekRef\.current\)/);
  assert.match(modal, /case "TOGGLE_PLAY":\s*\n\s*if \(offlineResumeSeekPendingRef\.current \|\| offlinePendingSeekRef\.current\)/);
});

// --- #2: cast ----------------------------------------------------------------

test('cast: wrapper HTML *-stream nunca é mídia direta (nem com .mp4/.m3u8 na query)', () => {
  const { isDirectCastUrl } = loadProduction('src/services/webCastSdk.ts', ['isDirectCastUrl']);
  for (const url of [
    '/api/watchplayer-stream?url=https%3A%2F%2Fv2.watchplay.shop%2Fmovie%2F1',
    '/api/myembed-stream?id=1&type=movie',
    '/api/md-stream?url=https%3A%2F%2Fmxdrop.top%2Fe%2Fx',
    '/api/md-stream?format=json&url=https%3A%2F%2Fcdn.example%2Fv.mp4',
    '/api/vixsrc-stream?id=1&type=movie',
    '/api/anime-stream?provider=native&id=1',
    '/api/embed-player?url=https%3A%2F%2Fcdn.example%2Fv.m3u8',
    '/api/native-player?url=https%3A%2F%2Fcdn.example%2Fv.mp4',
    '/api/streamberry-proxy-iframe?provider=lulu&id=1',
    '/api/byse-proxy-iframe?id=1',
    '/api/saimo-proxy-iframe?id=1',
    '/api/streamtape-proxy-iframe?fileId=x',
    '/api/anidigital-proxy-iframe?id=1',
    '/api/vip-proxy-iframe?id=1',
    '/api/watchplay-proxy-iframe?id=1',
    '/api/streamberry-lookup?provider=lulu&id=1',
    '/api/byse-resolve?id=1',
    'https://v1.watchplay.shop/movie/tt123',
    '',
  ]) {
    assert.equal(isDirectCastUrl(url), false, url);
  }
});

test('cast: proxies de mídia reais continuam diretos', () => {
  const { isDirectCastUrl } = loadProduction('src/services/webCastSdk.ts', ['isDirectCastUrl']);
  for (const url of [
    '/api/streamberry-hls?u=https%3A%2F%2Fcdn.example%2Fmaster.m3u8&sig=x',
    '/api/anidigital-stream?u=https%3A%2F%2Fcdn.example%2Fmaster.m3u8&sig=x',
    '/api/byse-stream?ticket=x',
    '/api/saimo-stream?id=1&type=movie',
    '/api/streamtape-stream?url=https%3A%2F%2Fcdn.example%2Fv&fileId=x',
    '/api/md-proxy?url=https%3A%2F%2Fcdn.example%2Fabc123&fileId=x',
    '/api/live-stream-proxy?url=https%3A%2F%2Fcdn.example%2Fcanal',
    '/api/external-channel?name=Discovery%20Kids',
    '/api/anime/hls-proxy?url=https%3A%2F%2Fcdn.example%2Fmaster.m3u8',
    'https://cdn.example.com/v/filme.mp4?token=abc',
    'https://cdn.example.com/live/canal.m3u8',
  ]) {
    assert.equal(isDirectCastUrl(url), true, url);
  }
});

test('cast: contentType HLS nas rotas-manifesto e no m3u8 codificado na query', () => {
  const { castContentType } = loadProduction('src/services/webCastSdk.ts', ['classifyCastContentType', 'castContentType']);
  const hls = 'application/x-mpegURL';
  // URL exata que /api/find-cast-source devolve (u=...m3u8&sig=).
  assert.equal(castContentType(
    'https://play-infinity.stream/api/streamberry-hls?u=https%3A%2F%2Fcdn.example%2Fmaster.m3u8&sig=abc', false), hls);
  assert.equal(castContentType('/api/streamberry-hls?u=https%3A%2F%2Fcdn.example%2Fmaster.m3u8%3Ftoken%3D1&sig=abc', false), hls);
  assert.equal(castContentType('/api/anidigital-stream?u=x&sig=y', false), hls);
  assert.equal(castContentType('/api/byse-stream?ticket=x', false), hls);
  assert.equal(castContentType('/api/anime/hls-proxy?url=https%3A%2F%2Fcdn.example%2Fmaster.m3u8', false), hls);
  assert.equal(castContentType('/api/saimo-stream?id=1&type=movie', false), hls);
  assert.equal(castContentType('/api/saimo-stream?id=1&type=movie&prefer=mp4', false), 'video/mp4');
  assert.equal(castContentType('https://cdn.example.com/c.m3u8?t=1', false), hls);
  assert.equal(castContentType('https://cdn.example.com/proxy?u=https%3A%2F%2Fcdn.example%2Fmaster.m3u8%3Ftoken%3D1', false), hls);
  assert.equal(castContentType('https://x/live', true), hls);
  // MP4/webm/ts de verdade não viram HLS.
  assert.equal(castContentType('/api/md-proxy?url=https%3A%2F%2Fcdn.example%2Fv.mp4&fileId=x', false), 'video/mp4');
  assert.equal(castContentType('/api/streamtape-stream?url=x&fileId=y', false), 'video/mp4');
  assert.equal(castContentType('https://x/v.mp4', false), 'video/mp4');
  assert.equal(castContentType('https://x/v.webm', false), 'video/webm');
  assert.equal(castContentType('https://x/v.ts', false), 'video/mp2t');
});
