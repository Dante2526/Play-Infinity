/**
 * Regressão do lote backend 2: cache/token morto, conteúdo errado nos
 * resolvers, proxies (pinning/idle/renovação), embed, legendas e live.
 * Funções puras extraídas do fonte real e executadas — sem node_modules.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');

function loadPureFunctions(relPath, names, globals = {}) {
  const src = stripTypeScriptTypes(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
  const chunks = names.map((name) => {
    const decl = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`).exec(src);
    assert.ok(decl, `${name} não encontrada em ${relPath}`);
    let i = decl.index + decl[0].length - 1;
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')' && --depth === 0) { i++; break; }
    }
    const bodyStart = src.indexOf('{', i);
    assert.ok(bodyStart > 0, `corpo de ${name} não encontrado`);
    depth = 0;
    let prev = '';
    for (i = bodyStart; i < src.length; i++) {
      const c = src[i];
      const next = src[i + 1] || '';
      if (c === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '/' && next === '*') { i = src.indexOf('*/', i) + 1; continue; }
      if (c === '"' || c === "'" || c === '`') {
        i++;
        while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; i++; }
        prev = c;
        continue;
      }
      if (c === '/' && '(,=:[!&|?{};'.includes(prev)) {
        i++;
        let inClass = false;
        while (i < src.length) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          else if (src[i] === '/' && !inClass) break;
          i++;
        }
        prev = '/';
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { i++; break; }
      if (!/\s/.test(c)) prev = c;
    }
    return src.slice(decl.index, i).replace(/^export\s+/, '');
  });
  const globalNames = Object.keys(globals);
  const factory = new Function(
    ...globalNames,
    `${chunks.join('\n')}\nreturn { ${names.join(', ')} };`,
  );
  return factory(...globalNames.map((n) => globals[n]));
}

const http = loadPureFunctions('server/utils/httpSecurity.ts', [
  'classifyHttpFailureStatus', 'negativeCacheTtlMs',
]);
const caches = loadPureFunctions('server/utils/caches.ts', ['seasonAvailabilityCacheTtlMs'], {
  SEASON_AVAILABILITY_TTL_MS: 20 * 60 * 1000,
  SEASON_AVAILABILITY_PROBED_TTL_MS: 5 * 60 * 1000,
  SEASON_AVAILABILITY_NEGATIVE_TTL_MS: 60 * 1000,
});
const live = loadPureFunctions('server/utils/liveHlsPlaylist.ts', [
  'filterLivePlaylistLines', 'extractLiveMasterVariantUrl', 'resolveLiveSegmentContentType',
]);
const subtitles = loadPureFunctions('server/utils/subtitleHelpers.ts', [
  'decodeSubtitleBuffer', 'normalizeSubtitleTimestamp', 'countVttCues', 'subtitleMissTtlMs', 'srtToVtt',
]);
const subtitleValidation = loadPureFunctions('server/utils/subtitleValidation.ts', [
  'normalizeSupportedSubtitleLang',
]);
const embed = loadPureFunctions('server/services/embedPlayerProxy.ts', [
  'embedBaseHref', 'shouldInvalidateEmbedCache', 'embedCacheControl',
]);
const saimo = loadPureFunctions('server/routes/saimoRoutes.ts', [
  'saimoMp4PinKey', 'saimoRangeStart', 'orderSaimoCandidates',
  'saimoAudioLanguageMatches', 'pickSaimoAudioTrackIndex',
], {
  SAIMO_PT_AUDIO_LANGS: ['pt-br', 'pt', 'por', 'pob'],
  SAIMO_EN_AUDIO_LANGS: ['en', 'eng'],
  isHlsSourceUrl: (u) => /\.m3u8($|\?)/i.test(u),
});
const vidsrc = loadPureFunctions('server/routes/vidsrcRoutes.ts', [
  'isVidsrcTokenInvalidStatus', 'vidsrcNegativeCacheTtlMs',
  'vidsrcTokenExpiresAtMs', 'isVidsrcTokenUsable', 'vidsrcTokenCacheExpiryMs',
]);
const mixdrop = loadPureFunctions('server/routes/mixdrop.ts', ['mixdropNegativeCacheTtlMs']);
const mixdropProxy = loadPureFunctions('server/services/mixdropProxy.ts', ['isMixdropTokenInvalidStatus']);

