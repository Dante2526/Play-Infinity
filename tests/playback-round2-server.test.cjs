/**
 * Rodada 2 de bugs de reprodução — Frente B (backend servidores).
 * Determinístico, sem rede real (fetch/resolve/probe sempre mockados),
 * sem bun. Cobre:
 *  5a busy das camadas de baixo chega ao pool (nunca desce dublado→legendado)
 *  5b timeout do pool não libera admissão com trabalho órfão rodando
 *  5c Saimo reserva deadline pra outra família (HLS morto ≠ MP4 sem chance)
 *  5d Health Watch: timeout de CDN é unknown, não apaga presença
 *  4b deadlines de lookup (MixDrop/extract/legenda + corpo fora do timer)
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const source = (fileId, audio = 'Dublado') => ({ fileId, source: 'encontrei', audio });
const nativeFetch = global.fetch;
let api;

// Extrai uma função/const pura exportada do fonte e avalia sem tipos:
// fallback pra rodar com node puro quando não há node_modules/esbuild
// (módulos com express/firebase não importam direto; os puros importam).
function extractPure(rel, names) {
  const src = read(rel);
  const parts = [];
  for (const name of names) {
    const constMatch = src.match(new RegExp(`export const ${name} = [^;]+;`));
    if (constMatch) { parts.push(constMatch[0]); continue; }
    const fnAt = src.search(new RegExp(`(?:export )?function ${name}\\(`));
    assert.ok(fnAt >= 0, `${name} em ${rel}`);
    // Corpo = primeira chave depois do fecha-parênteses dos parâmetros
    // (o tipo inline dos parâmetros também tem chaves).
    let parens = 0;
    let bodyAt = -1;
    for (let i = src.indexOf('(', fnAt); i < src.length; i++) {
      if (src[i] === '(') parens++;
      else if (src[i] === ')' && --parens === 0) { bodyAt = src.indexOf('{', i); break; }
    }
    let depth = 0;
    let end = bodyAt;
    for (let i = bodyAt; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    parts.push(src.slice(fnAt, end));
  }
  const { stripTypeScriptTypes } = require('node:module');
  const code = stripTypeScriptTypes(parts.join('\n').replace(/^export /gm, ''));
  return new Function(`${code}; return { ${names.join(', ')} };`)();
}

before(async () => {
  try {
    // Sem este require, `esbuild` era ReferenceError e caía sempre no
    // fallback nativo — que não resolve import sem extensão (boundedCache).
    const esbuild = require('esbuild');
    const output = await esbuild.build({
      stdin: {
        contents: [
          "export * from './server/services/mediaSourcePool';",
          "export * from './server/services/playbackChecks';",
          "export * from './server/services/playbackHealth';",
          "export { saimoCandidateBudgetMs, capSaimoCandidates, SAIMO_OTHER_FAMILY_RESERVE_MS, SAIMO_SELECTION_DEADLINE_MS } from './server/routes/saimoRoutes';",
          "export { isStreamtapeTransientFailure } from './server/services/streamtapeResolver';",
          "export { isMixdropTransientStatus } from './server/routes/mixdrop';",
          "export { subtitleStageTimeoutMs, SUBTITLE_LOOKUP_DEADLINE_MS } from './server/routes/subtitlesRoutes';",
          "export { lookupStageTimeoutMs, EXTRACT_PLAYER_DEADLINE_MS } from './server/routes/diagnostics';",
        ].join('\n'),
        resolveDir: root,
        loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
      plugins: [{ name: 'stubs', setup(build) {
        build.onResolve({ filter: /utils\/helpers$/ }, (args) => ({ path: args.path, namespace: 'fixture' }));
        build.onResolve({ filter: /requireAdminAuth$/ }, (args) => ({ path: args.path, namespace: 'fixture-auth' }));
        build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
          export const isPrivateOrLocalHost = async (h) => h === '127.0.0.1' || h === 'localhost';
          export const isPrivateOrLocalIp = () => false;
          export const validateSafeUrl = () => ({ valid: false });
          export const validateSafeUrlAsync = async () => ({ valid: false });
          export const signProxyUrl = () => 'sig';
          export const verifyProxySignature = () => false;
        export const redactUrlForLog = () => '(redigido)';
        export const redactUrlsInText = (t) => String(t ?? '');
          export const isSuperflixDetected = () => false;
        ` }));
        build.onLoad({ filter: /.*/, namespace: 'fixture-auth' }, () => ({ contents: `
          export const verifyFirebaseUserToken = async () => null;
          export const requireAdminAuth = (req, res, next) => next();
        ` }));
      } }],
    });
    const filename = path.join(root, 'tests/virtual-playback-round2-server.cjs');
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = module.paths;
    compiled._compile(output.outputFiles[0].text, filename);
    api = compiled.exports;
  } catch {
    const { pathToFileURL } = require('node:url');
    const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
    api = {
      ...(await load('server/services/mediaSourcePool.ts')),
      ...(await load('server/services/playbackChecks.ts')),
      ...(await load('server/services/playbackHealth.ts')),
      ...extractPure('server/routes/saimoRoutes.ts', [
        'SAIMO_MAX_CANDIDATES', 'SAIMO_SELECTION_DEADLINE_MS', 'SAIMO_OTHER_FAMILY_RESERVE_MS',
        'isHlsSourceUrl', 'saimoCandidateBudgetMs', 'capSaimoCandidates',
      ]),
      ...extractPure('server/services/streamtapeResolver.ts', ['isStreamtapeTransientFailure']),
      ...extractPure('server/routes/mixdrop.ts', ['isMixdropTransientStatus']),
      ...extractPure('server/routes/subtitlesRoutes.ts', ['SUBTITLE_LOOKUP_DEADLINE_MS', 'subtitleStageTimeoutMs']),
      ...extractPure('server/routes/diagnostics.ts', ['EXTRACT_PLAYER_DEADLINE_MS', 'lookupStageTimeoutMs']),
    };
  }
});
after(() => { global.fetch = nativeFetch; });

