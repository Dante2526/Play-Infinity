import { getAdminDb, getAdminFieldValue } from "../firebaseAdmin";
import {
  applyPlayTelemetryEvent,
  emptyPlayDayAggregate,
  mergePlayDayAggregates,
  normalizePlayTelemetryEvent,
  normalizeTransitionTelemetryEvent,
  playTelemetryDayKey,
  sanitizePlayDayAggregate,
  summarizePlayDay,
  type PlayDayAggregate,
  type PlayHealthSummary,
  type AnyTelemetryEvent,
} from "../../src/services/playTelemetryShared";

/**
 * Byte — saúde do cliente (telemetria agregada de plays) + resultado do
 * smoke pós-deploy.
 *
 * Só contadores agregados por dia são persistidos, em
 * system_settings/play_telemetry (doc novo, retrocompatível: quem não
 * conhece ignora; sem Firestore o agregado vive em memória da instância).
 * Nenhum evento individual, título, id ou dado pessoal é gravado — a
 * normalização (playTelemetryShared) descarta qualquer campo extra.
 *
 * Cluster PM2 (2 instâncias): cada uma acumula em memória e faz flush em
 * lote (45s) com FieldValue.increment — soma atômica entre instâncias,
 * ~1 escrita/min/instância no pico, custo desprezível e sem serviço novo.
 * A leitura p/ o Byte mescla o doc compartilhado + o pendente local.
 */

const TELEMETRY_DOC = "play_telemetry"; // system_settings/play_telemetry
const FLUSH_INTERVAL_MS = 45_000;
const SUMMARY_CACHE_MS = 20_000;
/** Dias mantidos no doc (hoje + histórico curto p/ contexto do painel). */
const KEEP_DAYS = 7;

export interface SmokeCheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface SmokeResult {
  ok: boolean;
  at: number;
  release?: string;
  checks: SmokeCheckResult[];
}

export interface PlayHealthStatus extends PlayHealthSummary {
  /** true quando o resumo inclui o agregado compartilhado (Firestore). */
  shared: boolean;
  lastSmoke: SmokeResult | null;
}

// Pendente local ainda não flushado, por dia.
const pendingByDay = new Map<string, PlayDayAggregate>();
// Agregado local total (fallback sem Firestore + base do cache de leitura).
const localByDay = new Map<string, PlayDayAggregate>();
let lastSmokeLocal: SmokeResult | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;
let flushing = false;
let lastPruneDay = "";

// Cache do doc compartilhado (agregados por dia + smoke), p/ o status do
// Byte (síncrono) não depender de leitura a cada poll do painel.
let sharedCache: { at: number; days: Map<string, PlayDayAggregate>; smoke: SmokeResult | null } | null =
  null;
let sharedRefreshInFlight: Promise<void> | null = null;
let lastSharedRefreshAttemptAt = 0;

function dayAggregate(map: Map<string, PlayDayAggregate>, day: string): PlayDayAggregate {
  let agg = map.get(day);
  if (!agg) {
    agg = emptyPlayDayAggregate();
    map.set(day, agg);
  }
  return agg;
}

function pruneLocalMaps(today: string): void {
  for (const map of [pendingByDay, localByDay]) {
    for (const day of Array.from(map.keys())) {
      if (day < today) {
        // Mantém ontem no mapa local (virada de dia não perde o flush),
        // descarta o resto: contador velho não volta ao painel.
        const yesterday = playTelemetryDayKey(Date.now() - 24 * 60 * 60 * 1000);
        if (day < yesterday) map.delete(day);
      }
    }
  }
}

function ensureFlushTimer(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    flushPlayTelemetry().catch(() => undefined);
  }, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

/**
 * Registra um evento já normalizado (ou cru — normaliza aqui também).
 * Retorna false p/ evento inválido. Nunca lança: telemetria não pode
 * derrubar rota nem player.
 */
export function recordPlayTelemetryEvent(raw: unknown, now = Date.now()): boolean {
  try {
    const event: AnyTelemetryEvent | null =
      normalizeTransitionTelemetryEvent(raw) || normalizePlayTelemetryEvent(raw);
    if (!event) return false;
    const day = playTelemetryDayKey(now);
    applyPlayTelemetryEvent(dayAggregate(pendingByDay, day), event, now);
    applyPlayTelemetryEvent(dayAggregate(localByDay, day), event, now);
    pruneLocalMaps(day);
    ensureFlushTimer();
    return true;
  } catch {
    return false;
  }
}

