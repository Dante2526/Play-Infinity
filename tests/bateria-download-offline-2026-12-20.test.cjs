// Bateria download+offline 2026-12-20 — itens 4 e 8.
// 4: download paralelo descartava o PartialDownloadCache no retry
//    porque a chave era a URL resolvida com ticket efêmero (ticket
//    novo a cada tentativa). Chave agora é fonte canônica+áudio,
//    com tamanho total/segmento validados — cópia errada não reusa.
// 8: ponte offline (handleLocalCommand): SEEK_RELATIVE negativo era
//    descartado em vez de clampar p/ 0, SET_VOLUME 0 não mutava nem
//    reportava status, TOGGLE_PLAY durante a retomada forçava play
//    em vez de alternar a intenção agendada. Irmãos incluídos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const MiB = 1024 * 1024;

// ── Item 4: parcial sobrevive ao ticket novo, não vaza p/ outra cópia ──

const dl = loadProduction(
  'src/services/downloadService.ts',
  [
    'MAX_CONCURRENT_DOWNLOADS', 'DOWNLOAD_PARALLEL_CONNECTIONS',
    'DOWNLOAD_GLOBAL_CONNECTIONS', 'DOWNLOAD_SEGMENT_BYTES',
    'DOWNLOAD_PARALLEL_MIN_BYTES', 'DOWNLOAD_STALL_TIMEOUT_MS', 'DOWNLOAD_HEADERS_TIMEOUT_MS',
    'DOWNLOAD_SEGMENT_MAX_STALLED_ATTEMPTS', 'DOWNLOAD_SEGMENT_MAX_ATTEMPTS',
    'isRetryableDownloadError', 'createDownloadLimiter',
    'readChunkWithStallTimeout', 'planDownloadSegments',
    'decideDownloadConnections', 'parseDownloadContentRange',
    'downloadPartialCacheKey', 'downloadPartialCacheKeysMatch',
    'partialDownloadCaches', 'PARTIAL_DOWNLOAD_TTL_MS',
    'getPartialDownloadCache', 'clearPartialDownloadCache',
    'rememberPartialDownloadCache', 'downloadConnectionLimiter',
    'headFromChunks', 'downloadHttpError', 'linkedAbortController', 'fetchDownloadRangeViaXhr', 'fetchDownloadRange',
    'readDownloadBody', 'prepareDownloadCopy', 'fetchDownloadBody',
  ],
  { safeLocalStorage: { getItem: () => null, setItem: () => {} } },
);

function makeFile(total, offset = 0) {
  const data = new Uint8Array(total);
  for (let i = 0; i < total; i++) data[i] = (i + offset) % 251;
  return data;
}

function streamOf(bytes, delayMs = 1) {
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const end = Math.min(bytes.length, offset + MiB);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

function rangeServer(data, tracker, hooks = {}) {
  return async (url, init = {}) => {
    const range = init.headers?.Range || '';
    tracker.requests.push({ url, range });
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, `range esperado, veio "${range}"`);
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), data.length - 1);
    const verdict = hooks.onRange?.(start, end);
    if (verdict?.status) return new Response('erro', { status: verdict.status });
    return new Response(streamOf(data.subarray(start, end + 1)), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(end - start + 1),
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
      },
    });
  };
}

function assertExact(chunks, data) {
  let offset = 0;
  for (const chunk of chunks) {
    assert.deepEqual(chunk, data.subarray(offset, offset + chunk.length));
    offset += chunk.length;
  }
  assert.equal(offset, data.length);
}

const canonical = (source) =>
  `https://play-infinity.stream/api/download?url=${encodeURIComponent(source)}&filename=Filme.mp4`;
const ticketed = (source, ticket) => `${canonical(source)}&ticket=${ticket}`;

