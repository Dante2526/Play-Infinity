/**
 * Itens 2 e 9 da bateria Play Infinity (Live/DASH).
 *
 * Item 2: os 5 canais DASH HD do catálogo mandam o NOME com espaço
 * (canal=Premiere%20Clubes etc.); o Express decodifica e a regex antiga
 * sem espaço devolvia 400 antes da busca Saimo. Correção: validar o
 * nome real (espaço/acento/pontuação comum, sem caracteres de path),
 * passar o nome p/ getSaimoDashSource e só o slug [a-z0-9_-] p/ o
 * path upstream.
 *
 * Item 9: reload manual só resetava userPausedRef no embed (HLS/DASH
 * remontava pausado); keydown sem isEmbedStream/embedSuspended/
 * isFullscreen nas deps (handlers leem estado, não refs); isPlaying
 * afirmado sem checar paused (watchdog/timeupdate) e retry mudo após
 * play() rejeitado desfazia a pausa do usuário; segmento .ts contínuo
 * sem EOF na playlist sintética nunca completava o fragmento
 * (fragLoadingTimeOut) — agora o segmento sintético é um corte finito
 * (~6s/8MB, fronteira de pacote TS), e segmento real não muda.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { loadProduction } = require('./_prod-extract.cjs');

const bolo = loadProduction('server/routes/bolodechocolate.ts', [
  'validateBoloChannelName',
  'boloChannelSlug',
]);
const proxy = loadProduction('server/routes/liveStreamProxy.ts', [
  'CONTINUOUS_TS_SEGMENT_SECONDS',
  'CONTINUOUS_TS_MAX_BYTES',
  'continuousTsSegmentChunks',
]);

// ── Item 2 ────────────────────────────────────────────────────────────────

test('item2: os 5 canais DASH HD reais do catálogo passam na validação', () => {
  const src = read('src/data/liveChannels.ts');
  const params = [...src.matchAll(/\/api\/bolodechocolate\?canal=([^'"]+)/g)]
    .map((m) => decodeURIComponent(m[1])); // Express entrega decodificado
  assert.equal(params.length, 5);
  assert.deepEqual(params.sort(), [
    'Premiere 3', 'Premiere 4', 'Premiere Clubes', 'SporTV 2', 'SporTV 3',
  ]);
  for (const nome of params) {
    assert.equal(bolo.validateBoloChannelName(nome), nome, nome);
    assert.match(bolo.boloChannelSlug(nome), /^[a-z0-9_-]+$/, nome);
  }
  assert.equal(bolo.boloChannelSlug('Premiere Clubes'), 'premiereclubes');
  assert.equal(bolo.boloChannelSlug('SporTV 2'), 'sportv2');
  assert.equal(bolo.boloChannelSlug('Premiere 3'), 'premiere3');
});

test('item2: nomes externos com acento/pontuação e slug legado passam', () => {
  // getPublicLiveChannels gera canal=encodeURIComponent(channel.name):
  // qualquer nome do catálogo externo pode chegar aqui.
  for (const nome of ['DAZN (Jogo 1)', 'Filmes & Séries', 'CazéTV 1', 'Canal +1', 'CNN Brasil Money']) {
    assert.equal(bolo.validateBoloChannelName(nome), nome, nome);
  }
  assert.equal(bolo.boloChannelSlug('Filmes & Séries'), 'filmesseries');
  assert.equal(bolo.boloChannelSlug('CazéTV 1'), 'cazetv1');
  assert.equal(bolo.validateBoloChannelName('premiereclubes'), 'premiereclubes');
  assert.equal(bolo.boloChannelSlug('premiere-1'), 'premiere-1');
  assert.equal(bolo.validateBoloChannelName('  Premiere   Clubes  '), 'Premiere Clubes');
});

test('item2: injeção de path/query continua rejeitada', () => {
  for (const bad of [
    '../etc', 'a/b', 'a\\b', 'a%20b', '<script>', 'a?x=1', 'a#x', 'a..b',
    '', '   ', '-premiere', 'canal\nx', 'x'.repeat(81),
  ]) {
    assert.equal(bolo.validateBoloChannelName(bad), null, JSON.stringify(bad));
  }
  assert.equal(bolo.validateBoloChannelName(undefined), null);
  assert.equal(bolo.validateBoloChannelName(['Premiere Clubes']), null);
});

test('item2: rota passa o nome p/ Saimo e só o slug p/ o upstream', () => {
  const src = read('server/routes/bolodechocolate.ts');
  assert.ok(src.includes('getSaimoDashSource(canal)'), 'nome real p/ a busca Saimo');
  assert.ok(src.includes('getSaimoLiveDashSource(canal)'));
  assert.ok(src.includes('/embed/${encodeURIComponent(boloChannelSlug(canal))}.html'));
  assert.ok(!src.includes('/embed/${canal}.html'), 'nome cru nunca entra no path');
  assert.ok(!src.includes('decoded.url.substring'), 'URL com token fora do log');
});

// ── Item 9: segmento contínuo ─────────────────────────────────────────────

const tsPackets = (n, fill = 0x11) => {
  const buf = Buffer.alloc(n * 188, fill);
  for (let i = 0; i < n; i++) buf[i * 188] = 0x47;
  return buf;
};
const fakeSource = (chunks, { hangAfter = false } = {}) => {
  const state = { destroyed: false };
  const source = {
    destroy() { state.destroyed = true; },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
      if (hangAfter) await new Promise(() => {}); // canal contínuo: nunca EOF
    },
  };
  return { source, state };
};
const collect = async (gen) => {
  const parts = [];
  for await (const part of gen) parts.push(part);
  return Buffer.concat(parts);
};

test('item9: corte por tempo fecha o fragmento em fronteira de pacote TS', async () => {
  // 2 pacotes + resto partido, depois o canal segue para sempre.
  const { source, state } = fakeSource(
    [Buffer.concat([tsPackets(2), Buffer.alloc(50, 0x22)])],
    { hangAfter: true },
  );
  let fireTimer = null;
  const gen = proxy.continuousTsSegmentChunks(source, {
    maxMs: 6000,
    setTimer: (fn) => { fireTimer = fn; return 1; },
    clearTimer: () => {},
  });
  const first = await gen.next();
  assert.equal(first.done, false);
  assert.equal(first.value.length, 376, 'só pacotes inteiros de 188');
  const restPromise = gen.next();
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof fireTimer, 'function', 'relógio armado após o 1º byte');
  fireTimer(); // vencem os ~6s: EOF limpo, sem esperar o canal acabar
  const rest = await restPromise;
  assert.equal(rest.done, true);
  assert.equal(state.destroyed, true, 'upstream cortado, não segue baixando');
});

test('item9: corte por bytes limita burst de backlog', async () => {
  const { source, state } = fakeSource([tsPackets(10)], { hangAfter: true });
  const out = await collect(proxy.continuousTsSegmentChunks(source, {
    maxMs: 60000,
    maxBytes: 188 * 3,
    setTimer: () => 1,
    clearTimer: () => {},
  }));
  assert.equal(out.length, 188 * 3);
  assert.equal(state.destroyed, true);
});

test('item9: EOF natural antes do corte entrega tudo (inclusive resto)', async () => {
  const { source } = fakeSource([tsPackets(1), Buffer.alloc(100, 0x33)]);
  const out = await collect(proxy.continuousTsSegmentChunks(source, {
    setTimer: () => 1,
    clearTimer: () => {},
  }));
  assert.equal(out.length, 188 + 100);
});

test('item9: não-TS repassa cru, ainda com teto de bytes', async () => {
  const { source } = fakeSource([Buffer.alloc(500, 0x00)], { hangAfter: true });
  const out = await collect(proxy.continuousTsSegmentChunks(source, {
    maxBytes: 200,
    setTimer: () => 1,
    clearTimer: () => {},
  }));
  assert.equal(out.length, 200);
});

test('item9: playlist sintética marca continuous_ts e alinha sequência', () => {
  const src = read('server/routes/liveStreamProxy.ts');
  assert.ok(src.includes('&is_segment=true&continuous_ts=1&_ts=${segmentSeq}'));
  assert.ok(src.includes('[seq, seq + 1]'),
    'dois segmentos na janela p/ emenda perto da borda');
  assert.ok(src.includes('Math.floor(Date.now() / 6000)'),
    'sequência no mesmo passo do EXTINF de 6s');
  // Corte só com a marca + sem Content-Length finito dentro do teto:
  // segmento real de playlist HLS (sem marca) segue integral.
  assert.ok(src.includes('req.query.continuous_ts === "1"'));
  assert.ok(src.includes('upstreamContentLength <= CONTINUOUS_TS_MAX_BYTES'));
  assert.equal(proxy.CONTINUOUS_TS_SEGMENT_SECONDS, 6);
  assert.ok(proxy.CONTINUOUS_TS_SEGMENT_SECONDS * 1000 < 30000,
    'fragmento fecha muito antes do fragLoadingTimeOut de 30s');
});

// ── Item 9: modal ─────────────────────────────────────────────────────────

test('item9: reload manual reseta pausa p/ embed, HLS e DASH', () => {
  const src = read('src/components/LivePlayerModal.tsx');
  const start = src.indexOf('const reloadStream = () => {');
  const block = src.slice(start, src.indexOf('const goAdjacentChannel', start));
  const resetAt = block.indexOf('userPausedRef.current = false;');
  const branchAt = block.indexOf('if (isEmbedStream) {');
  assert.ok(resetAt > 0 && branchAt > 0 && resetAt < branchAt,
    'reset antes do ramo embed = vale p/ todos os servidores');
  assert.ok(block.includes('setIsPlaying(true);'));
  assert.ok(block.includes('setEmbedSuspended(false);'));
});

test('item9: keydown depende de isEmbedStream/embedSuspended/isFullscreen', () => {
  const src = read('src/components/LivePlayerModal.tsx');
  const deps = src.match(/\}, \[currentIndex, allChannels[^\]]*\]\);/);
  assert.ok(deps, 'deps do keydown encontradas');
  for (const dep of ['isEmbedStream', 'embedSuspended', 'isFullscreen']) {
    assert.ok(deps[0].includes(dep), `dep ${dep}`);
  }
});

test('item9: isPlaying só com vídeo tocando; retry mudo respeita a pausa', () => {
  const src = read('src/components/LivePlayerModal.tsx');
  assert.ok(src.includes('setIsPlaying(!v.paused);'), 'watchdog inicial');
  assert.ok(src.includes('if (!video.paused) setIsPlaying(true);'),
    'timeupdate/playing/play() resolvido');
  const guards = src.match(/if \(userPausedRef\.current(?: \|\| err\?\.name !== 'NotAllowedError')?\) (?:return|\{ clearLoadingState\(\); return; \})/g) || [];
  assert.ok(guards.length >= 3,
    `retry mudo guardado nos 3 caminhos (manifesto/nativo/watchdog), achados: ${guards.length}`);
});
