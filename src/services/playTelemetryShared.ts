/**
 * Telemetria agregada de plays (Byte — saúde do cliente) — lógica pura
 * compartilhada entre cliente (modal) e backend (agregação/alerta).
 *
 * PRIVACIDADE (regra do dono): o evento NÃO carrega dado pessoal, título,
 * id de conteúdo, episódio nem posição/tempo exato. Só:
 *   - outcome: "ok" (tocou) | "fail" (tentativa morreu)
 *   - server: chave homologada do servidor tentado
 *   - bucket: faixa de tempo até tocar (só no sucesso) — nunca ms exato
 *   - terminal: true quando a falha encerrou a sessão (nenhuma fonte
 *     tocou); false/ausente = fallback trocou de servidor e seguiu.
 * O backend agrega contadores por dia; nenhum evento individual é gravado.
 */

export const PLAY_TELEMETRY_SERVERS: Record<string, string> = {
  srv_byse: "BYSE",
  srv_mixdrop: "MixDrop",
  srv_streamtape: "StreamTape",
  srv_watchplay: "WatchPlay",
  srv_vip: "VIP",
  srv_saimo: "Saimo",
  srv_saimo_hls: "Saimo Play",
  srv_saimo_mp4: "Saimo Turbo",
  srv_anidigital: "AnimesDigital",
  srv_vidara: "Vidara",
  srv_lulu: "Lulu",
};

/** Faixas de tempo até tocar. O cliente envia só a faixa, nunca o ms. */
export const PLAY_START_BUCKETS = ["lt2s", "2a5s", "5a10s", "10a20s", "20a40s", "gt40s"] as const;
export type PlayStartBucket = (typeof PLAY_START_BUCKETS)[number];

/** Ponto médio (s) de cada faixa p/ estimar o início médio no painel. */
export const PLAY_BUCKET_MIDPOINT_SEC: Record<string, number> = {
  lt2s: 1,
  "2a5s": 3.5,
  "5a10s": 7.5,
  "10a20s": 15,
  "20a40s": 30,
  gt40s: 50,
};

export function playStartBucketForMs(ms: number): PlayStartBucket {
  if (!Number.isFinite(ms) || ms < 2000) return "lt2s";
  if (ms < 5000) return "2a5s";
  if (ms < 10000) return "5a10s";
  if (ms < 20000) return "10a20s";
  if (ms < 40000) return "20a40s";
  return "gt40s";
}

export interface PlayTelemetryEvent {
  outcome: "ok" | "fail";
  server: string;
  bucket?: PlayStartBucket;
  terminal?: boolean;
}

/**
 * Valida/normaliza um evento vindo do cliente. Qualquer campo extra
 * (título, id, posição, usuário...) é DESCARTADO — nunca chega ao
 * agregado. Retorna null p/ evento inválido (servidor fora da allowlist
 * homologada, outcome/bucket desconhecidos).
 */
export function normalizePlayTelemetryEvent(raw: any): PlayTelemetryEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const outcome = raw.outcome;
  if (outcome !== "ok" && outcome !== "fail") return null;
  const server = typeof raw.server === "string" ? raw.server : "";
  if (!Object.prototype.hasOwnProperty.call(PLAY_TELEMETRY_SERVERS, server)) return null;
  if (outcome === "ok") {
    const bucket = PLAY_START_BUCKETS.includes(raw.bucket) ? (raw.bucket as PlayStartBucket) : undefined;
    // Sucesso sem faixa válida ainda conta como play; só não entra na média.
    return bucket ? { outcome, server, bucket } : { outcome, server };
  }
  return { outcome, server, terminal: raw.terminal === true };
}

/** Contadores agregados de um dia (única coisa persistida). */
export interface PlayDayAggregate {
  /** Sessões que tocaram (sucesso em algum servidor). */
  ok: number;
  /** Sessões que morreram sem tocar (falha terminal). */
  terminalFail: number;
  /** Tentativas por servidor (fallback incluso) — base do "mais falho". */
  servers: Record<string, { ok: number; fail: number }>;
  /** Sucessos por faixa de tempo até tocar. */
  buckets: Record<string, number>;
  /** Último evento agregado (ms) — alerta só com atividade recente. */
  lastEventAt: number;
}

export function emptyPlayDayAggregate(): PlayDayAggregate {
  return { ok: 0, terminalFail: 0, servers: {}, buckets: {}, lastEventAt: 0 };
}

