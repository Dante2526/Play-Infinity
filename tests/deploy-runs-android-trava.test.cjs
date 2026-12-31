// Painel admin: Build Android pulado pela trava nem aparece (pedido
// do Near, 18/12/2026 — card mostrava "Build Android APK, Sucesso,
// 20s" como deploy atual num envio só web). Card principal é o
// deploy na VPS; Android só entra se o job de build compilou/falhou.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

function loadUtil() {
  const src = read("src/utils/deployRuns.ts");
  const { code } = esbuild.transformSync(src, { loader: "ts", format: "cjs" });
  const mod = { exports: {} };
  new Function("module", "exports", code)(mod, mod.exports);
  return mod.exports;
}
const { classifyAndroidJobs, filterVisibleDeployRuns, pickLatestDeployRun } = loadUtil();

const androidSkipped = { id: 3, name: "Build Android APK & AAB", status: "completed", conclusion: "success", durationSeconds: 20, androidBuildRan: false };
const deploy = { id: 2, name: "Deploy Automático para Oracle VPS", status: "completed", conclusion: "success", durationSeconds: 85 };
const sync = { id: 1, name: "Sync Google Drive", status: "completed", conclusion: "success", durationSeconds: 40 };

test("android pulado pela trava some do card e do historico", () => {
  const runs = [androidSkipped, deploy, sync];
  assert.deepEqual(filterVisibleDeployRuns(runs).map((r) => r.id), [2, 1]);
  assert.equal(pickLatestDeployRun(runs).id, 2);
});

test("android que compilou aparece, mas card principal segue deploy VPS", () => {
  const androidReal = { ...androidSkipped, id: 4, durationSeconds: 432, androidBuildRan: true };
  const runs = [androidReal, deploy];
  assert.deepEqual(filterVisibleDeployRuns(runs).map((r) => r.id), [4, 2]);
  assert.equal(pickLatestDeployRun(runs).id, 2);
});

test("classifica jobs: skipped, decidindo, falha do decide, build real", () => {
  const decide = { name: "Precisa de Android novo?", status: "completed", conclusion: "success" };
  const buildSkipped = { name: "Build Android Packages (AAB + APK)", status: "completed", conclusion: "skipped" };
  const buildOk = { name: "Build Android Packages (AAB + APK)", status: "completed", conclusion: "success" };
  assert.equal(classifyAndroidJobs([decide, buildSkipped]), false);
  assert.equal(classifyAndroidJobs([{ ...decide, status: "in_progress", conclusion: null }, buildSkipped]), false);
  assert.equal(classifyAndroidJobs([{ ...decide, conclusion: "failure" }, buildSkipped]), true);
  assert.equal(classifyAndroidJobs([{ ...decide, conclusion: "failure" }]), true);
  assert.equal(classifyAndroidJobs([decide, buildOk]), true);
  assert.equal(classifyAndroidJobs([]), null);
});

test("sem prova dos jobs: sucesso rapido some, falha e build longo ficam", () => {
  const base = { name: "Build Android APK & AAB", androidBuildRan: null };
  assert.equal(filterVisibleDeployRuns([{ ...base, status: "completed", conclusion: "success", durationSeconds: 20 }]).length, 0);
  assert.equal(filterVisibleDeployRuns([{ ...base, status: "in_progress", conclusion: null, durationSeconds: 15 }]).length, 0);
  assert.equal(filterVisibleDeployRuns([{ ...base, status: "completed", conclusion: "failure", durationSeconds: 30 }]).length, 1);
  assert.equal(filterVisibleDeployRuns([{ ...base, status: "completed", conclusion: "success", durationSeconds: 432 }]).length, 1);
});

test("servidor filtra e cliente reaplica a regra", () => {
  const server = read("server/routes/adminOps.ts");
  assert.ok(server.includes("classifyAndroidJobs"));
  assert.ok(server.includes("filterVisibleDeployRuns(allRuns)"));
  const client = read("src/components/AdminDeployMonitor.tsx");
  assert.ok(client.includes("pickLatestDeployRun(visibleRuns)"));
  assert.ok(client.includes("historyGroups.map"));
  assert.ok(!client.includes("runs.slice(1, 5)"));
});