// ---------------------------------------------------------------- 5a busy
test('5a: resolve busy no dublado NÃO desce pro legendado válido', async () => {
  const resolved = [];
  const pool = api.createMediaSourcePool({
    resolve: async (id) => { resolved.push(id); return id === 'dub1' ? { busy: true } : 'https://cdn.example/' + id; },
    probe: async () => true,
  });
  const selected = await pool.select([source('dub1'), source('leg1', 'Legendado')]);
  assert.equal(selected, null, 'busy é transitório: null (retry), nunca troca de áudio');
  assert.deepEqual(resolved, ['dub1'], 'legendado nem é tentado');
});

test('5a: erros transitórios das camadas de baixo viram busy no pool', async () => {
  const cases = [
    new Error('BYSE ocupado'),
    new Error('challenge falhou (429): [upstream]'),
    new Error('playback falhou (503): [upstream]'),
    Object.assign(new Error('circuit'), { code: 'circuit_open' }),
    Object.assign(new Error('x'), { status: 502 }),
    new Error('PoW não convergiu em 10s'),
    new TypeError('fetch failed'),
  ];
  for (const err of cases) {
    const pool = api.createMediaSourcePool({
      resolve: async (id) => { if (id === 'dub1') throw err; return 'https://cdn.example/' + id; },
      probe: async () => true,
    });
    assert.equal(await pool.select([source('dub1'), source('leg1', 'Legendado')]), null, err.message);
  }
});

test('5a: probe busy/rede no dublado NÃO desce; definitivo desce', async () => {
  const busyPool = api.createMediaSourcePool({
    resolve: async (id) => 'https://cdn.example/' + id,
    probe: async (url) => (url.endsWith('/dub1') ? { busy: true } : true),
  });
  assert.equal(await busyPool.select([source('dub1'), source('leg1', 'Legendado')]), null);

  const netPool = api.createMediaSourcePool({
    resolve: async (id) => 'https://cdn.example/' + id,
    probe: async (url) => { if (url.endsWith('/dub1')) throw new TypeError('fetch failed'); return true; },
  });
  assert.equal(await netPool.select([source('dub1'), source('leg1', 'Legendado')]), null);

  // Definitivo (resolve null = sem fonte) continua descendo de camada.
  const deadPool = api.createMediaSourcePool({
    resolve: async (id) => (id === 'dub1' ? null : 'https://cdn.example/' + id),
    probe: async () => true,
  });
  const selected = await deadPool.select([source('dub1'), source('leg1', 'Legendado')]);
  assert.equal(selected.fileId, 'leg1');
});

