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
  srv_meusanimes: "MeusAnimes",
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
  outcome: "ok" | "fail" | "stall";
  server: string;
  bucket?: PlayStartBucket;
  terminal?: boolean;
}

/** Faixas de tempo da troca de episódio (mesmos rótulos do cliente). */
export const TRANSITION_BUCKETS = ["<1s", "1-3s", "3-6s", "6-10s", "10-20s", ">20s"] as const;
export type TransitionBucket = (typeof TRANSITION_BUCKETS)[number];
export const TRANSITION_BUCKET_MIDPOINT_SEC: Record<string, number> = {
  "<1s": 0.5, "1-3s": 2, "3-6s": 4.5, "6-10s": 8, "10-20s": 15, ">20s": 25,
};
export const TRANSITION_OUTCOMES = ["playing", "error", "timeout", "cancelled"] as const;
export type TransitionTelemetryOutcome = (typeof TRANSITION_OUTCOMES)[number];

/** Servidores aceitos na telemetria de transição (download incluso). */
export const TRANSITION_TELEMETRY_SERVERS: Record<string, string> = {
  ...PLAY_TELEMETRY_SERVERS,
  srv_download: "Download",
  srv_outro: "Outro",
};

/**
 * Evento de troca de episódio: só faixa de tempo, servidor, se a fonte
 * estava preparada e desfecho. Sem título/id/usuário/posição — campos
 * extras são descartados na normalização, como no evento de play.
 */
export interface TransitionTelemetryEvent {
  kind: "transition";
  server: string;
  bucket: TransitionBucket;
  prepared: boolean;
  outcome: TransitionTelemetryOutcome;
}

export type AnyTelemetryEvent = PlayTelemetryEvent | TransitionTelemetryEvent;

export function normalizeTransitionTelemetryEvent(raw: any): TransitionTelemetryEvent | null {
  if (!raw || typeof raw !== "object" || raw.kind !== "transition") return null;
  if (!TRANSITION_BUCKETS.includes(raw.bucket)) return null;
  if (!TRANSITION_OUTCOMES.includes(raw.outcome)) return null;
  const rawServer = typeof raw.server === "string" ? raw.server : "";
  // Servidor conhecido entra pelo nome; chave srv_* desconhecida vira
  // "outro" (teto de chaves no agregado — flood não cria mil contadores).
  const server = Object.prototype.hasOwnProperty.call(TRANSITION_TELEMETRY_SERVERS, rawServer)
    ? rawServer
    : /^srv_[a-z0-9_]{1,32}$/.test(rawServer) ? "srv_outro" : "";
  if (!server) return null;
  return { kind: "transition", server, bucket: raw.bucket, prepared: raw.prepared === true, outcome: raw.outcome };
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
  if (outcome !== "ok" && outcome !== "fail" && outcome !== "stall") return null;
  const server = typeof raw.server === "string" ? raw.server : "";
  if (!Object.prototype.hasOwnProperty.call(PLAY_TELEMETRY_SERVERS, server)) return null;
  if (outcome === "ok") {
    const bucket = PLAY_START_BUCKETS.includes(raw.bucket) ? (raw.bucket as PlayStartBucket) : undefined;
    // Sucesso sem faixa válida ainda conta como play; só não entra na média.
    return bucket ? { outcome, server, bucket } : { outcome, server };
  }
  if (outcome === "stall") return { outcome, server };
  return { outcome, server, terminal: raw.terminal === true };
}

/** Contadores agregados de um dia (única coisa persistida). */
export interface PlayDayAggregate {
  /** Sessões que tocaram (sucesso em algum servidor). */
  ok: number;
  /** Sessões que morreram sem tocar (falha terminal). */
  terminalFail: number;
  /** Tentativas por servidor (fallback incluso) — base do "mais falho". */
  servers: Record<string, { ok: number; fail: number; stalls?: number; buckets?: Record<string, number> }>;
  /** Sucessos por faixa de tempo até tocar. */
  buckets: Record<string, number>;
  /** Último evento agregado (ms) — alerta só com atividade recente. */
  lastEventAt: number;
  /** Trocas de episódio do dia (faixa/servidor/preparado/desfecho). */
  transitions: TransitionDayAggregate;
}

export interface TransitionServerAggregate {
  total: number;
  prepared: number;
  buckets: Record<string, number>;
}

export interface TransitionDayAggregate {
  total: number;
  prepared: number;
  buckets: Record<string, number>;
  outcomes: Record<string, number>;
  servers: Record<string, TransitionServerAggregate>;
}

export function emptyTransitionDayAggregate(): TransitionDayAggregate {
  return { total: 0, prepared: 0, buckets: {}, outcomes: {}, servers: {} };
}

