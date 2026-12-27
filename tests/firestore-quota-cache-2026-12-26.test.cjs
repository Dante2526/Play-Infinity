/**
 * Quota Firestore (RESOURCE_EXHAUSTED 2026-12-26): cache de doc único
 * com TTL/dedupe/stale-if-error/backoff + travas nos drenos conhecidos
 * (poll do Sentinela, migração de senhas, recarga do painel, listeners
 * duplicados de live_channels).
 */
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

function makeCache(load, opts = {}) {
  let nowMs = 1_000_000;
  const { createFirestoreDocCache } = loadProduction(
    "server/services/firestoreDocCache.ts",
    ["createFirestoreDocCache", "DEFAULT_ERROR_BACKOFF_MS"],
    { getAdminDb: () => null },
  );
  const cache = createFirestoreDocCache({
    ttlMs: 120_000,
    errorBackoffMs: 300_000,
    now: () => nowMs,
    load,
    ...opts,
  });
  return { cache, advance: (ms) => { nowMs += ms; } };
}

describe("firestoreDocCache", () => {
  test("TTL: leituras repetidas dentro da janela = 1 load", async () => {
    let loads = 0;
    const { cache, advance } = makeCache(async () => {
      loads++;
      return { exists: true, data: { blockedChannelIds: ["a"] } };
    });
    await cache.get("live_channels");
    await cache.get("live_channels");
    advance(119_000);
    const hit = await cache.get("live_channels");
    assert.equal(loads, 1);
    assert.equal(hit.fromCache, true);
    advance(2_000);
    await cache.get("live_channels");
    assert.equal(loads, 2, "após TTL relê uma vez");
  });

  test("dedupe: leituras concorrentes compartilham 1 voo", async () => {
    let loads = 0;
    const { cache } = makeCache(async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 20));
      return { exists: true, data: { v: loads } };
    });
    const [a, b, c] = await Promise.all([
      cache.get("live_channels"),
      cache.get("live_channels"),
      cache.get("live_channels"),
    ]);
    assert.equal(loads, 1);
    assert.equal(a.data.v, 1);
    assert.equal(b.data.v, 1);
    assert.equal(c.data.v, 1);
  });

  test("stale-if-error + backoff: quota estourada não martela nem derruba", async () => {
    let loads = 0;
    let fail = false;
    const { cache, advance } = makeCache(async () => {
      loads++;
      if (fail) throw new Error("8 RESOURCE_EXHAUSTED: Quota exceeded.");
      return { exists: true, data: { blockedChannelIds: ["x"] } };
    });
    await cache.get("live_channels");
    advance(121_000); // TTL vencido
    fail = true;
    const stale = await cache.get("live_channels");
    assert.equal(stale.stale, true);
    assert.deepEqual(stale.data.blockedChannelIds, ["x"], "último valor bom manda");
    assert.equal(loads, 2);
    // Dentro do backoff: nenhuma nova tentativa, mesmo repetindo.
    await cache.get("live_channels");
    advance(60_000);
    await cache.get("live_channels");
    assert.equal(loads, 2, "backoff segura novas leituras");
    // Backoff vencido + Firestore de volta: relê e limpa o erro.
    advance(241_000);
    fail = false;
    const fresh = await cache.get("live_channels");
    assert.equal(loads, 3);
    assert.equal(fresh.stale, false);
  });

  test("sem valor bom: erro cacheado relança sem reler no backoff", async () => {
    let loads = 0;
    const { cache, advance } = makeCache(async () => {
      loads++;
      throw new Error("8 RESOURCE_EXHAUSTED: Quota exceeded.");
    });
    await assert.rejects(cache.get("live_channels"), /RESOURCE_EXHAUSTED/);
    await assert.rejects(cache.get("live_channels"), /RESOURCE_EXHAUSTED/);
    advance(60_000);
    await assert.rejects(cache.get("live_channels"), /RESOURCE_EXHAUSTED/);
    assert.equal(loads, 1, "1 tentativa por janela de backoff");
  });

  test("prime/primeMerge/invalidate refletem escrita local sem leitura", async () => {
    let loads = 0;
    const { cache } = makeCache(async () => {
      loads++;
      return { exists: true, data: { blockedChannelIds: ["a"] } };
    });
    await cache.get("live_channels");
    cache.primeMerge("live_channels", { blockedChannelIds: ["a", "b"] });
    const hit = await cache.get("live_channels");
    assert.equal(loads, 1);
    assert.deepEqual(hit.data.blockedChannelIds, ["a", "b"]);
    cache.invalidate("live_channels");
    await cache.get("live_channels");
    assert.equal(loads, 2);
  });
});

describe("travas dos drenos de quota", () => {
  test("Sentinela: sem poll de 15s; listener + fallback 5min; live_channels via cache", () => {
    const src = read("server/services/adminSentinel.ts");
    assert.doesNotMatch(src, /pollCheckRequests\(\)\.catch\([\s\S]{0,200}?\}, 15_000\)/);
    assert.match(src, /startCycleDocListener\(\)/);
    assert.match(src, /5 \* 60 \* 1000/);
    assert.doesNotMatch(src, /doc\("live_channels"\)\.get\(\)/);
    assert.match(src, /readSystemSettingsDoc\("live_channels"\)/);
  });

  test("rota pública de canais usa o cache compartilhado (sem cache de 30s)", () => {
    const src = read("server/routes/externalRoutes.ts");
    assert.match(src, /readSystemSettingsDoc\("live_channels"\)/);
    assert.doesNotMatch(src, /blockedIdsCache/);
  });

  test("migração de senhas com throttle e leitura do cofre cacheada", () => {
    const routes = read("server/routes/passwordVaultRoutes.ts");
    assert.match(routes, /migrateLegacyThrottled/);
    assert.match(routes, /24 \* 60 \* 60 \* 1000/);
    const vault = read("server/services/passwordVault.ts");
    assert.match(vault, /decryptedCache/);
    assert.match(vault, /DECRYPTED_CACHE_MS = 10 \* 60_000/);
  });

  test("painel admin recarrega clientes em 5min visível, não 1min", () => {
    const src = read("src/pages/AdminPage.tsx");
    assert.match(src, /5 \* 60000/);
    assert.doesNotMatch(src, /setInterval\(loadStats, 60000\)/);
  });

  test("cliente: listener único compartilhado de live_channels com backoff", () => {
    const src = read("src/services/liveChannelService.ts");
    assert.match(src, /settingsSubscribers/);
    assert.match(src, /LISTENER_ERROR_BACKOFF_MS/);
    assert.equal((src.match(/onSnapshot\(/g) || []).length, 1, "um só onSnapshot no serviço");
  });

  test("HQ settings e telemetria com TTL de 60s", () => {
    assert.match(read("server/services/hqSettings.ts"), /SETTINGS_TTL_MS = 60 \* 1000/);
    assert.match(read("server/services/playTelemetry.ts"), /SUMMARY_CACHE_MS = 60_000/);
  });
});