test('item 4 chave: ticket/filename/origem fora, fonte+áudio dentro', () => {
  const key = dl.downloadPartialCacheKey;
  assert.equal(
    key(ticketed('aaa111', 'ticket-1'), 'dub'),
    key('https://outra-origem/api/download?url=aaa111&filename=Outro.mp4&ticket=ticket-2', 'dub'),
    'ticket novo (retry) e filename/origem não mudam a identidade da cópia',
  );
  assert.notEqual(key(canonical('aaa111'), 'dub'), key(canonical('bbb222'), 'dub'),
    'outra fonte = outra chave');
  assert.notEqual(key(canonical('streamtape:aaa111'), 'dub'), key(canonical('aaa111'), 'dub'),
    'mesmo id em provedor diferente = outra cópia');
  assert.notEqual(key(canonical('aaa111'), 'dub'), key(canonical('aaa111'), 'leg'),
    'áudio conhecido divergente = outra chave');

  const match = dl.downloadPartialCacheKeysMatch;
  assert.equal(match(key(canonical('aaa111'), 'dub'), key(canonical('aaa111'), 'unknown')), true,
    'unknown é curinga (Detalhes sem áudio retoma parcial do Downloads)');
  assert.equal(match(key(canonical('aaa111')), key(canonical('aaa111'), 'leg')), true);
  assert.equal(match(key(canonical('aaa111'), 'dub'), key(canonical('aaa111'), 'leg')), false,
    'dub nunca casa com leg');
  assert.equal(match(key(canonical('aaa111'), 'dub'), key(canonical('bbb222'), 'dub')), false);
});

test('item 4 sequência: retry com ticket novo reusa segmentos; fonte/áudio/tamanho errados não reusam', async () => {
  const id = 'movie:bateria-4';
  const dataA = makeFile(40 * MiB, 0);

  // Tentativa 1: segmento de 24MiB responde 502 sempre; os demais pousam.
  const first = { requests: [] };
  await assert.rejects(
    dl.fetchDownloadBody({
      id,
      url: ticketed('aaa111', 'ticket-1'),
      cacheKeyUrl: canonical('aaa111'),
      audio: 'dub',
      signal: new AbortController().signal,
      fetchFn: rangeServer(dataA, first, {
        onRange: (start) => (start === 24 * MiB ? { status: 502 } : null),
      }),
    }),
    (err) => err.name === 'DownloadHttpError' && err.status === 502,
  );
  const partial = dl.getPartialDownloadCache(id);
  assert.ok(partial, 'parcial preservado p/ retomada');
  const readyBytes = [...partial.segments.values()].reduce((sum, s) => sum + s.bytes, 0);
  assert.ok(readyBytes >= 24 * MiB, `segmentos prontos preservados: ${readyBytes}`);

  // Tentativa 2 (retry real): authorizeDownloadUrl pede ticket NOVO,
  // a URL de fetch muda — o parcial tem que sobreviver mesmo assim.
  const second = { requests: [] };
  const retried = await dl.fetchDownloadBody({
    id,
    url: ticketed('aaa111', 'ticket-2-completamente-novo'),
    cacheKeyUrl: canonical('aaa111'),
    audio: 'dub',
    signal: new AbortController().signal,
    fetchFn: rangeServer(dataA, second),
  });
  assert.ok(retried.reusedBytes >= 24 * MiB, `reusou o parcial: ${retried.reusedBytes}`);
  assert.deepEqual(
    second.requests.map((r) => r.range),
    ['bytes=0-0', `bytes=${24 * MiB}-${32 * MiB - 1}`],
    'retry só sonda e busca o segmento que faltava, com o ticket novo',
  );
  assert.ok(second.requests.every((r) => r.url.includes('ticket-2')));
  assertExact(retried.chunks, dataA);

  // Rotação p/ outra fonte, MESMO id e MESMO tamanho, bytes diferentes:
  // parcial da cópia anterior não pode ser misturado.
  const dataB = makeFile(40 * MiB, 100);
  const rotated = await dl.fetchDownloadBody({
    id,
    url: ticketed('bbb222', 'ticket-3'),
    cacheKeyUrl: canonical('bbb222'),
    audio: 'dub',
    signal: new AbortController().signal,
    fetchFn: rangeServer(dataB, { requests: [] }),
  });
  assert.equal(rotated.reusedBytes, 0, 'outra fonte não reusa parcial');
  assertExact(rotated.chunks, dataB);

  // Mesma fonte, áudio conhecido divergente (dub→leg), mesmo tamanho:
  // também é outra cópia p/ o parcial.
  const dataC = makeFile(40 * MiB, 200);
  const otherAudio = await dl.fetchDownloadBody({
    id,
    url: ticketed('bbb222', 'ticket-4'),
    cacheKeyUrl: canonical('bbb222'),
    audio: 'leg',
    signal: new AbortController().signal,
    fetchFn: rangeServer(dataC, { requests: [] }),
  });
  assert.equal(otherAudio.reusedBytes, 0, 'áudio divergente não reusa parcial');
  assertExact(otherAudio.chunks, dataC);

  // Mesma fonte+áudio, tamanho total diferente (cópia trocada no
  // upstream): segmentos antigos descartados.
  const dataD = makeFile(24 * MiB, 50);
  const otherSize = await dl.fetchDownloadBody({
    id,
    url: ticketed('bbb222', 'ticket-5'),
    cacheKeyUrl: canonical('bbb222'),
    audio: 'leg',
    signal: new AbortController().signal,
    fetchFn: rangeServer(dataD, { requests: [] }),
  });
  assert.equal(otherSize.reusedBytes, 0, 'tamanho divergente não reusa parcial');
  assertExact(otherSize.chunks, dataD);

  // Caller sem áudio (Detalhes) retoma o parcial identificado (leg):
  // só a sonda, nenhum byte novo.
  const unknownTracker = { requests: [] };
  const unknown = await dl.fetchDownloadBody({
    id,
    url: ticketed('bbb222', 'ticket-6'),
    cacheKeyUrl: canonical('bbb222'),
    audio: 'unknown',
    signal: new AbortController().signal,
    fetchFn: rangeServer(dataD, unknownTracker),
  });
  assert.equal(unknown.reusedBytes, dataD.length, 'unknown reusa o parcial da mesma fonte');
  assert.deepEqual(unknownTracker.requests.map((r) => r.range), ['bytes=0-0']);

  // Sem lavagem: depois do unknown, dub continua NÃO reusando o
  // parcial legendado (a chave conhecida foi preservada).
  const dataE = makeFile(24 * MiB, 150);
  const dubAfterUnknown = await dl.fetchDownloadBody({
    id,
    url: ticketed('bbb222', 'ticket-7'),
    cacheKeyUrl: canonical('bbb222'),
    audio: 'dub',
    signal: new AbortController().signal,
    fetchFn: rangeServer(dataE, { requests: [] }),
  });
  assert.equal(dubAfterUnknown.reusedBytes, 0, 'dub→unknown→leg não lava o parcial');
  assertExact(dubAfterUnknown.chunks, dataE);

  dl.clearPartialDownloadCache(id);
});

