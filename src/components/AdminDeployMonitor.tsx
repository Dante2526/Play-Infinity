import React, { useState, useEffect, useCallback } from "react";
import { adminFetch } from "../services/adminApi";
import { computeUpdateProgress, filterVisibleDeployRuns, groupUpdateRuns, isFailureConclusion, isQueuedStatus, pickCurrentUpdateStage, pickLatestDeployRun, type UpdateStageState } from "../utils/deployRuns";
import { ConfirmModal } from "./ConfirmModal";
import {
  Server,
  Cpu,
  HardDrive,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Clock,
  GitCommit,
  GitBranch,
  ExternalLink,
  Wifi,
  WifiOff,
  Radio,
  Terminal,
  Play,
  RotateCw,
  Layers,
  ShieldCheck,
  Check,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Info
} from "lucide-react";

interface VpsTelemetryData {
  success: boolean;
  timestamp: string;
  queryDurationMs: number;
  proxyStatus: {
    online: boolean;
    latencyMs: number;
    httpStatus: number;
    url: string;
    error: string | null;
  };
  webServerStatus: {
    online: boolean;
    platform: string;
    nodeVersion: string;
    uptimeSeconds: number;
    memoryUsageMb: number;
  };
  vpsHardware: {
    hasSsh: boolean;
    error: string | null;
    ram: {
      totalMb: number;
      usedMb: number;
      freeMb: number;
      buffCacheMb: number;
      availableMb: number;
      usedPercent: number;
    };
    swap: {
      totalMb: number;
      usedMb: number;
      freeMb: number;
      usedPercent: number;
    };
    uptime: string;
    loadAverage: [number, number, number];
    pm2Processes: Array<{
      name: string;
      status: string;
      memoryMb: number;
      cpuPercent: number;
      restarts: number;
      pmId?: number | null;
      pid?: number | null;
    }>;
  };
}

interface GitHubRun {
  id: number;
  name: string;
  display_title: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | null;
  html_url: string;
  head_branch: string;
  head_sha: string;
  created_at: string;
  updated_at: string;
  durationSeconds: number;
  androidBuildRan?: boolean | null;
  actor: {
    login: string;
    avatar_url: string;
  };
  commit: {
    message: string;
    author: string;
    timestamp: string;
  };
}

interface RunStep {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "skipped" | null;
}

interface ActiveRunDetails {
  runId?: number;
  kind?: string;
  currentStepName: string | null;
  steps: RunStep[];
  stepProgress?: { doneSteps: number; totalSteps: number; fraction: number; pendingJobs: number };
  estimatedRemainingSeconds: number;
  estimatedProgressPercent: number;
}

interface GitHubRunsResponse {
  success: boolean;
  repo: string;
  total_count: number;
  runs: GitHubRun[];
  latestFailedJobStep?: string | null;
  averageDurationSeconds?: number;
  activeRunDetails?: ActiveRunDetails | null;
  /** Passos de todas as etapas ativas (deploy/smoke/Drive/Android). */
  activeStagesDetails?: ActiveRunDetails[];
  error?: string;
}

/**
 * Extrai o título limpo do commit e separa o corpo detalhado (se houver),
 * evitando blocos de texto gigantes que quebram o layout no celular.
 */
function parseCommitMessage(rawMessage: string) {
  if (!rawMessage) return { title: "Sem descrição", body: "" };
  const clean = rawMessage.trim().replace(/^"|"$/g, "");

  // 1. Tenta quebrar na primeira quebra de linha (\r ou \r\n)
  const newlineMatch = clean.match(/^([^\r\r\n]+)(?:[\r\r\n]+([\s\S]*))?$/);
  if (newlineMatch && newlineMatch[2]?.trim()) {
    return {
      title: newlineMatch[1].trim(),
      body: newlineMatch[2].trim(),
    };
  }

  // 2. Se for uma linha única mas contiver separador comum (ex: " == ")
  if (clean.includes(" == ")) {
    const parts = clean.split(" == ");
    return {
      title: parts[0].trim(),
      body: "== " + parts.slice(1).join(" == ").trim(),
    };
  }

  // 3. Se for muito longa (> 110 caracteres) sem quebra de linha
  if (clean.length > 110) {
    const sentenceEnd = clean.search(/[.!?](?:\s+|$)/);
    if (sentenceEnd !== -1 && sentenceEnd < 130) {
      return {
        title: clean.slice(0, sentenceEnd + 1).trim(),
        body: clean.slice(sentenceEnd + 1).trim(),
      };
    }
    const cutIndex = clean.lastIndexOf(" ", 105);
    const splitPoint = cutIndex > 40 ? cutIndex : 95;
    return {
      title: clean.slice(0, splitPoint).trim() + "...",
      body: clean.slice(splitPoint).trim(),
    };
  }

  return { title: clean, body: "" };
}

/**
 * Retorna as informações visuais da badge conforme o nome do workflow do GitHub Actions.
 */
function getWorkflowBadge(name?: string) {
  const lower = (name || "").toLowerCase();
  if (lower.includes("android") || lower.includes("apk") || lower.includes("aab")) {
    return {
      label: "Build Android APK",
      className: "bg-blue-500/20 text-blue-300 border-blue-500/40",
      dotClass: "bg-blue-400"
    };
  }
  if (lower.includes("oracle") || lower.includes("vps") || lower.includes("deploy")) {
    return {
      label: "Deploy VPS",
      className: "bg-orange-500/20 text-orange-300 border-orange-500/40",
      dotClass: "bg-orange-400"
    };
  }
  if (lower.includes("drive") || lower.includes("sync")) {
    return {
      label: "Google Drive",
      className: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40",
      dotClass: "bg-emerald-400"
    };
  }
  return {
    label: name || "Workflow",
    className: "bg-neutral-800 text-neutral-300 border-neutral-700",
    dotClass: "bg-neutral-400"
  };
}

const STAGE_STATE_TEXT: Record<UpdateStageState, string> = {
  success: "pronto",
  failure: "falhou",
  running: "rodando agora",
  queued: "na fila",
  waiting: "aguardando começar",
  unknown: "sem registro nesta lista",
};