test('cache negativo: transitório ≤60s, definitivo mantém TTL longo', () => {
  for (const status of [401, 403, 408, 425, 429, 500, 503, 0]) {
    assert.equal(http.classifyHttpFailureStatus(status), 'transient', `status ${status}`);
  }
  for (const status of [404, 410, 400]) {
    assert.equal(http.classifyHttpFailureStatus(status), 'definitive', `status ${status}`);
  }
  assert.ok(http.negativeCacheTtlMs('transient', 15 * 60 * 1000) <= 60 * 1000);
  assert.equal(http.negativeCacheTtlMs('definitive', 15 * 60 * 1000), 15 * 60 * 1000);
  assert.ok(mixdrop.mixdropNegativeCacheTtlMs(503) <= 60 * 1000);
  assert.ok(vidsrc.vidsrcNegativeCacheTtlMs(429) <= 60 * 1000);
});

test('check-season: vazio/parcial não congela; completo mantém TTL por origem', () => {
  assert.equal(caches.seasonAvailabilityCacheTtlMs({ episodeCount: 0, requestedCount: 10, verifiedFromCatalog: true }), 60 * 1000);
  assert.equal(caches.seasonAvailabilityCacheTtlMs({ episodeCount: 3, requestedCount: 10, verifiedFromCatalog: false }), 60 * 1000);
  assert.equal(caches.seasonAvailabilityCacheTtlMs({ episodeCount: 10, requestedCount: 10, verifiedFromCatalog: true }), 20 * 60 * 1000);
  assert.equal(caches.seasonAvailabilityCacheTtlMs({ episodeCount: 10, requestedCount: 10, verifiedFromCatalog: false }), 5 * 60 * 1000);
});

test('live: master só SD mantém variante; vidx conta na lista filtrada; CT por extensão', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360', '360/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=426x240', '240/index.m3u8',
  ].join('\n');
  const filtered = live.filterLivePlaylistLines(master.split('\n'));
  assert.ok(filtered.some((l) => l.includes('index.m3u8')), 'master SD não pode ficar vazio');

  const mixed = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360', '360/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720', '720/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080', '1080/index.m3u8',
  ].join('\n');
  assert.equal(
    live.extractLiveMasterVariantUrl(mixed, '0', 'https://cdn.example.com/live/master.m3u8'),
    'https://cdn.example.com/live/720/index.m3u8',
    'vidx 0 é a primeira variante da playlist filtrada (720p), não a 360p removida',
  );
  assert.equal(live.resolveLiveSegmentContentType('https://x/init.m4s', 'text/css'), 'video/mp4');
  assert.equal(live.resolveLiveSegmentContentType('https://x/audio.aac', 'image/png'), 'audio/aac');
  assert.equal(live.resolveLiveSegmentContentType('https://x/subs.vtt', 'text/css'), 'text/vtt; charset=utf-8');
});

test('legendas: lang fora de pt rejeitado; UTF-16 e MM:SS,mmm aceitos', () => {
  assert.equal(subtitleValidation.normalizeSupportedSubtitleLang('pt'), 'pt-BR');
  assert.equal(subtitleValidation.normalizeSupportedSubtitleLang('PT-br'), 'pt-BR');
  assert.equal(subtitleValidation.normalizeSupportedSubtitleLang('en'), null);
  assert.equal(subtitleValidation.normalizeSupportedSubtitleLang('pt-PT'), null);

  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Ação', 'utf16le')]);
  assert.equal(subtitles.decodeSubtitleBuffer(le), 'Ação');
  const beBody = Buffer.from('Ação', 'utf16le').swap16();
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
  assert.equal(subtitles.decodeSubtitleBuffer(be), 'Ação');

  assert.equal(subtitles.normalizeSubtitleTimestamp('01:02,500'), '00:01:02.500');
  assert.equal(subtitles.normalizeSubtitleTimestamp('75:30,500'), '01:15:30.500');
  assert.equal(subtitles.normalizeSubtitleTimestamp('00:01:02,500'), '00:01:02.500');
  assert.equal(subtitles.normalizeSubtitleTimestamp('00:99:02,500'), null);
  const vtt = subtitles.srtToVtt('1\n01:02,500 --> 01:04,000\nOlá\n');
  assert.ok(vtt.includes('00:01:02.500 --> 00:01:04.000'));
  assert.equal(subtitles.countVttCues(vtt), 1);
  assert.equal(subtitles.subtitleMissTtlMs('transient'), 60 * 1000);
});

