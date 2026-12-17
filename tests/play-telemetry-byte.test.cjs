const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

// Byte — saúde do cliente: telemetria agregada de plays.
// Lógica pura REAL de produção via _prod-extract (sem bun/esbuild).
const { loadProduction } = require("./_prod-extract.cjs");
const shared = loadProduction("src/services/playTelemetryShared.ts", [
  "PLAY_TELEMETRY_SERVERS",
  "PLAY_START_BUCKETS",
  "PLAY_BUCKET_MIDPOINT_SEC",
  "playStartBucketForMs",
  "normalizePlayTelemetryEvent",
  "emptyPlayDayAggregate",
  "nonNegInt",
  "sanitizePlayDayAggregate",
  "applyPlayTelemetryEvent",
  "mergePlayDayAggregates",
  "playTelemetryDayKey",
  "PLAY_WORST_SERVER_MIN_ATTEMPTS",
  "summarizePlayDay",
  "PLAY_DEGRADATION_MIN_PLAYS",
  "PLAY_DEGRADATION_WARN_FAILURE_RATE",
  "PLAY_DEGRADATION_ERROR_FAILURE_RATE",
  "PLAY_DEGRADATION_SLOW_AVG_SEC",
  "PLAY_DEGRADATION_MIN_OK_FOR_SLOW",
  "PLAY_DEGRADATION_RECENT_MS",
  "evaluatePlayDegradation",
  "PLAY_ATTEMPT_MIN_FAIL_MS",
  "createPlayTelemetrySession",
  "TRANSITION_BUCKETS",
  "TRANSITION_BUCKET_MIDPOINT_SEC",
  "TRANSITION_OUTCOMES",
  "TRANSITION_TELEMETRY_SERVERS",
  "normalizeTransitionTelemetryEvent",
  "emptyTransitionDayAggregate",
  "sanitizeTransitionDayAggregate",
  "transitionAvgSec",
  "summarizeTransitions",
]);

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

describe("Byte saúde do cliente: evento sem dado pessoal/título/id/posição", () => {
  test("normalização descarta qualquer campo extra e só aceita servidor homologado", () => {
    const event = shared.normalizePlayTelemetryEvent({
      outcome: "ok",
      server: "srv_byse",
      bucket: "5a10s",
      title: "Filme Secreto",
      tmdbId: 12345,
      userEmail: "alguem@exemplo.com",
      positionSec: 812.4,
      exactMs: 7321,
    });
    assert.deepStrictEqual(event, { outcome: "ok", server: "srv_byse", bucket: "5a10s" });
    // Servidor fora da allowlist (incl. blacklist) nunca entra no agregado.
    assert.strictEqual(shared.normalizePlayTelemetryEvent({ outcome: "ok", server: "srv_superflix" }), null);
    assert.strictEqual(shared.normalizePlayTelemetryEvent({ outcome: "ok", server: "https://evil.example" }), null);
    assert.strictEqual(shared.normalizePlayTelemetryEvent({ outcome: "talvez", server: "srv_byse" }), null);
    assert.strictEqual(shared.normalizePlayTelemetryEvent(null), null);
    // Bucket inválido: sucesso conta, mas sem faixa (não inventa tempo).
    assert.deepStrictEqual(
      shared.normalizePlayTelemetryEvent({ outcome: "ok", server: "srv_vip", bucket: "7321ms" }),
      { outcome: "ok", server: "srv_vip" }
    );
    assert.deepStrictEqual(
      shared.normalizePlayTelemetryEvent({ outcome: "fail", server: "srv_vip", terminal: true }),
      { outcome: "fail", server: "srv_vip", terminal: true }
    );
  });

  test("tempo até tocar só viaja em faixa, nunca ms exato", () => {
    assert.strictEqual(shared.playStartBucketForMs(300), "lt2s");
    assert.strictEqual(shared.playStartBucketForMs(2000), "2a5s");
    assert.strictEqual(shared.playStartBucketForMs(9999), "5a10s");
    assert.strictEqual(shared.playStartBucketForMs(15000), "10a20s");
    assert.strictEqual(shared.playStartBucketForMs(39999), "20a40s");
    assert.strictEqual(shared.playStartBucketForMs(120000), "gt40s");
  });
});

