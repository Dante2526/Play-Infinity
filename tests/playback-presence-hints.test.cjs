/**
 * Hints listed/dub sem rede nova (itens 1/2): presença registrada a partir de
 * evidência já paga (discovery Streamberry, probe de health) alimenta
 * getPlaybackCataloguePresence; AnimesDigital via payload do SQLite;
 * Vidara extraído dos players da discovery (Lulu removido); transitório de lookup
 * vira unknown, nunca unavailable.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let api;
before(async () => {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: {
      contents: `export * from './server/services/catalogueSources'; export * from './server/services/playbackHealth'; export * from './server/services/streamberryResolver'; export * from './server/services/playbackChecks';`,
      loader: 'ts', resolveDir: root,
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
  });
  const filename = path.join(root, 'tests/virtual-presence-hints.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  api = compiled.exports;
});

test('presença registrada vira hint listed (Vidara/Watch via probe) sem rede', () => {
  api.recordPlaybackPresence(990001, 1, 2, 'srv_vidara', { audioPriority: 0, warm: true });
  api.recordPlaybackPresence(990001, 1, 2, 'srv_lulu', { audioPriority: 0, warm: true });
  api.recordPlaybackPresence(990001, 1, 2, 'srv_watchplay', { audioPriority: 0 });
  const hints = api.getPlaybackCataloguePresence(990001, 1, 2);
  assert.equal(hints.srv_vidara.listed, true);
  assert.equal(hints.srv_vidara.audioPriority, 0, 'dublado PT-BR');
  assert.equal(hints.srv_vidara.warm, true, 'mídia verificada por probe é warm de verdade');
  assert.equal(hints.srv_watchplay.listed, true);
  assert.equal(hints.srv_watchplay.warm, false, 'presença sem mídia verificada não é warm');
  // Outro episódio não herda a presença.
  assert.equal(api.getPlaybackCataloguePresence(990001, 1, 3).srv_vidara, undefined);
  // Lulu removido: presença nunca registra, mesmo com evidência quente.
  assert.equal(hints.srv_lulu, undefined);
  // Chave fora da allowlist/blacklist nunca registra.
  api.recordPlaybackPresence(990001, 1, 2, 'srv_superflix', { audioPriority: 0 });
  assert.equal(api.getPlaybackCataloguePresence(990001, 1, 2).srv_superflix, undefined);
});

test('unavailable definitivo limpa a presença; TTL vencido não lista', () => {
  api.recordPlaybackPresence(990002, undefined, undefined, 'srv_vip', { audioPriority: 0, warm: true });
  assert.equal(api.getPlaybackCataloguePresence(990002).srv_vip.listed, true);
  api.clearPlaybackPresence(990002, undefined, undefined, 'srv_vip');
  assert.equal(api.getPlaybackCataloguePresence(990002).srv_vip, undefined);
  api.recordPlaybackPresence(990002, undefined, undefined, 'srv_vip', { audioPriority: 0, ttlMs: 1000, verifiedAt: Date.now() - 5000 });
  assert.equal(api.getPlaybackCataloguePresence(990002).srv_vip, undefined, 'evidência velha não ressuscita');
});

test('presença registrada não sobrescreve fileIds de catálogo e só melhora áudio/warm', () => {
  // Sem catálogo pro id de teste, mixdrop entra só pela presença, sem fileIds.
  api.recordPlaybackPresence(990003, undefined, undefined, 'srv_mixdrop', { audioPriority: 2 });
  const hints = api.getPlaybackCataloguePresence(990003);
  assert.equal(hints.srv_mixdrop.listed, true);
  assert.deepEqual(hints.srv_mixdrop.fileIds, []);
  assert.equal(hints.srv_mixdrop.warm, false, 'fileId/presença sem mídia verificada não é warm');
  // Registro posterior dublado melhora a prioridade (PT-BR primeiro).
  api.recordPlaybackPresence(990003, undefined, undefined, 'srv_mixdrop', { audioPriority: 0 });
  assert.equal(api.getPlaybackCataloguePresence(990003).srv_mixdrop.audioPriority, 0);
});

test('Vidara extraído dos players da discovery Streamberry (dub>unknown>leg); Lulu ignorado', () => {
  const hints = api.streamberryPresenceHints([
    { serverName: 'Vidara', embedUrl: 'https://czzbgnw.com/e/abc', audio: 'leg' },
    { serverName: 'Vidara', embedUrl: 'https://czzbgnw.com/e/def', audio: 'dub' },
    { serverName: 'Lulu', embedUrl: 'https://lplaygo.com/e/ghi', audio: 'unknown' },
    { serverName: 'Byse', embedUrl: 'https://bysebuho.com/e/jkl', audio: 'dub' },
  ]);
  assert.deepEqual(hints, {
    srv_vidara: { audioPriority: 0 },
  }, 'Lulu removido não entra; Byse não entra aqui');
  // Desconhecido nunca é rotulado dublado (prioridade 1, não 0).
  assert.deepEqual(
    api.streamberryPresenceHints([{ serverName: 'Vidara', embedUrl: 'https://czzbgnw.com/e/xyz', audio: 'unknown' }]),
    { srv_vidara: { audioPriority: 1 } },
  );
  assert.deepEqual(api.streamberryPresenceHints([]), {});
});

test('hint AnimesDigital do payload SQLite: dub/leg por episódio, só streamUrl válido', () => {
  assert.deepEqual(
    api.anidigitalPresenceHint({ dub: { streamUrl: 'https://cdn.example.com/a.m3u8' }, leg: { streamUrl: 'https://cdn.example.com/b.m3u8' } }),
    { audioPriority: 0, warm: true },
  );
  assert.deepEqual(
    api.anidigitalPresenceHint({ leg: { streamUrl: 'https://cdn.example.com/b.m3u8' } }),
    { audioPriority: 2, warm: true },
  );
  assert.equal(api.anidigitalPresenceHint({ dub: { slug: 'sem-url' } }), null);
  assert.equal(api.anidigitalPresenceHint({ dub: { streamUrl: 'http://cdn.example.com/a.m3u8' } }), null);
  assert.equal(api.anidigitalPresenceHint(null), null);
});

test('falha de lookup: 404/410 unavailable, transitório (502/429/timeout) unknown', () => {
  assert.equal(api.lookupFailureHealth(404).state, 'unavailable');
  assert.equal(api.lookupFailureHealth(410).state, 'unavailable');
  for (const status of [400, 403, 429, 500, 502, 503, null, undefined]) {
    assert.equal(api.lookupFailureHealth(status).state, 'unknown', `status ${status} é transitório`);
  }
  assert.equal(api.lookupFailureHealth(502).reason, 'upstream_502');
});

test('peek integra hints de 1ª abertura: Streamberry/VIP cacheados listam sem rede nova', async () => {
  const nativeFetch = global.fetch;
  const series = {
    title: 'Serie Peek', tmdbId: 990010, type: 'tv',
    seasons: [{ seasonNumber: 1, episodes: [
      { episodeNumber: 1, players: [{ serverName: 'VIDARA DUB', embedUrl: 'https://czzbgnw.com/e/PK1', audioType: 'DUBLADO', isActive: true }] },
    ] }],
  };
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/v1/series/')) return new Response(JSON.stringify(series), { status: 200 });
    if (u.includes('/api/myembed-stream')) return new Response('var hlsUrl = "https://cdn.example/master.m3u8";');
    return new Response('Not Found', { status: 404 });
  };
  try {
    await api.fetchStreamberryPlayers({ id: 990010, type: 'tv', season: 1, episode: 1, name: 'Serie Peek' });
    assert.equal(await api.checkVipSeason(990010, 1), true);
  } finally {
    global.fetch = () => { throw new Error('hints fizeram fetch'); };
  }
  try {
    const hints = api.getPlaybackCataloguePresence(990010, 1, 1, 'Serie Peek');
    assert.equal(hints.srv_vidara.listed, true, 'Vidara do catálogo cacheado lista na 1ª abertura');
    assert.equal(hints.srv_vidara.audioPriority, 0);
    assert.equal(hints.srv_vidara.warm, false, 'player em catálogo não é stream resolvido');
    assert.equal(hints.srv_vip.listed, true, 'VIP verificado lista sem probe novo');
    assert.equal(hints.srv_vip.audioPriority, 1, 'presença VIP sem prova de áudio não afirma dublado (A1/B1)');
    // Sem nome, peek Streamberry não roda (chave inclui título).
    assert.equal(api.getPlaybackCataloguePresence(990010, 1, 1).srv_vidara, undefined);
    // Episódio sem player no catálogo não herda o hint.
    assert.equal(api.getPlaybackCataloguePresence(990010, 1, 2, 'Serie Peek').srv_vidara, undefined);
  } finally { global.fetch = nativeFetch; api.clearStreamberryCache(); }
});

test('Saimo só-legendado é prioridade 2 nas variantes (guarda de fonte)', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(require('node:path').join(__dirname, '..', 'server/services/catalogueSources.ts'), 'utf8');
  assert.doesNotMatch(src, /hasDub \? 0 : 1/, 'legendado nunca é prioridade 1/desconhecido');
  // 3 ocorrências literais: srv_saimo (título), hint AnimesDigital e hint MeusAnimes.
  // HLS/MP4 agora são POR VARIANTE (saimoVariantAudioPriorities):
  // dublado só numa variante não rotula a outra, variante ausente é
  // null (não lista) e só-legendado segue prioridade 2.
  assert.equal((src.match(/audioPriority: hasDub \? 0 : 2/g) || []).length, 3, 'srv_saimo + anidigital + meusanimes');
  assert.match(src, /const variantAudio = saimoVariantAudioPriorities\(dubUrls, legUrls\)/);
  assert.match(src, /if \(variantAudio\.hls !== null\) \{\s*result\.srv_saimo_hls = \{ audioPriority: variantAudio\.hls/);
  assert.match(src, /if \(variantAudio\.mp4 !== null\) \{\s*result\.srv_saimo_mp4 = \{ audioPriority: variantAudio\.mp4/);
  assert.match(src, /if \(\(legUrls \|\| \[\]\)\.some\(\(u\) => isHlsUrl\(u\) === isHls\)\) return 2;/);
});
