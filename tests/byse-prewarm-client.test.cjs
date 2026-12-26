const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

// Itens 5 e 7 das melhorias Byse (cliente): memória de aquecido ~2h,
// prioridades (background < low < high) e seleção do top da Home.
// Fetch é sempre mockado — nenhum stream é acessado.

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/services/bysePrewarm.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const nativeFetch = global.fetch;
const nativeNow = Date.now;
let api;
let calls;

function freshModule() {
  const m = new Module(__filename + '.fixture', module);
  m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
  return m.exports;
}

// Fetch controlável: cada chamada fica pendente até resolveCall(i).
function mockFetch() {
  calls = [];
  global.fetch = (url, options) => new Promise((resolve, reject) => {
    calls.push({ url: String(url), signal: options.signal, resolve, reject });
  });
}
const okResponse = () => ({ ok: true, json: async () => ({ success: true, fileId: 'file-1' }) });

beforeEach(() => { api = freshModule(); mockFetch(); });
afterEach(() => { global.fetch = nativeFetch; Date.now = nativeNow; });

test('memória de aquecido dura ~2h (margem sobre o cache de 2h30 do servidor)', async () => {
  assert.equal(api.BYSE_PREWARM_TTL_MS, 2 * 60 * 60 * 1000);
  const t0 = nativeNow();
  Date.now = () => t0;
  const first = api.triggerBysePrewarm({ id: 10, type: 'movie', name: 'A', debounceMs: 0, priority: 'low' });
  await tick();
  assert.equal(calls.length, 1);
  calls[0].resolve(okResponse());
  assert.equal(await first, 'warmed');

  Date.now = () => t0 + 119 * 60 * 1000; // 1h59 depois: ainda quente, sem nova requisição
  assert.equal(await api.triggerBysePrewarm({ id: 10, type: 'movie', debounceMs: 0 }), 'warmed');
  assert.equal(calls.length, 1);

  Date.now = () => t0 + 121 * 60 * 1000; // 2h01 depois: expirou, aquece de novo
  const again = api.triggerBysePrewarm({ id: 10, type: 'movie', debounceMs: 0 });
  await tick();
  assert.equal(calls.length, 2);
  calls[1].resolve(okResponse());
  assert.equal(await again, 'warmed');
});

test('hover (low) não aborta prewarm high em andamento — é descartado', async () => {
  const nextEp = api.triggerBysePrewarm({ id: 20, type: 'tv', season: 1, episode: 8, debounceMs: 0, priority: 'high' });
  await tick();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /id=20/);
  assert.match(calls[0].url, /e=8/);

  const hover = api.triggerBysePrewarm({ id: 30, type: 'movie', debounceMs: 0, priority: 'low' });
  assert.equal(await hover, 'discarded');
  await tick();
  assert.equal(calls.length, 1, 'hover descartado não gera requisição');
  assert.equal(calls[0].signal.aborted, false, 'high segue intacto');

  calls[0].resolve(okResponse());
  assert.equal(await nextEp, 'warmed');
});

test('hover (low) também não cancela high ainda no debounce', async () => {
  const nextEp = api.triggerBysePrewarm({ id: 20, type: 'tv', season: 1, episode: 8, debounceMs: 30, priority: 'high' });
  const hover = api.triggerBysePrewarm({ id: 30, type: 'movie', debounceMs: 0, priority: 'low' });
  assert.equal(await hover, 'discarded');
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /id=20/);
  calls[0].resolve(okResponse());
  assert.equal(await nextEp, 'warmed');
});

test('high preempta low em andamento (próximo episódio vence hover)', async () => {
  const hover = api.triggerBysePrewarm({ id: 30, type: 'movie', debounceMs: 0, priority: 'low' });
  await tick();
  assert.equal(calls.length, 1);

  const nextEp = api.triggerBysePrewarm({ id: 20, type: 'tv', season: 1, episode: 8, debounceMs: 0, priority: 'high' });
  assert.equal(await hover, 'aborted');
  assert.equal(calls[0].signal.aborted, true);
  await tick();
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /id=20/);
  calls[1].resolve(okResponse());
  assert.equal(await nextEp, 'warmed');
});