function nonNegInt(value: any): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Sanitiza um agregado vindo do Firestore (formato antigo/parcial ok). */
export function sanitizePlayDayAggregate(raw: any): PlayDayAggregate {
  const agg = emptyPlayDayAggregate();
  if (!raw || typeof raw !== "object") return agg;
  agg.ok = nonNegInt(raw.ok);
  agg.terminalFail = nonNegInt(raw.terminalFail);
  agg.lastEventAt = nonNegInt(raw.lastEventAt);
  if (raw.servers && typeof raw.servers === "object") {
    for (const key of Object.keys(PLAY_TELEMETRY_SERVERS)) {
      const entry = raw.servers[key];
      if (entry && typeof entry === "object") {
        const ok = nonNegInt(entry.ok);
        const fail = nonNegInt(entry.fail);
        if (ok > 0 || fail > 0) agg.servers[key] = { ok, fail };
      }
    }
  }
  if (raw.buckets && typeof raw.buckets === "object") {
    for (const bucket of PLAY_START_BUCKETS) {
      const count = nonNegInt(raw.buckets[bucket]);
      if (count > 0) agg.buckets[bucket] = count;
    }
  }
  return agg;
}

export function applyPlayTelemetryEvent(
  agg: PlayDayAggregate,
  event: PlayTelemetryEvent,
  now: number
): PlayDayAggregate {
  const server = agg.servers[event.server] || (agg.servers[event.server] = { ok: 0, fail: 0 });
  if (event.outcome === "ok") {
    agg.ok++;
    server.ok++;
    if (event.bucket) agg.buckets[event.bucket] = (agg.buckets[event.bucket] || 0) + 1;
  } else {
    server.fail++;
    if (event.terminal) agg.terminalFail++;
  }
  if (now > agg.lastEventAt) agg.lastEventAt = now;
  return agg;
}

export function mergePlayDayAggregates(
  base: PlayDayAggregate,
  extra: PlayDayAggregate
): PlayDayAggregate {
  const out = sanitizePlayDayAggregate(base);
  out.ok += extra.ok;
  out.terminalFail += extra.terminalFail;
  out.lastEventAt = Math.max(out.lastEventAt, extra.lastEventAt);
  for (const [key, entry] of Object.entries(extra.servers)) {
    const target = out.servers[key] || (out.servers[key] = { ok: 0, fail: 0 });
    target.ok += entry.ok;
    target.fail += entry.fail;
  }
  for (const [bucket, count] of Object.entries(extra.buckets)) {
    out.buckets[bucket] = (out.buckets[bucket] || 0) + count;
  }
  return out;
}

