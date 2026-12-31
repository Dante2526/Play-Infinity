// Painel ADM: barra ÚNICA amarela de progresso pra atualização inteira
// (deploy + smoke + Drive + Android) — pedido do Near no print da v208:
// deploy terminava e smoke/Drive ficavam rodando sem barra nenhuma.
// % sem inventar: etapa pronta vale inteira, rodando vale pelos passos
// reais dela, fila vale zero.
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
const { groupUpdateRuns, computeUpdateProgress } = loadUtil();
const T = Date.parse("2026-12-31T21:17:00Z");
const run = (id, name, status, conclusion, extra = {}) => ({
  id, name, status, conclusion, head_sha: "b81b3d9full", durationSeconds: 90,
  created_at: "2026-12-31T21:12:00Z", updated_at: "2026-12-31T21:16:00Z", ...extra,
});
const deploy = (status, conclusion) => run(1, "Deploy Automático para Oracle VPS", status, conclusion);
const smoke = (status, conclusion) => run(2, "Smoke pós-deploy (Byte)", status, conclusion);
const drive = (status, conclusion) => run(3, "Sincronizar Código com Google Drive", status, conclusion);

test("print do Near: deploy pronto, smoke e Drive rodando — barra soma os tres", () => {
  const g = groupUpdateRuns([deploy("completed", "success"), smoke("in_progress", null), drive("in_progress", null)], T)[0];
  // Sem passos conhecidos ainda: piso provado = 1 de 3 etapas.
  assert.deepEqual(computeUpdateProgress(g.stages), { percent: 33, doneStages: 1, totalStages: 3 });
  // Com passos reais: smoke 2/5 + Drive 1/4 entram na mesma barra.
  const comPassos = computeUpdateProgress(g.stages, new Map([
    [2, { doneSteps: 2, totalSteps: 5 }],
    [3, { doneSteps: 1, totalSteps: 4 }],
  ]));
  assert.equal(comPassos.percent, 54); // piso de (1 + 0.4 + 0.25) / 3, sem arredondar pra cima
  assert.equal(comPassos.doneStages, 1);
});

test("fila e espera valem zero; nada comeca inventando progresso", () => {
  const g = groupUpdateRuns([deploy("queued", null), drive("queued", null)], T)[0];
  assert.equal(computeUpdateProgress(g.stages).percent, 0);
  // Deploy pronto e smoke ainda nao apareceu: barra nao fecha em 100.
  const esperando = groupUpdateRuns([deploy("completed", "success")], T)[0];
  const p = computeUpdateProgress(esperando.stages);
  assert.equal(p.totalStages, 2);
  assert.equal(p.percent, 50);
});

test("tudo encerrado fecha 100; smoke ausente apos janela nao segura a barra", () => {
  const g = groupUpdateRuns([deploy("completed", "success"), smoke("completed", "success"), drive("completed", "success")], T)[0];
  assert.deepEqual(computeUpdateProgress(g.stages), { percent: 100, doneStages: 3, totalStages: 3 });
  const semSmoke = groupUpdateRuns([deploy("completed", "success")], T + 30 * 60 * 1000)[0];
  assert.deepEqual(computeUpdateProgress(semSmoke.stages), { percent: 100, doneStages: 1, totalStages: 1 });
});

test("etapa rodando com todos os passos prontos nao vira etapa pronta", () => {
  const g = groupUpdateRuns([deploy("completed", "success"), smoke("in_progress", null)], T)[0];
  const p = computeUpdateProgress(g.stages, { 2: { doneSteps: 5, totalSteps: 5 } });
  assert.ok(p.percent < 100);
  assert.equal(p.doneStages, 1);
});

test("falha encerra a etapa sem contar como pronta", () => {
  const g = groupUpdateRuns([deploy("completed", "failure")], T)[0];
  assert.deepEqual(computeUpdateProgress(g.stages), { percent: 100, doneStages: 0, totalStages: 1 });
});

test("cliente: uma barra so, amarela, sem barra antiga do deploy", () => {
  const client = read("src/components/AdminDeployMonitor.tsx");
  assert.ok(client.includes("computeUpdateProgress(latestGroup?.stages"));
  assert.ok(client.includes("Progresso da atualização"));
  assert.ok(client.includes('role="progressbar"'));
  assert.ok(client.includes("from-amber-500 to-yellow-400"));
  assert.ok(client.includes("etapas prontas"));
  assert.ok(client.includes("passo {Math.min(steps.doneSteps + 1, steps.totalSteps)} de {steps.totalSteps}"));
  // Barra antiga só-do-deploy (relógio/média) saiu: uma barra só no card.
  assert.ok(!client.includes("liveProgressPercent"));
  assert.ok(!client.includes("Barra de Progresso Visual (só deploy)"));
  assert.equal((client.match(/role="progressbar"/g) || []).length, 1);
});

test("servidor manda passos de todas as etapas ativas, nao so da primeira", () => {
  const server = read("server/routes/adminOps.ts");
  assert.ok(server.includes("activeStagesDetails"));
  assert.ok(server.includes('st.state === "running" || st.state === "queued"'));
  assert.ok(server.includes("Promise.all("));
  // Todos os jobs do run (Android decide+build), nao so o primeiro.
  assert.ok(server.includes("flatMap((job: any)"));
  assert.ok(server.includes("activeRunDetails,"));
});