test('item 4 fiação: trigger passa fonte canônica+áudio, fetch segue com ticket', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /url: resolvedUrl,\s*\n\s*signal: abortController\.signal,[\s\S]{0,400}cacheKeyUrl: url,\s*\n\s*audio: meta\.audio,/,
    'cacheKeyUrl é a url canônica sem ticket; url de fetch é a resolvida');
  assert.doesNotMatch(svc, /cache\.url !== input\.url/,
    'chave do parcial nunca mais é a URL com ticket');
});

// ── Item 8: ponte offline — comandos locais em sequência ──

// O .tsx não passa no stripTypeScriptTypes do _prod-extract (JSX),
// então extrai a declaração real do handleLocalCommand por
// brace-matching e executa — se a produção mudar, o teste quebra.
function extractHandleLocalCommand(globals) {
  const src = read('src/components/VideoPlayerModal.tsx');
  const start = src.indexOf('const handleLocalCommand');
  assert.ok(start > 0, 'handleLocalCommand não encontrado (produção mudou?)');
  const bodyStart = src.indexOf('=> {', start) + 3;
  let depth = 0;
  let end = -1;
  for (let i = bodyStart; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1] || '';
    if (c === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && next === '*') { i = src.indexOf('*/', i) + 1; continue; }
    if (c === '"' || c === "'" || c === '`') {
      i++;
      while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; i++; }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > bodyStart, 'corpo do handleLocalCommand não fechou');
  const chunk = src.slice(start, end).replace('(e: MessageEvent)', '(e)');
  const names = Object.keys(globals);
  const factory = new Function(...names, `${chunk}\nreturn handleLocalCommand;`);
  return factory(...names.map((n) => globals[n]));
}

