const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');

async function loadService() {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, 'server/services/youtubeTrailer.ts')],
    bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false,
    plugins: [{
      name: 'stub-http',
      setup(build) {
        build.onResolve({ filter: /utils\/httpSecurity$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export async function readTextWithCap(res){ return { text: await res.text(), exceeded: false }; }',
        }));
      },
    }],
  });
  const virtualName = path.join(ROOT, 'tests', 'virtual-youtube-trailer.cjs');
  const m = new Module(virtualName, module);
  m.filename = virtualName; m.paths = module.paths;
  m._compile(out.outputFiles[0].text, virtualName);
  return m.exports;
}

const identity = {
  type: 'movie',
  localizedTitle: 'Em Nome de Outro',
  originalTitle: 'En nombre de otro',
  alternativeTitles: ['Proxies'],
  year: 2026,
  originalLanguage: 'es',
  originCountries: ['ES'],
  officialNames: ['Netflix'],
};

const candidate = (overrides = {}) => ({
  key: 'AUjuS7oBlh8',
  title: 'Em Nome de Outro | Trailer oficial | Netflix',
  channelName: 'Netflix Brasil',
  channelHandle: 'netflixbrasil',
  verified: true,
  durationSec: 132,
  ...overrides,
});

test('youtube oficial: caso Em Nome de Outro entra PT-BR mesmo sem "dublado" no título', async () => {
  const { selectOfficialPortugueseTrailers } = await loadService();
  const selected = selectOfficialPortugueseTrailers([
    candidate({
      key: 'RgdImefDfS4',
      channelName: 'Netflix Portugal',
      channelHandle: 'netflixportugalofficial',
    }),
    candidate(),
    candidate({
      key: 'drVqSxPSa6w',
      title: 'PROXIES | Official Trailer | Netflix',
      channelName: 'Netflix',
      channelHandle: 'netflix',
    }),
  ], identity);
  assert.equal(selected[0].key, 'AUjuS7oBlh8');
  assert.equal(selected[0].locale, 'pt-BR');
  assert.equal(selected[0].isDubbed, false, 'canal BR prova locale, não promete dublagem sem marcador');
  assert.equal(selected[1].locale, 'pt-PT');
  assert.equal(selected.length, 2, 'trailer em inglês do canal global não entra na reserva PT');
});

test('youtube oficial: canal não oficial, sequência vizinha e reaction são rejeitados', async () => {
  const { selectOfficialPortugueseTrailers } = await loadService();
  const selected = selectOfficialPortugueseTrailers([
    candidate({ key: 'AAAAAAAAAAA', channelName: 'Netflix Brasil Fã', channelHandle: 'netflixbrasilfa' }),
    candidate({ key: 'BBBBBBBBBBB', title: 'Em Nome de Outro 2 | Trailer oficial | Netflix' }),
    candidate({ key: 'CCCCCCCCCCC', title: 'Em Nome de Outro | Trailer oficial reaction' }),
    candidate({ key: 'DDDDDDDDDDD', title: 'Outro Filme | Trailer dublado', channelHandle: 'netflixbrasil' }),
    candidate({ key: 'EEEEEEEEEEE', durationSec: 3600 }),
  ], identity);
  assert.deepEqual(selected, []);
});

test('youtube oficial: distribuidora verificada da obra entra; verificado estranho não', async () => {
  const { selectOfficialPortugueseTrailers } = await loadService();
  const film = {
    type: 'movie',
    localizedTitle: 'Cidade Invisível',
    originalTitle: 'Invisible City',
    year: 2026,
    officialNames: ['Paris Filmes'],
  };
  const selected = selectOfficialPortugueseTrailers([
    candidate({
      key: 'FFFFFFFFFFF',
      title: 'Cidade Invisível - Trailer Dublado',
      channelName: 'Paris Filmes',
      channelHandle: 'parisfilmesoficial',
    }),
    candidate({
      key: 'GGGGGGGGGGG',
      title: 'Cidade Invisível - Trailer Dublado',
      channelName: 'Cinema Total',
      channelHandle: 'cinematotal',
    }),
  ], film);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].key, 'FFFFFFFFFFF');
  assert.equal(selected[0].locale, 'pt-BR');
  assert.equal(selected[0].isDubbed, true);
});

