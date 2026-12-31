// Painel ADM: uma atualização = um card com etapas (deploy/GitHub,
// smoke, Drive, Android real), um estado geral — sem amarelo
// carregando várias vezes pro mesmo commit (pedido do Near).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
function loadUtil() {
  const { code } = esbuild.transformSync(read("src/utils/deployRuns.ts"), { loader: "ts", format: "cjs" });
  const mod = { exports: {} };
  new Function("module", "exports", code)(mod, mod.exports);
  return mod.exports;
}
const { groupUpdateRuns, classifyWorkflowKind } = loadUtil();
const T = Date.parse("2026-12-31T20:00:00Z");
const run = (id, name, status, conclusion, sha = "abc1234full", extra = {}) => ({
  id, name, status, conclusion, head_sha: sha, durationSeconds: 90,
  created_at: "2026-12-31T19:50:00Z", updated_at: "2026-12-31T19:58:00Z", ...extra,
});
const deploy = (status, conclusion, sha) => run(1, "Deploy Automático para Oracle VPS", status, conclusion, sha);
const smoke = (status, conclusion, sha) => run(2, "Smoke pós-deploy (Byte)", status, conclusion, sha);

test("deploy+smoke+drive do mesmo commit viram um grupo com etapas", () => {
  const groups = groupUpdateRuns([
    smoke("in_progress", null), deploy("completed", "success"),
    run(3, "Sincronizar Código com Google Drive", "completed", "success"),
  ], T);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].overall, "running");
  assert.deepEqual(groups[0].stages.map((s) => [s.kind, s.state]),
    [["deploy", "success"], ["smoke", "running"], ["drive", "success"]]);
});

test("commits diferentes sao atualizacoes diferentes, mais nova primeiro", () => {
  const groups = groupUpdateRuns([
    deploy("completed", "success", "velho"), smoke("completed", "success", "velho"),
    { ...deploy("in_progress", null, "novo"), created_at: "2026-12-31T19:59:00Z" },
  ], T);
  assert.deepEqual(groups.map((g) => g.sha), ["novo", "velho"]);
  assert.equal(groups[1].overall, "success");
});

test("smoke ainda nao apareceu logo apos deploy: aguardando, nao sucesso", () => {
  const g = groupUpdateRuns([deploy("completed", "success")], T)[0];
  assert.equal(g.stages.find((s) => s.kind === "smoke").state, "waiting");
  assert.equal(g.overall, "running");
  const depois = groupUpdateRuns([deploy("completed", "success")], T + 30 * 60 * 1000)[0];
  assert.equal(depois.stages.find((s) => s.kind === "smoke").state, "unknown");
  assert.equal(depois.overall, "success");
});

test("smoke falhou com deploy no ar: alerta no card, atualizacao nao finge queda", () => {
  const g = groupUpdateRuns([deploy("completed", "success"), smoke("completed", "failure")], T)[0];
  assert.equal(g.smokeFailedAfterDeploy, true);
  assert.equal(g.overall, "success");
  const deployFalhou = groupUpdateRuns([deploy("completed", "failure")], T)[0];
  assert.equal(deployFalhou.overall, "failure");
});

test("android pulado nao vira etapa; catalogos nao e deploy", () => {
  const g = groupUpdateRuns([
    deploy("completed", "success"), smoke("completed", "success"),
    run(4, "Build Android APK & AAB", "completed", "success", "abc1234full", { androidBuildRan: false, durationSeconds: 20 }),
  ], T)[0];
  assert.ok(!g.stages.some((s) => s.kind === "android"));
  assert.equal(classifyWorkflowKind("Atualizar Catálogos SQLite (Oracle VPS)"), "other");
});

test("cliente um card/etapas e servidor agrupa pelo sha completo", () => {
  const client = read("src/components/AdminDeployMonitor.tsx");
  assert.ok(client.includes("groupUpdateRuns(visibleRuns"));
  assert.ok(client.includes("Etapas desta atualização"));
  assert.ok(client.includes("historyGroups.map"));
  assert.ok(!client.includes("historyRuns.map"));
  assert.ok(!client.includes("🟡"));
  const server = read("server/routes/adminOps.ts");
  assert.ok(server.includes("head_sha: run.head_sha"));
  assert.ok(server.includes("groupUpdateRuns(runs)"));
});