test('5a: busy não penaliza nem cacheia negativo — retry imediato re-mede', async () => {
  let calls = 0;
  const pool = api.createMediaSourcePool({
    resolve: async (id) => (++calls === 1 ? { busy: true } : 'https://cdn.example/' + id),
    probe: async () => true,
  });
  assert.equal(await pool.select([source('dub1')]), null);
  const selected = await pool.select([source('dub1')]);
  assert.equal(selected.fileId, 'dub1');
  assert.equal(calls, 2);
});

test('5a: classificação transitório vs definitivo', () => {
  assert.equal(api.isPoolTransientFailure(new Error('embed falhou (404)')), false);
  assert.equal(api.isPoolTransientFailure(Object.assign(new Error('x'), { status: 403 })), false);
  assert.equal(api.isPoolTransientFailure(new Error('Nenhuma fonte HLS BYSE disponível')), false);
  assert.equal(api.isPoolTransientFailure(new Error('Nenhuma fonte HLS BYSE disponível (503)')), true);
  assert.equal(api.isStreamtapeTransientFailure({ stage: 'embed', code: 'circuit_open', status: 429 }), true);
  assert.equal(api.isStreamtapeTransientFailure({ stage: 'embed', code: 'timeout' }), true);
  assert.equal(api.isStreamtapeTransientFailure({ stage: 'embed', code: 'file_removed' }), false);
  assert.equal(api.isStreamtapeTransientFailure({ stage: 'handoff', code: 'redirect_missing', status: 404 }), false);
  assert.equal(api.isMixdropTransientStatus(null), true);
  assert.equal(api.isMixdropTransientStatus(429), true);
  assert.equal(api.isMixdropTransientStatus(503), true);
  assert.equal(api.isMixdropTransientStatus(404), false);
  assert.equal(api.isMixdropTransientStatus(403), false);
});

// ---------------------------------------------------------------- 5b órfão
test('5b: timeout é busy e admissão fica ocupada até o órfão terminar', async () => {
  let releaseOrphans;
  const hanging = new Promise((resolve) => { releaseOrphans = resolve; });
  const resolved = [];
  const pool = api.createMediaSourcePool({
    timeoutMs: 30,
    orphanGraceMs: 2000,
    admissionWaitMs: 20,
    resolve: async (id) => {
      resolved.push(id);
      if (id.startsWith('hang')) { await hanging; return null; }
      return 'https://cdn.example/' + id;
    },
    probe: async () => true,
  });
  // Lota a admissão com 6 trabalhos que ignoram o abort (órfãos).
  const fills = Array.from({ length: 6 }, (_, i) => pool.select([source('hang' + i)]));
  const fillResults = await Promise.all(fills); // timeout de 30ms cada
  assert.deepEqual(fillResults, [null, null, null, null, null, null], 'timeout = busy, não inválido');

  // Mesmo id de novo: junta-se ao órfão, sem resolve duplicado.
  assert.equal(await pool.select([source('hang0')]), null);
  assert.equal(resolved.filter((id) => id === 'hang0').length, 1);

  // Id novo: admissão continua cheia pelos órfãos — busy, sem resolve.
  assert.equal(await pool.select([source('dubNew')]), null);
  assert.ok(!resolved.includes('dubNew'), 'slot não vazou no timeout');

  releaseOrphans();
  await wait(20);
  const selected = await pool.select([source('dubNew')]);
  assert.equal(selected.fileId, 'dubNew', 'órfãos terminaram: slot voltou');
});

