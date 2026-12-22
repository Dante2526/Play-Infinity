/**
 * Bateria externa v1.5.111 — item 2 [ALTO]: Cast perde posição +
 * sonda perigosa. Funções reais via _prod-extract; wiring por fonte
 * onde o comportamento depende de SDK/plugin (sem Cast real aqui).
 *
 * (a) bindWebCastMedia: else-if PLAYING impedia ler getEstimatedTime.
 * (b) bindNativeCastDisconnect: Number(null)/Number("") = 0 finito
 *     sobrescrevia a posição com 0 em MEDIA_UPDATE sem posição.
 * (c) probeCastContentType: await res.text() antes do slice baixava
 *     o stream inteiro; null cacheado sem TTL bloqueava a URL.
 * (d) classifyCastContentType: só lia ?url= e checava kind=segment
 *     (nunca emitido) em vez de is_segment=true/is_manifest=true
 *     com tok= opaco, que é como o servidor monta a URL.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const modal = read('src/components/CastModal.tsx');

const pure = loadProduction('src/services/webCastSdk.ts', [
  'classifyCastContentType',
  'parseCastReceiverTimeSec',
  'readCastProbeBodyStart',
]);

const bindWeb = modal.slice(
  modal.indexOf('function bindWebCastMedia'),
  modal.indexOf('let nativeCastDisconnectBound'),
);
const bindNative = modal.slice(
  modal.indexOf('function bindNativeCastDisconnect'),
  modal.indexOf('function markCastStarted'),
);
const probe = modal.slice(
  modal.indexOf('async function probeCastContentType'),
  modal.indexOf('/** Valida (e sonda se preciso)'),
);

// (a) posição web lida também (e principalmente) durante o PLAYING
test('(a) PLAYING não bloqueia a leitura de getEstimatedTime', () => {
  assert.doesNotMatch(bindWeb, /else if \(\/\^PLAYING/,
    'else-if PLAYING fazia a posição ficar null tocando de verdade');
  assert.match(bindWeb, /if \(\/\^PLAYING\$\/i\.test\(playerState \|\| ''\)\) recoveryState = null;/);
  assert.match(bindWeb, /media\.getEstimatedTime\(\)/);
  assert.match(bindWeb, /parseCastReceiverTimeSec\(rawTime\) \?\? castSessionState\.currentTimeSec/,
    'update sem posição provada mantém a anterior');
  // Erro/fim seguem tendo prioridade e encerram o update.
  assert.match(bindWeb, /handleCastMediaError\(\); return;/);
  assert.match(bindWeb, /publishCastEnded\(\); return;/);
});

// (b) posição do receiver validada antes de converter
test('(b) parseCastReceiverTimeSec: ausência não vira 0, 0 real continua 0', () => {
  for (const raw of [null, undefined, '', '   ', NaN, Infinity, -1, true, false, {}, [], 'abc']) {
    assert.equal(pure.parseCastReceiverTimeSec(raw), null, `raw=${String(raw)}`);
  }
  assert.equal(pure.parseCastReceiverTimeSec(0), 0);
  assert.equal(pure.parseCastReceiverTimeSec('0'), 0);
  assert.equal(pure.parseCastReceiverTimeSec(754.5), 754.5);
  assert.equal(pure.parseCastReceiverTimeSec('754.5'), 754.5);
});

test('(b) MEDIA_UPDATE nativo sem posição mantém a posição conhecida', () => {
  assert.match(bindNative,
    /parseCastReceiverTimeSec\(payload\?\.currentTime\)\s*\n?\s*\?\? castSessionState\.currentTimeSec/);
  assert.doesNotMatch(bindNative, /Number\(payload\?\.currentTime\)/,
    'Number(null)/Number("") = 0 apagava a posição');
});

// Irmão de (a)/(b): posição de partida conhecida não é zerada ao marcar
test('irmão posição: markCastStarted preserva startAt do load aceito', () => {
  assert.match(modal, /currentTimeSec: input\.isLive \? null : parseCastReceiverTimeSec\(input\.currentTimeSec\)/);
  assert.match(modal, /confirmCastStarted\(absoluteUrl, 'chromecast', startAt\)/);
  assert.match(modal, /currentTimeSec: parseCastReceiverTimeSec\(input\.startTimeSec\)/,
    'reload (recuperação/controle) não reseta a posição p/ null');
});

// (c) sonda lê só os primeiros bytes e cancela o resto
function fakeRes(reader) {
  return { body: reader ? { getReader: () => reader } : null };
}

test('(c) readCastProbeBodyStart para no teto e cancela stream infinito', async () => {
  let reads = 0;
  let cancelled = false;
  const reader = {
    read: async () => {
      reads += 1;
      return { done: false, value: new TextEncoder().encode('x'.repeat(600)) };
    },
    cancel: async () => { cancelled = true; },
    releaseLock: () => {},
  };
  const body = await pure.readCastProbeBodyStart(fakeRes(reader), 1024);
  assert.equal(body.length, 1024, 'acumulação limitada ao teto');
  assert.equal(reads, 2, 'não segue lendo o stream');
  assert.equal(cancelled, true, 'cancela o download restante');
});

test('(c) chunk único gigante é fatiado; manifesto curto passa inteiro', async () => {
  const huge = {
    read: async () => ({ done: false, value: new Uint8Array(1024 * 1024).fill(120) }),
    cancel: async () => {},
    releaseLock: () => {},
  };
  assert.equal((await pure.readCastProbeBodyStart(fakeRes(huge), 1024)).length, 1024);

  let sent = false;
  const manifest = {
    read: async () => {
      if (sent) return { done: true, value: undefined };
      sent = true;
      return { done: false, value: new TextEncoder().encode('#EXTM3U\n#EXT-X-VERSION:3\n') };
    },
    cancel: async () => {},
    releaseLock: () => {},
  };
  assert.match(await pure.readCastProbeBodyStart(fakeRes(manifest), 1024), /^#EXTM3U/);
});

test('(c) sem reader não lê corpo sem teto; erro/abort propaga e cancela', async () => {
  assert.equal(await pure.readCastProbeBodyStart(fakeRes(null), 1024), '');
  assert.equal(await pure.readCastProbeBodyStart({}, 1024), '');

  let cancelled = false;
  const failing = {
    read: async () => { throw new Error('aborted'); },
    cancel: async () => { cancelled = true; },
    releaseLock: () => {},
  };
  await assert.rejects(pure.readCastProbeBodyStart(fakeRes(failing), 1024), /aborted/);
  assert.equal(cancelled, true);
});

test('(c) probeCastContentType sem res.text() e sem cache negativo', () => {
  assert.doesNotMatch(probe, /\.text\(\)/, 'res.text() baixava o stream inteiro');
  assert.match(probe, /readCastProbeBodyStart\(res, 1024\)/);
  assert.match(probe, /headers: \{ Range: 'bytes=0-1023' \}/);
  assert.match(modal, /const probeCache = new Map<string, string>\(\);/);
  assert.match(probe, /if \(result\) \{\s*\n\s*if \(probeCache\.size > 64\) probeCache\.clear\(\);\s*\n\s*probeCache\.set\(url, result\);/,
    'só positivo cacheia: null transitório não bloqueia a URL até reload');
  assert.match(probe, /if \(!res\.ok\) \{/, 'erro HTTP não prova tipo');
});

// (d) classificação pelos parâmetros reais do servidor
test('(d) live-stream-proxy: is_segment/is_manifest com tok= opaco', () => {
  const c = pure.classifyCastContentType;
  assert.equal(c('/api/live-stream-proxy?tok=opaco&is_segment=true'), 'video/mp2t');
  assert.equal(c('/api/live-stream-proxy?tok=opaco&referer=x&is_segment=true&continuous_ts=1&_ts=9'),
    'video/mp2t');
  assert.equal(c('/api/live-stream-proxy?tok=opaco&is_manifest=true&vidx=0'),
    'application/x-mpegURL');
  // tok= de topo sem marca: interna desconhecida, não inventa (sonda decide).
  assert.equal(c('/api/live-stream-proxy?tok=opaco'), null);
  assert.equal(c('/api/live-stream-proxy?tok=opaco&is_segment=false'), null);
  // Interna visível com tipo provado vence o rótulo genérico de segmento
  // (init fMP4 aninhado não é MP2T).
  assert.equal(
    c('/api/live-stream-proxy?is_segment=true&url=' + encodeURIComponent('https://cdn.example/init.mp4')),
    'video/mp4',
  );
  assert.equal(
    c('/api/live-stream-proxy?url=' + encodeURIComponent('https://cdn.example/canal.mp4')),
    'video/mp4',
  );
});

test('(d) kind=segment (nunca emitido pelo servidor) não rotula mais', () => {
  const c = pure.classifyCastContentType;
  assert.equal(c('/api/live-stream-proxy?kind=segment&url=x'), null);
  assert.equal(
    c('/api/live-stream-proxy?kind=segment&url=' + encodeURIComponent('https://cdn.example/canal.mp4')),
    'video/mp4',
    'parâmetro ignorado pelo servidor não transforma MP4 em MP2T',
  );
});

// Irmãos de (d): mesma marca na outra rota que reescreve playlist,
// e parâmetro exato no saimo-stream
test('irmão (d): anime/hls-proxy is_segment e saimo prefer exato', () => {
  const c = pure.classifyCastContentType;
  assert.equal(
    c('/api/anime/hls-proxy?is_segment=true&url=' + encodeURIComponent('https://cdn.example/seg1.ts')),
    'video/mp2t',
  );
  assert.equal(c('/api/anime/hls-proxy?url=' + encodeURIComponent('https://cdn.example/master.m3u8')),
    'application/x-mpegURL');
  assert.equal(c('/api/saimo-stream?id=1&prefer=mp4'), 'video/mp4');
  assert.equal(c('/api/saimo-stream?id=1&prefer=MP4'), 'video/mp4');
  assert.equal(c('/api/saimo-stream?id=1&prefer=mp4x'), 'application/x-mpegURL',
    'substring prefer=mp4 dentro de outro valor não decide');
});
