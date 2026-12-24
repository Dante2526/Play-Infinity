const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const vm = require("node:vm");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const Module = require("node:module");
const esbuild = require("esbuild");
const express = require("express");

const root = path.resolve(__dirname, "..");
let api;
let server;
let base;

function rawGet(urlPath, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(base + urlPath, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  const out = await esbuild.build({
    stdin: {
      contents:
        "export * from './server/utils/playerAssets';export * from './server/utils/playerAbr';",
      loader: "ts",
      resolveDir: root,
    },
    bundle: true,
    platform: "node",
    packages: "external",
    format: "cjs",
    write: false,
  });
  const m = new Module(path.join(root, "tests/virtual-player-assets.cjs"), module);
  m.filename = path.join(root, "tests/virtual-player-assets.cjs");
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;

  const app = express();
  const router = express.Router();
  api.registerPlayerAssetRoutes(router);
  app.use(router);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

test("dependências exatas: artplayer 5.1.7 e hls.js 1.7.2", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.dependencies.artplayer, "5.1.7");
  assert.equal(pkg.dependencies["hls.js"], "1.7.2");
});

test("URLs com versão + hash de conteúdo dos bytes servidos", async () => {
  const cases = [
    [api.HLS_PLAYER_ASSET, /^\/api\/player-assets\/hls-1\.7\.2-([0-9a-f]{20})\.js$/, "node_modules/hls.js/dist/hls.min.js"],
    [api.ARTPLAYER_ASSET, /^\/api\/player-assets\/artplayer-5\.1\.7-([0-9a-f]{20})\.js$/, "node_modules/artplayer/dist/artplayer.js"],
  ];
  for (const [asset, pattern, diskPath] of cases) {
    const match = asset.url.match(pattern);
    assert.ok(match, asset.url);
    const disk = fs.readFileSync(path.join(root, diskPath));
    const hash = crypto.createHash("sha256").update(disk).digest("hex");
    assert.equal(asset.hash, hash);
    assert.equal(match[1], hash.slice(0, 20));

    const res = await rawGet(asset.url);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, disk);
  }
});

test("headers immutable + nosniff + CSP + Vary + ETag; 304 e HEAD", async () => {
  const res = await rawGet(api.HLS_PLAYER_ASSET_URL);
  assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.equal(res.headers.vary, "Accept-Encoding");
  assert.match(res.headers["content-type"], /^application\/javascript/);
  assert.equal(res.headers.etag, `"${api.HLS_PLAYER_ASSET.hash}"`);
  assert.equal(Number(res.headers["content-length"]), res.body.length);
  assert.equal(res.headers["content-encoding"], undefined);

  const notModified = await rawGet(api.HLS_PLAYER_ASSET_URL, {
    "if-none-match": res.headers.etag,
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);
  assert.equal(notModified.headers["cache-control"], "public, max-age=31536000, immutable");

  const head = await rawGet(api.ARTPLAYER_ASSET_URL, {}, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers["content-length"]), api.ARTPLAYER_ASSET.body.length);
});

test("gzip pré-computado: variante menor, gunzip íntegro, ETag próprio", async () => {
  for (const asset of [api.HLS_PLAYER_ASSET, api.ARTPLAYER_ASSET]) {
    const res = await rawGet(asset.url, { "accept-encoding": "gzip" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], "gzip");
    assert.equal(res.headers.etag, `"${asset.hash}-gzip"`);
    assert.ok(res.body.length < asset.body.length);
    assert.deepEqual(zlib.gunzipSync(res.body), asset.body);

    const notModified = await rawGet(asset.url, {
      "accept-encoding": "gzip",
      "if-none-match": res.headers.etag,
    });
    assert.equal(notModified.status, 304);

    // ETag da variante crua não valida a variante gzip (e vice-versa).
    const cross = await rawGet(asset.url, {
      "accept-encoding": "gzip",
      "if-none-match": `"${asset.hash}"`,
    });
    assert.equal(cross.status, 200);
  }
});

test("arquivo fora do registro é 404 (sem servir path arbitrário)", async () => {
  for (const url of [
    "/api/player-assets/hls-1.7.2-00000000000000000000.js",
    "/api/player-assets/artplayer.js",
    "/api/player-assets/..%2fpackage.json",
  ]) {
    const res = await rawGet(url);
    assert.equal(res.status, 404, url);
  }
});