describe("Byte saúde do cliente: agregação e resumo do painel", () => {
  test("plays/falha%/mais falho/início médio a partir de contadores", () => {
    const agg = shared.emptyPlayDayAggregate();
    const now = 1_700_000_000_000;
    // 30 sessões ok no BYSE (início 5-10s), 10 falhas de tentativa BYSE
    // com fallback, 10 sessões mortas no MixDrop.
    for (let i = 0; i < 30; i++) {
      shared.applyPlayTelemetryEvent(agg, { outcome: "ok", server: "srv_byse", bucket: "5a10s" }, now);
    }
    for (let i = 0; i < 10; i++) {
      shared.applyPlayTelemetryEvent(agg, { outcome: "fail", server: "srv_byse", terminal: false }, now);
    }
    for (let i = 0; i < 10; i++) {
      shared.applyPlayTelemetryEvent(agg, { outcome: "fail", server: "srv_mixdrop", terminal: true }, now);
    }
    const summary = shared.summarizePlayDay(agg, "2026-12-13");
    assert.strictEqual(summary.plays, 40); // 30 ok + 10 terminais (fallback não infla play)
    assert.strictEqual(summary.failureRate, 25);
    // MixDrop: 10/10 tentativas falharam; BYSE: 10/40.
    assert.strictEqual(summary.worstServer.key, "srv_mixdrop");
    assert.strictEqual(summary.worstServer.failureRate, 100);
    assert.strictEqual(summary.avgStartSec, 7.5);
  });

  test("servidor com poucas tentativas não vira 'mais falho' por ruído", () => {
    const agg = shared.emptyPlayDayAggregate();
    shared.applyPlayTelemetryEvent(agg, { outcome: "fail", server: "srv_lulu", terminal: true }, 1000);
    const summary = shared.summarizePlayDay(agg, "2026-12-13");
    assert.strictEqual(summary.worstServer, null);
    assert.strictEqual(summary.avgStartSec, null);
  });

  test("merge/sanitize toleram doc parcial ou legado sem inventar número", () => {
    const dirty = shared.sanitizePlayDayAggregate({
      ok: 5,
      terminalFail: "muito",
      servers: { srv_byse: { ok: 5, fail: 2 }, srv_evil: { ok: 99, fail: 99 } },
      buckets: { lt2s: 5, faixa_inventada: 50 },
      lastEventAt: 123,
    });
    assert.strictEqual(dirty.ok, 5);
    assert.strictEqual(dirty.terminalFail, 0);
    assert.strictEqual(dirty.servers.srv_evil, undefined);
    assert.strictEqual(dirty.buckets.faixa_inventada, undefined);
    const merged = shared.mergePlayDayAggregates(dirty, shared.sanitizePlayDayAggregate({ ok: 1 }));
    assert.strictEqual(merged.ok, 6);
  });

  test("dia do agregado é o dia civil de São Paulo", () => {
    // 2026-12-13T02:30Z = 2026-12-12 23:30 em São Paulo (UTC-3).
    assert.strictEqual(shared.playTelemetryDayKey(Date.UTC(2026, 11, 13, 2, 30)), "2026-12-12");
    assert.strictEqual(shared.playTelemetryDayKey(Date.UTC(2026, 11, 13, 12, 0)), "2026-12-13");
  });
});

describe("Byte saúde do cliente: alerta só degradação real (anti-spam)", () => {
  const summary = (patch) => ({
    day: "2026-12-13", plays: 0, ok: 0, terminalFail: 0, failureRate: 0,
    worstServer: null, avgStartSec: null, buckets: {}, lastEventAt: 1_000_000,
    ...patch,
  });
  const now = 1_000_000 + 60_000;

  test("amostra pequena ou taxa normal não alerta", () => {
    assert.strictEqual(shared.evaluatePlayDegradation(summary({ plays: 5, terminalFail: 5, failureRate: 100 }), now), null);
    assert.strictEqual(shared.evaluatePlayDegradation(summary({ plays: 100, ok: 90, terminalFail: 10, failureRate: 10 }), now), null);
  });

  test("falha alta com amostra alerta warning e escala p/ error", () => {
    const warn = shared.evaluatePlayDegradation(summary({ plays: 40, ok: 30, terminalFail: 10, failureRate: 25 }), now);
    assert.strictEqual(warn.kind, "failure_rate");
    assert.strictEqual(warn.level, "warning");
    const err = shared.evaluatePlayDegradation(summary({ plays: 40, ok: 20, terminalFail: 20, failureRate: 50 }), now);
    assert.strictEqual(err.level, "error");
  });

  test("agregado velho sem play recente não re-alerta", () => {
    const stale = summary({ plays: 40, terminalFail: 20, failureRate: 50, lastEventAt: now - 3 * 60 * 60 * 1000 });
    assert.strictEqual(shared.evaluatePlayDegradation(stale, now), null);
  });

  test("início médio muito lento com amostra alerta slow_start", () => {
    const slow = shared.evaluatePlayDegradation(summary({ plays: 40, ok: 40, failureRate: 0, avgStartSec: 30 }), now);
    assert.strictEqual(slow.kind, "slow_start");
    assert.strictEqual(shared.evaluatePlayDegradation(summary({ plays: 10, ok: 10, avgStartSec: 30 }), now), null);
  });

  test("assinatura de push: mesmo kind/nível não re-notifica; kind novo sim", () => {
    const { alertStateSignature } = loadProduction("server/services/sentinelShared.ts", ["alertStateSignature"]);
    const base = { id: "system:play_degradation", category: "system", level: "warning", metadata: { degradationKind: "failure_rate", failureRate: 31 } };
    assert.strictEqual(alertStateSignature(base), alertStateSignature({ ...base, metadata: { degradationKind: "failure_rate", failureRate: 33 } }));
    assert.notStrictEqual(alertStateSignature(base), alertStateSignature({ ...base, metadata: { degradationKind: "slow_start" } }));
    const smoke = { id: "system:post_deploy_smoke", category: "deploy", level: "error", metadata: { smokeRelease: "abc-1" } };
    assert.strictEqual(alertStateSignature(smoke), alertStateSignature({ ...smoke }));
    assert.notStrictEqual(alertStateSignature(smoke), alertStateSignature({ ...smoke, metadata: { smokeRelease: "def-2" } }));
  });
});

