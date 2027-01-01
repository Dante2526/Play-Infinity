// Auditoria v209: (1) cast consultava o Lulu removido e esperava o
// deadline mesmo com Vidara pronto; (2) barra única saltava pra ~95% da
// etapa Android entre os jobs decide (pronto) e build (na fila, sem
// passos) e recuava quando os passos do build apareciam.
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
const T = Date.parse("2027-01-01T08:45:00Z");
const run = (id, name, status, conclusion) => ({
  id, name, status, conclusion, head_sha: "99f5e3afull", durationSeconds: 90,
  created_at: "2027-01-01T08:40:00Z", updated_at: "2027-01-01T08:44:00Z",
});

test("cast so consulta Vidara; resolver barra Lulu sem rede", () => {
  const cast = read("server/routes/cast.ts");
  assert.ok(!cast.includes('"lulu"'), "cast nao pode consultar provedor removido");
  assert.ok(cast.includes('provider: "vidara"'));
  assert.ok(!cast.includes("Promise.allSettled"), "sem esperar provedor morto em paralelo");
  const resolver = read("server/services/streamberryResolver.ts");
  const guard = resolver.indexOf('if (opts.provider === "lulu")');
  assert.ok(guard > 0, "defesa em profundidade no resolver");
  // Trava antes de cache/rede: nenhum fetchStreamberryPlayers antes dela
  // dentro de resolveStreamberryProviderStream.
  const fn = resolver.slice(resolver.indexOf("export async function resolveStreamberryProviderStream"));
  assert.ok(fn.indexOf('opts.provider === "lulu"') < fn.indexOf("streamCache.get"));
});

test("Android decide pronto + build na fila: metade da etapa, sem salto nem recuo", () => {
  const g = groupUpdateRuns([
    run(1, "Deploy Automático para Oracle VPS", "completed", "success"),
    run(2, "Smoke pós-deploy (Byte)", "completed", "success"),
    run(3, "Sincronizar Código com Google Drive", "completed", "success"),
    { ...run(4, "Build Android APK & AAB", "in_progress", null), androidBuildRan: true },
  ], T)[0];
  // decide 4/4 pronto, build queued steps []: fracao por job = (1+0)/2.
  const entreJobs = computeUpdateProgress(g.stages, new Map([
    [4, { doneSteps: 4, totalSteps: 4, fraction: 0.5, pendingJobs: 1 }],
  ]));
  assert.equal(entreJobs.percent, 87); // (3 + 0.5) / 4, nao ~98
  // Build comecou: 0/16 passos dele, decide segue pronto: mesma fracao.
  const buildComecou = computeUpdateProgress(g.stages, new Map([
    [4, { doneSteps: 4, totalSteps: 20, fraction: 0.5, pendingJobs: 0 }],
  ]));
  assert.equal(buildComecou.percent, entreJobs.percent, "barra nao recua");
  // Build andando: fracao sobe de verdade.
  const buildAndando = computeUpdateProgress(g.stages, new Map([
    [4, { doneSteps: 12, totalSteps: 20, fraction: 0.75, pendingJobs: 0 }],
  ]));
  assert.ok(buildAndando.percent > buildComecou.percent);
  // Sem fraction (servidor antigo): comportamento anterior preservado.
  const legado = computeUpdateProgress(g.stages, new Map([[4, { doneSteps: 2, totalSteps: 4 }]]));
  assert.equal(legado.percent, 87);
});

test("servidor calcula progresso por job e cliente usa sem inventar passo", () => {
  const server = read("server/routes/adminOps.ts");
  assert.ok(server.includes("pendingJobs"));
  assert.ok(server.includes('job.status !== "completed" && !(job.steps?.length)'));
  assert.ok(server.includes("jobFractions"));
  assert.ok(server.includes("stepProgress,"));
  const client = read("src/components/AdminDeployMonitor.tsx");
  assert.ok(client.includes("details.stepProgress ||"));
  assert.ok(client.includes("aguardando próximo job"));
});