test('hover mais novo aborta hover anterior (comportamento histórico, 1 inflight)', async () => {
  const first = api.triggerBysePrewarm({ id: 30, type: 'movie', debounceMs: 0, priority: 'low' });
  await tick();
  const second = api.triggerBysePrewarm({ id: 31, type: 'movie', debounceMs: 0, priority: 'low' });
  assert.equal(await first, 'aborted');
  assert.equal(calls[0].signal.aborted, true);
  await tick();
  assert.equal(calls.length, 2);
  calls[1].resolve(okResponse());
  assert.equal(await second, 'warmed');
});

test('background (Home) não compete: descartado com low ativo e preemptado por low no debounce', async () => {
  const hover = api.triggerBysePrewarm({ id: 30, type: 'movie', debounceMs: 0, priority: 'low' });
  await tick();
  const home = api.triggerBysePrewarm({ id: 40, type: 'movie', debounceMs: 0, priority: 'background' });
  assert.equal(await home, 'discarded');
  assert.equal(calls[0].signal.aborted, false);
  calls[0].resolve(okResponse());
  assert.equal(await hover, 'warmed');

  // Background ainda no debounce perde para hover que chega depois.
  const homePending = api.triggerBysePrewarm({ id: 41, type: 'movie', debounceMs: 40, priority: 'background' });
  const hover2 = api.triggerBysePrewarm({ id: 32, type: 'movie', debounceMs: 0, priority: 'low' });
  assert.equal(await homePending, 'aborted');
  await tick();
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /id=32/);
  calls[1].resolve(okResponse());
  assert.equal(await hover2, 'warmed');
});

test('cancelBysePrewarm (mouseLeave/cleanup) nunca cancela high', async () => {
  const nextEp = api.triggerBysePrewarm({ id: 20, type: 'tv', season: 1, episode: 8, debounceMs: 20, priority: 'high' });
  api.cancelBysePrewarm(false);
  api.cancelBysePrewarm(true);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(calls.length, 1, 'high pendente sobrevive ao cancel');
  api.cancelBysePrewarm(true);
  assert.equal(calls[0].signal.aborted, false, 'high inflight sobrevive ao cancel com abort');
  calls[0].resolve(okResponse());
  assert.equal(await nextEp, 'warmed');

  const hoverPending = api.triggerBysePrewarm({ id: 33, type: 'movie', debounceMs: 40, priority: 'low' });
  api.cancelBysePrewarm(false);
  assert.equal(await hoverPending, 'aborted');
});

test('mesmo item: join sem duplicar e eleva prioridade do pendente', async () => {
  const hover = api.triggerBysePrewarm({ id: 20, type: 'tv', season: 1, episode: 8, debounceMs: 25, priority: 'low' });
  const nextEp = api.triggerBysePrewarm({ id: 20, type: 'tv', season: 1, episode: 8, debounceMs: 0, priority: 'high' });
  // Com o pendente elevado a high, outro hover é descartado em vez de preemptar.
  const other = api.triggerBysePrewarm({ id: 30, type: 'movie', debounceMs: 0, priority: 'low' });
  assert.equal(await other, 'discarded');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls.length, 1, 'uma única requisição para o mesmo episódio');
  calls[0].resolve(okResponse());
  assert.equal(await hover, 'warmed');
  assert.equal(await nextEp, 'warmed');
});

test('falha do resolve não marca como aquecido (retry só após o backoff)', async () => {
  const t0 = nativeNow();
  Date.now = () => t0;
  const attempt = api.triggerBysePrewarm({ id: 50, type: 'movie', debounceMs: 0, priority: 'low' });
  await tick();
  calls[0].resolve({ ok: true, json: async () => ({ success: false }) });
  assert.equal(await attempt, 'failed');
  assert.equal(await api.triggerBysePrewarm({ id: 50, type: 'movie', debounceMs: 0, priority: 'low' }), 'failed');
  assert.equal(calls.length, 1, 'dentro do backoff não re-dispara');
  Date.now = () => t0 + 31 * 1000;
  const retry = api.triggerBysePrewarm({ id: 50, type: 'movie', debounceMs: 0, priority: 'low' });
  await tick();
  assert.equal(calls.length, 2);
  calls[1].resolve(okResponse());
  assert.equal(await retry, 'warmed');
});