export function emptyPlayDayAggregate(): PlayDayAggregate {
  return { ok: 0, terminalFail: 0, servers: {}, buckets: {}, lastEventAt: 0, transitions: emptyTransitionDayAggregate() };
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
        const stalls = nonNegInt(entry.stalls);
        const buckets: Record<string, number> = {};
        if (entry.buckets && typeof entry.buckets === "object") {
          for (const bucket of PLAY_START_BUCKETS) {
            const count = nonNegInt(entry.buckets[bucket]);
            if (count > 0) buckets[bucket] = count;
          }
        }
        if (ok > 0 || fail > 0 || stalls > 0) agg.servers[key] = { ok, fail, stalls, buckets };
      }
    }
  }
  if (raw.buckets && typeof raw.buckets === "object") {
    for (const bucket of PLAY_START_BUCKETS) {
      const count = nonNegInt(raw.buckets[bucket]);
      if (count > 0) agg.buckets[bucket] = count;
    }
  }
  agg.transitions = sanitizeTransitionDayAggregate(raw.transitions);
  return agg;
}

export function sanitizeTransitionDayAggregate(raw: any): TransitionDayAggregate {
  const out = emptyTransitionDayAggregate();
  if (!raw || typeof raw !== "object") return out;
  out.total = nonNegInt(raw.total);
  out.prepared = Math.min(out.total, nonNegInt(raw.prepared));
  if (raw.buckets && typeof raw.buckets === "object") {
    for (const bucket of TRANSITION_BUCKETS) {
      const count = nonNegInt(raw.buckets[bucket]);
      if (count > 0) out.buckets[bucket] = count;
    }
  }
  if (raw.outcomes && typeof raw.outcomes === "object") {
    for (const outcome of TRANSITION_OUTCOMES) {
      const count = nonNegInt(raw.outcomes[outcome]);
      if (count > 0) out.outcomes[outcome] = count;
    }
  }
  if (raw.servers && typeof raw.servers === "object") {
    for (const key of Object.keys(TRANSITION_TELEMETRY_SERVERS)) {
      const entry = raw.servers[key];
      if (!entry || typeof entry !== "object") continue;
      const total = nonNegInt(entry.total);
      if (total <= 0) continue;
      const server: TransitionServerAggregate = {
        total,
        prepared: Math.min(total, nonNegInt(entry.prepared)),
        buckets: {},
      };
      if (entry.buckets && typeof entry.buckets === "object") {
        for (const bucket of TRANSITION_BUCKETS) {
          const count = nonNegInt(entry.buckets[bucket]);
          if (count > 0) server.buckets[bucket] = count;
        }
      }
      out.servers[key] = server;
    }
  }
  return out;
}