test('5b: teto do órfão libera a admissão mesmo com trabalho pendurado', async () => {
  let releaseHang;
  const hanging = new Promise((resolve) => { releaseHang = resolve; });
  const pool = api.createMediaSourcePool({
    timeoutMs: 20,
    orphanGraceMs: 40,
    admissionWaitMs: 10,
    resolve: async (id) => {
      if (id.startsWith('hang')) { await hanging; return null; }
      return 'https://cdn.example/' + id;
    },
    probe: async () => true,
  });
  const fills = Array.from({ length: 6 }, (_, i) => pool.select([source('hang' + i)]));
  await Promise.all(fills);
  await wait(80); // graça do órfão venceu
  const selected = await pool.select([source('dubNew')]);
  assert.equal(selected.fileId, 'dubNew', 'pendurado pra sempre não trava a admissão');
  releaseHang();
  await wait(10);
});

test('5b: cache de health também segura admissão até o probe órfão acabar', async () => {
  let releaseProbe;
  const hanging = new Promise((resolve) => { releaseProbe = resolve; });
  const check = api.createPlaybackHealthCache({ timeoutMs: 20, concurrency: 1 });
  const first = await check('a', async () => { await hanging; return { state: 'available', reason: 'ok' }; });
  assert.equal(first.state, 'unknown');
  assert.equal(first.reason, 'timeout');
  const second = await check('b', async () => ({ state: 'available', reason: 'ok' }));
  assert.equal(second.reason, 'busy', 'slot continua ocupado pelo órfão');
  releaseProbe();
  await wait(20);
  const third = await check('c', async () => ({ state: 'available', reason: 'ok' }));
  assert.equal(third.state, 'available');
});

// ---------------------------------------------------------------- 5c Saimo
test('5c: orçamento por candidato reserva tempo pra outra família', () => {
  const budget = api.saimoCandidateBudgetMs;
  assert.equal(api.SAIMO_SELECTION_DEADLINE_MS, 12000);
  assert.equal(budget({ isHls: true, remainingMs: 12000, hasOtherFamilyRemaining: true }), 4000);
  assert.equal(budget({ isHls: true, remainingMs: 5000, hasOtherFamilyRemaining: true }), 2000);
  assert.equal(budget({ isHls: true, remainingMs: 3000, hasOtherFamilyRemaining: true }), 0, 'só resta a reserva: troca de família');
  assert.equal(budget({ isHls: false, remainingMs: 12000, hasOtherFamilyRemaining: true }), 8000);
  assert.equal(budget({ isHls: false, remainingMs: 9000, hasOtherFamilyRemaining: true }), 6000);
  assert.equal(budget({ isHls: true, remainingMs: 2000, hasOtherFamilyRemaining: false }), 2000, 'sem outra família, usa o restante');
  // Simulação: 3 HLS mortos pendurados não comem o deadline inteiro.
  let remaining = 12000;
  for (let i = 0; i < 3; i++) {
    remaining -= budget({ isHls: true, remainingMs: remaining, hasOtherFamilyRemaining: true });
  }
  assert.ok(remaining >= api.SAIMO_OTHER_FAMILY_RESERVE_MS, `MP4 ainda tem ${remaining}ms`);
});

test('5c: cap de candidatos garante um da outra família', () => {
  const hls = (i) => `https://embedplayer2.xyz/cdn/hls/${i}/master.txt`;
  const mp4 = 'http://cdn-a.example.com/movie/1.mp4';
  const capped = api.capSaimoCandidates([...Array.from({ length: 10 }, (_, i) => hls(i)), mp4]);
  assert.equal(capped.length, 8);
  assert.ok(capped.includes(mp4), 'MP4 não é cortado fora da abertura');
  const cappedMp4 = api.capSaimoCandidates([...Array.from({ length: 10 }, (_, i) => `http://cdn-a.example.com/movie/${i}.mp4`), hls(99)]);
  assert.ok(cappedMp4.includes(hls(99)));
  const mixed = [hls(1), mp4, hls(2)];
  assert.deepEqual(api.capSaimoCandidates(mixed), mixed);
});