test('seleção do top da Home: hero + fileira principal, máx. 3, dedupe e filtros', () => {
  const candidates = api.selectHomeBysePrewarmCandidates({
    heroItems: [
      { id: 100, tmdbId: 100, title: 'HERO', type: 'series' },
      { id: 101, tmdbId: 101, title: 'HERO 2', type: 'movie' },
    ],
    rowItems: [
      { id: 100, tmdbId: 100, title: 'HERO (repetido na fileira)', type: 'series' },
      { id: 200, tmdbId: 200, title: 'FILME TOP', type: 'movie' },
      { id: 300, tmdbId: 300, title: 'SÉRIE TOP', type: 'series' },
      { id: 400, tmdbId: 400, title: 'QUARTO', type: 'movie' },
    ],
    historyItems: [
      { tmdbId: 100, mediaType: 'series', season: 2, episodeNumber: 5 },
    ],
    limit: 3,
  });
  assert.deepEqual(
    candidates.map((c) => [c.id, c.type, c.season, c.episode]),
    [
      [100, 'tv', 2, 5], // hero série usa episódio do histórico
      [200, 'movie', undefined, undefined],
      [300, 'tv', 1, 1], // sem histórico: S1E1
    ],
  );
});

test('seleção da Home ignora live/anime/sem tmdbId e preenche com a fileira sem hero', () => {
  const candidates = api.selectHomeBysePrewarmCandidates({
    heroItems: [],
    rowItems: [
      { id: 1, tmdbId: 1, title: 'CANAL', type: 'live' },
      { id: 2, tmdbId: 2, title: 'ANIME', type: 'series', isAnime: true },
      { id: 3, title: 'SEM TMDB', type: 'movie' },
      { id: 4, tmdbId: 4, title: 'OK', type: 'movie' },
    ],
    historyItems: [],
  });
  assert.deepEqual(candidates.map((c) => c.id), [4]);
});