export function applyPlayTelemetryEvent(
  agg: PlayDayAggregate,
  event: AnyTelemetryEvent,
  now: number
): PlayDayAggregate {
  if (!agg.transitions) agg.transitions = emptyTransitionDayAggregate();
  if ((event as TransitionTelemetryEvent).kind === "transition") {
    const ev = event as TransitionTelemetryEvent;
    const t = agg.transitions;
    t.total++;
    if (ev.prepared) t.prepared++;
    t.buckets[ev.bucket] = (t.buckets[ev.bucket] || 0) + 1;
    t.outcomes[ev.outcome] = (t.outcomes[ev.outcome] || 0) + 1;
    const server = t.servers[ev.server] || (t.servers[ev.server] = { total: 0, prepared: 0, buckets: {} });
    server.total++;
    if (ev.prepared) server.prepared++;
    server.buckets[ev.bucket] = (server.buckets[ev.bucket] || 0) + 1;
    if (now > agg.lastEventAt) agg.lastEventAt = now;
    return agg;
  }
  event = event as PlayTelemetryEvent;
  const server = agg.servers[event.server] || (agg.servers[event.server] = { ok: 0, fail: 0 });
  if (event.outcome === "stall") {
    server.stalls = (server.stalls || 0) + 1;
  } else if (event.outcome === "ok") {
    agg.ok++;
    server.ok++;
    if (event.bucket) {
      agg.buckets[event.bucket] = (agg.buckets[event.bucket] || 0) + 1;
      server.buckets = server.buckets || {};
      server.buckets[event.bucket] = (server.buckets[event.bucket] || 0) + 1;
    }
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
    const target = out.servers[key] || (out.servers[key] = { ok: 0, fail: 0, stalls: 0, buckets: {} });
    target.ok += entry.ok;
    target.fail += entry.fail;
    target.stalls = (target.stalls || 0) + (entry.stalls || 0);
    target.buckets = target.buckets || {};
    for (const [bucket, count] of Object.entries(entry.buckets || {})) {
      target.buckets[bucket] = (target.buckets[bucket] || 0) + count;
    }
  }
  for (const [bucket, count] of Object.entries(extra.buckets)) {
    out.buckets[bucket] = (out.buckets[bucket] || 0) + count;
  }
  const extraT = sanitizeTransitionDayAggregate((extra as any).transitions);
  out.transitions.total += extraT.total;
  out.transitions.prepared += extraT.prepared;
  for (const [bucket, count] of Object.entries(extraT.buckets)) {
    out.transitions.buckets[bucket] = (out.transitions.buckets[bucket] || 0) + count;
  }
  for (const [outcome, count] of Object.entries(extraT.outcomes)) {
    out.transitions.outcomes[outcome] = (out.transitions.outcomes[outcome] || 0) + count;
  }
  for (const [key, entry] of Object.entries(extraT.servers)) {
    const target = out.transitions.servers[key] ||
      (out.transitions.servers[key] = { total: 0, prepared: 0, buckets: {} });
    target.total += entry.total;
    target.prepared += entry.prepared;
    for (const [bucket, count] of Object.entries(entry.buckets)) {
      target.buckets[bucket] = (target.buckets[bucket] || 0) + count;
    }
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
  /** Saúde por servidor hoje: tentativas, falha, stalls e início médio. */
  servers: Array<{
    key: string; label: string; attempts: number; ok: number; fail: number;
    failureRate: number; stalls: number; avgStartSec: number | null;
  }>;
  /** Trocas de episódio hoje: total, % preparadas, média estimada e por servidor. */
  transitions: TransitionHealthSummary;
}

export interface TransitionHealthSummary {
  total: number;
  prepared: number;
  /** % de trocas com fonte preparada (0–100, 1 casa). */
  preparedRate: number;
  /** Tempo médio estimado da troca (s, ponto médio das faixas; só desfecho playing). */
  avgSec: number | null;
  buckets: Record<string, number>;
  outcomes: Record<string, number>;
  servers: Array<{
    key: string;
    label: string;
    total: number;
    prepared: number;
    avgSec: number | null;
  }>;
}

function transitionAvgSec(buckets: Record<string, number>): number | null {
  let total = 0;
  let weighted = 0;
  for (const bucket of TRANSITION_BUCKETS) {
    const count = buckets[bucket] || 0;
    total += count;
    weighted += count * TRANSITION_BUCKET_MIDPOINT_SEC[bucket];
  }
  return total > 0 ? Math.round((weighted / total) * 10) / 10 : null;
}

export function summarizeTransitions(t: TransitionDayAggregate): TransitionHealthSummary {
  const clean = sanitizeTransitionDayAggregate(t);
  return {
    total: clean.total,
    prepared: clean.prepared,
    preparedRate: clean.total > 0 ? Math.round((clean.prepared / clean.total) * 1000) / 10 : 0,
    // Média só faz sentido com desfecho; buckets incluem todos, então a
    // média é aproximada quando há erro/cancelamento — o painel mostra
    // junto do total p/ leitura honesta.
    avgSec: transitionAvgSec(clean.buckets),
    buckets: clean.buckets,
    outcomes: clean.outcomes,
    servers: Object.entries(clean.servers)
      .map(([key, entry]) => ({
        key,
        label: TRANSITION_TELEMETRY_SERVERS[key] || key,
        total: entry.total,
        prepared: entry.prepared,
        avgSec: transitionAvgSec(entry.buckets),
      }))
      .sort((a, b) => b.total - a.total),
  };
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
    servers: Object.entries(agg.servers).map(([key, entry]) => {
      const attempts = entry.ok + entry.fail;
      let bt = 0, bw = 0;
      for (const bucket of PLAY_START_BUCKETS) {
        const c = entry.buckets?.[bucket] || 0; bt += c; bw += c * PLAY_BUCKET_MIDPOINT_SEC[bucket];
      }
      return {
        key, label: PLAY_TELEMETRY_SERVERS[key] || key, attempts,
        ok: entry.ok, fail: entry.fail,
        failureRate: attempts > 0 ? Math.round((entry.fail / attempts) * 1000) / 10 : 0,
        stalls: entry.stalls || 0,
        avgStartSec: bt > 0 ? Math.round((bw / bt) * 10) / 10 : null,
      };
    }).sort((a, b) => b.attempts - a.attempts),
    transitions: summarizeTransitions(agg.transitions || emptyTransitionDayAggregate()),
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
  const sick = (summary.servers || []).find(
    (s) => s.attempts >= 20 && s.failureRate >= 50
  );
  if (sick) {
    return {
      kind: "failure_rate",
      level: "warning",
      message: `Servidor ${sick.label} falhando em ${sick.failureRate}% das tentativas hoje (${sick.fail} de ${sick.attempts}). Vale conferir/rebaixar essa fonte.`,
    };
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
  /** Stall sustentado já confirmado tocando (aviso conexão lenta). */
  noteStall(server: string): void;
  /** Modal fechou: tentativa pendente é abandono, não falha. */
  noteClosed(): void;
}

export function createPlayTelemetrySession(
  send: (event: PlayTelemetryEvent) => void,
  nowFn: () => number = () => Date.now()
): PlayTelemetrySession {
  let current: { identity: string; server: string; startedAt: number; confirmed: boolean } | null =
    null;
  let lastStallAt = -Infinity;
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
    noteStall(server) {
      if (!current || !current.confirmed || current.server !== server) return;
      const now = nowFn();
      if (now - lastStallAt < 60_000) return; // 1 stall/min por sessão
      lastStallAt = now;
      emit({ outcome: "stall", server });
    },
    noteClosed() {
      current = null;
    },
  };
}