test('5c: rota usa orçamento/reserva e corpo do manifesto dentro do candidato', () => {
  const src = read('server/routes/saimoRoutes.ts');
  assert.ok(src.includes('capSaimoCandidates(orderedCandidates)'));
  assert.ok(src.includes('saimoCandidateBudgetMs({'));
  assert.ok(src.includes('candidateDeadlineAt - Date.now()'), 'corpo do manifesto não gasta o deadline todo');
  assert.ok(!src.includes('timeoutMs: Math.max(1, selectionDeadlineAt - Date.now())'));
});

// ---------------------------------------------------------------- 5d Watch
const WATCH_HTML = `<!doctype html><html><head><title>Filme</title></head><body>${' '.repeat(300)}<script>createMyPlayer({url:"https://cdn.example/st/playlist.m3u8",type:'m3u8'});</script></body></html>`;

test('5d: veredito Watch — timeout/429/5xx é unknown, 404 é dead, EXT é live', async () => {
  const verdict = api.verifyWatchPlayerHtmlStreamVerdict;
  const withFetch = async (impl, fn) => {
    global.fetch = impl;
    try { return await fn(); } finally { global.fetch = nativeFetch; }
  };
  const resp = (status, body = '') => ({ status, ok: status === 200, headers: new Headers(), text: async () => body });
  assert.equal(await withFetch(async () => resp(404), () => verdict(WATCH_HTML, 1000)), 'dead');
  assert.equal(await withFetch(async () => resp(410), () => verdict(WATCH_HTML, 1000)), 'dead');
  assert.equal(await withFetch(async () => resp(503), () => verdict(WATCH_HTML, 1000)), 'unknown');
  assert.equal(await withFetch(async () => resp(429), () => verdict(WATCH_HTML, 1000)), 'unknown');
  assert.equal(await withFetch(async () => { throw new TypeError('fetch failed'); }, () => verdict(WATCH_HTML, 1000)), 'unknown');
  assert.equal(await withFetch(async () => resp(200, '#EXTM3U\n#EXT-X-VERSION:3\n'), () => verdict(WATCH_HTML, 1000)), 'live');
  assert.equal(await withFetch(async () => resp(200, '<html>login</html>'), () => verdict(WATCH_HTML, 1000)), 'dead');
  assert.equal(await verdict('<html>' + 'x'.repeat(400) + '</html>', 1000), 'dead', 'sem URL de stream = dead');
  // Wrapper booleano preserva o contrato dos outros chamadores.
  assert.equal(await withFetch(async () => resp(503), () => api.verifyWatchPlayerHtmlHasLiveStream(WATCH_HTML, 1000)), false);
});