test("compat /api/byse-hls.js: no-cache + ETag + 304, mesmos bytes", async () => {
  const res = await rawGet("/api/byse-hls.js");
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-cache");
  assert.equal(res.headers.etag, `"${api.HLS_PLAYER_ASSET.hash}"`);
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.equal(res.headers.vary, "Accept-Encoding");
  assert.deepEqual(res.body, api.HLS_PLAYER_ASSET.body);

  const notModified = await rawGet("/api/byse-hls.js", {
    "if-none-match": res.headers.etag,
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers["cache-control"], "no-cache");

  const gz = await rawGet("/api/byse-hls.js", { "accept-encoding": "gzip" });
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.deepEqual(zlib.gunzipSync(gz.body), api.HLS_PLAYER_ASSET.body);
});

test("wrappers myembed/anime/mixdrop same-origin, sem jsdelivr; CSP do mixdrop sem jsdelivr", () => {
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const myembed = read("server/routes/myembedRoutes.ts");
  const anime = read("server/routes/animeStreamRoutes.ts");
  const mixdrop = read("server/routes/mixdrop.ts");

  for (const [name, src] of [["myembed", myembed], ["anime", anime], ["mixdrop", mixdrop]]) {
    assert.doesNotMatch(src, /jsdelivr/, name);
    assert.match(src, /ARTPLAYER_ASSET_URL/, name);
  }
  assert.match(myembed, /HLS_PLAYER_ASSET_URL/);
  assert.equal((anime.match(/HLS_PLAYER_ASSET_URL/g) || []).length, 3); // import + 2 wrappers
  assert.equal((anime.match(/ARTPLAYER_ASSET_URL/g) || []).length, 3);
  assert.match(mixdrop, /setOwnWrapperHtmlHeaders\(res, \{ imgHttps: true \}\)/);
  assert.doesNotMatch(mixdrop, /extraScriptSrc/);

  // Shaka/eruda fora do escopo: continuam como estavam.
  assert.match(read("src/services/liveDashEngine.ts"), /shaka-player@4\.11\.2/);
  assert.match(read("index.html"), /npm\/eruda/);
});

test("ABR aplicado nos 7 pontos, sem default fixo restante", () => {
  const expected = {
    "server/routes/myembedRoutes.ts": 1,
    "server/routes/animeStreamRoutes.ts": 2,
    "server/routes/saimoRoutes.ts": 1,
    "server/services/byse/core.ts": 1,
    "server/routes/watchplayerRoutes.ts": 1,
    "server/services/streamberryResolver.ts": 1,
    "server/services/anidigitalResolver.ts": 1,
  };
  for (const [rel, count] of Object.entries(expected)) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    const found = (src.match(/abrEwmaDefaultEstimate: \$\{ABR_ESTIMATE_EXPRESSION\}/g) || []).length;
    assert.equal(found, count, rel);
    assert.doesNotMatch(src, /abrEwmaDefaultEstimate: 4000000/, rel);
  }
});

test("expressão ABR (vm): downlink 0.7 clamp 800k-8M, saveData/2G 800k, sem sinal 4M", () => {
  const evaluate = (navigator) =>
    vm.runInNewContext(api.ABR_ESTIMATE_EXPRESSION, { navigator });

  assert.equal(evaluate({}), 4_000_000);
  assert.equal(evaluate({ connection: {} }), 4_000_000);
  assert.equal(evaluate({ connection: { downlink: 0 } }), 4_000_000);
  assert.equal(evaluate({ connection: { downlink: Number.NaN } }), 4_000_000);
  assert.equal(evaluate({ connection: { downlink: 5 } }), 3_500_000);
  assert.equal(evaluate({ connection: { downlink: 10 } }), 7_000_000);
  assert.equal(evaluate({ connection: { downlink: 20 } }), 8_000_000);
  assert.equal(evaluate({ connection: { downlink: 1 } }), 800_000);
  assert.equal(evaluate({ connection: { downlink: 0.4 } }), 800_000);
  assert.equal(evaluate({ connection: { downlink: 20, saveData: true } }), 800_000);
  assert.equal(evaluate({ connection: { downlink: 20, effectiveType: "2g" } }), 800_000);
  assert.equal(evaluate({ connection: { downlink: 20, effectiveType: "slow-2g" } }), 800_000);
  assert.equal(evaluate({ connection: { downlink: 20, effectiveType: "4g" } }), 8_000_000);
  assert.equal(
    evaluate({
      get connection() {
        throw new Error("sem API");
      },
    }),
    4_000_000
  );
});
