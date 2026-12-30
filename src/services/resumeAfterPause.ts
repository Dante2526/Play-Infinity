// Retomada após pausa longa (Frente A — modal/backend).
//
// Diagnóstico resumido (evidências no relatório da frente):
// - BYSE: o wrapper só renova no PLAY após >180s de pausa (fetch resolve +
//   reload do HLS) — tela preta/spinner até o manifesto novo tocar.
// - MixDrop/StreamTape: token de mídia curto (MixDrop ~10min no cache do
//   backend); o proxy renova no próximo Range, mas o MSE/buffer evictado
//   refaz fetch frio na retomada.
// - Saimo HLS / Vidara / Lulu / AnimesDigital: manifesto/segmentos assinados
//   envelhecem pausados; hls.js só descobre no erro de fragmento e a
//   recuperação era uma única tentativa de startLoad antes do fatal.
// - WatchPlayer/VIP: sessão do embed externo sanitizado; não há endpoint de
//   resolução leve — heartbeat seria refetch pesado do HTML. Só watchdog de
//   retomada + fallback rápido preservando posição.
//
// Estratégia: enquanto o usuário está pausado (intenção dele, nunca stall),
// renovar/aquecer a fonte em background por endpoint leve de resolução — sem
// tocar áudio/vídeo, sem trocar de servidor. Ao voltar (aba/app visível ou
// comando PLAY), a fonte já está quente; se mesmo assim não retomar no
// prazo, fallback rápido (1 reload do mesmo servidor quando faz sentido,
// depois alternativa preparada) preservando a posição.

export type ResumeStrategy = "resolve" | "manifest" | "none";

export interface ResumeProfile {
  /** Pausa a partir da qual a fonte é considerada "envelhecida". */
  longPauseMs: number;
  /** Intervalo mínimo entre renovações em background enquanto pausado. */
  renewalCooldownMs: number;
  /** Prazo p/ o relógio avançar após o PLAY antes do fallback rápido. */
  resumeDeadlineMs: number;
  strategy: ResumeStrategy;
}

const PROFILES: Record<string, ResumeProfile> = {
  // Wrapper renova sozinho >180s; aquecer o resolve a partir de 120s faz a
  // renovação do PLAY bater em cache quente do pool.
  srv_byse: { longPauseMs: 120_000, renewalCooldownMs: 120_000, resumeDeadlineMs: 9_000, strategy: "resolve" },
  // Token MixDrop expira rápido (cache backend 10min): renovar na metade.
  srv_mixdrop: { longPauseMs: 240_000, renewalCooldownMs: 240_000, resumeDeadlineMs: 7_000, strategy: "resolve" },
  srv_streamtape: { longPauseMs: 240_000, renewalCooldownMs: 240_000, resumeDeadlineMs: 8_000, strategy: "resolve" },
  // Saimo: URL do stream é estável e o backend re-resolve candidatos a cada
  // manifesto; heartbeat = manifesto (Range 0-0) valida fontes/pin/breaker.
  srv_saimo_hls: { longPauseMs: 120_000, renewalCooldownMs: 180_000, resumeDeadlineMs: 7_000, strategy: "manifest" },
  srv_saimo_mp4: { longPauseMs: 180_000, renewalCooldownMs: 240_000, resumeDeadlineMs: 7_000, strategy: "manifest" },
  // Vidara tem sessão de ~10min no resolver; Lulu compartilha o caminho.
  srv_vidara: { longPauseMs: 240_000, renewalCooldownMs: 240_000, resumeDeadlineMs: 7_000, strategy: "resolve" },
  srv_lulu: { longPauseMs: 240_000, renewalCooldownMs: 240_000, resumeDeadlineMs: 7_000, strategy: "resolve" },
  // AnimesDigital: token de busca 45min, resolução cacheada 6h.
  srv_anidigital: { longPauseMs: 300_000, renewalCooldownMs: 300_000, resumeDeadlineMs: 7_000, strategy: "resolve" },
  // MeusAnimes: SQLite/live + Blogger MP4 com renovação sob demanda.
  srv_meusanimes: { longPauseMs: 240_000, renewalCooldownMs: 240_000, resumeDeadlineMs: 7_000, strategy: "resolve" },
  // Embed externo sanitizado: sem endpoint leve; só watchdog + fallback.
  srv_watchplay: { longPauseMs: 120_000, renewalCooldownMs: 0, resumeDeadlineMs: 6_000, strategy: "none" },
  srv_vip: { longPauseMs: 120_000, renewalCooldownMs: 0, resumeDeadlineMs: 6_000, strategy: "none" },
};