/** Payload de incrementos atômicos p/ um dia (só campos com contagem > 0). */
function incrementPayload(agg: PlayDayAggregate, increment: (n: number) => any): any {
  const day: any = { lastEventAt: agg.lastEventAt };
  if (agg.ok > 0) day.ok = increment(agg.ok);
  if (agg.terminalFail > 0) day.terminalFail = increment(agg.terminalFail);
  const servers: any = {};
  for (const [key, entry] of Object.entries(agg.servers)) {
    const server: any = {};
    if (entry.ok > 0) server.ok = increment(entry.ok);
    if (entry.fail > 0) server.fail = increment(entry.fail);
    if ((entry.stalls || 0) > 0) server.stalls = increment(entry.stalls || 0);
    const sBuckets: any = {};
    for (const [bucket, count] of Object.entries(entry.buckets || {})) {
      if (count > 0) sBuckets[bucket] = increment(count);
    }
    if (Object.keys(sBuckets).length > 0) server.buckets = sBuckets;
    if (Object.keys(server).length > 0) servers[key] = server;
  }
  if (Object.keys(servers).length > 0) day.servers = servers;
  const buckets: any = {};
  for (const [bucket, count] of Object.entries(agg.buckets)) {
    if (count > 0) buckets[bucket] = increment(count);
  }
  if (Object.keys(buckets).length > 0) day.buckets = buckets;
  const t = agg.transitions;
  if (t && t.total > 0) {
    const transitions: any = { total: increment(t.total) };
    if (t.prepared > 0) transitions.prepared = increment(t.prepared);
    const tBuckets: any = {};
    for (const [bucket, count] of Object.entries(t.buckets)) {
      if (count > 0) tBuckets[bucket] = increment(count);
    }
    if (Object.keys(tBuckets).length > 0) transitions.buckets = tBuckets;
    const outcomes: any = {};
    for (const [outcome, count] of Object.entries(t.outcomes)) {
      if (count > 0) outcomes[outcome] = increment(count);
    }
    if (Object.keys(outcomes).length > 0) transitions.outcomes = outcomes;
    const tServers: any = {};
    for (const [key, entry] of Object.entries(t.servers)) {
      const server: any = {};
      if (entry.total > 0) server.total = increment(entry.total);
      if (entry.prepared > 0) server.prepared = increment(entry.prepared);
      const sBuckets: any = {};
      for (const [bucket, count] of Object.entries(entry.buckets)) {
        if (count > 0) sBuckets[bucket] = increment(count);
      }
      if (Object.keys(sBuckets).length > 0) server.buckets = sBuckets;
      if (Object.keys(server).length > 0) tServers[key] = server;
    }
    if (Object.keys(tServers).length > 0) transitions.servers = tServers;
    day.transitions = transitions;
  }
  return day;
}

function hasCounts(agg: PlayDayAggregate): boolean {
  return agg.ok > 0 || agg.terminalFail > 0 || Object.keys(agg.servers).length > 0 || (agg.transitions?.total || 0) > 0;
}

/**
 * Flush do pendente p/ o doc compartilhado. Falha de Firestore mantém o
 * pendente p/ o próximo ciclo (contadores, sem crescimento de memória).
 * Se a escrita aplicar mas a resposta se perder, o retry soma de novo —
 * agregado aproximado por desenho; nunca é usado p/ cobrança/decisão fina.
 */
