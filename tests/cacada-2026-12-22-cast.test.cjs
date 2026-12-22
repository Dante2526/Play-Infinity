/**
 * Caçada 2026-12-22 — Cast núcleo: itens 2, 4 (CastModal), 5, 6, 7, 23.
 * Funções reais via _prod-extract; wiring por fonte onde o comportamento
 * depende de plugin/SDK (sem aparelho real nesta suíte).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const modal = read('src/components/CastModal.tsx');
const sdk = read('src/services/webCastSdk.ts');

const pure = loadProduction('src/services/webCastSdk.ts', [
  'isDirectCastUrl',
  'classifyCastContentType',
  'validateCastMediaUrl',
  'classifyCastProbe',
  'castContentType',
  'isUsableCastSubtitleUrl',
  'isNativeCastEndEvent',
  'isNativeCastMediaError',
  'createLatestOnlyGate',
  'buildWebVideoCasterIntent',
  'buildCastQrUrl',
  'parseCastDeepLink',
  'resolveCastStartTime',
]);

// Item 2: eventos reais do plugin instalado (@caprockapps/capacitor-chromecast)
test('item2: fim nativo só pelos eventos reais SESSION_ENDED/SESSION_UPDATE/MEDIA_UPDATE', () => {
  assert.equal(pure.isNativeCastEndEvent('SESSION_ENDED', { isConnected: false }), true);
  assert.equal(pure.isNativeCastEndEvent('SESSION_UPDATE', { status: 'stopped' }), true);
  assert.equal(pure.isNativeCastEndEvent('SESSION_UPDATE', { status: 'disconnected' }), true);
  assert.equal(pure.isNativeCastEndEvent('SESSION_UPDATE', { sessionId: 'x' }), false,
    'SESSION_UPDATE de volume/metadata não encerra');
  assert.equal(pure.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'IDLE', idleReason: 'FINISHED' }), true);
  assert.equal(pure.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'PAUSED' }), false,
    'pausado segura a tela');
  assert.equal(pure.isNativeCastEndEvent('MEDIA_UPDATE', { playerState: 'IDLE', idleReason: 'ERROR' }), false,
    'ERROR vai p/ recuperação, não fim silencioso');
  assert.equal(pure.isNativeCastMediaError('MEDIA_UPDATE', { playerState: 'IDLE', idleReason: 'ERROR' }), true);
  // Nomes inventados que o plugin nunca emite não contam mais.
  assert.equal(pure.isNativeCastEndEvent('sessionEnded', {}), false);
  assert.equal(pure.isNativeCastEndEvent('disconnected', null), false);
});

test('item2: encerrar nativo usa sessionStop/sessionLeave reais, nunca endSession/stop', () => {
  assert.match(modal, /for \(const method of \['sessionStop', 'sessionLeave'\]\)/);
  assert.doesNotMatch(modal, /\['endSession', 'stop'\]/);
  for (const eventName of ['SESSION_STARTED', 'SESSION_ENDED', 'SESSION_UPDATE', 'MEDIA_UPDATE']) {
    assert.ok(modal.includes(`'${eventName}'`), `ouve ${eventName}`);
  }
  // Bind antes de initialize/requestSession no fluxo nativo.
  const nativeFlow = modal.slice(modal.indexOf('const handleNativeCastInner'));
  assert.ok(nativeFlow.indexOf('bindNativeCastDisconnect();') < nativeFlow.indexOf('Chromecast.initialize'));
  // Falha de encerramento mantém estado ativo com erro (lease não libera).
  assert.match(modal, /Não foi possível encerrar a transmissão na TV/);
});

// Item 4 (parte CastModal): race zap/fechar
test('item4: gate só-o-mais-recente invalida operação velha e encerramento', () => {
  const gate = pure.createLatestOnlyGate();
  const zapA = gate.begin();
  const zapB = gate.begin();
  assert.equal(gate.isCurrent(zapA), false, 'zap velho não marca canal anterior como atual');
  assert.equal(gate.isCurrent(zapB), true);
  gate.invalidate();
  assert.equal(gate.isCurrent(zapB), false, 'fechar/encerrar invalida load em voo');
});

test('item4: reload serializado, geração conferida após load, fluxo do modal aborta se encerrou', () => {
  assert.match(modal, /const result = reloadChain\.then\(run, run\);/);
  assert.match(modal, /if \(gen !== castSessionGen\) \{\n\s+\/\/ Encerrou enquanto carregava/);
  assert.match(modal, /const flowStillValid = \(gen: number\) => mountedRef\.current && gen === castSessionGen;/);
  assert.ok((modal.match(/flowStillValid\(gen\)/g) || []).length >= 6,
    'externo/web/nativo conferem a geração antes de confirmar');
});

// Item 5: legenda externa
test('item5: URL de legenda utilizável só http(s) VTT/subtitle-file', () => {
  assert.equal(pure.isUsableCastSubtitleUrl('https://play-infinity.stream/api/subtitle-file?key=abc'), true);
  assert.equal(pure.isUsableCastSubtitleUrl('/api/subtitle-file?key=abc'), true);
  assert.equal(pure.isUsableCastSubtitleUrl('https://cdn.example/legenda.vtt?token=1'), true);
  assert.equal(pure.isUsableCastSubtitleUrl('blob:https://play-infinity.stream/123'), false);
  assert.equal(pure.isUsableCastSubtitleUrl('data:text/vtt;base64,WEBVTT'), false);
  assert.equal(pure.isUsableCastSubtitleUrl(null), false);
  assert.equal(pure.isUsableCastSubtitleUrl('https://cdn.example/legenda.srt'), false);
});

test('item5: LoadRequest web leva track de legenda ativa; sem URL utilizável, aviso na UI', () => {
  class MediaInfo { constructor(contentId, contentType) { this.contentId = contentId; this.contentType = contentType; } }
  class GenericMediaMetadata {}
  class Track { constructor(trackId, type) { this.trackId = trackId; this.type = type; } }
  class LoadRequest { constructor(mediaInfo) { this.mediaInfo = mediaInfo; } }
  const windowFake = {
    chrome: {
      cast: {
        media: {
          MediaInfo, GenericMediaMetadata, Track, LoadRequest,
          StreamType: { LIVE: 'LIVE', BUFFERED: 'BUFFERED' },
          TrackType: { TEXT: 'TEXT' },
          TextTrackType: { SUBTITLES: 'SUBTITLES' },
        },
      },
    },
  };
  const { buildWebCastLoadRequest } = loadProduction(
    'src/services/webCastSdk.ts',
    ['isDirectCastUrl', 'classifyCastContentType', 'castContentType', 'isUsableCastSubtitleUrl', 'resolveCastStartTime', 'buildWebCastLoadRequest'],
    { window: windowFake },
  );
  const withSub = buildWebCastLoadRequest({
    url: 'https://cdn.example/filme.mp4', isLive: false, title: 'Filme',
    subtitleUrl: 'https://play-infinity.stream/api/subtitle-file?key=abc',
  });
  assert.equal(withSub.mediaInfo.tracks.length, 1);
  assert.equal(withSub.mediaInfo.tracks[0].trackContentId, 'https://play-infinity.stream/api/subtitle-file?key=abc');
  assert.equal(withSub.mediaInfo.tracks[0].trackContentType, 'text/vtt');
  assert.deepEqual(withSub.activeTrackIds, [1]);

  const blobSub = buildWebCastLoadRequest({
    url: 'https://cdn.example/filme.mp4', isLive: false, subtitleUrl: 'blob:xyz',
  });
  assert.equal(blobSub.mediaInfo.tracks, undefined, 'blob não vai pra TV fingindo legenda');

  // Aviso em vez de silêncio: nativo (plugin sem tracks), web sem URL, externo.
  assert.match(modal, /A legenda externa não vai para a TV pelo Chromecast do aplicativo/);
  assert.match(modal, /não há um endereço de legenda acessível/);
  assert.match(modal, /O app externo recebe só o vídeo: a legenda externa não vai junto/);
  assert.match(modal, /finishWithWarningOrClose\(confirmCastStarted/);
});

// Item 6: recuperação de erro + controles no receiver
test('item6: erro do receiver tenta recuperar uma vez e depois encerra com erro visível', () => {
  assert.match(modal, /function handleCastMediaError\(\): void/);
  assert.match(modal, /recoveryState\.count >= 1/);
  assert.match(modal, /force: true,/);
  assert.match(modal, /A TV interrompeu a reprodução e não conseguiu retomar/);
  assert.match(modal, /bindWebCastMedia\(session\);/);
});

test('item6: controlCastMedia age no receiver (web Media.*, nativo loadMedia), externo não finge', () => {
  assert.match(modal, /export async function controlCastMedia\(/);
  assert.match(modal, /media\.pause\(new chromeAny\.cast\.media\.PauseRequest\(\)/);
  assert.match(modal, /media\.play\(new chromeAny\.cast\.media\.PlayRequest\(\)/);
  assert.match(modal, /new chromeAny\.cast\.media\.SeekRequest\(\)/);
  assert.match(modal, /if \(!state\.active \|\| !state\.url \|\| state\.transport !== 'chromecast'\) return false;/);
});

// Item 7: WVC pausa/segura sessão; QR leva ao conteúdo
test('item7: WVC confirma sessão externa (pausa local + segura lease), intent com scheme real', () => {
  const intent = pure.buildWebVideoCasterIntent('http://cdn.example/canal.m3u8?token=1');
  assert.match(intent, /^intent:\/\/cdn\.example\/canal\.m3u8\?token=1#Intent;package=com\.instantbits\.cast\.webvideo;scheme=http;/);
  const externalFlow = modal.slice(
    modal.indexOf('const handleExternalPlayerInner'),
    modal.indexOf('// Transmissão web via Google Cast'),
  );
  assert.match(externalFlow, /confirmCastStarted\(absoluteUrl, 'external'\)/);
  assert.match(modal, /try \{ videoElement\?\.pause\(\); \}/, 'confirm pausa o local');
  assert.match(modal, /setPlaybackLeaseStillActive\("cast", \(\) => castSessionState\.active\)/,
    'sessão observável segura o lease');
});

test('item7: QR carrega deep link do conteúdo e parse lê o contrato', () => {
  const movieUrl = pure.buildCastQrUrl('https://play-infinity.stream', {
    kind: 'series', tmdbId: 123, season: 2, episode: 5, title: 'Série X',
  });
  assert.deepEqual(pure.parseCastDeepLink(new URL(movieUrl).search), {
    kind: 'series', tmdbId: 123, season: 2, episode: 5, title: 'Série X',
  });
  const liveUrl = pure.buildCastQrUrl('https://play-infinity.stream', {
    kind: 'live', liveChannelId: 'canal-9', title: 'Canal 9',
  });
  assert.deepEqual(pure.parseCastDeepLink(new URL(liveUrl).search), {
    kind: 'live', liveChannelId: 'canal-9', title: 'Canal 9',
  });
  assert.equal(pure.parseCastDeepLink('?party=ABC'), null);
  assert.equal(pure.parseCastDeepLink('?cast=1&type=movie'), null, 'sem tmdb não roteia');
  assert.match(modal, /buildCastQrUrl\(castBaseOrigin\(\), mediaDetails/);
});

// Item 23: Live valida URL e contentType pelo tipo real
test('item23: contentType Live pelo tipo real, HTML recusado, desconhecido não inventa', () => {
  assert.equal(pure.classifyCastContentType('https://cdn.example/canal.m3u8'), 'application/x-mpegURL');
  assert.equal(pure.classifyCastContentType('https://cdn.example/canal.mp4'), 'video/mp4');
  assert.equal(pure.classifyCastContentType('https://cdn.example/canal.ts'), 'video/mp2t');
  assert.equal(pure.classifyCastContentType('https://cdn.example/pagina.html'), null);
  assert.equal(pure.classifyCastContentType('https://cdn.example/embed/player'), null);
  assert.equal(
    pure.classifyCastContentType('/api/live-stream-proxy?url=' + encodeURIComponent('https://cdn.example/canal.mp4')),
    'video/mp4',
    'proxy não transforma MP4 em HLS',
  );
  // Segmento real do servidor é is_segment=true (tok= opaco);
  // "kind=segment" nunca foi emitido/lido — ver bateria-v15111-cast.
  assert.equal(
    pure.classifyCastContentType('/api/live-stream-proxy?tok=opaco&is_segment=true'),
    'video/mp2t',
  );
  assert.deepEqual(pure.validateCastMediaUrl('https://cdn.example/canal.mp4', true),
    { ok: true, contentType: 'video/mp4' });
  assert.deepEqual(pure.validateCastMediaUrl('https://cdn.example/canal.html', true),
    { ok: false, reason: 'html' });
  assert.equal(pure.validateCastMediaUrl('https://cdn.example/live/sem-extensao', true).ok, false);
  assert.equal(pure.validateCastMediaUrl('https://v1.watchplay.shop/movie/1', false).ok, false);
  // Sonda de bytes: manifesto prova HLS, HTML disfarçado é recusado.
  assert.equal(pure.classifyCastProbe('application/octet-stream', '#EXTM3U\n#EXT-X-VERSION:3'), 'application/x-mpegURL');
  assert.equal(pure.classifyCastProbe('text/html', '<!DOCTYPE html><html>'), null);
  assert.equal(pure.classifyCastProbe('video/mp2t', ''), 'video/mp2t');
  assert.equal(pure.classifyCastProbe(null, 'lixo'), null);
  // Nenhum fluxo manda contentType fixo de Live.
  assert.doesNotMatch(modal, /contentType: 'application\/x-mpegURL',\n\s+streamType: 'live'/);
  assert.match(modal, /contentType: preValidatedContentType,\n\s+streamType: 'live'/);
});

// Irmãos: web/nativo, VOD/Live passam pela mesma validação
test('irmãos: externo, web, nativo e reload validam pela mesma resolveValidatedCastUrl', () => {
  assert.ok((modal.match(/resolveValidatedCastUrl\(/g) || []).length >= 4);
  assert.match(sdk, /export function validateCastMediaUrl/);
});