const DEFAULT_PROFILE: ResumeProfile = {
  longPauseMs: 180_000,
  renewalCooldownMs: 240_000,
  resumeDeadlineMs: 7_000,
  strategy: "none",
};

export function resumeProfileFor(serverKey: string): ResumeProfile {
  return PROFILES[serverKey] || DEFAULT_PROFILE;
}

export function isLongPause(serverKey: string, pausedMs: number): boolean {
  return pausedMs >= resumeProfileFor(serverKey).longPauseMs;
}

/**
 * Deve renovar/aquecer agora? Só com pausa intencional longa, fonte com
 * estratégia de renovação, cooldown respeitado e aba visível (em background
 * os timers são estrangulados; a renovação acontece ao voltar — ver
 * `force` no retorno de visibilidade, que ignora só o tick, não o cooldown
 * mínimo de segurança abaixo).
 */
export function shouldRenewWhilePaused(input: {
  serverKey: string;
  pausedMs: number;
  lastRenewAt: number | null;
  now: number;
  visible: boolean;
}): boolean {
  const profile = resumeProfileFor(input.serverKey);
  if (profile.strategy === "none" || !input.visible) return false;
  if (input.pausedMs < profile.longPauseMs) return false;
  if (input.lastRenewAt && input.now - input.lastRenewAt < profile.renewalCooldownMs) return false;
  return true;
}

export interface ResumeIdentity {
  id: number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name?: string;
  /** Áudio REAL em reprodução (dub/leg); ausente = dub (prioridade). */
  audio?: "dub" | "leg";
  /** Sessão Saimo da abertura (pin MP4 é dela). */
  session?: string;
  /** fileId ATUAL MixDrop/StreamTape (heartbeat somente-leitura). */
  fileId?: string;
}

/**
 * URL leve de renovação/aquecimento por servidor (mesmos endpoints dos
 * prewarms existentes). Nunca devolve URL de mídia p/ tocar: resolve/lookup
 * retornam JSON; o manifesto Saimo é buscado com Range 0-0 e abortado.
 * `null` = sem heartbeat seguro (Watch/VIP/desconhecido).
 */
export function buildRenewalUrl(serverKey: string, identity: ResumeIdentity): string | null {
  if (!Number.isInteger(identity.id) || identity.id < 1) return null;
  const name = (identity.name || "").slice(0, 160);
  const tv = identity.type === "tv";
  const params = new URLSearchParams({ id: String(identity.id) });
  if (tv) {
    params.set("s", String(identity.season || 1));
    params.set("e", String(identity.episode || 1));
  }
  switch (serverKey) {
    case "srv_byse":
      if (name) params.set("name", name);
      return `/api/byse-resolve?${params}`;
    case "srv_mixdrop":
      if (name) params.set("name", name);
      params.set("format", "json");
      // Heartbeat somente-leitura do arquivo ATUAL: sem preparar
      // ticket nem selecionar outra cópia por cima da que está tocando.
      if (identity.fileId) {
        params.set("fileId", identity.fileId);
        params.set("readonly", "1");
      }
      return `/api/md-stream?${params}`;
    case "srv_streamtape":
      if (name) params.set("name", name);
      if (identity.fileId) {
        params.set("fileId", identity.fileId);
        params.set("readonly", "1");
      }
      return `/api/streamtape-resolve?${params}`;
    case "srv_vidara":
    case "srv_lulu":
      params.set("provider", serverKey === "srv_vidara" ? "vidara" : "lulu");
      params.set("type", identity.type);
      if (name) params.set("name", name);
      // refresh=1 obrigatório: sem ele o lookup devolve o cache de 2h
      // (available=true) mesmo com o token morto — renewedOk falso que
      // encurtava o watchdog de 7s pra 5s sobre uma fonte expirada.
      // Com refresh, available=true prova extração fresca de verdade.
      params.set("refresh", "1");
      return `/api/streamberry-lookup?${params}`;
    case "srv_anidigital": {
      const ani = new URLSearchParams({
        name,
        type: identity.type,
        tmdb_id: String(identity.id),
        audio: identity.audio === "leg" ? "leg" : "dub",
        // Mesmo buraco do Streamberry: cache/catálogo de 6h afirmava
        // available sem re-resolver; refresh prova fonte fresca.
        refresh: "1",
      });
      if (tv) {
        ani.set("s", String(identity.season || 1));
        ani.set("e", String(identity.episode || 1));
      }
      return `/api/anidigital-lookup?${ani}`;
    }
    case "srv_meusanimes": {
      const ma = new URLSearchParams({
        name,
        type: identity.type,
        tmdb_id: String(identity.id),
        audio: identity.audio === "leg" ? "leg" : "dub",
      });
      if (tv) {
        ma.set("s", String(identity.season || 1));
        ma.set("e", String(identity.episode || 1));
      }
      return `/api/meusanimes-lookup?${ma}`;
    }
    case "srv_saimo_hls":
    case "srv_saimo_mp4":
      params.set("type", identity.type);
      params.set("prefer", serverKey === "srv_saimo_mp4" ? "mp4" : "hls");
      // Mesma sessão+áudio da reprodução: valida o pin MP4 real, não
      // uma fonte genérica qualquer do catálogo.
      params.set("audio", identity.audio === "leg" ? "leg" : "dub");
      if (identity.session) params.set("session", identity.session);
      return `/api/saimo-stream?${params}`;
    default:
      return null;
  }
}