export async function flushPlayTelemetry(): Promise<boolean> {
  if (flushing) return false;
  const entries = Array.from(pendingByDay.entries()).filter(([, agg]) => hasCounts(agg));
  if (entries.length === 0) return true;
  const db = getAdminDb();
  const FieldValue = getAdminFieldValue();
  if (!db || !FieldValue?.increment) return false; // sem Firestore: fica local
  flushing = true;
  try {
    // Snapshot do que vai ser enviado: eventos que chegarem durante o
    // flush mutam o pendente e NÃO podem ser apagados no sucesso.
    const sentEntries = entries.map(
      ([day, agg]) => [day, sanitizePlayDayAggregate(JSON.parse(JSON.stringify(agg)))] as const
    );
    const days: any = {};
    for (const [day, agg] of sentEntries) {
      days[day] = incrementPayload(agg, (n) => FieldValue.increment(n));
    }
    await db
      .collection("system_settings")
      .doc(TELEMETRY_DOC)
      .set({ days, updatedAt: Date.now() }, { merge: true });
    // Sucesso: subtrai só o enviado; o que chegou durante o flush fica.
    for (const [day, sent] of sentEntries) {
      const current = pendingByDay.get(day);
      if (!current) continue;
      current.ok = Math.max(0, current.ok - sent.ok);
      current.terminalFail = Math.max(0, current.terminalFail - sent.terminalFail);
      for (const [key, entry] of Object.entries(sent.servers)) {
        const target = current.servers[key];
        if (!target) continue;
        target.ok = Math.max(0, target.ok - entry.ok);
        target.fail = Math.max(0, target.fail - entry.fail);
        target.stalls = Math.max(0, (target.stalls || 0) - (entry.stalls || 0));
        target.buckets = target.buckets || {};
        for (const [bucket, count] of Object.entries(entry.buckets || {})) {
          const left = (target.buckets[bucket] || 0) - count;
          if (left > 0) target.buckets[bucket] = left; else delete target.buckets[bucket];
        }
        if (target.ok === 0 && target.fail === 0 && !target.stalls) delete current.servers[key];
      }
      for (const [bucket, count] of Object.entries(sent.buckets)) {
        const left = (current.buckets[bucket] || 0) - count;
        if (left > 0) current.buckets[bucket] = left;
        else delete current.buckets[bucket];
      }
      if (current.transitions && sent.transitions) {
        const ct = current.transitions;
        const st = sent.transitions;
        ct.total = Math.max(0, ct.total - st.total);
        ct.prepared = Math.max(0, ct.prepared - st.prepared);
        for (const [bucket, count] of Object.entries(st.buckets)) {
          const left = (ct.buckets[bucket] || 0) - count;
          if (left > 0) ct.buckets[bucket] = left;
          else delete ct.buckets[bucket];
        }
        for (const [outcome, count] of Object.entries(st.outcomes)) {
          const left = (ct.outcomes[outcome] || 0) - count;
          if (left > 0) ct.outcomes[outcome] = left;
          else delete ct.outcomes[outcome];
        }
        for (const [key, entry] of Object.entries(st.servers)) {
          const target = ct.servers[key];
          if (!target) continue;
          target.total = Math.max(0, target.total - entry.total);
          target.prepared = Math.max(0, target.prepared - entry.prepared);
          for (const [bucket, count] of Object.entries(entry.buckets)) {
            const left = (target.buckets[bucket] || 0) - count;
            if (left > 0) target.buckets[bucket] = left;
            else delete target.buckets[bucket];
          }
          if (target.total === 0) delete ct.servers[key];
        }
      }
    }
    // Cache de leitura acompanha o flush p/ o painel não "voltar" no tempo
    // enquanto o próximo refresh do doc não chega.
    if (sharedCache) {
      for (const [day, sent] of sentEntries) {
        const cached = sharedCache.days.get(day) || emptyPlayDayAggregate();
        sharedCache.days.set(day, mergePlayDayAggregates(cached, sent));
      }
    }
    await pruneSharedDays(db, FieldValue).catch(() => undefined);
    return true;
  } catch (err: any) {
    console.warn("[PlayTelemetry] Flush p/ Firestore falhou (pendente mantido):", err?.message || err);
    return false;
  } finally {
    flushing = false;
  }
}

/** Remove dias velhos do doc (1×/dia/instância; corrida entre instâncias é benigna). */
async function pruneSharedDays(db: any, FieldValue: any): Promise<void> {
  const today = playTelemetryDayKey(Date.now());
  if (lastPruneDay === today || !FieldValue?.delete) return;
  lastPruneDay = today;
  const cutoff = playTelemetryDayKey(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000);
  const snap = await db.collection("system_settings").doc(TELEMETRY_DOC).get();
  const days = snap.exists ? snap.data()?.days : null;
  if (!days || typeof days !== "object") return;
  const updates: any = {};
  for (const day of Object.keys(days)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) {
      updates[`days.${day}`] = FieldValue.delete();
    }
  }
  if (Object.keys(updates).length > 0) {
    await db.collection("system_settings").doc(TELEMETRY_DOC).update(updates);
  }
}