export function AdminDeployMonitor() {
  const githubRepo = "Dante2526/Play-Infinity";

  // Estados de Telemetria da VPS
  const [vpsData, setVpsData] = useState<VpsTelemetryData | null>(null);
  const [vpsLoading, setVpsLoading] = useState(false);
  const [vpsError, setVpsError] = useState<string | null>(null);
  const [lastVpsRefresh, setLastVpsRefresh] = useState<Date | null>(null);

  // Estados dos Deploys do GitHub Actions
  const [githubData, setGithubData] = useState<GitHubRunsResponse | null>(null);
  const [githubLoading, setGithubLoading] = useState(false);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [lastGithubRefresh, setLastGithubRefresh] = useState<Date | null>(null);
  const [currentTime, setCurrentTime] = useState(() => Date.now());
  const [expandCommitDetails, setExpandCommitDetails] = useState(false);

  // Estado e ativação instantânea do DevTools Mobile (Eruda) na aba atual
  const [erudaActive, setErudaActive] = useState<boolean>(() => {
    return typeof localStorage !== "undefined" && localStorage.getItem("playinfinity_eruda_active") === "true";
  });

  const handleToggleEruda = (enable: boolean) => {
    if (enable) {
      try {
        localStorage.setItem("playinfinity_eruda_active", "true");
        const url = new URL(window.location.href);
        url.searchParams.set("debug", "true");
        window.history.replaceState({}, "", url.pathname + url.search + url.hash);

        if ((window as any).eruda) {
          (window as any).eruda.init();
          (window as any).eruda.show();
        } else {
          const script = document.createElement("script");
          script.src = "https://cdn.jsdelivr.net/npm/eruda";
          script.onload = () => {
            if ((window as any).eruda) {
              (window as any).eruda.init();
              (window as any).eruda.show();
            }
          };
          document.head.appendChild(script);
        }
        setErudaActive(true);
      } catch (e) {
        console.warn("Erro ao ativar Eruda:", e);
      }
    } else {
      try {
        localStorage.removeItem("playinfinity_eruda_active");
        const url = new URL(window.location.href);
        url.searchParams.delete("debug");
        url.searchParams.delete("eruda");
        url.searchParams.delete("dev");
        url.searchParams.delete("devtools");
        const newSearch = url.searchParams.toString();
        window.history.replaceState({}, "", url.pathname + (newSearch ? "?" + newSearch : "") + url.hash);

        if ((window as any).eruda) {
          try {
            (window as any).eruda.destroy();
          } catch (e) {}
        }
        setErudaActive(false);
      } catch (e) {
        console.warn("Erro ao desativar Eruda:", e);
      }
    }
  };

  // Um card só por atualização: roda enquanto QUALQUER etapa do commit
  // mais novo estiver ativa (deploy, smoke, Drive, Android) — não só o
  // deploy, senão o smoke rodava com refresh lento e amarelo separado.
  // Relógio ÚNICO (auditoria v207): grupos, ticker e refresh derivam do
  // mesmo currentTime — dois relógios travavam o card em amarelo após a
  // janela de espera do smoke, exigindo reload manual.
  const visibleRuns: GitHubRun[] = filterVisibleDeployRuns(githubData?.runs || []);
  const updateGroups = groupUpdateRuns(visibleRuns, currentTime);
  const latestGroup = updateGroups[0] || null;
  // Sem deploy no grupo mais novo, o card é do run DESSE grupo — nunca
  // do deploy de um commit anterior (misturava hash/autor/logs).
  const latestRun = latestGroup?.deployRun || latestGroup?.runs[0] || pickLatestDeployRun(visibleRuns);
  const historyGroups = updateGroups.slice(1, 5);
  const deployStage = latestGroup?.stages.find((st) => st.kind === "deploy") || null;
  const isUpdateActive = latestGroup?.overall === "running";
  const isDeployRunning = isUpdateActive;
  // Rodando/fila manda sobre smoke "waiting" (run null): senão o smoke
  // que ainda nem apareceu escondia Drive/Android ativos (auditoria v208).
  const currentStage = pickCurrentUpdateStage(latestGroup?.stages);
  const activeStageRun = currentStage?.state === "waiting" ? null : currentStage?.run || null;
  const isStageActive = Boolean(activeStageRun && (activeStageRun.status === "in_progress" || isQueuedStatus(activeStageRun.status)));

  // Cálculo de duração decorrida ao vivo
  const liveElapsedSeconds = latestRun && isUpdateActive
    ? Math.max(0, Math.floor((currentTime - Math.min(...(latestGroup?.runs || [latestRun]).map((r) => new Date(r.created_at).getTime()))) / 1000))
    : (latestRun?.durationSeconds || 0);

  // Média de duração calculada de builds anteriores ou padrão de 85s
  const avgDuration = githubData?.averageDurationSeconds || 85;

  // Tempo restante estimado (só faz sentido pra etapa de deploy)
  const liveRemainingSeconds = deployStage?.state === "queued"
    ? avgDuration
    : Math.max(5, avgDuration - liveElapsedSeconds);

  // Barra ÚNICA amarela pra atualização inteira (pedido do Near): soma
  // as etapas — pronta vale inteira, rodando vale pelos passos reais
  // dela (servidor manda os passos de TODAS as ativas: deploy, smoke,
  // Drive, Android), fila vale zero. Sem % inventado pelo relógio.
  const activeStagesDetails: ActiveRunDetails[] = githubData?.activeStagesDetails?.length
    ? githubData.activeStagesDetails
    : githubData?.activeRunDetails
      ? [githubData.activeRunDetails]
      : [];
  const detailsByRunId = new Map<number, ActiveRunDetails>();
  for (const details of activeStagesDetails) {
    if (details.runId != null) detailsByRunId.set(details.runId, details);
  }
  // Servidor antigo sem runId: detalhe singular é da primeira etapa ativa.
  if (detailsByRunId.size === 0 && activeStagesDetails[0] && activeStageRun) {
    detailsByRunId.set(activeStageRun.id, activeStagesDetails[0]);
  }
  const stepProgressByRunId = new Map<number, { doneSteps: number; totalSteps: number; fraction?: number; pendingJobs?: number }>();
  for (const [runId, details] of detailsByRunId) {
    // Servidor manda progresso por job (Android decide+build): decide
    // pronto com build na fila não vira 4/4 da etapa (auditoria v209).
    stepProgressByRunId.set(runId, details.stepProgress || {
      doneSteps: details.steps.filter((s) => s.status === "completed").length,
      totalSteps: details.steps.length,
    });
  }
  const updateProgress = computeUpdateProgress(latestGroup?.stages || [], stepProgressByRunId);

  // Ticker de 1 segundo para atualizar o cronômetro e a barra de progresso em tempo real quando houver deploy em andamento
  useEffect(() => {
    if (!isDeployRunning) return;

    const timer = setInterval(() => {
      setCurrentTime(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, [isDeployRunning]);

  // Ações da VPS e Terminal Modal
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [terminalOutput, setTerminalOutput] = useState<{ title: string; output: string; code?: number } | null>(null);
  const [triggerLoading, setTriggerLoading] = useState(false);
  const [triggerSuccess, setTriggerSuccess] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<
    | { kind: "deploy" }
    | { kind: "vps"; action: "restart-all" | "restart-proxy"; title: string }
    | null
  >(null);

  // Carregar dados da VPS
  const fetchVpsData = useCallback(async () => {
    setVpsLoading(true);
    try {
      const res = await adminFetch("/api/admin/vps-telemetry");
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        return;
      }
      const rawText = await res.text();
      let data: VpsTelemetryData;
      try {
        data = JSON.parse(rawText);
      } catch {
        return;
      }
      if (!res.ok) throw new Error(`Status ${res.status}`);
      setVpsError(null);
      setVpsData(data);
      setLastVpsRefresh(new Date());
    } catch (err: any) {
      if (!err?.message?.includes("JSON") && !err?.message?.includes("Failed to fetch")) {
        setVpsError(err?.message || "Falha ao carregar telemetria da VPS");
      }
    } finally {
      setVpsLoading(false);
    }
  }, []);

  // Carregar histórico de deploys do GitHub Actions
  const fetchGithubRuns = useCallback(async () => {
    setGithubLoading(true);
    try {
      const params = new URLSearchParams();
      if (githubRepo) params.set("repo", githubRepo);

      const res = await adminFetch(`/api/admin/github-runs?${params.toString()}`);
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        // Servidor reiniciando durante o deploy no PM2; mantém os dados na tela sem piscar erro
        return;
      }

      const rawText = await res.text();
      let data: GitHubRunsResponse;
      try {
        data = JSON.parse(rawText);
      } catch {
        // Ignora respostas transitórias em HTML do Nginx durante o restart
        return;
      }

      if (!res.ok || !data.success) {
        throw new Error(data.error || `Erro ${res.status}`);
      }

      setGithubError(null);
      setGithubData(data);
      // Relógio anda junto com o dado novo: sem isto, currentTime
      // congelado da montagem travava o card em amarelo (auditoria v207).
      setCurrentTime(Date.now());
      setLastGithubRefresh(new Date());
    } catch (err: any) {
      if (!err?.message?.includes("JSON") && !err?.message?.includes("Failed to fetch")) {
        setGithubError(err?.message || "Falha ao consultar GitHub Actions");
      }
    } finally {
      setGithubLoading(false);
    }
  }, [githubRepo]);

  // Carregamento inicial (montagem / troca de repo)
  useEffect(() => {
    fetchVpsData();
    fetchGithubRuns();
  }, [fetchVpsData, fetchGithubRuns]);

  // Auto-refresh periódico — usa booleano estável em vez de githubData?.runs
  // nas deps para não criar loop infinito de requisições a cada resposta.
  useEffect(() => {
    const intervalMs = isDeployRunning ? 10000 : 30000;

    const interval = setInterval(() => {
      if (document.hidden) return;
      fetchVpsData();
      fetchGithubRuns();
    }, intervalMs);

    return () => clearInterval(interval);
  }, [fetchVpsData, fetchGithubRuns, isDeployRunning]);

  // Executar ação de manutenção na VPS (Reiniciar, Git pull & build)
  const handleVpsAction = async (action: "restart-all" | "reload-all" | "restart-proxy" | "restart-app" | "reload-app" | "git-pull-build", title: string) => {
    setActionLoading(action);
    try {
      const res = await adminFetch("/api/admin/vps-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action })
      });
      
      const rawText = await res.text();
      let data: any;
      try {
        data = JSON.parse(rawText);
      } catch {
        if (!res.ok) {
          throw new Error(`Servidor respondeu com status ${res.status} (${res.statusText || "Serviço reiniciando ou indisponível temporariamente"}).`);
        }
        throw new Error("Resposta em formato inesperado do servidor.");
      }

      setTerminalOutput({
        title,
        output: data.stdout || data.stderr || (data.success ? "Comando executado com sucesso." : data.error || "Falha na execução."),
        code: data.code ?? (data.success ? 0 : 1)
      });

      // Recarrega telemetria após a ação
      setTimeout(fetchVpsData, 2000);
    } catch (err: any) {
      setTerminalOutput({
        title,
        output: `Erro ao enviar comando: ${err.message}`,
        code: 1
      });
    } finally {
      setActionLoading(null);
    }
  };

  // Disparar deploy manual via GitHub Actions
  const handleTriggerDeploy = async () => {
    setTriggerLoading(true);
    setTriggerSuccess(null);
    setGithubError(null);

    try {
      const res = await adminFetch("/api/admin/github-trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: githubRepo,
          branch: "main"
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Falha ao disparar workflow");
      }

      setTriggerSuccess("Deploy disparado com sucesso no GitHub Actions!");
      setTimeout(() => {
        setTriggerSuccess(null);
        fetchGithubRuns();
      }, 3500);
    } catch (err: any) {
      setGithubError(err.message);
    } finally {
      setTriggerLoading(false);
    }
  };

  // Formatação de data amigável
  const formatDateTime = (dateStr: string) => {
    try {
      const d = new Date(dateStr);
      return d.toLocaleDateString("pt-BR", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return dateStr;
    }
  };

  // Formatação amigável de duração (segundos -> m s)
  const formatDuration = (seconds: number) => {
    if (!seconds || seconds <= 0) return "0s";
    if (seconds < 60) return `${seconds}s`;
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}m ${secs}s`;
  };

  return (
    <div className="space-y-8 animate-fade-in">
      {/* Barra de Ações do Monitor */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 bg-[#1c1c1e]/60 border border-white/10 backdrop-blur-xl rounded-[24px] p-5 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="p-3 bg-orange-500/20 text-orange-400 rounded-2xl">
            <Radio className="w-6 h-6 motion-safe:animate-pulse" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-white flex items-center gap-2">
              Monitor de Infraestrutura & Deploy
            </h2>
            <p className="text-white/50 text-xs">
              Oracle VPS Always Free (São Paulo) & GitHub Actions CI/CD
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5 w-full sm:w-auto justify-end">
          <button
            onClick={() => {
              fetchVpsData();
              fetchGithubRuns();
            }}
            disabled={vpsLoading || githubLoading}
            className="flex items-center gap-2 px-4 py-2 bg-white/5 hover:bg-white/10 active:scale-95 text-white/80 hover:text-white rounded-xl text-xs font-semibold border border-white/10 transition-all cursor-pointer disabled:opacity-50"
            title="Atualizar métricas agora"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${vpsLoading || githubLoading ? "motion-safe:animate-spin text-orange-400" : ""}`} />
            Atualizar
          </button>

        </div>
      </div>

      {/* ======================================================== */}
      {/* SEÇÃO 1: STATUS DE DEPLOY DO GITHUB ACTIONS             */}
      {/* ======================================================== */}
      <div className="bg-[#1c1c1e]/60 border border-white/10 backdrop-blur-xl rounded-[28px] p-6 sm:p-8 shadow-xl">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <div className="flex items-start sm:items-center gap-3">
              <div className="p-2.5 bg-purple-500/20 text-purple-400 rounded-xl shrink-0">
                <GitBranch className="w-5 h-5" />
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3">
                <h3 className="text-xl sm:text-2xl font-bold text-white leading-tight">
                  Status de Deploy & CI/CD
                </h3>
                <span className="px-3 py-1 bg-white/10 text-white/70 rounded-full text-xs font-semibold w-fit">
                  GitHub Actions
                </span>
              </div>
            </div>
            <p className="text-white/50 text-sm mt-1 ml-11">
              Acompanhamento contínuo dos builds e atualizações enviadas para a VPS da Oracle.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              onClick={() => setPendingAction({ kind: "deploy" })}
              disabled={triggerLoading}
              className="flex items-center gap-2 px-5 py-2.5 bg-gradient-to-r from-orange-600 to-amber-600 hover:from-orange-500 hover:to-amber-500 active:scale-95 text-white rounded-xl font-bold text-xs shadow-lg shadow-orange-600/20 transition-all cursor-pointer disabled:opacity-50"
              title="Disparar workflow do deploy no GitHub Actions agora"
            >
              <Play className={`w-3.5 h-3.5 fill-current ${triggerLoading ? "motion-safe:animate-pulse" : ""}`} />
              {triggerLoading ? "Disparando..." : "Forçar Novo Deploy"}
            </button>

            <button
              onClick={() => setPendingAction({ kind: "vps", action: "restart-all", title: "Zero-Downtime" })}
              disabled={actionLoading !== null}
              className="flex items-center gap-2 px-4 py-2.5 bg-white/10 hover:bg-white/20 active:scale-95 text-white rounded-xl text-xs font-bold transition-all cursor-pointer disabled:opacity-50"
              title="Recarregar todos os processos da VPS sem derrubar streams ativos"
            >
              <RotateCw className={`w-3.5 h-3.5 ${actionLoading === "restart-all" ? "motion-safe:animate-spin text-orange-400" : ""}`} />
              {actionLoading === "restart-all" ? "Recarregando..." : "Zero-Downtime"}
            </button>
          </div>
        </div>

        {triggerSuccess && (
          <div className="mb-6 p-4 bg-emerald-500/10 border border-emerald-500/30 rounded-2xl text-emerald-400 text-sm font-semibold flex items-center gap-2.5 animate-fade-in">
            <CheckCircle2 className="w-5 h-5 shrink-0" />
            {triggerSuccess}
          </div>
        )}

        {githubError && (
          <div className="mb-6 p-4 bg-red-500/10 border border-red-500/30 rounded-2xl text-red-400 text-sm font-semibold flex items-center gap-2.5 animate-fade-in">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <p>{githubError}</p>
          </div>
        )}

        {/* Card Destaque: Último Deploy */}
        {githubLoading && !githubData ? (
          <div className="p-6 rounded-[24px] border border-white/5 bg-[#141414] motion-safe:animate-pulse space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/5">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-white/10 shrink-0" />
                <div className="space-y-2">
                  <div className="h-4 w-36 bg-white/10 rounded-md" />
                  <div className="h-3 w-48 bg-white/5 rounded-md" />
                </div>
              </div>
              <div className="h-6 w-24 bg-white/10 rounded-full" />
            </div>
            <div className="p-4 bg-black/40 rounded-2xl border border-white/5 space-y-2.5">
              <div className="h-3 w-28 bg-white/5 rounded" />
              <div className="h-5 w-3/4 max-w-md bg-white/10 rounded-md" />
              <div className="h-3 w-40 bg-white/5 rounded" />
            </div>
          </div>
        ) : latestRun ? (
          <div className="space-y-6">
            <div className={`p-6 rounded-[24px] border transition-all ${
              isUpdateActive
                ? "bg-amber-500/10 border-amber-500/30 shadow-[0_0_25px_rgba(245,158,11,0.1)]"
                : latestGroup?.overall === "success"
                ? "bg-emerald-500/10 border-emerald-500/30 shadow-[0_0_25px_rgba(16,185,129,0.1)]"
                : "bg-red-500/10 border-red-500/30 shadow-[0_0_25px_rgba(239,68,68,0.1)]"
            }`}>
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-white/10">
                <div className="flex items-center gap-3">
                  {isUpdateActive ? (
                    <div className="p-2.5 bg-amber-500 text-black rounded-xl">
                      <RotateCw className="w-5 h-5 motion-safe:animate-spin" />
                    </div>
                  ) : latestGroup?.overall === "success" ? (
                    <div className="p-2.5 bg-emerald-500 text-white rounded-xl shadow-lg shadow-emerald-500/30">
                      <CheckCircle2 className="w-5 h-5" />
                    </div>
                  ) : (
                    <div className="p-2.5 bg-red-500 text-white rounded-xl shadow-lg shadow-red-500/30">
                      <XCircle className="w-5 h-5" />
                    </div>
                  )}

                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs uppercase tracking-wider font-extrabold text-white/50">
                        Atualização atual
                      </span>
                      <span className="w-1.5 h-1.5 rounded-full bg-white/30 shrink-0"></span>
                      <span className="text-xs text-white/70 font-mono shrink-0">
                        #{latestRun.id}
                      </span>
                      {(() => {
                        const badge = getWorkflowBadge(latestRun.name);
                        return (
                          <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold border flex items-center gap-1.5 shrink-0 ${badge.className}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${badge.dotClass}`}></span>
                            {badge.label}
                          </span>
                        );
                      })()}
                    </div>

                    <div className="text-xl sm:text-2xl font-black text-white flex items-center gap-2 mt-0.5">
                      {isUpdateActive ? (
                        <span className="text-amber-400">
                          Atualizando…{currentStage ? ` ${currentStage.label.split(" — ")[0].toLowerCase()}` : ""}
                        </span>
                      ) : latestGroup?.smokeFailedAfterDeploy ? (
                        <span className="text-emerald-400">Atualização no ar — smoke falhou</span>
                      ) : latestGroup?.overall === "success" ? (
                        <span className="text-emerald-400">Atualização no ar</span>
                      ) : (
                        <span className="text-red-400">Falha na atualização</span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <a
                    href={latestRun.html_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 px-3.5 py-1.5 bg-white/10 hover:bg-white/20 text-white rounded-lg text-xs font-semibold transition-colors"
                  >
                    Ver Logs no GitHub
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>

              {/* Grid de Informações do Último Deploy */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-4 text-xs">
                {/* Data e Hora */}
                <div className="p-3 bg-black/20 rounded-xl border border-white/5">
                  <span className="text-white/40 block mb-1 flex items-center gap-1">
                    <Clock className="w-3 h-3 text-orange-400" />
                    Realizado em
                  </span>
                  <span className="text-white font-bold text-sm">
                    {formatDateTime(latestRun.created_at)}
                  </span>
                </div>

                {/* Duração */}
                <div className="p-3 bg-black/20 rounded-xl border border-white/5">
                  <span className="text-white/40 block mb-1 flex items-center gap-1">
                    <RotateCw className="w-3 h-3 text-blue-400" />
                    {isUpdateActive ? "Tempo Decorrido" : "Tempo de Execução"}
                  </span>
                  <span className="text-white font-bold text-sm">
                    {isUpdateActive ? (
                      <span className="text-amber-400 font-mono">{formatDuration(liveElapsedSeconds)}</span>
                    ) : (
                      formatDuration(latestRun.durationSeconds)
                    )}
                  </span>
                </div>

                {/* Branch */}
                <div className="p-3 bg-black/20 rounded-xl border border-white/5">
                  <span className="text-white/40 block mb-1 flex items-center gap-1">
                    <GitBranch className="w-3 h-3 text-purple-400" />
                    Branch
                  </span>
                  <span className="text-white font-bold text-sm font-mono">
                    {latestRun.head_branch}
                  </span>
                </div>

                {/* Commit Hash */}
                <div className="p-3 bg-black/20 rounded-xl border border-white/5">
                  <span className="text-white/40 block mb-1 flex items-center gap-1">
                    <GitCommit className="w-3 h-3 text-emerald-400" />
                    Hash Commit
                  </span>
                  <span className="text-white font-bold text-sm font-mono">
                    {latestRun.head_sha.slice(0, 7)}
                  </span>
                </div>
              </div>

              {/* Barra ÚNICA de progresso da atualização inteira: um
                  carregamento amarelo só, do deploy até smoke/Drive —
                  antes a barra era só do deploy e as outras etapas
                  ficavam rodando sem progresso na tela. */}
              {latestGroup && updateProgress.totalStages > 0 && (
                <div className="mt-4 space-y-1.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
                    <span className="text-[10px] uppercase tracking-wider font-extrabold text-white/40">
                      Progresso da atualização
                    </span>
                    <span className={`font-mono font-bold ${isUpdateActive ? "text-amber-400" : latestGroup.overall === "success" ? "text-emerald-400" : "text-red-400"}`}>
                      {updateProgress.percent}% · {updateProgress.doneStages} de {updateProgress.totalStages} {updateProgress.totalStages === 1 ? "etapa pronta" : "etapas prontas"}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Progresso da atualização"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={updateProgress.percent}
                    className="relative w-full h-3.5 bg-black/50 rounded-full overflow-hidden border border-white/10 p-0.5"
                  >
                    {/* Listras animadas no trilho: mesmo em 0% (tudo na
                        fila) o carregamento amarelo aparece, sem fingir
                        avanço que ainda não houve. */}
                    {isUpdateActive && (
                      <div className="absolute inset-0 bg-amber-500/10 motion-safe:animate-pulse" />
                    )}
                    <div
                      className={`relative h-full rounded-full transition-all duration-1000 ease-out ${
                        isUpdateActive
                          ? "bg-gradient-to-r from-amber-500 to-yellow-400 shadow-[0_0_12px_rgba(245,158,11,0.55)]"
                          : latestGroup.overall === "success"
                            ? "bg-emerald-400"
                            : "bg-red-400"
                      }`}
                      style={{ width: `${updateProgress.percent}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Etapas da MESMA atualização, dentro do card único */}
              {latestGroup && latestGroup.stages.length > 0 && (
                <div className="mt-4 p-4 bg-black/25 rounded-2xl border border-white/5">
                  <span className="text-[10px] uppercase tracking-wider font-extrabold text-white/40 block mb-2.5">
                    Etapas desta atualização
                  </span>
                  <ul className="space-y-2">
                    {latestGroup.stages.map((stage) => (
                      <li key={stage.kind} className="flex items-center gap-2.5 text-xs sm:text-sm min-w-0">
                        {stage.state === "success" ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                        ) : stage.state === "failure" ? (
                          <XCircle className="w-4 h-4 text-red-400 shrink-0" />
                        ) : stage.state === "running" || stage.state === "queued" || stage.state === "waiting" ? (
                          <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                        ) : (
                          <Info className="w-4 h-4 text-white/30 shrink-0" />
                        )}
                        <span className="text-white/85 font-medium truncate">{stage.label}</span>
                        <span className={`ml-auto shrink-0 text-right font-semibold ${stage.state === "success" ? "text-emerald-400" : stage.state === "failure" ? "text-red-400" : stage.state === "unknown" ? "text-white/35" : "text-amber-400"}`}>
                          {STAGE_STATE_TEXT[stage.state]}
                          {(() => {
                            // Progresso real da etapa rodando (smoke/Drive
                            // também): passo atual dentro dela.
                            const steps = stage.run ? stepProgressByRunId.get(stage.run.id) : undefined;
                            if (stage.state !== "running" || !steps) return null;
                            // Job seguinte ainda sem passos: não inventa
                            // "passo 4 de 4" com o build na fila.
                            if (steps.pendingJobs) {
                              return (
                                <span className="block text-[10px] font-mono font-medium text-amber-400/70">
                                  aguardando próximo job
                                </span>
                              );
                            }
                            return steps.totalSteps > 0 ? (
                              <span className="block text-[10px] font-mono font-medium text-amber-400/70">
                                passo {Math.min(steps.doneSteps + 1, steps.totalSteps)} de {steps.totalSteps}
                              </span>
                            ) : null;
                          })()}
                        </span>
                        {stage.run && (
                          <a href={stage.run.html_url} target="_blank" rel="noopener noreferrer" className="shrink-0 text-white/40 hover:text-white" title={`Logs: ${stage.label}`}>
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Passos ao vivo de TODAS as etapas em execução (smoke e
                  Drive juntos inclusive) — sem segunda barra: o progresso
                  é a barra única amarela acima. */}
              {isStageActive && (
                <div className="mt-4 p-4 sm:p-5 bg-black/25 border border-white/10 rounded-2xl space-y-4 animate-fade-in">
                  {(latestGroup?.stages || [])
                    .filter((stage) => stage.state === "running" || stage.state === "queued")
                    .map((stage) => {
                      const details = stage.run ? detailsByRunId.get(stage.run.id) : undefined;
                      return (
                        <div key={stage.kind} className="space-y-2.5">
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <div className="p-2 bg-amber-500/20 text-amber-400 rounded-lg shrink-0">
                                <Clock className="w-4 h-4" />
                              </div>
                              <div className="min-w-0">
                                <span className="text-[10px] uppercase tracking-wider font-extrabold text-amber-400/90 block truncate">
                                  {stage.label}
                                </span>
                                <span className="text-white font-bold text-sm break-words">
                                  {details?.currentStepName || (stage.state === "queued" ? "Preparando máquina virtual no GitHub..." : "Executando etapa da atualização...")}
                                </span>
                              </div>
                            </div>
                            {/* Previsão usa média histórica do DEPLOY: fora
                                dele seria número inventado. */}
                            {stage.kind === "deploy" && (
                              <div className="px-3 py-1.5 bg-black/40 rounded-xl border border-white/10 flex items-center gap-2 text-xs shrink-0 self-start sm:self-auto">
                                <Clock className="w-3.5 h-3.5 text-orange-400" />
                                <span className="text-white/60 text-[11px]">Previsão restante:</span>
                                <strong className="text-amber-400 font-mono font-bold text-sm">
                                  ~{formatDuration(liveRemainingSeconds)}
                                </strong>
                              </div>
                            )}
                          </div>
                          {details && details.steps.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 items-center">
                              {details.steps.map((st, idx) => {
                                const isDone = st.status === "completed" && st.conclusion === "success";
                                const isRunningStep = st.status === "in_progress";
                                const isFailed = isFailureConclusion(st.conclusion);
                                return (
                                  <div
                                    key={idx}
                                    className={`text-[11px] px-2.5 py-1 rounded-lg flex items-center gap-1.5 font-medium border transition-colors ${
                                      isDone
                                        ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                                        : isRunningStep
                                        ? "bg-amber-500/20 border-amber-500/50 text-amber-300 font-bold"
                                        : isFailed
                                        ? "bg-red-500/20 border-red-500/40 text-red-300 font-bold"
                                        : "bg-white/[0.03] border-white/5 text-white/40"
                                    }`}
                                  >
                                    {isDone ? (
                                      <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                                    ) : isRunningStep ? (
                                      <Clock className="w-3 h-3 text-amber-400 shrink-0" />
                                    ) : isFailed ? (
                                      <XCircle className="w-3 h-3 text-red-400 shrink-0" />
                                    ) : (
                                      <span className="w-1.5 h-1.5 rounded-full bg-white/20 shrink-0" />
                                    )}
                                    <span>{st.name}</span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}

              {/* Detalhes do Commit */}
              {(() => {
                const commitInfo = parseCommitMessage(latestRun.commit.message);
                return (
                  <div className="mt-4 p-4 bg-black/35 rounded-2xl border border-white/5 space-y-2.5">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <div className="p-1.5 bg-orange-500/20 text-orange-400 rounded-lg shrink-0 mt-0.5">
                          <GitCommit className="w-4 h-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="text-[11px] uppercase tracking-wider font-bold text-white/40 block">
                            Mensagem da alteração enviada:
                          </span>
                          <h4 className="text-white font-bold text-sm sm:text-base mt-0.5 leading-snug break-words">
                            "{commitInfo.title}"
                          </h4>
                        </div>
                      </div>

                      {commitInfo.body && (
                        <button
                          type="button"
                          onClick={() => setExpandCommitDetails(!expandCommitDetails)}
                          className="shrink-0 self-start flex items-center gap-1.5 px-3 py-1.5 bg-white/10 hover:bg-white/15 text-white/80 hover:text-white rounded-xl text-xs font-semibold transition-colors cursor-pointer"
                        >
                          {expandCommitDetails ? (
                            <>
                              <ChevronUp className="w-3.5 h-3.5 text-orange-400" />
                              <span className="hidden sm:inline">Recolher</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown className={`w-3.5 h-3.5 text-orange-400 transition-transform duration-200 ${expandCommitDetails ? "rotate-180" : ""}`} />
                              <span className="text-orange-300">Ver detalhes</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    {/* Detalhes expandidos formatados em bloco rolável */}
                    {expandCommitDetails && commitInfo.body && (
                      <div className="mt-2.5 p-3.5 bg-black/60 border border-white/10 rounded-xl max-h-60 overflow-y-auto font-mono text-[11px] text-white/70 leading-relaxed whitespace-pre-wrap select-text pi-admin-expand-in shadow-inner">
                        {commitInfo.body}
                      </div>
                    )}

                    <div className="flex items-center gap-2 pt-1 border-t border-white/5 text-white/40 text-[11px] flex-wrap">
                      <span>
                        Autor: <strong className="text-white/70">{latestRun.commit.author}</strong>
                      </span>
                      {latestRun.head_sha && (
                        <>
                          <span>•</span>
                          <span className="font-mono text-orange-400/80">commit {latestRun.head_sha.slice(0, 7)}</span>
                        </>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Alerta de Erro com Passo Específico */}
              {(latestGroup?.overall === "failure" || latestGroup?.smokeFailedAfterDeploy) && (
                <div className="mt-4 p-4 bg-red-950/60 border border-red-500/40 rounded-xl text-xs space-y-2">
                  <div className="flex items-center gap-2 text-red-300 font-bold text-sm">
                    <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                    {latestGroup?.smokeFailedAfterDeploy ? "Smoke falhou (site novo segue no ar)" : "Detalhes da Falha na Execução"}
                  </div>
                  <p className="text-red-200/80">
                    {githubData?.latestFailedJobStep || "Ocorreu um erro durante uma das etapas do workflow (SSH, npm install, build ou reinicialização do PM2)."}
                  </p>
                  <p className="text-white/60 text-[11px]">
                    Dica: Verifique se a Secret <code className="text-orange-400 font-mono">ORACLE_SSH_KEY</code> está configurada corretamente no repositório GitHub.
                  </p>
                </div>
              )}
            </div>

            {/* Histórico dos Últimos Deploys */}
            <div>
              <h4 className="text-sm font-bold text-white/80 mb-3 flex items-center gap-2">
                <Clock className="w-4 h-4 text-orange-400" />
                Histórico Recente de Atualizações
              </h4>

              <div className="space-y-2">
                {historyGroups.map((group) => {
                  const run = group.deployRun || group.runs[0];
                  return (
                  <div
                    key={group.sha}
                    className="p-3.5 bg-white/[0.02] hover:bg-white/[0.05] border border-white/5 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      {group.overall === "success" ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      ) : group.overall === "failure" ? (
                        <XCircle className="w-4 h-4 text-red-400 shrink-0" />
                      ) : (
                        <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <span className="text-white font-medium truncate block">
                          {parseCommitMessage(run.commit.message).title}
                        </span>
                        <div className="text-white/40 text-[11px] flex items-center gap-2 mt-0.5 flex-wrap">
                          <span>{formatDateTime(run.created_at)}</span>
                          <span>•</span>
                          <span className="font-mono text-orange-400/70">{group.sha.slice(0, 7)}</span>
                          <span>•</span>
                          <span>{group.stages.map((st) => `${st.label.split(" — ")[0]}: ${STAGE_STATE_TEXT[st.state]}`).join(" · ")}</span>
                        </div>
                      </div>
                    </div>
                    <a
                      href={run.html_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-orange-400 hover:text-orange-300 font-medium flex items-center gap-1 self-start sm:self-center text-[11px] shrink-0"
                    >
                      Detalhes
                      <ChevronRight className="w-3 h-3" />
                    </a>
                  </div>
                  );
                })}
              </div>
            </div>
          </div>
        ) : (
          <div className="text-center py-10 border border-dashed border-white/10 rounded-2xl">
            <GitBranch className="w-8 h-8 text-white/20 mx-auto mb-2" />
            <p className="text-white/50 text-xs">
              {githubLoading ? "Buscando histórico no GitHub Actions..." : "Nenhum deploy encontrado para este repositório ou acesso não configurado."}
            </p>
          </div>
        )}

        {/* Card Destaque: DevTools Mobile & Inspecionar Celular (Eruda) */}
        <div className="p-6 bg-gradient-to-r from-orange-950/40 via-[#1c1c1e] to-purple-950/30 border border-orange-500/30 rounded-[24px] shadow-2xl space-y-4 my-8">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/10">
            <div className="flex items-center gap-3">
              <div className="p-3 bg-orange-500/20 text-orange-400 rounded-2xl border border-orange-500/30 shrink-0">
                <Terminal className="w-6 h-6" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-lg font-black text-white">DevTools Mobile (Eruda Inspector)</h3>
                  <span className="px-2.5 py-0.5 text-[10px] uppercase font-extrabold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 rounded-full">
                    Ativo na Plataforma
                  </span>
                </div>
                <p className="text-xs text-white/60 mt-0.5">
                  Inspecione elementos, logs de JavaScript, requisições de rede (HLS/API) e armazenamento direto no navegador do celular.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-center sm:justify-end gap-2 shrink-0 w-full sm:w-auto">
              <a
                href="https://play-infinity.stream/?debug=true"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-1.5 px-4 py-2.5 bg-gradient-to-r from-orange-600 to-amber-600 hover:from-orange-500 hover:to-amber-500 active:scale-95 text-white font-bold text-xs rounded-xl transition-all shadow-lg shadow-orange-600/20 cursor-pointer text-center w-full sm:w-auto"
                title="Abrir em nova aba com DevTools ativo"
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                <span className="text-center">Abrir Link Direto</span>
              </a>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 pt-1 text-xs">
            <div className="p-4 bg-black/40 rounded-2xl border border-white/5 space-y-2 text-center flex flex-col items-center justify-center">
              <span className="text-orange-400 font-bold flex items-center justify-center gap-1.5 text-xs text-center">
                📱 Como Ativar na Barra de Endereços
              </span>
              <p className="text-white/70 text-[11px] leading-relaxed text-center">
                No celular, adicione qualquer um destes parâmetros na URL do site:
              </p>
              <code className="block p-2 bg-black/70 text-amber-300 font-mono text-[11px] rounded-xl border border-white/10 break-all select-all font-semibold text-center w-full">
                https://play-infinity.stream/?debug=true
              </code>
              {!erudaActive ? (
                <button
                  type="button"
                  onClick={() => handleToggleEruda(true)}
                  className="w-full mt-1.5 py-2 px-3 bg-emerald-600/30 hover:bg-emerald-600/50 border border-emerald-500/40 text-emerald-300 font-bold text-[11px] rounded-xl active:scale-95 transition-all cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>Ativar Nesta Aba</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleToggleEruda(false)}
                  className="w-full mt-1.5 py-2 px-3 bg-red-600/30 hover:bg-red-600/50 border border-red-500/40 text-red-300 font-bold text-[11px] rounded-xl active:scale-95 transition-all cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <XCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>Desativar Nesta Aba</span>
                </button>
              )}
            </div>

            <div className="p-4 bg-black/40 rounded-2xl border border-white/5 space-y-2 text-center flex flex-col items-center justify-center">
              <span className="text-emerald-400 font-bold flex items-center justify-center gap-1.5 text-xs text-center">
                ⚙️ O que Inspecionar no Celular
              </span>
              <p className="text-white/70 text-[11px] leading-relaxed text-center">
                Ao abrir, toque na engrenagem flutuante no canto inferior direito para acessar:
              </p>
              <ul className="text-white/60 text-[11px] space-y-1.5 text-center flex flex-col items-center justify-center list-none w-full">
                <li className="text-center"><strong className="text-white/90">Console:</strong> Erros de JS e logs do player</li>
                <li className="text-center"><strong className="text-white/90">Network:</strong> Status de chamadas HLS/m3u8 e APIs</li>
                <li className="text-center"><strong className="text-white/90">Elements:</strong> Árvore DOM e CSS em tempo real</li>
                <li className="text-center"><strong className="text-white/90">Resources:</strong> LocalStorage e Cookies</li>
              </ul>
            </div>

            <div className="p-4 bg-black/40 rounded-2xl border border-white/5 space-y-2 text-center flex flex-col items-center justify-center">
              <span className="text-purple-400 font-bold flex items-center justify-center gap-1.5 text-xs text-center">
                🔴 Como Desativar
              </span>
              <p className="text-white/70 text-[11px] leading-relaxed text-center">
                Para fechar o painel e remover a engrenagem flutuante, basta acessar:
              </p>
              <code className="block p-2 bg-black/70 text-purple-300 font-mono text-[11px] rounded-xl border border-white/10 break-all select-all font-semibold text-center w-full">
                https://play-infinity.stream/?debug=false
              </code>
            </div>
          </div>
        </div>
      </div>

      {/* ======================================================== */}
      {/* SEÇÃO 2: SAÚDE & TELEMETRIA DA VPS ORACLE (SÃO PAULO)    */}
      {/* ======================================================== */}
      <div className="bg-[#1c1c1e]/60 border border-white/10 backdrop-blur-xl rounded-[28px] p-6 sm:p-8 shadow-xl">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <div className="flex items-start sm:items-center gap-3">
              <div className="p-2.5 bg-emerald-500/20 text-emerald-400 rounded-xl shrink-0">
                <Server className="w-5 h-5" />
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3">
                <h3 className="text-xl sm:text-2xl font-bold text-white leading-tight">
                  Saúde da VPS Oracle
                </h3>
                <span className="px-3 py-1 bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded-full text-xs font-semibold w-fit">
                  147.15.57.146 (São Paulo)
                </span>
              </div>
            </div>
            <p className="text-white/50 text-sm mt-1 ml-11">
              Métricas de hardware em tempo real, consumo de RAM, CPU e status dos processos de streaming.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[11px] text-white/40">
              {lastVpsRefresh ? `Atualizado: ${lastVpsRefresh.toLocaleTimeString("pt-BR")}` : ""}
            </span>
          </div>
        </div>

        {/* Grid de Status dos Serviços */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
          {/* Status Proxy de TV */}
          {vpsLoading && !vpsData ? (
            <div className="p-5 bg-white/[0.02] border border-white/10 rounded-2xl flex items-center justify-between motion-safe:animate-pulse">
              <div className="flex items-center gap-3.5">
                <div className="w-11 h-11 rounded-2xl bg-white/10 shrink-0" />
                <div className="space-y-2">
                  <div className="h-3 w-32 bg-white/10 rounded" />
                  <div className="h-4 w-44 bg-white/10 rounded" />
                  <div className="h-2.5 w-28 bg-white/5 rounded" />
                </div>
              </div>
              <div className="space-y-1.5 text-right">
                <div className="h-2.5 w-12 bg-white/5 rounded ml-auto" />
                <div className="h-4 w-14 bg-white/10 rounded ml-auto" />
              </div>
            </div>
          ) : (
            <div className="p-5 bg-white/[0.02] border border-white/10 rounded-2xl flex items-center justify-between">
              <div className="flex items-center gap-3.5">
                <div className={`p-3 rounded-2xl ${
                  vpsData?.proxyStatus.online ? "bg-emerald-500/20 text-emerald-400" : "bg-red-500/20 text-red-400"
                }`}>
                  {vpsData?.proxyStatus.online ? <Wifi className="w-5 h-5" /> : <WifiOff className="w-5 h-5" />}
                </div>
                <div>
                  <span className="text-xs text-white/50 block font-semibold uppercase tracking-wider">
                    Proxy de TV ao Vivo (HLS)
                  </span>
                  <span className="text-base font-bold text-white flex items-center gap-2 mt-0.5">
                    {vpsData?.proxyStatus.online ? (
                      <span className="text-emerald-400 flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-emerald-500 motion-safe:animate-ping"></span>
                        🟢 Online & Operacional
                      </span>
                    ) : (
                      <span className="text-red-400">🔴 Offline / Inacessível</span>
                    )}
                  </span>
                  <span className="text-[11px] text-white/40 font-mono block mt-1">
                    https://play-infinity.stream
                  </span>
                </div>
              </div>

              <div className="text-right">
                <span className="text-xs text-white/40 block">Latência</span>
                <span className="text-sm font-bold text-white font-mono">
                  {vpsData?.proxyStatus.latencyMs ? `${vpsData.proxyStatus.latencyMs}ms` : "--"}
                </span>
              </div>
            </div>
          )}

          {/* Status Servidor Web */}
          {vpsLoading && !vpsData ? (
            <div className="p-5 bg-white/[0.02] border border-white/10 rounded-2xl flex items-center justify-between motion-safe:animate-pulse">
              <div className="flex items-center gap-3.5">
                <div className="w-11 h-11 rounded-2xl bg-white/10 shrink-0" />
                <div className="space-y-2">
                  <div className="h-3 w-32 bg-white/10 rounded" />
                  <div className="h-4 w-44 bg-white/10 rounded" />
                  <div className="h-2.5 w-28 bg-white/5 rounded" />
                </div>
              </div>
              <div className="space-y-1.5 text-right">
                <div className="h-2.5 w-14 bg-white/5 rounded ml-auto" />
                <div className="h-4 w-16 bg-white/10 rounded ml-auto" />
              </div>
            </div>
          ) : (
            <div className="p-5 bg-white/[0.02] border border-white/10 rounded-2xl flex items-center justify-between">
              <div className="flex items-center gap-3.5">
                <div className="p-3 bg-blue-500/20 text-blue-400 rounded-2xl">
                  <Radio className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-xs text-white/50 block font-semibold uppercase tracking-wider">
                    Servidor Web & API
                  </span>
                  <span className="text-base font-bold text-white flex items-center gap-1.5 mt-0.5">
                    <span className="w-2 h-2 rounded-full bg-blue-400 motion-safe:animate-pulse"></span>
                    🟢 Online & Respondendo
                  </span>
                  <span className="text-[11px] text-white/40 font-mono block mt-1">
                    Node.js {vpsData?.webServerStatus.nodeVersion || "v20"} • {vpsData?.webServerStatus.platform || "linux"}
                  </span>
                </div>
              </div>

              <div className="text-right">
                <span className="text-xs text-white/40 block">Uptime App</span>
                <span className="text-sm font-bold text-white font-mono">
                  {vpsData?.webServerStatus.uptimeSeconds
                    ? `${Math.floor(vpsData.webServerStatus.uptimeSeconds / 3600)}h ${Math.floor((vpsData.webServerStatus.uptimeSeconds % 3600) / 60)}m`
                    : "--"}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Métricas de Hardware da VPS (RAM e CPU) */}
        {vpsLoading && !vpsData ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6 motion-safe:animate-pulse">
            {[1, 2, 3].map((i) => (
              <div key={i} className="p-5 bg-black/30 border border-white/10 rounded-2xl space-y-3">
                <div className="flex justify-between items-center">
                  <div className="h-4 w-28 bg-white/10 rounded" />
                  <div className="h-4 w-12 bg-white/10 rounded" />
                </div>
                <div className="w-full bg-white/5 h-2.5 rounded-full" />
                <div className="h-3 w-36 bg-white/5 rounded" />
              </div>
            ))}
          </div>
        ) : vpsData?.vpsHardware.hasSsh ? (
          <div className="space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {/* RAM Card */}
              <div className="p-5 bg-black/30 border border-white/10 rounded-2xl">
                <div className="flex items-center justify-between text-xs mb-3">
                  <span className="text-white/60 font-semibold flex items-center gap-1.5">
                    <HardDrive className="w-4 h-4 text-orange-400" />
                    Memória RAM da VPS
                  </span>
                  <span className="font-mono font-bold text-white">
                    {vpsData.vpsHardware.ram.usedPercent}% Usado
                  </span>
                </div>

                <div className="w-full bg-white/10 h-2.5 rounded-full overflow-hidden mb-3">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      vpsData.vpsHardware.ram.usedPercent > 85
                        ? "bg-red-500"
                        : vpsData.vpsHardware.ram.usedPercent > 65
                        ? "bg-amber-500"
                        : "bg-emerald-500"
                    }`}
                    style={{ width: `${Math.min(100, vpsData.vpsHardware.ram.usedPercent)}%` }}
                  ></div>
                </div>

                <div className="flex justify-between text-[11px] text-white/50 font-mono">
                  <span>Usado: <strong className="text-white">{vpsData.vpsHardware.ram.usedMb} MB</strong></span>
                  <span>Total: <strong className="text-white">{vpsData.vpsHardware.ram.totalMb} MB</strong></span>
                </div>
                <div className="mt-1 text-[11px] text-emerald-400 font-mono">
                  Disponível: {vpsData.vpsHardware.ram.availableMb} MB (com buffer)
                </div>
              </div>

              {/* CPU & Load Average Card */}
              <div className="p-5 bg-black/30 border border-white/10 rounded-2xl">
                <div className="flex items-center justify-between text-xs mb-3">
                  <span className="text-white/60 font-semibold flex items-center gap-1.5">
                    <Cpu className="w-4 h-4 text-blue-400" />
                    CPU & Load Average
                  </span>
                  <span className="text-emerald-400 font-bold text-xs">
                    Estável
                  </span>
                </div>

                <div className="text-2xl font-black text-white font-mono">
                  {vpsData.vpsHardware.loadAverage[0].toFixed(2)}
                </div>
                <p className="text-[11px] text-white/40 mt-1">
                  Médias (1m, 5m, 15m):{" "}
                  <span className="font-mono text-white/80">
                    {vpsData.vpsHardware.loadAverage.map(n => n.toFixed(2)).join(", ")}
                  </span>
                </p>
                <div className="mt-2 text-[11px] text-white/50 truncate" title={vpsData.vpsHardware.uptime}>
                  {vpsData.vpsHardware.uptime.split(",")[0] || "Online"}
                </div>
              </div>

              {/* Memória Swap Card */}
              <div className="p-5 bg-black/30 border border-white/10 rounded-2xl">
                <div className="flex items-center justify-between text-xs mb-3">
                  <span className="text-white/60 font-semibold flex items-center gap-1.5">
                    <Layers className="w-4 h-4 text-purple-400" />
                    Memória Swap
                  </span>
                  <span className="font-mono font-bold text-white">
                    {vpsData.vpsHardware.swap.usedPercent}%
                  </span>
                </div>

                <div className="w-full bg-white/10 h-2.5 rounded-full overflow-hidden mb-3">
                  <div
                    className="h-full bg-purple-500 rounded-full transition-all duration-500"
                    style={{ width: `${Math.min(100, vpsData.vpsHardware.swap.usedPercent)}%` }}
                  ></div>
                </div>

                <div className="flex justify-between text-[11px] text-white/50 font-mono">
                  <span>Usado: <strong className="text-white">{vpsData.vpsHardware.swap.usedMb} MB</strong></span>
                  <span>Total: <strong className="text-white">{vpsData.vpsHardware.swap.totalMb} MB</strong></span>
                </div>
              </div>
            </div>

            {/* Tabela de Processos PM2 na VPS */}
            <div>
              <h4 className="text-sm font-bold text-white/80 mb-3 flex items-center gap-2">
                <Terminal className="w-4 h-4 text-emerald-400" />
                Processos em Execução na VPS (PM2)
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {vpsData.vpsHardware.pm2Processes.map((proc) => {
                  const isGhost = proc.name === "video-proxy" && proc.status !== "online" && vpsData.proxyStatus.online;
                  
                  return (
                    <div
                      key={`${proc.name}:${proc.pmId ?? proc.pid ?? proc.name}`}
                      className={`p-4 border rounded-2xl flex flex-col justify-between text-xs ${
                        isGhost 
                          ? "bg-red-500/10 border-red-500/30"
                          : "bg-white/[0.02] border-white/10"
                      }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-3">
                          <div className={`w-2.5 h-2.5 rounded-full ${
                            proc.status === "online" ? "bg-emerald-400 motion-safe:animate-pulse" : "bg-red-500"
                          }`}></div>
                          <div>
                            <span className="text-white font-bold block">{proc.name}</span>
                            <span className="text-white/40 text-[11px] font-mono">
                              Status: <strong className={proc.status === "online" ? "text-emerald-400" : "text-red-400"}>{proc.status}</strong>
                            </span>
                          </div>
                        </div>

                        <div className="text-right font-mono">
                          <span className="text-white block font-semibold">{proc.memoryMb} MB RAM</span>
                          <span className="text-white/40 text-[11px]">{proc.cpuPercent}% CPU</span>
                        </div>
                      </div>
                      
                      {isGhost && (
                        <div className="mt-2 text-[11px] bg-red-500/20 text-red-300 p-2 rounded-xl flex gap-1.5 items-start">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                          <span>
                            <strong>Processo fantasma detectado na porta 8080!</strong> O PM2 perdeu o controle, mas o proxy está rodando. Clique em <i>Reiniciar Apenas Proxy de TV</i> abaixo para corrigir.
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Ações Rápidas na VPS (Reiniciar, Atualizar) */}
            <div className="pt-4 border-t border-white/10">
              <span className="text-xs font-semibold text-white/50 block mb-3 uppercase tracking-wider">
                Ações Diretas no Servidor VPS (SSH)
              </span>

              <div className="flex flex-wrap gap-3">
                <button
                  onClick={() => setPendingAction({ kind: "vps", action: "restart-proxy", title: "Reiniciar Proxy de TV (video-proxy)" })}
                  disabled={actionLoading !== null}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-emerald-500/10 hover:bg-emerald-500/20 active:scale-95 text-emerald-400 rounded-xl text-xs font-bold border border-emerald-500/20 transition-all cursor-pointer disabled:opacity-50 w-full sm:w-auto"
                >
                  <Wifi className={`w-3.5 h-3.5 ${actionLoading === "restart-proxy" ? "motion-safe:animate-spin" : ""}`} />
                  {actionLoading === "restart-proxy" ? "Reiniciando..." : "Reiniciar Apenas Proxy de TV"}
                </button>

                <button
                  onClick={() => setPendingAction({ kind: "deploy" })}
                  disabled={actionLoading !== null || triggerLoading}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-orange-500/10 hover:bg-orange-500/20 active:scale-95 text-orange-400 rounded-xl text-xs font-bold border border-orange-500/20 transition-all cursor-pointer disabled:opacity-50 w-full sm:w-auto"
                >
                  <Terminal className={`w-3.5 h-3.5 ${triggerLoading ? "motion-safe:animate-spin" : ""}`} />
                  {triggerLoading ? "Agendando..." : "Deploy via GitHub Actions"}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="p-4 bg-white/[0.02] border border-white/10 rounded-2xl text-xs text-white/60 flex items-center gap-3">
            <Info className="w-5 h-5 text-orange-400 shrink-0" />
            <div>
              <p className="font-semibold text-white">Telemetria SSH Direta</p>
              <p className="text-[11px] text-white/50 mt-0.5">
                {vpsData?.vpsHardware.error || "A chave 'oracle-vps.key' permite telemetria em tempo real e comandos remotos seguros."}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Terminal Output Modal */}
      {terminalOutput && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fade-in">
          <div className="bg-[#121214] border border-white/10 rounded-[24px] w-full max-w-2xl overflow-hidden shadow-2xl pi-admin-modal-in">
            <div className="p-4 bg-white/5 border-b border-white/10 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-orange-400" />
                <h4 className="text-sm font-bold text-white">{terminalOutput.title}</h4>
                {terminalOutput.code === 0 ? (
                  <span className="px-2 py-0.5 bg-emerald-500/20 text-emerald-400 rounded text-[10px] font-bold">
                    Código 0 (Sucesso)
                  </span>
                ) : (
                  <span className="px-2 py-0.5 bg-amber-500/20 text-amber-400 rounded text-[10px] font-bold">
                    Concluído
                  </span>
                )}
              </div>
              <button
                onClick={() => setTerminalOutput(null)}
                className="text-white/50 hover:text-white text-xs font-semibold px-2 py-1"
              >
                Fechar [ESC]
              </button>
            </div>

            <div className="p-5 font-mono text-xs text-emerald-400 bg-black/90 max-h-96 overflow-y-auto whitespace-pre-wrap leading-relaxed">
              {terminalOutput.output}
            </div>

            <div className="p-3 bg-white/5 border-t border-white/10 flex justify-end">
              <button
                onClick={() => setTerminalOutput(null)}
                className="px-5 py-2 bg-orange-600 hover:bg-orange-500 text-white rounded-xl text-xs font-bold transition-all cursor-pointer"
              >
                Entendido
              </button>
            </div>
          </div>
        </div>
      )}
      <ConfirmModal
        isOpen={Boolean(pendingAction)}
        title={
          pendingAction?.kind === "deploy"
            ? "Disparar deploy agora?"
            : pendingAction?.action === "restart-proxy"
              ? "Reiniciar proxy de TV?"
              : "Recarregar aplicação?"
        }
        message={
          pendingAction?.kind === "deploy"
            ? "Isso dispara o workflow de deploy no GitHub Actions (build + VPS + Android). Confirmar?"
            : pendingAction?.action === "restart-proxy"
              ? "Quem estiver assistindo TV ao vivo pelo proxy vai cair e precisar reconectar. Confirmar?"
              : "Reload da aplicação web na VPS (proxy de vídeo preservado). Confirmar?"
        }
        confirmText="Confirmar"
        cancelText="Cancelar"
        variant="warning"
        iconType="warning"
        loading={triggerLoading || actionLoading !== null}
        onConfirm={() => {
          const pending = pendingAction;
          setPendingAction(null);
          if (!pending) return;
          if (pending.kind === "deploy") void handleTriggerDeploy();
          else void handleVpsAction(pending.action, pending.title);
        }}
        onCancel={() => setPendingAction(null)}
      />
    </div>
  );
}
