const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");
const shared = loadProduction("src/services/playTelemetryShared.ts", [
  "PLAY_TELEMETRY_SERVERS", "PLAY_START_BUCKETS", "PLAY_BUCKET_MIDPOINT_SEC",
  "playStartBucketForMs", "normalizePlayTelemetryEvent", "emptyPlayDayAggregate", "nonNegInt",
  "sanitizePlayDayAggregate", "applyPlayTelemetryEvent", "mergePlayDayAggregates",
  "summarizePlayDay", "evaluatePlayDegradation", "createPlayTelemetrySession",
  "PLAY_ATTEMPT_MIN_FAIL_MS", "TRANSITION_BUCKETS", "TRANSITION_BUCKET_MIDPOINT_SEC",
  "TRANSITION_OUTCOMES", "TRANSITION_TELEMETRY_SERVERS",
  "normalizeTransitionTelemetryEvent", "emptyTransitionDayAggregate",
  "sanitizeTransitionDayAggregate", "transitionAvgSec", "summarizeTransitions",
  "PLAY_WORST_SERVER_MIN_ATTEMPTS", "PLAY_DEGRADATION_MIN_PLAYS",
  "PLAY_DEGRADATION_WARN_FAILURE_RATE", "PLAY_DEGRADATION_ERROR_FAILURE_RATE",
  "PLAY_DEGRADATION_SLOW_AVG_SEC", "PLAY_DEGRADATION_MIN_OK_FOR_SLOW", "PLAY_DEGRADATION_RECENT_MS",
]);
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

describe("saúde por servidor: stall + início médio + alerta", () => {
  test("stall normaliza sem dado extra e agrega por servidor", () => {
    assert.deepStrictEqual(
      shared.normalizePlayTelemetryEvent({ outcome: "stall", server: "srv_byse", title: "X" }),
      { outcome: "stall", server: "srv_byse" });
    const agg = shared.emptyPlayDayAggregate();
    const now = Date.now();
    for (let i = 0; i < 10; i++) shared.applyPlayTelemetryEvent(agg, { outcome: "ok", server: "srv_byse", bucket: "2a5s" }, now);
    for (let i = 0; i < 3; i++) shared.applyPlayTelemetryEvent(agg, { outcome: "stall", server: "srv_byse" }, now);
    const s = shared.summarizePlayDay(agg, "2026-12-20");
    assert.strictEqual(s.servers[0].label, "BYSE");
    assert.strictEqual(s.servers[0].stalls, 3);
    assert.strictEqual(s.servers[0].avgStartSec, 3.5);
    // sanitize/merge preservam stalls e buckets por servidor
    const merged = shared.mergePlayDayAggregates(agg, shared.sanitizePlayDayAggregate(JSON.parse(JSON.stringify(agg))));
    assert.strictEqual(merged.servers.srv_byse.stalls, 6);
    assert.strictEqual(merged.servers.srv_byse.buckets["2a5s"], 20);
  });

  test("sessão: stall só confirmado tocando, 1/min", () => {
    const sent = [];
    let now = 0;
    const session = shared.createPlayTelemetrySession((e) => sent.push(e), () => now);
    session.noteAttempt("id1", "srv_vip");
    session.noteStall("srv_vip"); // ainda não tocou
    now = 3000; session.noteSuccess("srv_vip");
    session.noteStall("srv_vip");
    now = 10000; session.noteStall("srv_vip"); // dentro do cooldown
    now = 70000; session.noteStall("srv_vip");
    assert.strictEqual(sent.filter((e) => e.outcome === "stall").length, 2);
  });

  test("alerta nomeia servidor doente mesmo com geral ok", () => {
    const agg = shared.emptyPlayDayAggregate();
    const now = Date.now();
    for (let i = 0; i < 100; i++) shared.applyPlayTelemetryEvent(agg, { outcome: "ok", server: "srv_byse", bucket: "lt2s" }, now);
    for (let i = 0; i < 15; i++) shared.applyPlayTelemetryEvent(agg, { outcome: "fail", server: "srv_lulu", terminal: false }, now);
    for (let i = 0; i < 10; i++) shared.applyPlayTelemetryEvent(agg, { outcome: "ok", server: "srv_lulu", bucket: "lt2s" }, now);
    const alert = shared.evaluatePlayDegradation(shared.summarizePlayDay(agg, "2026-12-20"), now);
    assert.ok(alert && /Lulu/.test(alert.message));
  });

  test("wiring: modal emite stall do aviso, admin lista por servidor, busca aprofunda", () => {
    assert.match(read("src/components/VideoPlayerModal.tsx"), /noteStall\(selectedServerKey\)/);
    assert.match(read("src/components/AdminMascotWidget.tsx"), /Por servidor:/);
    assert.match(read("server/services/playTelemetry.ts"), /server\.stalls = increment/);
    const search = read("src/services/catalogSearch.ts");
    assert.match(search, /totalPages > 3 && countTitleCandidates\(\) < 20/);
    assert.match(search, /\[4, 5, 6\]/);
  });
});