/** Dia civil (America/Sao_Paulo) do agregado — "plays hoje" do painel. */
export function playTelemetryDayKey(now: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "0000";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export interface PlayHealthSummary {
  day: string;
  /** Plays hoje = sessões que tocaram + sessões que morreram sem tocar. */
  plays: number;
  ok: number;
  terminalFail: number;
  /** % de sessões que não tocaram (0–100, 1 casa). */
  failureRate: number;
  /** Servidor mais falho (taxa de falha por tentativa, amostra mínima). */
  worstServer: {
    key: string;
    label: string;
    attempts: number;
    fail: number;
    failureRate: number;
  } | null;
  /** Tempo médio estimado até tocar (s, via ponto médio das faixas). */
  avgStartSec: number | null;
  buckets: Record<string, number>;
  lastEventAt: number;
}

/** Amostra mínima p/ eleger "servidor mais falho" sem ruído de 1 tentativa. */
export const PLAY_WORST_SERVER_MIN_ATTEMPTS = 10;

export function summarizePlayDay(agg: PlayDayAggregate, day: string): PlayHealthSummary {
  const plays = agg.ok + agg.terminalFail;
  let worst: PlayHealthSummary["worstServer"] = null;
  for (const [key, entry] of Object.entries(agg.servers)) {
    const attempts = entry.ok + entry.fail;
    if (attempts < PLAY_WORST_SERVER_MIN_ATTEMPTS || entry.fail === 0) continue;
    const failureRate = Math.round((entry.fail / attempts) * 1000) / 10;
    if (
      !worst ||
      failureRate > worst.failureRate ||
      (failureRate === worst.failureRate && entry.fail > worst.fail)
    ) {
      worst = {
        key,
        label: PLAY_TELEMETRY_SERVERS[key] || key,
        attempts,
        fail: entry.fail,
        failureRate,
      };
    }
  }
  let bucketTotal = 0;
  let bucketWeightedSec = 0;
  for (const bucket of PLAY_START_BUCKETS) {
    const count = agg.buckets[bucket] || 0;
    bucketTotal += count;
    bucketWeightedSec += count * PLAY_BUCKET_MIDPOINT_SEC[bucket];
  }
  return {
    day,
    plays,
    ok: agg.ok,
    terminalFail: agg.terminalFail,
    failureRate: plays > 0 ? Math.round((agg.terminalFail / plays) * 1000) / 10 : 0,
    worstServer: worst,
    avgStartSec: bucketTotal > 0 ? Math.round((bucketWeightedSec / bucketTotal) * 10) / 10 : null,
    buckets: { ...agg.buckets },
    lastEventAt: agg.lastEventAt,
  };
}

// ============================================================================
// Alerta de degradação real (anti-spam): amostra mínima + limiar alto +
// atividade recente. Oscilação de poucos plays nunca alerta; o push em si
// é deduplicado pela assinatura de estado do Sentinela (kind + nível).
// ============================================================================
export const PLAY_DEGRADATION_MIN_PLAYS = 20;
export const PLAY_DEGRADATION_WARN_FAILURE_RATE = 25;
export const PLAY_DEGRADATION_ERROR_FAILURE_RATE = 40;
export const PLAY_DEGRADATION_SLOW_AVG_SEC = 25;
export const PLAY_DEGRADATION_MIN_OK_FOR_SLOW = 30;
export const PLAY_DEGRADATION_RECENT_MS = 2 * 60 * 60 * 1000;

export interface PlayDegradation {
  kind: "failure_rate" | "slow_start";
  level: "warning" | "error";
  message: string;
}

export function evaluatePlayDegradation(
  summary: PlayHealthSummary,
  now: number
): PlayDegradation | null {
  // Sem play recente o agregado do dia é foto velha: não re-alerta à noite
  // por degradação da manhã já resolvida (o TTL anti-fantasma expira).
  if (!summary.lastEventAt || now - summary.lastEventAt > PLAY_DEGRADATION_RECENT_MS) return null;
  if (summary.plays >= PLAY_DEGRADATION_MIN_PLAYS) {
    if (summary.failureRate >= PLAY_DEGRADATION_ERROR_FAILURE_RATE) {
      return {
        kind: "failure_rate",
        level: "error",
        message: `${summary.failureRate}% dos plays de hoje não tocaram (${summary.terminalFail} de ${summary.plays}). Degradação real de reprodução — confira os servidores na aba Saúde.`,
      };
    }
    if (summary.failureRate >= PLAY_DEGRADATION_WARN_FAILURE_RATE) {
      return {
        kind: "failure_rate",
        level: "warning",
        message: `${summary.failureRate}% dos plays de hoje não tocaram (${summary.terminalFail} de ${summary.plays}). Acima do normal — vale conferir os servidores.`,
      };
    }
  }
  if (
    summary.ok >= PLAY_DEGRADATION_MIN_OK_FOR_SLOW &&
    summary.avgStartSec !== null &&
    summary.avgStartSec >= PLAY_DEGRADATION_SLOW_AVG_SEC
  ) {
    return {
      kind: "slow_start",
      level: "warning",
      message: `Tempo médio até tocar em ~${summary.avgStartSec}s hoje (${summary.ok} plays). Início muito lento — confira os servidores.`,
    };
  }
  return null;
}

// ============================================================================
// Sessão de telemetria no cliente (modal): traduz a máquina de fallback em
// eventos agregados, sem vazar identidade. `identity` é uma chave LOCAL
// (temporada/episódio) só p/ dedupe em memória — nunca é enviada.
// ============================================================================

/** Troca de servidor antes disso é churn de startup/manual, não falha. */
export const PLAY_ATTEMPT_MIN_FAIL_MS = 2500;

export interface PlayTelemetrySession {
  /** Nova tentativa (frame/servidor). Troca com tentativa pendente = falha dela. */
  noteAttempt(identity: string, server: string): void;
  /** Playback confirmado no servidor atual. */
  noteSuccess(server: string): void;
  /** Erro final na tela (nenhuma fonte tocou). */
  noteTerminalFailure(): void;
  /** Modal fechou: tentativa pendente é abandono, não falha. */
  noteClosed(): void;
}

export function createPlayTelemetrySession(
  send: (event: PlayTelemetryEvent) => void,
  nowFn: () => number = () => Date.now()
): PlayTelemetrySession {
  let current: { identity: string; server: string; startedAt: number; confirmed: boolean } | null =
    null;
  const emit = (event: PlayTelemetryEvent) => {
    try {
      send(event);
    } catch {
      /* telemetria nunca quebra o player */
    }
  };
  return {
    noteAttempt(identity, server) {
      if (!identity || !Object.prototype.hasOwnProperty.call(PLAY_TELEMETRY_SERVERS, server)) return;
      const now = nowFn();
      if (current && current.identity === identity && current.server === server) {
        return; // reload/renovação do mesmo servidor: relógio original vale
      }
      if (current && current.identity === identity && !current.confirmed) {
        // Fallback trocou de servidor sem tocar: falha da tentativa anterior
        // (só se ela teve tempo real de tentar — churn rápido não conta).
        if (now - current.startedAt >= PLAY_ATTEMPT_MIN_FAIL_MS) {
          emit({ outcome: "fail", server: current.server, terminal: false });
        }
      }
      // Identidade nova (outro episódio/título) ou troca após tocar:
      // tentativa anterior pendente é abandono/manual, não falha.
      current = { identity, server, startedAt: now, confirmed: false };
    },
    noteSuccess(server) {
      if (!current || current.confirmed || current.server !== server) return;
      current.confirmed = true;
      emit({
        outcome: "ok",
        server,
        bucket: playStartBucketForMs(nowFn() - current.startedAt),
      });
    },
    noteTerminalFailure() {
      if (!current || current.confirmed) return;
      const server = current.server;
      current = null;
      emit({ outcome: "fail", server, terminal: true });
    },
    noteClosed() {
      current = null;
    },
  };
}
