/**
 * Testes do modo live em memória do Saimo VOD (saimoLiveResolver.ts):
 * - Parse de indice.txt, fichas.txt, filmes-<LETRA>.txt e series-<LETRA>-<p>.txt
 * - Resolução ao vivo de filme e episódio por letra (sem baixar catálogo inteiro)
 * - Circuit-breaker rápido em 522/HTML de erro
 * - Rejeição de URLs na blacklist e hosts privados em SAIMO_VOD_BASE_URL
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');

async function compile() {
  const output = await esbuild.build({
    stdin: {
      contents: `export * from './server/services/saimoLiveResolver';`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-saimo-live.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

const INDICE_FIXTURE = [
  'base: 0 https://embedplayer2.xyz/movie/',
  'base: 1 https://embedplayer2.xyz/series/',
  '#\t1\t0',
  'I\t2\t0',
  'R\t0\t2',
].join('\n');

const FICHAS_FIXTURE = [
  'capa: https://image.tmdb.org/t/p/w342',
  'f\tInterestelar (2014)\t157336',
  's\tRound 6\t93405',
].join('\n');

const FILMES_I_FIXTURE = [
  'Interestelar (2014)\tdub=0:157336,https://embedplayer2.xyz/hls/157336/master.txt\tleg=0:157336-leg',
  'Outro Filme\tdub=https://superflixapi.top/blocked.mp4',
].join('\n');

const SERIES_R_FIXTURE = [
  'Round 6\t2021\t2',
  'Rick and Morty\t2013\t1',
].join('\n');

const SERIES_R_2_FIXTURE = [
  '@Round 6\t2021',
  '1\t1\tdub\t1:93405-s1e1,https://embedplayer2.xyz/hls/93405/s1e1/master.txt',
  '1\t1\tleg\t1:93405-s1e1-leg',
].join('\n');

test('resolveSaimoMovieLive e resolveSaimoEpisodeLive baixam só a letra necessária e mesclam dub/leg', async () => {
  const mod = await compile();
  mod.clearSaimoLiveCache();
  const nativeFetch = global.fetch;
  const fetched = [];
  global.fetch = async (url) => {
    const href = String(url);
    fetched.push(href);
    if (href.endsWith('/indice.txt')) return new Response(INDICE_FIXTURE, { status: 200 });
    if (href.endsWith('/fichas.txt')) return new Response(FICHAS_FIXTURE, { status: 200 });
    if (href.endsWith('/filmes-I.txt')) return new Response(FILMES_I_FIXTURE, { status: 200 });
    if (href.endsWith('/series-R.txt')) return new Response(SERIES_R_FIXTURE, { status: 200 });
    if (href.endsWith('/series-R-2.txt')) return new Response(SERIES_R_2_FIXTURE, { status: 200 });
    return new Response('Not Found', { status: 404 });
  };
  try {
    const movie = await mod.resolveSaimoMovieLive(157336);
    assert.ok(movie);
    assert.equal(movie.source, 'live');
    assert.equal(movie.year, '2014');
    assert.deepEqual(movie.servers.saimo_dub, [
      'https://embedplayer2.xyz/movie/157336.mp4',
      'https://embedplayer2.xyz/hls/157336/master.txt',
    ]);
    assert.deepEqual(movie.servers.saimo_leg, [
      'https://embedplayer2.xyz/movie/157336-leg.mp4',
    ]);

    const ep = await mod.resolveSaimoEpisodeLive(93405, 1, 1);
    assert.ok(ep);
    assert.equal(ep.source, 'live');
    assert.equal(ep.season, 1);
    assert.equal(ep.episode, 1);
    assert.equal(ep.servers.saimo_dub.length, 2);
    assert.equal(ep.servers.saimo_leg.length, 1);

    // Só baixou a peça 2 de series-R (não a peça 1 de Rick and Morty)
    assert.equal(fetched.some((u) => u.endsWith('/series-R-1.txt')), false);
    assert.equal(fetched.some((u) => u.endsWith('/series-R-2.txt')), true);

    // Segunda consulta vem do cache em RAM (0 novos fetches)
    const beforeCount = fetched.length;
    const epCached = await mod.resolveSaimoEpisodeLive(93405, 1, 1);
    assert.equal(epCached?.id, 93405);
    assert.equal(fetched.length, beforeCount);
  } finally {
    global.fetch = nativeFetch;
    mod.clearSaimoLiveCache();
  }
});

test('circuit-breaker do Saimo live abre em 522 e evita atrasar próximas consultas', async () => {
  const mod = await compile();
  mod.clearSaimoLiveCache();
  const nativeFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return new Response('<!DOCTYPE html><title>522: Connection timed out</title>', { status: 522 });
  };
  try {
    const r1 = await mod.resolveSaimoMovieLive(157336);
    assert.equal(r1, null);
    const callsAfterFirst = calls;
    // Já abriu o breaker após 2 falhas (indice.txt + fichas.txt) -> próxima chamada nem bate na rede
    const r2 = await mod.resolveSaimoMovieLive(27205);
    assert.equal(r2, null);
    assert.equal(calls, callsAfterFirst);
  } finally {
    global.fetch = nativeFetch;
    mod.clearSaimoLiveCache();
  }
});

test('SAIMO_VOD_BASE_URL rejeita host privado/HTTP e resolveSaimoStreamUrl bloqueia blacklist', async () => {
  const mod = await compile();
  const prev = process.env.SAIMO_VOD_BASE_URL;
  try {
    process.env.SAIMO_VOD_BASE_URL = 'http://127.0.0.1:8080';
    assert.equal(mod.getSaimoVodBaseUrl(), 'https://filmes-saimo.pages.dev');
    process.env.SAIMO_VOD_BASE_URL = 'https://169.254.169.254/latest';
    assert.equal(mod.getSaimoVodBaseUrl(), 'https://filmes-saimo.pages.dev');
    process.env.SAIMO_VOD_BASE_URL = 'https://custom-saimo.pages.dev/';
    assert.equal(mod.getSaimoVodBaseUrl(), 'https://custom-saimo.pages.dev');

    assert.equal(mod.resolveSaimoStreamUrl('https://superflixapi.top/x.mp4', []), '');
    assert.equal(mod.saimoLetterForTitle('1917'), '#');
    assert.equal(mod.saimoLetterForTitle('Água Negra'), 'A');
  } finally {
    if (prev === undefined) delete process.env.SAIMO_VOD_BASE_URL;
    else process.env.SAIMO_VOD_BASE_URL = prev;
  }
});