test('5d: health usa veredito tri-state e unknown não apaga presença', () => {
  const src = read('server/routes/playbackHealth.ts');
  assert.ok(src.includes('verifyWatchPlayerHtmlStreamVerdict'));
  assert.ok(src.includes("reason: 'cdn_inconclusive'"), '403/timeout = unknown inconclusivo, não dead');
  assert.ok(src.includes("reason: 'hls_verified_server_side'"), 'verde do Watch rotulado prova server-side');
  assert.ok(!src.includes('TODO (frente Watch/VIP)'));
  // clearPlaybackPresence só no unavailable definitivo (já existente).
  assert.ok(/else if \(value\.state === 'unavailable'\) \{\s*\n\s*clearPlaybackPresence/.test(src));
  const checks = read('server/services/playbackChecks.ts');
  // Unknown retorna null ANTES de qualquer cache (nem ausência nem
  // false); recusa 401/403/429/5xx idem. Cache só p/ veredito firme —
  // hoje o assentado vai pro cache compartilhado via recordCheck (o Map
  // local watchPlayerMovieCache saiu no item 2).
  const unknownAt = checks.indexOf('if (verdict === "unknown") return null;');
  const cacheAt = checks.indexOf('recordCheck(key, ok, VIP_SEASON_TTL, VIP_SEASON_TTL);', unknownAt);
  assert.ok(unknownAt > 0 && cacheAt > unknownAt, 'unknown não cacheia ausência');
  assert.ok(!checks.includes('watchPlayerMovieCache'), 'Map local do check Watch não volta');
  assert.ok(checks.includes('res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500'),
    'recusa/5xx da página é inconclusivo, não ausência');
});

// ---------------------------------------------------------------- 4b deadlines
test('4b: timeout de etapa dentro do deadline total (legenda/extract)', () => {
  // 12s servidor < 18s cliente (item 32: 15s cliente x 30s servidor
  // abortava no meio e perdia a legenda).
  assert.equal(api.SUBTITLE_LOOKUP_DEADLINE_MS, 12000);
  assert.equal(api.subtitleStageTimeoutMs(10000, 8000, 0), 8000);
  assert.equal(api.subtitleStageTimeoutMs(10000, 8000, 7000), 3000);
  assert.equal(api.subtitleStageTimeoutMs(10000, 8000, 10000), 0, 'deadline vencido');
  assert.equal(api.subtitleStageTimeoutMs(10000, 8000, 12000), 0);
  assert.equal(api.EXTRACT_PLAYER_DEADLINE_MS, 20000);
  assert.equal(api.lookupStageTimeoutMs(20000, 15000, 0), 15000);
  assert.equal(api.lookupStageTimeoutMs(20000, 15000, 18000), 2000);
  assert.equal(api.lookupStageTimeoutMs(20000, 15000, 25000), 1);
});

test('4b: deadline total atravessa as etapas de legenda e extract', () => {
  const subs = read('server/routes/subtitlesRoutes.ts');
  assert.ok(subs.includes('lookupDeadlineAt'));
  assert.ok(subs.includes('tryFetchTracksFromOpenSubtitlesV3(imdbId, mediaType, s, e, 3, upstreamState, lookupDeadlineAt)'));
  assert.ok(subs.includes('tryFetchSubtitleFromResult(item.href, item.text, upstreamState, lookupDeadlineAt)'));
  assert.ok(!/AbortSignal\.timeout\((5000|8000|10000)\)/.test(subs), 'nenhuma etapa de legenda sem teto do lookup');
  const diag = read('server/routes/diagnostics.ts');
  assert.ok(diag.includes('extractDeadlineAt'));
  assert.equal((diag.match(/lookupStageTimeoutMs\(extractDeadlineAt, 15000\)/g) || []).length, 2);
});

test('4b: corpo da resposta dentro do deadline (encontrei/vizer/diagnostics)', () => {
  const enc = read('server/services/encontreiResolver.ts');
  assert.ok(!enc.includes('.finally(() => clearTimeout(t))'), 'timer não morre nos headers');
  const viz = read('server/services/vizerResolver.ts');
  const jsonAt = viz.indexOf('const data = await res.json()');
  const clearAt = viz.indexOf('clearTimeout(timer);', jsonAt);
  assert.ok(jsonAt > 0 && clearAt > jsonAt, 'vizer limpa o timer depois do corpo');
  const diag = read('server/routes/diagnostics.ts');
  // Leitura com teto (readTextWithCap/readJsonWithCap) no lugar de
  // .text()/.json() crus; o timer continua vivo até o corpo terminar.
  for (const marker of ['const { text: searchHtml } = await readTextWithCap(searchRes,', 'const { text: html } = await readTextWithCap(pageRes,', 'const apiData: any = await readJsonWithCap(apiRes,']) {
    const at = diag.indexOf(marker);
    assert.ok(at > 0, marker);
    assert.ok(diag.indexOf('clearTimeout(timeout);', at) > at, `clearTimeout depois de: ${marker}`);
  }
});

test('4b/5a: MixDrop outcome transitório e idle do download', () => {
  const src = read('server/routes/mixdrop.ts');
  assert.ok(src.includes('outcome.transient ? { busy: true as const } : null'), 'busy chega ao pool');
  assert.ok(src.includes('negativeUntil - Date.now() <= 60000'), 'negativo transitório ≠ deletado');
  assert.ok(src.includes('pipeUpstreamToResponse(sourceReadable, res, {'), 'idle-timeout no corpo do download');
  assert.ok(!src.includes('sourceReadable.on("data", armIdle)'), 'sem arm-on-data (cliente pausado não derruba download)');
});
