const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

// Smoke pós-deploy: health + candidates/health de 3 títulos conhecidos,
// sem reproduzir stream. Fetch falso determinístico, sem rede e sem bun.
const { SMOKE_TITLES, classifyTitle, runSmoke } = require("../scripts/smoke-post-deploy.cjs");

const jsonResponse = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  text: async () => JSON.stringify(body),
});

/** Fetch falso: roteia por pathname e registra URLs pedidas. */
function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push(String(url));
    return handler(new URL(String(url)), init);
  };
  impl.calls = calls;
  return impl;
}

const healthyHandler = (url) => {
  if (url.pathname === "/api/health") return jsonResponse(200, { status: "ok", release: "rel-1" });
  if (url.pathname === "/api/playback-health" && url.searchParams.get("ping") === "1") {
    return jsonResponse(200, { status: "ok" });
  }
  if (url.pathname === "/api/playback-candidates") {
    return jsonResponse(200, {
      servers: {
        srv_saimo_hls: { listed: true },
        srv_byse: { listed: true },
        srv_vip: { listed: false },
      },
    });
  }
  if (url.pathname === "/api/playback-health") {
    return jsonResponse(200, {
      servers: {
        srv_saimo_hls: { state: "available", iframeUrl: "/api/saimo-proxy-iframe?x=1" },
        srv_byse: { state: "unknown", reason: "cold_resolution" },
      },
    });
  }
  return jsonResponse(404, { error: "not found" });
};

const baseOpts = {
  base: "https://prod.example",
  release: "rel-1",
  timeoutMs: 1000,
  healthRetries: 1,
  healthRetryDelayMs: 0,
};

describe("Smoke pós-deploy", () => {
  test("3 títulos conhecidos, health ok e fonte provada = smoke OK sem buscar mídia", async () => {
    assert.strictEqual(SMOKE_TITLES.length, 3);
    const fetchImpl = fakeFetch(healthyHandler);
    const result = await runSmoke(baseOpts, { fetchImpl, sleepImpl: async () => {} });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.provenTitles, 3);
    // Nunca busca stream/iframe/mídia: só health/candidates/health JSON.
    for (const call of fetchImpl.calls) {
      assert.match(call, /\/api\/(health|playback-candidates|playback-health)(\?|$)/);
      assert.doesNotMatch(call, /iframe|stream|\.m3u8|\.mp4/);
    }
    // Candidates/health dos 3 títulos foram consultados.
    assert.strictEqual(fetchImpl.calls.filter((c) => c.includes("playback-candidates")).length, 3);
    assert.strictEqual(
      fetchImpl.calls.filter((c) => c.includes("playback-health") && c.includes("servers=")).length,
      3
    );
  });

  test("health fora ou release errada reprova o smoke", async () => {
    const fetchImpl = fakeFetch((url) =>
      url.pathname === "/api/health"
        ? jsonResponse(200, { status: "ok", release: "rel-velha" })
        : healthyHandler(url)
    );
    const result = await runSmoke(baseOpts, { fetchImpl, sleepImpl: async () => {} });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.checks[0].ok, false);
  });

  test("um título sem fonte não reprova; dois sem fonte reprovam", async () => {
    const makeHandler = (deadIds) => (url) => {
      const id = url.searchParams.get("id");
      if (url.pathname === "/api/playback-candidates" && deadIds.includes(id)) {
        return jsonResponse(200, { servers: { srv_vip: { listed: false } } });
      }
      return healthyHandler(url);
    };
    const oneDead = await runSmoke(baseOpts, {
      fetchImpl: fakeFetch(makeHandler(["278"])),
      sleepImpl: async () => {},
    });
    assert.strictEqual(oneDead.ok, true);
    assert.strictEqual(oneDead.provenTitles, 2);

    const twoDead = await runSmoke(baseOpts, {
      fetchImpl: fakeFetch(makeHandler(["278", "37854"])),
      sleepImpl: async () => {},
    });
    assert.strictEqual(twoDead.ok, false);
    assert.strictEqual(twoDead.provenTitles, 1);
  });

  test("health inconclusivo (unknown) não é queda nem fonte provada", () => {
    const candidates = { status: 200, body: { servers: { srv_byse: { listed: true } } } };
    const unknown = { status: 200, body: { servers: { srv_byse: { state: "unknown" } } } };
    assert.strictEqual(classifyTitle(candidates, unknown).state, "inconclusive");
    const unavailable = { status: 200, body: { servers: { srv_byse: { state: "unavailable" } } } };
    assert.strictEqual(classifyTitle(candidates, unavailable).state, "no_source");
    assert.strictEqual(classifyTitle({ status: 502, body: null }, null).state, "error");
    assert.strictEqual(
      classifyTitle({ status: 200, body: { servers: {} } }, null).state,
      "no_source"
    );
  });

  test("deploy chama o smoke sem derrubar deploy (|| true) e reporta ao Byte", () => {
    const deploy = fs.readFileSync(path.join(__dirname, "..", "scripts", "deploy-release.sh"), "utf-8");
    assert.match(deploy, /smoke-post-deploy\.cjs/);
    assert.match(deploy, /--report/);
    assert.match(deploy, /deploy mantido/);
    // A linha do smoke é não-bloqueante de propósito.
    const smokeBlock = deploy.slice(deploy.indexOf("smoke_base="));
    assert.match(smokeBlock, /\|\| echo "Aviso: smoke pós-deploy falhou/);
  });
});
