// Auditoria v207 (card único): 4 bugs — mistura de commit no card,
// relógio congelado travando amarelo, conclusões de falha do GitHub
// virando verde e passos da etapa ativa descartados.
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
const { groupUpdateRuns, isFailureConclusion, isQueuedStatus, classifyAndroidJobs, shouldShowDeployRun } = loadUtil();
const T = Date.parse("2026-12-31T20:00:00Z");
const run = (id, name, status, conclusion, sha = "abc1234full", extra = {}) => ({
  id, name, status, conclusion, head_sha: sha, durationSeconds: 90,
  created_at: "2026-12-31T19:50:00Z", updated_at: "2026-12-31T19:58:00Z", ...extra,
});
const deploy = (status, conclusion, sha) => run(1, "Deploy Automático para Oracle VPS", status, conclusion, sha);

test("timed_out/startup_failure/action_required sao falha, nao verde", () => {
  for (const conclusion of ["timed_out", "startup_failure", "action_required", "failure", "cancelled"]) {
    const g = groupUpdateRuns([deploy("completed", conclusion)], T)[0];
    assert.equal(g.stages[0].state, "failure", conclusion);
    assert.equal(g.overall, "failure", conclusion);
    assert.equal(isFailureConclusion(conclusion), true, conclusion);
  }
  assert.equal(isFailureConclusion("success"), false);
  // Deploy terminou sem sucesso (skipped/neutral/stale): nao e "no ar".
  for (const conclusion of ["skipped", "neutral", "stale"]) {
    assert.equal(groupUpdateRuns([deploy("completed", conclusion)], T)[0].overall, "failure", conclusion);
  }
});

test("status transitórios do GitHub sao fila, nao unknown", () => {
  for (const status of ["queued", "waiting", "pending", "requested"]) {
    const g = groupUpdateRuns([deploy(status, null)], T)[0];
    assert.equal(g.stages[0].state, "queued", status);
    assert.equal(g.overall, "running", status);
    assert.equal(isQueuedStatus(status), true, status);
  }
});

test("irmaos: decide timed_out e android timed_out aparecem como falha", () => {
  assert.equal(classifyAndroidJobs([
    { name: "Precisa de Android novo?", status: "completed", conclusion: "timed_out" },
    { name: "Build Android Packages", status: "completed", conclusion: "skipped" },
  ]), true);
  assert.equal(shouldShowDeployRun(run(9, "Build Android APK & AAB", "completed", "startup_failure")), true);
});

test("grupo mais novo sem deploy: card nao mistura commit anterior", () => {
  const client = read("src/components/AdminDeployMonitor.tsx");
  assert.ok(client.includes("latestGroup?.deployRun || latestGroup?.runs[0] || pickLatestDeployRun(visibleRuns)"));
  const server = read("server/routes/adminOps.ts");
  assert.ok(server.includes("latestGroup?.runs[0] || latestRun"));
  assert.ok(!server.includes("?.run || latestRun;"));
});

test("relogio unico: refresh atualiza currentTime e ticker deriva dos grupos", () => {
  const client = read("src/components/AdminDeployMonitor.tsx");
  assert.ok(client.includes("setGithubData(data);\n      // Relógio anda junto"));
  assert.ok(client.includes("setCurrentTime(Date.now());"));
  assert.ok(client.includes("const isDeployRunning = isUpdateActive;"));
  // Uma execucao so de groupUpdateRuns no cliente (sem segundo relogio).
  assert.equal((client.match(/groupUpdateRuns\(/g) || []).length, 1);
});

test("passos da etapa ativa aparecem fora do deploy; estimativa e da etapa ativa", () => {
  const client = read("src/components/AdminDeployMonitor.tsx");
  // v209: passos de TODAS as etapas ativas (smoke/Drive juntos), não só
  // da primeira; previsão de tempo continua só na etapa de deploy.
  assert.ok(client.includes("activeStagesDetails"));
  assert.ok(client.includes('stage.state === "running" || stage.state === "queued"'));
  assert.ok(client.includes('stage.kind === "deploy"'));
  assert.ok(client.includes("isFailureConclusion(st.conclusion)"));
  const server = read("server/routes/adminOps.ts");
  assert.ok(server.includes("const elapsed = deployActiveRun.durationSeconds;"));
  assert.ok(server.includes('activeStagesDetails.find((d) => d.kind === "deploy")'));
  assert.ok(!server.includes("const elapsed = latestRun.durationSeconds;"));
  assert.ok(server.includes("isFailureConclusion(failedStageRun.conclusion)"));
});