function makeBridge() {
  const fakeWindow = {};
  const video = {
    currentTime: 0,
    duration: 600,
    readyState: 4,
    paused: true,
    muted: false,
    volume: 1,
    playbackRate: 1,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  const pendingRef = { current: false };
  const playAfterRef = { current: false };
  const statuses = [];
  const handleLocalCommand = extractHandleLocalCommand({
    window: fakeWindow,
    video,
    offlineResumeSeekPendingRef: pendingRef,
    offlinePlayAfterSeekRef: playAfterRef,
    offlinePendingSeekRef: { current: null },
    pendingSeekRef: { current: null },
    sendLocalStatus: () => statuses.push({
      currentTime: video.currentTime,
      paused: video.paused,
      muted: video.muted,
      volume: video.volume,
      playbackRate: video.playbackRate,
    }),
    normalizePlaybackRate: (rate) => Math.min(2, Math.max(0.25, rate)),
  });
  const cmd = (data) => handleLocalCommand({ data, source: fakeWindow });
  return { video, pendingRef, playAfterRef, statuses, cmd, fakeWindow, handleLocalCommand };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('item 8 seek: voltar além do início clampa p/ 0, não descarta', () => {
  const { video, cmd, statuses } = makeBridge();

  video.currentTime = 5;
  cmd({ type: 'SEEK_RELATIVE', seconds: -10 });
  assert.equal(video.currentTime, 0, '-10s com 5s tocados vai p/ 0');

  video.currentTime = 50;
  cmd({ type: 'SEEK_RELATIVE', seconds: -10, time: -3 });
  assert.equal(video.currentTime, 0, 'time absoluto negativo clampa p/ 0');

  video.currentTime = 100;
  cmd({ type: 'SEEK_ABSOLUTE', time: 9999 });
  assert.equal(video.currentTime, 600, 'teto é a duração real');

  video.currentTime = 100;
  cmd({ type: 'SEEK_RELATIVE', time: NaN, seconds: -10 });
  assert.equal(video.currentTime, 90, 'time NaN cai p/ seconds relativo');

  cmd({ type: 'SEEK_ABSOLUTE', time: Infinity });
  assert.equal(video.currentTime, 90, 'Infinity é ignorado, não seeka');
  cmd({ type: 'SEEK_RELATIVE', seconds: NaN });
  assert.equal(video.currentTime, 90, 'seconds NaN é ignorado');
  assert.ok(statuses.length >= 4, 'seek aplicado reporta status');

  // Irmão SKIP_INTRO: desfazer (-75s) perto do início e teto dur-5.
  video.currentTime = 30;
  cmd({ type: 'SKIP_INTRO', seconds: -75 });
  assert.equal(video.currentTime, 0, 'undo do skip clampa p/ 0');
  video.currentTime = 590;
  cmd({ type: 'SKIP_INTRO', seconds: 85 });
  assert.equal(video.currentTime, 595, 'skip não passa de duração-5');
  video.currentTime = 100;
  cmd({ type: 'SKIP_INTRO', seconds: NaN });
  assert.equal(video.currentTime, 140, 'seconds inválido usa o padrão, não NaN');
});

test('item 8 volume/mudo: volume 0 muta e reporta, preserveMuted respeitado', () => {
  const { video, cmd, statuses } = makeBridge();

  video.muted = true;
  cmd({ type: 'SET_VOLUME', volume: 0.5 });
  assert.equal(video.volume, 0.5);
  assert.equal(video.muted, false, 'volume >0 desmuta');
  assert.equal(statuses.at(-1).muted, false, 'status reporta o desmute');

  cmd({ type: 'SET_VOLUME', volume: 0 });
  assert.equal(video.volume, 0);
  assert.equal(video.muted, true, 'volume 0 é mudo de verdade');
  assert.equal(statuses.at(-1).muted, true, 'status não desmarca o mudo da skin');
  assert.equal(statuses.at(-1).volume, 0);

  cmd({ type: 'SET_MUTED', muted: false });
  assert.equal(video.muted, false);
  assert.equal(statuses.at(-1).muted, false, 'SET_MUTED reporta status');

  // Restaurar prefs: preserveMuted não mexe no mudo em nenhum sentido.
  cmd({ type: 'SET_VOLUME', volume: 0, preserveMuted: true });
  assert.equal(video.muted, false, 'preserveMuted + volume 0 não força mudo');
  video.muted = true;
  cmd({ type: 'SET_VOLUME', volume: 0.8, preserveMuted: true });
  assert.equal(video.volume, 0.8);
  assert.equal(video.muted, true, 'preserveMuted + volume >0 não desmuta');

  cmd({ type: 'SET_VOLUME', volume: NaN });
  assert.equal(video.volume, 0.8, 'volume NaN ignorado');
  cmd({ type: 'SET_VOLUME', volume: 2 });
  assert.equal(video.volume, 1, 'volume clampa em 1');
  assert.equal(video.muted, false);
});

test('item 8 toggle na retomada: alterna a intenção agendada em sequência', async () => {
  const { video, pendingRef, playAfterRef, cmd, statuses } = makeBridge();

  // Retomada armada: seek pendente, play agendado, vídeo ainda tocando do 0.
  pendingRef.current = true;
  playAfterRef.current = true;
  video.paused = false;

  cmd({ type: 'TOGGLE_PLAY' }); // usuário toca p/ pausar durante a retomada
  assert.equal(playAfterRef.current, false, 'toggle desagenda o play (não força true)');
  assert.equal(video.paused, true, 'e pausa o que estava tocando');
  assert.equal(statuses.at(-1).paused, true);

  cmd({ type: 'TOGGLE_PLAY' }); // toca de novo: reagenda
  assert.equal(playAfterRef.current, true, 'segundo toggle reagenda o play');
  assert.equal(video.paused, true, 'mas não toca antes do seek pousar');

  cmd({ type: 'PLAY' });
  assert.equal(playAfterRef.current, true, 'PLAY na retomada mantém agendado');

  cmd({ type: 'PAUSE' });
  assert.equal(playAfterRef.current, false, 'PAUSE explícito cancela o agendado');

  cmd({ type: 'TOGGLE_PLAY' });
  assert.equal(playAfterRef.current, true, 'toggle após PAUSE volta a agendar');

  // Seek pousou (pending limpo pelo onSeeked): toggle volta ao normal.
  pendingRef.current = false;
  playAfterRef.current = false;
  video.paused = true;
  cmd({ type: 'TOGGLE_PLAY' });
  await tick();
  assert.equal(video.paused, false, 'toggle fora da retomada toca');
  assert.equal(statuses.at(-1).paused, false, 'status após o play pousar');

  cmd({ type: 'TOGGLE_PLAY' });
  assert.equal(video.paused, true, 'toggle seguinte pausa');
  assert.equal(statuses.at(-1).paused, true);
});

test('item 8 irmãos: resumePlay do seek, rate inválido e origem estranha', async () => {
  const { video, pendingRef, playAfterRef, cmd, handleLocalCommand } = makeBridge();

  // Scrub/seek relativo que era p/ seguir tocando retoma se pausado
  // (mesmo contrato dos wrappers remotos).
  video.paused = true;
  cmd({ type: 'SEEK_ABSOLUTE', time: 100, resumePlay: true });
  await tick();
  assert.equal(video.currentTime, 100);
  assert.equal(video.paused, false, 'resumePlay=true retoma');

  video.paused = true;
  cmd({ type: 'SEEK_ABSOLUTE', time: 120, resumePlay: false });
  await tick();
  assert.equal(video.currentTime, 120);
  assert.equal(video.paused, true, 'resumePlay=false não toca');

  // Durante a retomada, resumePlay agenda em vez de tocar do lugar errado.
  pendingRef.current = true;
  playAfterRef.current = false;
  cmd({ type: 'SEEK_RELATIVE', seconds: 10, time: 130, resumePlay: true });
  await tick();
  assert.equal(playAfterRef.current, true, 'agenda p/ depois do seek de retomada');
  assert.equal(video.paused, true, 'não toca antes de pousar');
  pendingRef.current = false;

  cmd({ type: 'SET_PLAYBACK_RATE', rate: 1.5 });
  assert.equal(video.playbackRate, 1.5);
  cmd({ type: 'SET_PLAYBACK_RATE', rate: Infinity });
  assert.equal(video.playbackRate, 1.5, 'rate Infinity ignorado (não reseta p/ 1)');
  cmd({ type: 'SET_PLAYBACK_RATE', rate: NaN });
  assert.equal(video.playbackRate, 1.5, 'rate NaN ignorado');
  cmd({ type: 'SET_PLAYBACK_RATE', rate: 0 });
  assert.equal(video.playbackRate, 1.5, 'rate 0 ignorado');

  // Comando que não foi auto-publicado na window não comanda o local.
  video.currentTime = 42;
  handleLocalCommand({ data: { type: 'SEEK_ABSOLUTE', time: 500 }, source: {} });
  assert.equal(video.currentTime, 42, 'origem estranha é ignorada');
});
