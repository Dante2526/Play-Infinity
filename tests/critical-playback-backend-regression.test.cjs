/**
 * Regressão dos bugs críticos de reprodução (backend):
 *  2. Saimo: type=tv sem s/e (ou type desconhecido) caía em findMovie(id)
 *     e tocava outro título (IDs TMDB de filme/série compartilham espaço).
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

const saimo = loadPureFunctions('server/routes/saimoRoutes.ts', ['validateSaimoPlaybackParams']);
const live = loadPureFunctions('server/utils/liveHlsPlaylist.ts', ['classifyLiveHlsUriTag']);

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
    createOpaqueProxyToken: (u) => 'tok-' + encodeURIComponent(u),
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