describe("Byte saúde do cliente: sessão no modal (fallback/abandono/terminal)", () => {
  test("fallback após tentativa real = falha não-terminal; sucesso conta 1 play", () => {
    const sent = [];
    let now = 0;
    const session = shared.createPlayTelemetrySession((e) => sent.push(e), () => now);
    session.noteAttempt("local:1:1", "srv_byse");
    now += 8000; // watchdog trocou de servidor sem tocar
    session.noteAttempt("local:1:1", "srv_mixdrop");
    now += 4000;
    session.noteSuccess("srv_mixdrop");
    session.noteSuccess("srv_mixdrop"); // duplicado não conta 2x
    assert.deepStrictEqual(sent, [
      { outcome: "fail", server: "srv_byse", terminal: false },
      { outcome: "ok", server: "srv_mixdrop", bucket: "2a5s" },
    ]);
  });

  test("churn rápido de startup, troca manual após tocar e fechar não são falha", () => {
    const sent = [];
    let now = 0;
    const session = shared.createPlayTelemetrySession((e) => sent.push(e), () => now);
    session.noteAttempt("local:1:1", "srv_byse");
    now += 500; // plano de startup trocou antes de tentar de verdade
    session.noteAttempt("local:1:1", "srv_vip");
    now += 3000;
    session.noteSuccess("srv_vip");
    session.noteAttempt("local:1:1", "srv_byse"); // troca manual já tocando
    session.noteClosed(); // fechou com tentativa pendente = abandono
    assert.deepStrictEqual(sent, [{ outcome: "ok", server: "srv_vip", bucket: "2a5s" }]);
  });

  test("erro final = falha terminal do servidor atual; episódio novo descarta pendente", () => {
    const sent = [];
    let now = 0;
    const session = shared.createPlayTelemetrySession((e) => sent.push(e), () => now);
    session.noteAttempt("local:1:1", "srv_watchplay");
    now += 20000;
    session.noteAttempt("local:1:2", "srv_watchplay"); // pulou episódio carregando
    now += 20000;
    session.noteTerminalFailure();
    assert.deepStrictEqual(sent, [{ outcome: "fail", server: "srv_watchplay", terminal: true }]);
  });
});

describe("Byte saúde do cliente: wiring (modal cirúrgico, painel original)", () => {
  test("modal só chama o hook de telemetria; payload sem título/id", () => {
    const modal = read("src/components/VideoPlayerModal.tsx");
    assert.match(modal, /createPlayTelemetrySession\(sendPlayTelemetry\)/);
    assert.match(modal, /noteSuccess\(selectedServerKey\)/);
    assert.match(modal, /noteTerminalFailure\(\)/);
    assert.match(modal, /noteAttempt\(/);
    const client = read("src/services/playTelemetry.ts");
    assert.match(client, /\/api\/play-telemetry/);
    assert.doesNotMatch(client, /title|tmdbId|position|email/i);
  });

  test("painel Byte original: só linha de resumo, sem categoria/grupo/filtro novo", () => {
    const widget = read("src/components/AdminMascotWidget.tsx");
    assert.match(widget, /Plays hoje:/);
    assert.match(widget, /mais falho:/);
    assert.match(widget, /início médio/);
    assert.match(widget, /Smoke pós-deploy:/);
  });

  test("backend agrega em doc novo e alerta na bateria do Sentinela", () => {
    const service = read("server/services/playTelemetry.ts");
    assert.match(service, /system_settings/);
    assert.match(service, /play_telemetry/);
    assert.match(service, /FieldValue\.increment|increment\(/);
    const sentinel = read("server/services/adminSentinel.ts");
    assert.match(sentinel, /evaluatePlayDegradation/);
    assert.match(sentinel, /system:play_degradation/);
    assert.match(sentinel, /system:post_deploy_smoke/);
    assert.match(sentinel, /playHealth/);
    const route = read("server/routes/playTelemetry.ts");
    assert.match(route, /\/api\/play-telemetry/);
    assert.match(route, /\/api\/internal\/smoke-result/);
    assert.match(route, /PLAY_SMOKE_TOKEN/);
  });
});