function sanitizeSmokeResult(raw: any): SmokeResult | null {
  if (!raw || typeof raw !== "object" || typeof raw.ok !== "boolean") return null;
  const checks: SmokeCheckResult[] = Array.isArray(raw.checks)
    ? raw.checks
        .filter((c: any) => c && typeof c.name === "string" && typeof c.ok === "boolean")
        .slice(0, 12)
        .map((c: any) => ({
          name: String(c.name).slice(0, 60),
          ok: c.ok,
          ...(typeof c.detail === "string" && c.detail ? { detail: c.detail.slice(0, 200) } : {}),
        }))
    : [];
  return {
    ok: raw.ok,
    at: typeof raw.at === "number" && raw.at > 0 ? raw.at : Date.now(),
    ...(typeof raw.release === "string" && raw.release
      ? { release: raw.release.slice(0, 80) }
      : {}),
    checks,
  };
}

/** Grava o resultado do smoke pós-deploy (memória + doc compartilhado). */
export async function recordSmokeResult(raw: unknown): Promise<SmokeResult | null> {
  const result = sanitizeSmokeResult(raw);
  if (!result) return null;
  lastSmokeLocal = result;
  if (sharedCache) sharedCache.smoke = result;
  const db = getAdminDb();
  if (db) {
    try {
      await db
        .collection("system_settings")
        .doc(TELEMETRY_DOC)
        .set({ smoke: result, updatedAt: Date.now() }, { merge: true });
    } catch (err: any) {
      console.warn("[PlayTelemetry] Falha ao gravar smoke no Firestore:", err?.message || err);
    }
  }
  console.log(
    `[Smoke] Pós-deploy ${result.ok ? "OK" : "FALHOU"}${result.release ? ` (release ${result.release})` : ""}: ` +
      result.checks.map((c) => `${c.name}=${c.ok ? "ok" : "falha"}`).join(", ")
  );
  return result;
}

/** Atualiza o cache do doc compartilhado (dedup + TTL). Nunca lança. */
export async function refreshPlayTelemetryShared(force = false): Promise<void> {
  if (!force && sharedCache && Date.now() - sharedCache.at < SUMMARY_CACHE_MS) return;
  // Firestore fora: não tenta ler a cada poll do painel (1 tentativa/20s).
  if (!force && Date.now() - lastSharedRefreshAttemptAt < SUMMARY_CACHE_MS) return;
  if (sharedRefreshInFlight) return sharedRefreshInFlight;
  lastSharedRefreshAttemptAt = Date.now();
  sharedRefreshInFlight = (async () => {
    const db = getAdminDb();
    if (!db) return;
    try {
      const snap = await db.collection("system_settings").doc(TELEMETRY_DOC).get();
      const data = snap.exists ? snap.data() || {} : {};
      const days = new Map<string, PlayDayAggregate>();
      if (data.days && typeof data.days === "object") {
        for (const [day, raw] of Object.entries(data.days)) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.set(day, sanitizePlayDayAggregate(raw));
        }
      }
      sharedCache = {
        at: Date.now(),
        days,
        smoke: sanitizeSmokeResult(data.smoke) || lastSmokeLocal,
      };
    } catch (err: any) {
      console.warn("[PlayTelemetry] Falha ao ler agregado compartilhado:", err?.message || err);
    }
  })().finally(() => {
    sharedRefreshInFlight = null;
  });
  return sharedRefreshInFlight;
}

/**
 * Resumo de hoje p/ o Byte (síncrono): doc compartilhado em cache +
 * pendente local ainda não flushado. Sem cache (Firestore fora/1ª leitura),
 * usa só o local e marca shared=false — nunca inventa número.
 * Dispara refresh em background quando o cache vence.
 */
export function getPlayHealthStatus(now = Date.now()): PlayHealthStatus {
  const day = playTelemetryDayKey(now);
  if (!sharedCache || now - sharedCache.at >= SUMMARY_CACHE_MS) {
    refreshPlayTelemetryShared().catch(() => undefined);
  }
  const pending = pendingByDay.get(day) || emptyPlayDayAggregate();
  const sharedDay = sharedCache?.days.get(day);
  const agg = sharedDay
    ? mergePlayDayAggregates(sharedDay, pending)
    : localByDay.get(day) || emptyPlayDayAggregate();
  return {
    ...summarizePlayDay(agg, day),
    shared: Boolean(sharedDay),
    lastSmoke: sharedCache?.smoke || lastSmokeLocal,
  };
}
