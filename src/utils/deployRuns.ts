/**
 * Regra do painel admin (pedido do Near, 18/12/2026): Build Android
 * pulado pela trava inteligente NÃO aparece no monitor de deploy —
 * nem no card principal, nem no histórico. Só aparece quando o job
 * de build realmente compilou (ou falhou tentando).
 *
 * O card "Status do Deploy Atual" é do workflow de deploy na VPS
 * Oracle; os outros workflows visíveis (Android real, Drive, smoke)
 * vão pro histórico.
 */

export interface DeployRunLike {
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  durationSeconds?: number | null;
  /**
   * Prova vinda dos jobs do run (servidor consulta a API do GitHub):
   * true = job de build executou/falhou, false = trava pulou (ou
   * ainda está decidindo), null/undefined = sem prova (jobs não
   * consultados ou consulta falhou).
   */
  androidBuildRan?: boolean | null;
}

export interface WorkflowJobLike {
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
}

export function isAndroidWorkflow(name?: string | null): boolean {
  const lower = (name || "").toLowerCase();
  return lower.includes("android") || lower.includes("apk") || lower.includes("aab");
}

export function isDeployWorkflow(name?: string | null): boolean {
  const lower = (name || "").toLowerCase();
  return lower.includes("oracle") || lower.includes("vps") || lower.includes("deploy");
}

/**
 * Classifica um run do Build Android pelos jobs dele:
 * - build pulado (skipped) => false (trava decidiu que não precisa)
 * - decide ainda rodando => false (nem aparece enquanto decide;
 *   se decidir buildar, o próximo refresh mostra)
 * - decide falhou/cancelou => true (falha real, tem que aparecer)
 * - build presente e não pulado => true (compilou ou está compilando)
 * - sem jobs => null (sem prova)
 */
export function classifyAndroidJobs(jobs?: WorkflowJobLike[] | null): boolean | null {
  if (!jobs || jobs.length === 0) return null;
  const build = jobs.find((j) => (j.name || "").toLowerCase().includes("build android packages"));
  const decide = jobs.find((j) => (j.name || "").toLowerCase().includes("precisa de android novo"));
  if (decide && decide.status !== "completed") return false;
  // Decide falhou => build vem skipped, mas a falha é real e aparece.
  if (decide && (decide.conclusion === "failure" || decide.conclusion === "cancelled")) return true;
  if (build?.conclusion === "skipped") return false;
  if (build) return true;
  return false;
}

export function shouldShowDeployRun(run: DeployRunLike): boolean {
  if (!isAndroidWorkflow(run.name)) return true;
  if (run.androidBuildRan === true) return true;
  if (run.androidBuildRan === false) return false;
  // Sem prova dos jobs (consulta falhou): falha aparece (honestidade),
  // sucesso rápido demais pra ter compilado é a trava pulando (~20s;
  // build real leva minutos), e run em andamento ainda pode estar só
  // decidindo — esconde até provar que buildou.
  if (run.conclusion === "failure" || run.conclusion === "cancelled") return true;
  if (run.status === "completed" && (run.durationSeconds || 0) >= 120) return true;
  return false;
}

export function filterVisibleDeployRuns<T extends DeployRunLike>(runs: T[]): T[] {
  return (runs || []).filter(shouldShowDeployRun);
}

/** Card principal: deploy na VPS mais recente; sem ele, o visível mais recente. */
export function pickLatestDeployRun<T extends DeployRunLike>(runs: T[]): T | null {
  const visible = filterVisibleDeployRuns(runs);
  return visible.find((r) => isDeployWorkflow(r.name)) || visible[0] || null;
}
