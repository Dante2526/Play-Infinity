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
  id?: number | null;
  head_sha?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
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

/**
 * Conclusões de falha reais da API do GitHub Actions. Sem isto,
 * timed_out/startup_failure/action_required caíam em "unknown" e o
 * card único mostrava verde "Atualização no ar" (auditoria v207).
 */
const FAILURE_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
  "action_required",
]);

export function isFailureConclusion(conclusion?: string | null): boolean {
  return FAILURE_CONCLUSIONS.has((conclusion || "").toLowerCase());
}

/** Status transitórios do GitHub que ainda estão na fila/esperando. */
const QUEUED_STATUSES = new Set(["queued", "waiting", "pending", "requested"]);

export function isQueuedStatus(status?: string | null): boolean {
  return QUEUED_STATUSES.has((status || "").toLowerCase());
}

export function isDeployWorkflow(name?: string | null): boolean {
  const lower = (name || "").toLowerCase();
  if (lower.includes("catálogos") || lower.includes("catalogos")) return false;
  return lower.includes("deploy");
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
  if (decide && isFailureConclusion(decide.conclusion)) return true;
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
  if (isFailureConclusion(run.conclusion)) return true;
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

/**
 * Card único de atualização (pedido do Near, 31/12/2026): os workflows
 * do MESMO commit (deploy no GitHub/VPS, smoke, Drive, Android real)
 * são etapas de uma atualização só — um card, um estado geral, um
 * amarelo. Antes cada workflow virava linha própria no histórico e o
 * painel "carregava amarelo" várias vezes pro mesmo envio.
 */
export type UpdateStageKind = "deploy" | "smoke" | "drive" | "android" | "other";
export type UpdateStageState = "success" | "failure" | "running" | "queued" | "waiting" | "unknown";

export interface UpdateStage<T extends DeployRunLike = DeployRunLike> {
  kind: UpdateStageKind;
  label: string;
  state: UpdateStageState;
  run: T | null;
}

export interface UpdateGroup<T extends DeployRunLike = DeployRunLike> {
  sha: string;
  runs: T[];
  deployRun: T | null;
  stages: UpdateStage<T>[];
  /** running = alguma etapa ativa ou smoke ainda esperado; failure =
   * deploy (ou etapa) falhou; success = deploy ok e nada pendente. */
  overall: "running" | "success" | "failure";
  /** Deploy no ar mas smoke falhou: alerta, sem fingir que caiu. */
  smokeFailedAfterDeploy: boolean;
}

export function classifyWorkflowKind(name?: string | null): UpdateStageKind {
  const lower = (name || "").toLowerCase();
  if (lower.includes("smoke")) return "smoke";
  if (isAndroidWorkflow(lower)) return "android";
  if (lower.includes("drive") || lower.includes("sincronizar código")) return "drive";
  // Catálogos SQLite roda NA VPS mas não é deploy da atualização.
  if (lower.includes("catálogos") || lower.includes("catalogos")) return "other";
  if (lower.includes("deploy")) return "deploy";
  return "other";
}

const STAGE_LABELS: Record<UpdateStageKind, string> = {
  deploy: "GitHub — testes, build e envio pra VPS",
  smoke: "Smoke — conferência rápida do site no ar",
  drive: "Cópia do código pro Google Drive",
  android: "Build Android (APK/AAB)",
  other: "Outra etapa",
};

function stageState(run: DeployRunLike): UpdateStageState {
  if (run.status === "in_progress") return "running";
  if (isQueuedStatus(run.status)) return "queued";
  if (run.conclusion === "success") return "success";
  if (isFailureConclusion(run.conclusion)) return "failure";
  return "unknown";
}

/** Smoke nasce do deploy concluído; sem registro logo depois é espera,
 * muito depois é só ausência na lista (não inventa pendência eterna). */
export const SMOKE_WAIT_WINDOW_MS = 10 * 60 * 1000;

export function groupUpdateRuns<T extends DeployRunLike & { head_sha?: string | null; created_at?: string | null; updated_at?: string | null }>(
  runs: T[],
  nowMs: number = Date.now(),
): UpdateGroup<T>[] {
  const visible = filterVisibleDeployRuns(runs || []);
  const bySha = new Map<string, T[]>();
  for (const run of visible) {
    const sha = (run.head_sha || "").trim() || `sem-sha-${run.name || "run"}`;
    const list = bySha.get(sha) || [];
    list.push(run);
    bySha.set(sha, list);
  }
  const groups: UpdateGroup<T>[] = [];
  for (const [sha, groupRuns] of bySha) {
    const byKind = new Map<UpdateStageKind, T>();
    for (const run of groupRuns) {
      const kind = classifyWorkflowKind(run.name);
      if (!byKind.has(kind)) byKind.set(kind, run);
    }
    const deployRun = byKind.get("deploy") || null;
    const stages: UpdateStage<T>[] = [];
    const order: UpdateStageKind[] = ["deploy", "smoke", "drive", "android", "other"];
    for (const kind of order) {
      const run = byKind.get(kind) || null;
      if (run) {
        stages.push({ kind, label: kind === "other" ? (run.name || STAGE_LABELS.other) : STAGE_LABELS[kind], state: stageState(run), run });
      } else if (kind === "smoke" && deployRun?.status === "completed" && deployRun.conclusion === "success") {
        const finishedMs = Date.parse(deployRun.updated_at || deployRun.created_at || "");
        const waiting = Number.isFinite(finishedMs) && nowMs - finishedMs < SMOKE_WAIT_WINDOW_MS;
        stages.push({ kind, label: STAGE_LABELS.smoke, state: waiting ? "waiting" : "unknown", run: null });
      }
    }
    const deployState = deployRun ? stageState(deployRun) : null;
    const smokeStage = stages.find((s) => s.kind === "smoke");
    const smokeFailedAfterDeploy = deployState === "success" && smokeStage?.state === "failure";
    const anyActive = stages.some((s) => s.state === "running" || s.state === "queued" || s.state === "waiting");
    // Smoke falhando com deploy no ar é alerta dentro do card, não
    // "atualização falhou": o site novo já está servindo.
    const anyFailure = stages.some((s) => s.state === "failure" && !(s.kind === "smoke" && deployState === "success"))
      // Deploy terminou sem sucesso (skipped/neutral/stale): não é
      // "atualização no ar", mesmo sem conclusão de falha clássica.
      || (deployState === "unknown" && deployRun?.status === "completed");
    groups.push({
      sha,
      runs: groupRuns,
      deployRun,
      stages,
      overall: anyActive ? "running" : anyFailure ? "failure" : "success",
      smokeFailedAfterDeploy,
    });
  }
  // Grupo da atualização mais recente primeiro (deploy manda; sem deploy,
  // o run mais novo do grupo).
  const groupTime = (g: UpdateGroup<T>) => Math.max(...g.runs.map((r) => Date.parse(r.created_at || "") || 0));
  return groups.sort((a, b) => {
    const aDeploy = a.deployRun ? Date.parse(a.deployRun.created_at || "") || 0 : 0;
    const bDeploy = b.deployRun ? Date.parse(b.deployRun.created_at || "") || 0 : 0;
    return (bDeploy || groupTime(b)) - (aDeploy || groupTime(a));
  });
}

/**
 * Etapa "atual" do card: quem está rodando/na fila manda. Smoke em
 * "waiting" (ainda nem apareceu no GitHub, run null) só é a atual se
 * nada mais estiver ativo — senão ele escondia Drive/Android rodando
 * e o painel de passos não abria (auditoria v208).
 */
export function pickCurrentUpdateStage<T extends DeployRunLike>(
  stages: UpdateStage<T>[] | null | undefined,
): UpdateStage<T> | null {
  const list = stages || [];
  return list.find((s) => s.state === "running" || s.state === "queued")
    || list.find((s) => s.state === "waiting")
    || null;
}

/**
 * Barra ÚNICA de progresso da atualização (pedido do Near, 31/12/2026):
 * um carregamento amarelo só, pra deploy + smoke + Drive + Android.
 * Antes a barra era só do deploy — ele terminava e smoke/Drive ficavam
 * "rodando agora" sem progresso nenhum na tela.
 *
 * Verdade sem inventar %: cada etapa pesa igual (é contagem de etapas,
 * não previsão de tempo). Etapa pronta/encerrada vale inteira; etapa
 * rodando vale pela fração REAL de passos concluídos dela no GitHub
 * (passos vêm do servidor, pra TODAS as etapas ativas); fila/espera
 * vale zero. Sem passos conhecidos, etapa rodando vale zero na conta —
 * a barra mostra o piso provado, nunca um número chutado pelo relógio.
 */
export interface StageStepProgress {
  doneSteps: number;
  totalSteps: number;
  /**
   * Fração provada da etapa quando o run tem vários jobs (Android
   * decide+build): média da fração de cada job. Sem isso, decide pronto
   * com build ainda na fila (steps []) lia 4/4 = 95% da etapa e a barra
   * recuava quando os passos do build apareciam (auditoria v209).
   */
  fraction?: number;
  /** Jobs ainda sem passos conhecidos (na fila): UI não inventa "passo X de Y". */
  pendingJobs?: number;
}

export interface UpdateProgress {
  /** 0–100, inteiro. 100 só com todas as etapas encerradas. */
  percent: number;
  /** Etapas com sucesso (rótulo "X de Y etapas prontas"). */
  doneStages: number;
  totalStages: number;
}

export function computeUpdateProgress<T extends DeployRunLike>(
  stages: UpdateStage<T>[],
  stepProgressByRunId: Map<number, StageStepProgress> | Record<number, StageStepProgress> = {},
): UpdateProgress {
  // Etapa "unknown" sem run é smoke que nunca apareceu na lista após a
  // janela de espera: não é pendência, não segura a barra abaixo de 100.
  const counted = (stages || []).filter((s) => !(s.state === "unknown" && !s.run));
  if (counted.length === 0) return { percent: 0, doneStages: 0, totalStages: 0 };
  const lookup = (runId?: number | null): StageStepProgress | undefined => {
    if (runId == null) return undefined;
    return stepProgressByRunId instanceof Map ? stepProgressByRunId.get(runId) : stepProgressByRunId[runId];
  };
  let fractionSum = 0;
  let doneStages = 0;
  for (const stage of counted) {
    if (stage.state === "success") {
      fractionSum += 1;
      doneStages += 1;
    } else if (stage.state === "failure" || stage.state === "unknown") {
      // Encerrada (falhou ou terminou skipped/neutral): o trabalho dela
      // acabou — conta inteira no avanço, sem contar como "pronta".
      fractionSum += 1;
    } else if (stage.state === "running") {
      const steps = lookup(stage.run?.id);
      if (steps && typeof steps.fraction === "number" && Number.isFinite(steps.fraction)) {
        fractionSum += Math.min(0.95, Math.max(0, steps.fraction));
      } else if (steps && steps.totalSteps > 0) {
        // Teto abaixo de 1: todos os passos conhecidos prontos mas run
        // ainda ativo não é etapa pronta até o GitHub encerrar o run.
        fractionSum += Math.min(0.95, Math.max(0, steps.doneSteps) / steps.totalSteps);
      }
    }
    // queued/waiting: zero — ainda não começou, sem progresso inventado.
  }
  const allTerminal = counted.every((s) => s.state === "success" || s.state === "failure" || s.state === "unknown");
  const percent = allTerminal
    ? 100
    : Math.min(99, Math.floor((fractionSum / counted.length) * 100));
  return { percent, doneStages, totalStages: counted.length };
}
