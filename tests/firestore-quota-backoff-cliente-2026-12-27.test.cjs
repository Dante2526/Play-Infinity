/**
 * Log 2026-12-27 00:07: quota diária estourada (429 resource-exhausted)
 * e BatchGetDocuments martelando a cada ~1s — cada sync tratava quota
 * como transitório (retry 5–60s), flush imediato furava o timer e o
 * listener do doc reinscrevia na hora. + logo de canal com
 * crossOrigin="anonymous" derrubado por CORS de CDN sem ACAO.
 */
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

function loadBackoff() {
  const store = new Map();
  global.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  return loadProduction("src/services/firestoreQuotaBackoff.ts", [
    "STORAGE_KEY",
    "FIRESTORE_QUOTA_BACKOFF_STEPS_MS",
    "memoryStateRef",
    "readState",
    "writeState",
    "isFirestoreQuotaError",
    "firestoreQuotaBackoffMs",
    "noteFirestoreError",
    "firestoreQuotaBackoffRemainingMs",
    "noteFirestoreSuccess",
    "clearFirestoreQuotaBackoff",
  ]);
}

describe("disjuntor de quota do cliente", () => {
  test("detecta resource-exhausted/429/quota e ignora transitório", () => {
    const b = loadBackoff();
    assert.equal(b.isFirestoreQuotaError({ code: "resource-exhausted" }), true);
    assert.equal(b.isFirestoreQuotaError({ code: "firestore/resource-exhausted" }), true);
    assert.equal(b.isFirestoreQuotaError({ status: 429 }), true);
    assert.equal(b.isFirestoreQuotaError(new Error("Quota exceeded.")), true);
    assert.equal(b.isFirestoreQuotaError({ code: "unavailable" }), false);
    assert.equal(b.isFirestoreQuotaError({ code: "permission-denied" }), false);
  });

  test("janela longa escalonada 5→15→30→60min, sem escalonar dentro dela", () => {
    const b = loadBackoff();
    b.clearFirestoreQuotaBackoff();
    const t0 = 1_000_000;
    assert.equal(b.noteFirestoreError({ code: "unavailable" }, t0), 0);
    assert.equal(b.firestoreQuotaBackoffRemainingMs(t0), 0);
    assert.equal(b.noteFirestoreError({ code: "resource-exhausted" }, t0), 5 * 60_000);
    // Outro serviço batendo na mesma janela não escalona nem zera.
    assert.equal(b.noteFirestoreError({ code: "resource-exhausted" }, t0 + 1000), 5 * 60_000 - 1000);
    assert.equal(b.firestoreQuotaBackoffRemainingMs(t0 + 60_000), 4 * 60_000);
    // Janela fechou e quota continua: escalona.
    assert.equal(b.noteFirestoreError({ code: "resource-exhausted" }, t0 + 5 * 60_000), 15 * 60_000);
    assert.equal(b.firestoreQuotaBackoffMs(3), 30 * 60_000);
    assert.equal(b.firestoreQuotaBackoffMs(99), 60 * 60_000);
    // Sucesso fecha o disjuntor.
    b.noteFirestoreSuccess();
    assert.equal(b.firestoreQuotaBackoffRemainingMs(t0), 0);
  });

  test("syncs/fetch/presença/listener respeitam o disjuntor", () => {
    for (const rel of [
      "src/services/playbackHistory.ts",
      "src/services/watchedEpisodes.ts",
      "src/services/favorites.ts",
      "src/services/profiles.ts",
      "src/services/notifications.ts",
      "src/App.tsx",
    ]) {
      const src = read(rel);
      assert.match(src, /firestoreQuotaBackoff/, rel);
      assert.match(src, /noteFirestoreError\(e|noteFirestoreError\(err/, rel);
    }
    // Flush imediato não fura a janela (só manual).
    assert.match(read("src/services/playbackHistory.ts"), /!manual && firestoreQuotaBackoffRemainingMs\(\) > 0/);
    assert.match(read("src/services/watchedEpisodes.ts"), /!manual && firestoreQuotaBackoffRemainingMs\(\) > 0/);
    // Listener do doc não reinscreve na hora em quota.
    assert.match(read("src/App.tsx"), /isFirestoreQuotaError\(err\)[\s\S]{0,300}setTimeout/);
  });

  test("logo de canal sem crossOrigin forçando CORS", () => {
    const src = read("src/components/ChannelLogo.tsx");
    assert.doesNotMatch(src, /crossOrigin=/);
    assert.match(src, /referrerPolicy="no-referrer"/);
  });
});
