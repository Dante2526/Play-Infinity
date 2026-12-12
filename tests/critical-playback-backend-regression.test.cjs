/**
 * Regressão dos bugs críticos de reprodução (backend):
 *  1. Nixplay tocava episódio errado da S2 em diante (globalEp = episode)
 *     e season=0 (especiais) virava S1.
 *  2. Saimo: type=tv sem s/e (ou type desconhecido) caía em findMovie(id)
 *     e tocava outro título (IDs TMDB de filme/série compartilham espaço).
 *  3. Vidsrc cacheava página de erro como playlist e resolvia URI relativa
 *     contra a origem, não contra a pasta da playlist.
 *  4. Live: EXT-X-KEY/EXT-X-MAP reescritos como manifesto → 502 na chave
 *     AES/init segment, canal criptografado/fMP4 nunca abria.
 *
 * Estratégia: as funções puras são extraídas do fonte real (strip de tipos
 * via node:module) e executadas — comportamento, não string solta. Sem
 * dependência de node_modules, roda com `node --test` puro.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');

/** Extrai declarações `function nome(...) {...}` do fonte TS e as executa. */
function loadPureFunctions(relPath, names) {
  const src = stripTypeScriptTypes(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
  const chunks = names.map((name) => {
    const decl = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`).exec(src);
    assert.ok(decl, `${name} não encontrada em ${relPath}`);
    let i = decl.index + decl[0].length - 1; // no '(' dos parâmetros
    // pula a lista de parâmetros (balanço de parênteses)
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')' && --depth === 0) { i++; break; }
    }
    const bodyStart = src.indexOf('{', i);
    assert.ok(bodyStart > 0, `corpo de ${name} não encontrado`);
    // balanço de chaves ignorando strings, comentários e regex literais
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
        // regex literal: pula até o '/' final (respeitando classe [])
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
  return new Function(`${chunks.join('\n')}\nreturn { ${names.join(', ')} };`)();
}

const nixplay = loadPureFunctions('server/routes/nixplayRoutes.ts', [
  'normalizeNixplaySeasons',
  'resolveNixplayEpisode',
]);
const saimo = loadPureFunctions('server/routes/saimoRoutes.ts', ['validateSaimoPlaybackParams']);
const vidsrc = loadPureFunctions('server/routes/vidsrcRoutes.ts', ['isValidM3u8Text', 'rewriteM3u8']);
const live = loadPureFunctions('server/utils/liveHlsPlaylist.ts', ['classifyLiveHlsUriTag']);

// ---------------------------------------------------------------- Nixplay
function makeSeasons(counts) {
  const data = {};
  for (const [season, count] of Object.entries(counts)) {
    data[season] = Array.from({ length: count }, (_, i) => ({
      id: `s${season}e${i + 1}`,
      episode_num: i + 1,
      season: Number(season),
    }));
  }
  return data;
}

test('nixplay: S2E1 é o 1º episódio da S2, não o 1º global (S1E1)', () => {
  const data = makeSeasons({ 1: 26, 2: 12, 3: 20 });
  const r = nixplay.resolveNixplayEpisode(data, 2, 1);
  assert.equal(r.episode.id, 's2e1');
  assert.equal(r.globalEp, 27);
  assert.equal(nixplay.resolveNixplayEpisode(data, 2, 12).episode.id, 's2e12');
  assert.equal(nixplay.resolveNixplayEpisode(data, 3, 1).episode.id, 's3e1');
  assert.equal(nixplay.resolveNixplayEpisode(data, 1, 1).episode.id, 's1e1');
});

test('nixplay: season=0 são os especiais e não deslocam as temporadas regulares', () => {
  const data = makeSeasons({ 0: 2, 1: 26, 2: 12 });
  assert.equal(nixplay.resolveNixplayEpisode(data, 0, 2).episode.id, 's0e2');
  assert.equal(nixplay.resolveNixplayEpisode(data, 0, 3), null);
  assert.equal(nixplay.resolveNixplayEpisode(data, 1, 1).episode.id, 's1e1');
  assert.equal(nixplay.resolveNixplayEpisode(data, 2, 1).episode.id, 's2e1');
  assert.equal(nixplay.resolveNixplayEpisode(data, 2, 1).globalEp, 27);
});

test('nixplay: numeração contínua de anime preservada (S1E62 e S2E63 globais)', () => {
  // Splits tipo HxH: Nixplay 26+12+20+17+61+12, TMDB contínuo
  const data = makeSeasons({ 1: 26, 2: 12, 3: 20, 4: 17, 5: 61, 6: 12 });
  const s1e62 = nixplay.resolveNixplayEpisode(data, 1, 62);
  assert.equal(s1e62.globalEp, 62);
  assert.equal(s1e62.episode.id, 's4e4'); // 26+12+20=58, 62-58=4
  const s2e63 = nixplay.resolveNixplayEpisode(data, 2, 63);
  assert.equal(s2e63.globalEp, 63);
  assert.equal(s2e63.episode.id, 's4e5');
});

test('nixplay: ordena episódios dentro da temporada por episode_num', () => {
  const data = makeSeasons({ 1: 3, 2: 4 });
  data[2].reverse(); // upstream fora de ordem
  assert.equal(nixplay.resolveNixplayEpisode(data, 2, 1).episode.id, 's2e1');
  assert.equal(nixplay.resolveNixplayEpisode(data, 2, 4).episode.id, 's2e4');
});

test('nixplay: formato array com campo season e entradas inválidas', () => {
  const arr = [
    { id: 'a', season: 1, episode_num: 1 },
    { id: 'b', season: 1, episode_num: 2 },
    { id: 'c', season: 2, episode_num: 1 },
  ];
  assert.equal(nixplay.resolveNixplayEpisode(arr, 2, 1).episode.id, 'c');
  assert.equal(nixplay.resolveNixplayEpisode(arr, -1, 1), null);
  assert.equal(nixplay.resolveNixplayEpisode(arr, 1, 0), null);
  assert.equal(nixplay.resolveNixplayEpisode(arr, 9, 999), null);
  assert.equal(nixplay.resolveNixplayEpisode({}, 1, 1), null);
});

// ------------------------------------------------------------------ Saimo
test('saimo: filme continua funcionando (com e sem type)', () => {
  assert.deepEqual(saimo.validateSaimoPlaybackParams('movie', undefined, undefined), { ok: true, isTv: false });
  assert.deepEqual(saimo.validateSaimoPlaybackParams(undefined, undefined, undefined), { ok: true, isTv: false });
});

test('saimo: tv completo (inclusive season=0) é aceito', () => {
  assert.deepEqual(
    saimo.validateSaimoPlaybackParams('tv', '2', '3'),
    { ok: true, isTv: true, season: 2, episode: 3 }
  );
  assert.deepEqual(
    saimo.validateSaimoPlaybackParams('TV', '0', '1'),
    { ok: true, isTv: true, season: 0, episode: 1 }
  );
});

test('saimo: tv incompleto/inválido e type desconhecido são erro, nunca filme', () => {
  const invalid = [
    ['tv', undefined, undefined],
    ['tv', '1', undefined],
    ['tv', undefined, '1'],
    ['tv', '', '1'],
    ['tv', 'abc', '1'],
    ['tv', '1.5', '1'],
    ['tv', '-1', '1'],
    ['tv', '1', '0'],
    ['tv', '1', '-2'],
    ['anime', '1', '1'],
    ['series', '1', '1'],
    ['xyz', undefined, undefined],
  ];
  for (const [type, s, e] of invalid) {
    const r = saimo.validateSaimoPlaybackParams(type, s, e);
    assert.equal(r.ok, false, `type=${type} s=${s} e=${e} deveria ser inválido`);
  }
});

test('saimo: os três endpoints validam antes de qualquer findMovie', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/routes/saimoRoutes.ts'), 'utf8');
  const validations = src.match(/validateSaimoPlaybackParams\(req\.query\.type/g) || [];
  assert.equal(validations.length, 3); // lookup, proxy-iframe, stream
});

// ----------------------------------------------------------------- Vidsrc
test('vidsrc: isValidM3u8Text rejeita página de erro e aceita playlist', () => {
  assert.equal(vidsrc.isValidM3u8Text('#EXTM3U\n#EXT-X-VERSION:3\n'), true);
  assert.equal(vidsrc.isValidM3u8Text('\uFEFF  #EXTM3U\n'), true);
  assert.equal(vidsrc.isValidM3u8Text('<html><body>403 Forbidden</body></html>'), false);
  assert.equal(vidsrc.isValidM3u8Text('{"error":"too many requests"}'), false);
  assert.equal(vidsrc.isValidM3u8Text(''), false);
  assert.equal(vidsrc.isValidM3u8Text('#EXT-X-VERSION:3\n'), false);
});

function decodeProxy(line) {
  const m = line.match(/\/api\/vidsrc-proxy\?url=([^"\s]+)/);
  assert.ok(m, `linha sem proxy: ${line}`);
  return Buffer.from(decodeURIComponent(m[1]), 'base64').toString('utf8');
}

test('vidsrc: rewrite resolve relativo, ../, /absoluto e //cdn contra a playlist', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/pt.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=100',
    '720p/index.m3u8',
    '../seg1.ts',
    '/root.m3u8',
    '//other.example/x.m3u8',
    'https://cdn.example/abs.m3u8?token=keep',
  ].join('\n');
  const out = vidsrc.rewriteM3u8(playlist, 'https://cdn.example/hls/abc/master.m3u8', 'tok123').split('\n');
  assert.equal(decodeProxy(out[1]), 'https://cdn.example/hls/abc/key.bin?token=tok123');
  assert.equal(decodeProxy(out[2]), 'https://cdn.example/hls/abc/audio/pt.m3u8?token=tok123');
  assert.equal(decodeProxy(out[4]), 'https://cdn.example/hls/abc/720p/index.m3u8?token=tok123');
  assert.equal(decodeProxy(out[5]), 'https://cdn.example/hls/seg1.ts?token=tok123');
  assert.equal(decodeProxy(out[6]), 'https://cdn.example/root.m3u8?token=tok123');
  assert.equal(decodeProxy(out[7]), 'https://other.example/x.m3u8?token=tok123');
  assert.equal(decodeProxy(out[8]), 'https://cdn.example/abs.m3u8?token=keep');
});

test('vidsrc: validação do master acontece antes de gravar no cache', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/routes/vidsrcRoutes.ts'), 'utf8');
  const validateAt = src.indexOf('isValidM3u8Text(masterM3u8)');
  const cacheAt = src.indexOf('streamCache.set(cacheKey');
  assert.ok(validateAt > 0 && cacheAt > validateAt, 'cache só depois de validar #EXTM3U');
  assert.ok(src.indexOf('if (!r5!.ok)') > 0 && src.indexOf('if (!r5!.ok)') < cacheAt, 'status HTTP do master checado antes do cache');
});

// ------------------------------------------------------------------- Live
test('live: classificação de tag HLS (manifesto vs binário)', () => {
  const manifest = [
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="iframes.m3u8"',
    '#EXT-X-RENDITION-REPORT:URI="report.m3u8"',
  ];
  const segment = [
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part.m4s"',
    '#EXT-X-SESSION-DATA:DATA-ID="x",URI="data.json"',
    '#EXT-X-CONTENT-STEERING:SERVER-URI="steer.json"',
  ];
  for (const line of manifest) assert.equal(live.classifyLiveHlsUriTag(line, 'x'), 'manifest', line);
  for (const line of segment) assert.equal(live.classifyLiveHlsUriTag(line, 'x'), 'segment', line);
  // Tag desconhecida: decide pela extensão
  assert.equal(live.classifyLiveHlsUriTag('#EXT-X-CUSTOM:URI="a.m3u8"', 'a.m3u8'), 'manifest');
  assert.equal(live.classifyLiveHlsUriTag('#EXT-X-CUSTOM:URI="a.bin"', 'a.bin'), 'segment');
});

test('live: rewrite real marca KEY/MAP como segmento e MEDIA como manifesto', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/routes/liveStreamProxy.ts'), 'utf8')
    .split('router.get("/api/live-stream-proxy"')[1];
  const block = src.slice(src.indexOf('const isMasterManifest ='), src.indexOf('const rewrittenBuffer ='));
  const lines = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part.m4s"',
    '#EXT-X-STREAM-INF:BANDWIDTH=100',
    'variant.m3u8',
  ];
  const out = vm.runInNewContext(`${block};rewritten`, {
    filteredLines: lines,
    finalUrl: 'https://cdn.example/live/index.m3u8',
    refererParam: '',
    agenteParam: '',
    signProxyUrl: () => 'signature',
    classifyLiveHlsUriTag: live.classifyLiveHlsUriTag,
    URL,
    encodeURIComponent,
  });
  const paramOf = (needle) => {
    const line = out.split('\n').find((l) => l.includes(needle));
    assert.ok(line, `linha ${needle} não encontrada em:\n${out}`);
    return new URL(line.match(/\/api\/live-stream-proxy[^"]+/)[0], 'https://app.example').searchParams;
  };
  assert.equal(paramOf('audio.m3u8').get('is_manifest'), 'true');
  assert.equal(paramOf('key.bin').get('is_segment'), 'true');
  assert.equal(paramOf('key.bin').get('is_manifest'), null);
  assert.equal(paramOf('init.mp4').get('is_segment'), 'true');
  assert.equal(paramOf('part.m4s').get('is_segment'), 'true');
  assert.equal(paramOf('variant.m3u8').get('is_manifest'), 'true');
});
