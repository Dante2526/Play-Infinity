// Auditoria v208: smoke em "waiting" (run null) nao pode esconder
// Drive/Android rodando ou na fila no card unico de atualizacao.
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
const { groupUpdateRuns, pickCurrentUpdateStage } = loadUtil();
const T = Date.parse("2026-12-31T20:00:00Z");
const run = (id, name, status, conclusion) => ({
  id, name, status, conclusion, head_sha: "abc1234full", durationSeconds: 90,
  created_at: "2026-12-31T19:50:00Z", updated_at: "2026-12-31T19:58:00Z",
});
const deployOk = () => run(1, "Deploy Automático para Oracle VPS", "completed", "success");
const drive = (status) => run(3, "Sincronizar Código com Google Drive", status, null);

test("deploy pronto + smoke waiting + Drive rodando: atual e o Drive", () => {
  const g = groupUpdateRuns([deployOk(), drive("in_progress")], T)[0];
  assert.equal(g.stages.find((s) => s.kind === "smoke").state, "waiting");
  assert.equal(g.stages.find((s) => s.kind === "smoke").run, null);
  const current = pickCurrentUpdateStage(g.stages);
  assert.equal(current.kind, "drive");
  assert.equal(current.run.id, 3);
});

test("Drive na fila tambem vence smoke waiting; waiting sozinho segue atual", () => {
  const queued = groupUpdateRuns([deployOk(), drive("queued")], T)[0];
  assert.equal(pickCurrentUpdateStage(queued.stages).kind, "drive");

  const waitingOnly = groupUpdateRuns([deployOk()], T)[0];
  const current = pickCurrentUpdateStage(waitingOnly.stages);
  assert.equal(current.kind, "smoke");
  assert.equal(current.state, "waiting");
  assert.equal(current.run, null);
});

test("cliente usa a prioridade e nao trata waiting como run ativo", () => {
  const client = read("src/components/AdminDeployMonitor.tsx");
  assert.ok(client.includes("const currentStage = pickCurrentUpdateStage(latestGroup?.stages);"));
  assert.ok(client.includes('const activeStageRun = currentStage?.state === "waiting" ? null : currentStage?.run || null;'));
  assert.ok(!client.includes('stages.find((st) => st.state === "running" || st.state === "queued" || st.state === "waiting")'));
});
