/**
 * Caçada rodada 6, frente D — backend de reprodução sob carga/erro.
 *
 * Funcionais (sem rede externa): teto rígido de Maps, pipe upstream com
 * idle-timeout/erro/cliente-fechou (fake timers), leitura de corpo com
 * teto de bytes/JSON. Guardas de fonte para as correções de rota que
 * exigiriam subir o servidor inteiro (fan-out, cache envenenado,
 * rate-limit de legendas, erro 5xx genérico).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { Readable, Writable } = require('node:stream');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

let utilsPromise = null;
function loadUtils() {
  if (!utilsPromise) {
    utilsPromise = (async () => {
      const output = await esbuild.build({
        stdin: {
          contents: [
            "export * from './server/utils/boundedCache.ts';",
            "export * from './server/utils/proxyStream.ts';",
            "export * from './server/utils/httpSecurity.ts';",
          ].join('\n'),
          resolveDir: root,
          loader: 'ts',
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        write: false,
      });
      const filename = path.join(root, 'tests/virtual-backend-round6.cjs');
      const compiled = new Module(filename, module);
      compiled.filename = filename;
      compiled.paths = module.paths;
      compiled._compile(output.outputFiles[0].text, filename);
      return compiled.exports;
    })();
  }
  return utilsPromise;
}

test('setBoundedMapEntry: teto rígido mesmo com tudo fresco, reinserção renova posição', async () => {
  const { setBoundedMapEntry, addBoundedSetEntry } = await loadUtils();
  const map = new Map();
  for (let i = 0; i < 100; i++) setBoundedMapEntry(map, `k${i}`, i, 10);
  assert.equal(map.size, 10);
  assert.equal(map.has('k0'), false);
  assert.equal(map.get('k99'), 99);
  // Reinserir chave existente não estoura o teto nem duplica.
  setBoundedMapEntry(map, 'k95', 950, 10);
  assert.equal(map.size, 10);
  assert.equal(map.get('k95'), 950);
  // k95 renovada: próxima inserção expulsa a mais antiga (k90), não ela.
  setBoundedMapEntry(map, 'novo', 1, 10);
  assert.equal(map.has('k90'), false);
  assert.equal(map.has('k95'), true);

  const set = new Set();
  for (let i = 0; i < 50; i++) addBoundedSetEntry(set, i, 5);
  assert.equal(set.size, 5);
  assert.deepEqual([...set], [45, 46, 47, 48, 49]);
});

function fakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    setTimer(fn, ms) { const id = ++seq; pending.set(id, { fn, ms }); return id; },
    clearTimer(id) { pending.delete(id); },
    fireAll() { const fns = [...pending.values()].map(v => v.fn); pending.clear(); fns.forEach(fn => fn()); },
    get size() { return pending.size; },
  };
}

function collectWritable() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
  });
  res.chunks = chunks;
  return res;
}

test('pipeUpstreamToResponse: idle-timeout destrói origem e resposta (fake clock)', async () => {
  const { pipeUpstreamToResponse } = await loadUtils();
  const timers = fakeTimers();
  const source = new Readable({ read() {} }); // nunca manda byte
  const res = collectWritable();
  let timedOut = false;
  const done = pipeUpstreamToResponse(source, res, {
    idleMs: 15000,
    onTimeout: () => { timedOut = true; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  assert.equal(timers.size, 1);
  timers.fireAll();
  await done;
  assert.equal(timedOut, true);
  assert.equal(source.destroyed, true);
  assert.equal(res.destroyed, true);
});

test('pipeUpstreamToResponse: erro da origem encerra a resposta sem pendurar', async () => {
  const { pipeUpstreamToResponse } = await loadUtils();
  const timers = fakeTimers();
  const source = new Readable({ read() {} });
  const res = collectWritable();
  pipeUpstreamToResponse(source, res, {
    idleMs: 15000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  source.destroy(new Error('reset da CDN'));
  await new Promise(r => setImmediate(r));
  assert.equal(res.destroyed, true);
  assert.equal(timers.size, 0, 'timer de idle limpo no erro');
});

test('pipeUpstreamToResponse: fluxo normal entrega bytes e limpa o timer', async () => {
  const { pipeUpstreamToResponse } = await loadUtils();
  const timers = fakeTimers();
  const source = Readable.from([Buffer.from('abc'), Buffer.from('def')]);
  const res = collectWritable();
  pipeUpstreamToResponse(source, res, {
    idleMs: 15000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  await new Promise(r => res.once('finish', r));
  assert.equal(Buffer.concat(res.chunks).toString(), 'abcdef');
  assert.equal(timers.size, 0);
});

test('readBytesWithCap/readJsonWithCap: corpo gigante é cortado, JSON válido passa', async () => {
  const { readBytesWithCap, readJsonWithCap } = await loadUtils();
  const big = new Response('x'.repeat(100000));
  const capped = await readBytesWithCap(big, 1024);
  assert.equal(capped.exceeded, true);
  assert.equal(capped.bytes.length, 0);

  const ok = new Response(JSON.stringify({ a: 1 }));
  assert.deepEqual(await readJsonWithCap(ok, 1024), { a: 1 });

  const bigJson = new Response(JSON.stringify({ blob: 'y'.repeat(100000) }));
  assert.equal(await readJsonWithCap(bigJson, 1024), null);

  const invalid = new Response('não é json');
  assert.equal(await readJsonWithCap(invalid, 1024), null);
});

test('available-episodes: sem fan-out ilimitado, chave inclui total, parcial não cacheia', () => {
  const src = read('server/routes/catalog.ts');
  const block = src.slice(src.indexOf('/api/series/available-episodes'));
  assert.match(block, /Math\.min\(6, total\)/, 'concorrência limitada a 6');
  assert.match(block, /cacheKey = `\$\{resolvedId\}_\$\{season\}_\$\{total\}`/);
  assert.match(block, /episodesAvailabilityInflight/, 'dedup inflight');
  assert.match(block, /if \(complete\) \{[^}]*setBoundedMapEntry\(episodesAvailabilityCache/s);
  assert.doesNotMatch(block, /Array\.from\(\{ length: total \}/, 'não inventa temporada disponível');
  assert.doesNotMatch(block, /error: err\.message/);
});

test('series-seasons: timeout do probe não vira negativo cacheado', () => {
  const src = read('server/routes/encontreiLookup.ts');
  assert.match(src, /probeTimedOut/);
  // Guarda atual é mais forte: além de não ter estourado o deadline,
  // TODAS as candidatas precisam ter concluído — parcial (timeout ou
  // corrida) nunca vira negativo cacheado.
  assert.match(src, /if \(!probeTimedOut && completed\.size === seasonsToProbe\.length\) \{\s*setBoundedMapEntry\(_verifiedSeasonsCache/);
});

test('check-season: deadline total e dedup por episódio', () => {
  const src = read('server/routes/checkSeasonRoutes.ts');
  assert.match(src, /CHECK_SEASON_DEADLINE_MS/);
  assert.match(src, /checkEpisodeInflight/);
  assert.match(src, /if \(probeComplete\)/);
});

test('legendas: rate-limit próprio, dedup inflight e cooldown de refresh', () => {
  const src = read('server/routes/subtitlesRoutes.ts');
  assert.match(src, /subtitleLookupLimiter/);
  assert.match(src, /"\/api\/subtitles", subtitleLookupLimiter/);
  assert.match(src, /subtitleLookupInflight/);
  assert.match(src, /SUBTITLE_REFRESH_COOLDOWN_MS/);
  assert.doesNotMatch(src, /res\.status\(500\)\.json\(\{ error: err\.message \}\)/);
});

test('vizer season: falha transitória não cacheia ausência', () => {
  const src = read('server/services/vizerResolver.ts');
  assert.match(src, /if \(data && typeof data === "object"\) \{\s*setBoundedMapEntry\(vizerSeasonCache/);
  assert.match(src, /vizerSeasonInFlight/);
});

test('server.ts: erro global genérico e rotas pesadas no limiter restrito', () => {
  const src = read('server.ts');
  assert.doesNotMatch(src, /Global Express Error: " \+ \(err\.message/);
  for (const prefix of ['/check-season', '/extract-player', '/streamtape-resolve', '/download']) {
    assert.ok(src.includes(`"${prefix}"`), `prefixo pesado ${prefix} no scraperLimiter`);
  }
  assert.doesNotMatch(src, /await upstreamRes\.arrayBuffer\(\)/);
  assert.doesNotMatch(src, /const data = await ajaxRes\.json\(\)/);
});

test('proxies live/anime usam pipe com idle-timeout', () => {
  assert.match(read('server/routes/liveStreamProxy.ts'), /pipeUpstreamToResponse\(stream, res/);
    assert.match(read('server/routes/animeStreamRoutes.ts'), /pipeUpstreamToResponse\(Readable\.from\(restOfBody\(\)\), res/);
});

test('caches com teto em bytes: liveChunk e tmdb', () => {
  const src = read('server/utils/caches.ts');
  assert.match(src, /liveChunkCache[\s\S]*?maxSize: 8 \* 1024 \* 1024/);
  assert.match(src, /tmdbCache[\s\S]*?maxSize: 16 \* 1024 \* 1024/);
});

test('pipeUpstreamToResponse: cliente lento/pausado (backpressure) não é idle do upstream', async () => {
  const { pipeUpstreamToResponse } = await loadUtils();
  const timers = fakeTimers();
  const source = Readable.from([Buffer.alloc(64, 1), Buffer.from('fim')]);
  let releaseWrite = null;
  const received = [];
  const res = new Writable({
    highWaterMark: 1,
    write(chunk, _enc, cb) { received.push(Buffer.from(chunk)); releaseWrite = cb; },
  });
  let timedOut = false;
  const done = pipeUpstreamToResponse(source, res, {
    idleMs: 15000,
    onTimeout: () => { timedOut = true; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  // Primeiro chunk escrito, write() retornou false: loop espera drain.
  await new Promise(r => setImmediate(r));
  assert.equal(received.length, 1);
  assert.equal(timers.size, 0, 'nenhum relógio armado esperando drain do cliente');
  timers.fireAll();
  await new Promise(r => setImmediate(r));
  assert.equal(timedOut, false);
  assert.equal(source.destroyed, false);
  assert.equal(res.destroyed, false);
  // Cliente drena: o resto flui e termina normal.
  releaseWrite();
  await new Promise(r => setImmediate(r));
  if (releaseWrite) releaseWrite();
  await done;
  assert.equal(Buffer.concat(received).length, 64 + 3);
  assert.equal(timers.size, 0);
});

test('pipeUpstreamToResponse: upstream mudo no meio do stream derruba no idle', async () => {
  const { pipeUpstreamToResponse } = await loadUtils();
  const timers = fakeTimers();
  const source = new Readable({ read() {} });
  const res = collectWritable();
  let timedOut = false;
  const done = pipeUpstreamToResponse(source, res, {
    idleMs: 15000,
    onTimeout: () => { timedOut = true; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  source.push(Buffer.from('abc'));
  await new Promise(r => setImmediate(r));
  assert.equal(Buffer.concat(res.chunks).toString(), 'abc');
  assert.equal(timers.size, 1, 'relógio armado esperando o próximo byte');
  timers.fireAll();
  await done;
  assert.equal(timedOut, true);
  assert.equal(source.destroyed, true);
  assert.equal(res.destroyed, true);
});

test('pipeUpstreamToResponse: cliente fecha limpa origem e timer', async () => {
  const { pipeUpstreamToResponse } = await loadUtils();
  const timers = fakeTimers();
  const source = new Readable({ read() {} });
  const res = collectWritable();
  const done = pipeUpstreamToResponse(source, res, {
    idleMs: 15000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  res.destroy();
  await done;
  assert.equal(source.destroyed, true);
  assert.equal(timers.size, 0);
});

test('wrapResponseBodyWithTimeout: chunk esperando consumidor não estoura idle', async () => {
  const { wrapResponseBodyWithTimeout } = await loadUtils();
  let controller;
  const upstream = new ReadableStream({
    start(c) { controller = c; c.enqueue(new TextEncoder().encode('a')); },
  });
  const wrapped = wrapResponseBodyWithTimeout(new Response(upstream), { idleTimeoutMs: 30 });
  // Consumidor pausado por mais que o idle: o chunk 'a' já chegou do
  // upstream e está na fila — não é upstream travado.
  await new Promise(r => setTimeout(r, 70));
  const reader = wrapped.body.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'a');
  controller.enqueue(new TextEncoder().encode('b'));
  controller.close();
  const second = await reader.read();
  assert.equal(new TextDecoder().decode(second.value), 'b');
  assert.equal((await reader.read()).done, true);
});