/** Prazo do watchdog: fonte renovada há pouco retoma rápido ou está morta. */
export function resumeDeadlineMs(serverKey: string, renewedRecently: boolean): number {
  const base = resumeProfileFor(serverKey).resumeDeadlineMs;
  return renewedRecently ? Math.max(4_000, base - 2_000) : base;
}

export type ResumeWatchdogDecision = "wait" | "resumed" | "fallback" | "cancelled";

/**
 * Decisão pura do watchdog de retomada. Pausa intencional nunca é stall:
 * se o usuário pausou de novo, cancela. Retomada = relógio avançou de
 * verdade (não só status paused=false com frame congelado/buffering).
 */
export function decideResumeWatchdog(input: {
  elapsedMs: number;
  deadlineMs: number;
  advancedSec: number;
  userPausedAgain: boolean;
}): ResumeWatchdogDecision {
  if (input.userPausedAgain) return "cancelled";
  if (input.advancedSec > 0.75) return "resumed";
  if (input.elapsedMs >= input.deadlineMs) return "fallback";
  return "wait";
}

/** Buckets grosseiros p/ telemetria — sem posição, título ou qualquer dado sensível. */
export function pauseBucket(pausedMs: number): string {
  if (pausedMs < 60_000) return "<1m";
  if (pausedMs < 180_000) return "1-3m";
  if (pausedMs < 600_000) return "3-10m";
  if (pausedMs < 1_800_000) return "10-30m";
  return ">30m";
}

export function resumeMsBucket(resumeMs: number): string {
  if (resumeMs < 1_000) return "<1s";
  if (resumeMs < 3_000) return "1-3s";
  if (resumeMs < 6_000) return "3-6s";
  if (resumeMs < 10_000) return "6-10s";
  return ">10s";
}

export type ResumeOutcome = "resumed" | "fallback" | "error" | "cancelled";

export interface ResumeTelemetry {
  server: string;
  pauseBucket: string;
  resumeBucket: string;
  outcome: ResumeOutcome;
  renewedWhilePaused: boolean;
}

export function buildResumeTelemetry(input: {
  serverKey: string;
  pausedMs: number;
  resumeMs: number;
  outcome: ResumeOutcome;
  renewedWhilePaused: boolean;
}): ResumeTelemetry {
  return {
    server: input.serverKey,
    pauseBucket: pauseBucket(input.pausedMs),
    resumeBucket: resumeMsBucket(input.resumeMs),
    outcome: input.outcome,
    renewedWhilePaused: input.renewedWhilePaused,
  };
}

/**
 * Prova de renovação: renewedOk só com evidência real da resposta.
 * Resolve/lookup JSON precisa afirmar disponibilidade (available/
 * success/fileId/streamUrl); manifesto precisa ser HLS/MP4 de verdade
 * (content-type), não 200 de página de erro. Sem prova, o watchdog de
 * retomada usa o prazo cheio em vez de confiar numa renovação ilusória.
 */
export function renewalResponseProvesSource(input: {
  strategy: ResumeStrategy;
  status: number;
  contentType?: string | null;
  json?: unknown;
}): boolean {
  if (input.status !== 200 && input.status !== 206) return false;
  if (input.strategy === "manifest") {
    const ct = String(input.contentType || "").toLowerCase();
    return ct.includes("mpegurl") || ct.includes("vnd.apple") ||
      ct.startsWith("video/") || ct.includes("octet-stream");
  }
  if (input.strategy !== "resolve") return false;
  const j = input.json as Record<string, unknown> | null;
  if (!j || typeof j !== "object") return false;
  if (j.available === false || j.success === false) return false;
  return j.available === true || j.success === true ||
    (typeof j.fileId === "string" && j.fileId.length > 0) ||
    (typeof j.streamUrl === "string" && j.streamUrl.length > 0) ||
    (typeof j.proxyUrl === "string" && j.proxyUrl.length > 0);
}