test('SmartTV fraco / saveData ficam fora do prewarm especulativo da Home', () => {
  assert.equal(api.shouldSkipHomeBysePrewarm({ userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5)' }), true);
  assert.equal(api.shouldSkipHomeBysePrewarm({ userAgent: 'Mozilla/5.0 (Web0S; Linux/SmartTV)' }), true);
  assert.equal(api.shouldSkipHomeBysePrewarm({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130' }), false);
  assert.equal(api.shouldSkipHomeBysePrewarm({ userAgent: 'Mozilla/5.0 (iPhone) Safari/604', saveData: true }), true);
  assert.equal(api.shouldSkipHomeBysePrewarm({}), false);
});

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('fiação das prioridades nos chamadores', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  // 5 ocorrências: helper coalescido abertura+seletor = high; próximo episódio = high
  // nos dois ramos mutuamente exclusivos (provedor atual via
  // triggerNextEpisodePrewarm OU Byse via triggerBysePrewarm), tanto no
  // prewarm antecipado quanto no aquecimento perto do fim
  // (warmNextEpisodeSource, transição padrão Netflix).
  assert.equal((modal.match(/priority: 'high'/g) || []).length, 5, 'próximo episódio (2 ramos x2 momentos) + helper coalescido abertura/seletor = high');
  assert.match(modal, /const warmNextEpisodeSource =[\s\S]*?triggerNextEpisodePrewarm\(\{[^}]*priority: 'high'/);
  assert.match(modal, /const warmNextEpisodeSource =[\s\S]*?triggerBysePrewarm\(\{[^}]*priority: 'high'/);
  assert.match(read('src/components/ContentRow.tsx'), /priority: "low"/);
  // Detalhes: candidates-first (item 3) — o 'low' mora no orquestrador
  // (Byse ou provedor primário), nunca mais Byse cego na página.
  assert.ok(!read('src/pages/DetailsPage.tsx').includes('triggerBysePrewarm'));
  assert.equal((read('src/services/detailsPrewarm.ts').match(/priority: 'low'/g) || []).length, 2);
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /priority: 'low'/, 'Continuar Assistindo #1 = low');
  assert.match(home, /priority: 'background'/, 'top da Home = background');
});

test('fiação do item 5 na Home: idle, seleção limitada e gate de SmartTV', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /selectHomeBysePrewarmCandidates\(\{/);
  assert.match(home, /limit: 3/);
  assert.match(home, /requestIdleCallback/);
  assert.match(home, /shouldSkipHomeBysePrewarm\(\{/);
  assert.match(home, /isOverlayActive/);
  const service = read('src/services/bysePrewarm.ts');
  assert.match(service, /BYSE_PREWARM_TTL_MS = 2 \* 60 \* 60 \* 1000/);
  assert.ok(!/20 \* 60 \* 1000/.test(service), 'TTL antigo de 20min removido');
});

test('404 definitivo entra no cache negativo: hover repetido não re-dispara byse-resolve', async () => {
  assert.equal(api.BYSE_PREWARM_NEGATIVE_TTL_MS, 10 * 60 * 1000);
  const first = api.triggerBysePrewarm({ id: 15260, type: 'tv', season: 7, episode: 25, debounceMs: 0, priority: 'low' });
  await tick();
  assert.equal(calls.length, 1);
  calls[0].resolve({ ok: false, status: 404, json: async () => ({ success: false, reason: 'byse_no_source' }) });
  assert.equal(await first, 'failed');
  assert.equal(await api.triggerBysePrewarm({ id: 15260, type: 'tv', season: 7, episode: 25, debounceMs: 0, priority: 'low' }), 'failed');
  await tick();
  assert.equal(calls.length, 1, 'segundo hover usa o cache negativo, sem nova requisição');
});

test('502 entra no backoff: repetição imediata não re-dispara; após 30s tenta e sucesso limpa', async () => {
  assert.deepEqual(api.BYSE_PREWARM_FAILURE_BACKOFF_MS, [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000]);
  const t0 = nativeNow();
  Date.now = () => t0;
  const first = api.triggerBysePrewarm({ id: 131631, type: 'movie', name: 'Jogos Vorazes', debounceMs: 0, priority: 'low' });
  await tick();
  calls[0].resolve({ ok: false, status: 502, json: async () => ({ success: false }) });
  assert.equal(await first, 'failed');
  // Dezenas de hover/efeito no mesmo título: nenhuma requisição nova.
  for (let i = 0; i < 20; i++) {
    assert.equal(await api.triggerBysePrewarm({ id: 131631, type: 'movie', debounceMs: 0, priority: 'low' }), 'failed');
  }
  await tick();
  assert.equal(calls.length, 1, 'backoff segura o loop de 502');
  Date.now = () => t0 + 31 * 1000;
  const second = api.triggerBysePrewarm({ id: 131631, type: 'movie', debounceMs: 0, priority: 'low' });
  await tick();
  assert.equal(calls.length, 2, 'janela vencida tenta de verdade');
  calls[1].resolve(okResponse());
  assert.equal(await second, 'warmed');
});

test('prewarm envia prewarm=1 e trata HTTP 200 unavailable sem poluir console com 502/404', async () => {
  const t0 = nativeNow();
  Date.now = () => t0;
  const first = api.triggerBysePrewarm({ id: 969681, type: 'movie', name: 'Homem-Aranha', debounceMs: 0, priority: 'background' });
  await tick();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /prewarm=1/);
  calls[0].resolve({ ok: true, status: 200, json: async () => ({ success: false, prewarm: true, unavailable: true, noSource: false, reason: 'byse_resolution_failed' }) });
  assert.equal(await first, 'failed');
  // Backoff de 30s segura nova chamada imediata mesmo vindo HTTP 200
  assert.equal(await api.triggerBysePrewarm({ id: 969681, type: 'movie', debounceMs: 0, priority: 'background' }), 'failed');
  await tick();
  assert.equal(calls.length, 1);

  // noSource=true com HTTP 200 entra no cache negativo definitivo (10 min)
  const second = api.triggerBysePrewarm({ id: 126027, type: 'tv', season: 1, episode: 1, debounceMs: 0, priority: 'background' });
  await tick();
  calls[1].resolve({ ok: true, status: 200, json: async () => ({ success: false, prewarm: true, unavailable: true, noSource: true, reason: 'byse_no_source' }) });
  assert.equal(await second, 'failed');
  Date.now = () => t0 + 5 * 60 * 1000;
  assert.equal(await api.triggerBysePrewarm({ id: 126027, type: 'tv', season: 1, episode: 1, debounceMs: 0, priority: 'background' }), 'failed');
  assert.equal(calls.length, 2, 'noSource=true segura por 10min');
});
