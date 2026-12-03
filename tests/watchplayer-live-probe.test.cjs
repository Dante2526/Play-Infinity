const test = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const path = require('node:path');

function loadVerifyFn() {
  const entry = path.resolve(__dirname, '..', 'server', 'routes', 'encontreiLookup.ts');
  const out = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', '__dirname', out.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
    entry,
    path.dirname(entry)
  );
  return mod.exports.verifyWatchPlayerHtmlHasLiveStream;
}

const verifyWatchPlayerHtmlHasLiveStream = loadVerifyFn();

const SAMPLE_HTML = `<!doctype html><html><head><title>Sweetpea (2024) - T2:E1 - MyPlayer</title></head><body>${' '.repeat(300)}<script>createMyPlayer({container:'#tv-player',url:"https:\\/\\/vid7102402.hclod.qzz.io\\/st\\/_s3_\\/t10\\/218347\\/s2e1\\/playlist.m3u8?md5=abc&expires=999",type:'m3u8'});</script></body></html>`;

test('rejeita casca HTML 200 do WatchPlayer quando playlist.m3u8 retorna 404 (temporada fantasma)', async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ status: 404, ok: false, headers: new Headers(), text: async () => 'Not Found' });
  try {
    assert.equal(await verifyWatchPlayerHtmlHasLiveStream(SAMPLE_HTML, 1000), false);
  } finally {
    global.fetch = origFetch;
  }
});

test('aceita quando playlist.m3u8 retorna 200 com #EXTM3U real', async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    assert.equal(url, 'https://vid7102402.hclod.qzz.io/st/_s3_/t10/218347/s2e1/playlist.m3u8?md5=abc&expires=999');
    return { status: 200, ok: true, headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }), text: async () => '#EXTM3U\n#EXT-X-VERSION:3\n' };
  };
  try {
    assert.equal(await verifyWatchPlayerHtmlHasLiveStream(SAMPLE_HTML, 1000), true);
  } finally {
    global.fetch = origFetch;
  }
});

test('rejeita HTML sem url de stream embutida', async () => {
  const html = `<!doctype html><html><body>${'x'.repeat(400)}</body></html>`;
  assert.equal(await verifyWatchPlayerHtmlHasLiveStream(html, 1000), false);
});