test('youtube oficial: série/anime por título original dublado e temporada', async () => {
  const { selectOfficialPortugueseTrailers } = await loadService();
  const anime = {
    type: 'tv',
    localizedTitle: 'Diários de uma Apotecária',
    originalTitle: 'Kusuriya no Hitorigoto',
    officialNames: ['Crunchyroll'],
  };
  const selected = selectOfficialPortugueseTrailers([
    candidate({
      key: 'HHHHHHHHHHH',
      title: 'Kusuriya no Hitorigoto | Trailer Dublado | Crunchyroll Brasil',
      channelName: 'Crunchyroll Brasil',
      channelHandle: 'crunchyrollbrasil',
    }),
    candidate({
      key: 'IIIIIIIIIII',
      title: 'Diários de uma Apotecária: Temporada 2 | Trailer oficial | Crunchyroll',
      channelName: 'Crunchyroll Brasil',
      channelHandle: 'crunchyrollbrasil',
    }),
  ], anime);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].key, 'HHHHHHHHHHH', 'sem temporada específica vem primeiro');
  assert.equal(selected[0].isDubbed, true);
});

test('youtube oficial: parser lê ytInitialData sem executar o HTML', async () => {
  const { parseYoutubeSearchHtml, buildYoutubeTrailerQueries } = await loadService();
  const data = {
    contents: [{
      videoRenderer: {
        videoId: 'AUjuS7oBlh8',
        title: { runs: [{ text: 'Em Nome de Outro | Trailer oficial | Netflix' }] },
        ownerText: {
          runs: [{
            text: 'Netflix Brasil',
            navigationEndpoint: { browseEndpoint: { browseId: 'UCx', canonicalBaseUrl: '/@netflixbrasil' } },
          }],
        },
        ownerBadges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_VERIFIED' } }],
        lengthText: { simpleText: '2:12' },
      },
    }],
  };
  const html = `<script>var ytInitialData = ${JSON.stringify(data)};</script>`;
  const parsed = parseYoutubeSearchHtml(html);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].channelHandle, 'netflixbrasil');
  assert.equal(parsed[0].verified, true);
  assert.equal(parsed[0].durationSec, 132);
  assert.deepEqual(buildYoutubeTrailerQueries(identity), [
    '"Em Nome de Outro" trailer oficial',
    '"En nombre de otro" trailer dublado',
    '"Proxies" trailer dublado',
  ]);
});

test('youtube oficial: fetch para no PT-BR e falha de rede é transitória', async () => {
  const { fetchOfficialPortugueseTrailers } = await loadService();
  const data = {
    contents: [{
      videoRenderer: {
        videoId: 'AUjuS7oBlh8',
        title: { runs: [{ text: 'Em Nome de Outro | Trailer oficial | Netflix' }] },
        ownerText: {
          runs: [{
            text: 'Netflix Brasil',
            navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@netflixbrasil' } },
          }],
        },
        ownerBadges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_VERIFIED' } }],
        lengthText: { simpleText: '2:12' },
      },
    }],
  };
  let searchCalls = 0;
  const ok = await fetchOfficialPortugueseTrailers(identity, async (url) => {
    if (String(url).includes('/oembed')) return new Response('{}', { status: 200 });
    searchCalls += 1;
    return new Response(`<script>var ytInitialData = ${JSON.stringify(data)};</script>`, { status: 200 });
  });
  assert.equal(searchCalls, 1, 'PT-BR trailer na 1ª consulta não gasta as outras buscas');
  assert.equal(ok.results[0].locale, 'pt-BR');
  assert.equal(ok.transientFailure, false);

  const failed = await fetchOfficialPortugueseTrailers(identity, async () => {
    throw new Error('rede');
  });
  assert.deepEqual(failed.results, []);
  assert.equal(failed.transientFailure, true);
});

test('youtube oficial: rota deriva identidade do TMDB, tem cache e limiter', () => {
  const route = fs.readFileSync(path.join(ROOT, 'server/routes/trailerRoutes.ts'), 'utf8');
  assert.match(route, /\/api\/trailer-youtube-pt/);
  assert.match(route, /append_to_response: "watch\/providers,alternative_titles"/);
  assert.match(route, /POSITIVE_TTL_MS = 7 \* 24/);
  assert.match(route, /TRANSIENT_TTL_MS = 60 \* 1000/);
  const server = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8');
  assert.match(server, /trailerRouter/);
  assert.match(server, /"\/trailer-youtube-pt"/);
});