test('embed: base no diretório, fallback no-store, invalidação por status', () => {
  assert.equal(embed.embedBaseHref('https://host.example/myplay/watch2.html?id=x'), 'https://host.example/myplay/');
  assert.equal(embed.embedBaseHref('http://host.example/myplay/watch2.html'), null);
  assert.equal(embed.embedCacheControl(true), 'no-store');
  assert.match(embed.embedCacheControl(false), /max-age=300/);
  for (const s of [401, 403, 404, 410]) assert.equal(embed.shouldInvalidateEmbedCache(s), true);
  for (const s of [200, 429, 500]) assert.equal(embed.shouldInvalidateEmbedCache(s), false);
});

test('saimo: pinning ordena fonte pinada e negativo por último; áudio por/pob casa', () => {
  const a = 'https://cdn.example.com/a.mp4';
  const b = 'https://cdn.example.com/b.mp4';
  const c = 'https://cdn.example.com/c.m3u8';
  const ordered = saimo.orderSaimoCandidates([a, b, c], {
    prefer: 'mp4',
    pinnedUrl: b,
    failedUntil: new Map([[a, Date.now() + 30000]]),
  });
  assert.deepEqual(ordered, [b, a, c]);
  assert.equal(saimo.saimoRangeStart('bytes=1048576-'), 1048576);
  assert.equal(saimo.saimoRangeStart('bytes=-500'), null);
  assert.notEqual(
    saimo.saimoMp4PinKey({ type: 'tv', id: 1, season: 1, episode: 2, audio: 'dub', prefer: 'mp4', clientKey: 'x' }),
    saimo.saimoMp4PinKey({ type: 'tv', id: 1, season: 1, episode: 3, audio: 'dub', prefer: 'mp4', clientKey: 'x' }),
  );
  assert.equal(saimo.saimoAudioLanguageMatches('por', 'pt'), true);
  assert.equal(saimo.saimoAudioLanguageMatches('pob', 'pt'), true);
  assert.equal(saimo.saimoAudioLanguageMatches('eng', 'en'), true);
  assert.equal(saimo.pickSaimoAudioTrackIndex(['eng', 'por', 'pt-BR'], 'dub'), 2);
  assert.equal(saimo.pickSaimoAudioTrackIndex(['eng', 'por'], 'dub'), 1);
});

test('vidsrc/mixdrop: token expirado inutilizável; status de token morto', () => {
  const jwt = (exp) => `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
  const now = 1_700_000_000_000;
  assert.equal(vidsrc.vidsrcTokenExpiresAtMs(jwt(1700003600)), 1700003600000);
  assert.equal(vidsrc.isVidsrcTokenUsable(jwt(1700003600), now), true);
  assert.equal(vidsrc.isVidsrcTokenUsable(jwt(1699990000), now), false, 'expirado nunca é válido');
  assert.ok(vidsrc.vidsrcTokenCacheExpiryMs(jwt(1700003600), now) <= 1700003600000);
  for (const s of [401, 403, 404, 410]) {
    assert.equal(vidsrc.isVidsrcTokenInvalidStatus(s), true);
    assert.equal(mixdropProxy.isMixdropTokenInvalidStatus(s), true);
  }
  assert.equal(vidsrc.isVidsrcTokenInvalidStatus(503), false);
});
