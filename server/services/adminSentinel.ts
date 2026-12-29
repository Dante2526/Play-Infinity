import { getAdminDb, getAdminMessaging, getAdminFieldValue } from "../firebaseAdmin";
import {
  createFirestoreDocCache,
  readSystemSettingsDoc,
  systemSettingsCache,
} from "./firestoreDocCache";
import { isDeadFcmTokenError } from "./pushPayload";
import { probeLiveStreamUrl } from "../routes/iptv";
import {
  probeChannelServers,
  probeLivePlaylistUrl,
  reclassifySignalResult,
  channelSourceInfo,
  hasResolverNegativeCache,
  type LiveProbeServer,
  type SignalResult,
} from "./liveChannelProbe";
import { probeEmbedPlayer } from "./embedPlayerProxy";
import { isPrivateOrLocalHost } from "../utils/helpers";
import {
  groupChannelAlerts,
  sentinelBadge,
  isDismissalActive,
  isAlertExpired,
  alertStateSignature,
  selectPruneNowTargets,
  selectAutoRemovalTargets,
  AUTO_REMOVE_RECENT_WINDOW_MS,
  type AutoRemovalHeldSource,
  type PruneNowTarget,
  type AlertDismissal,
  type ChannelAlertGroup,
  type SentinelBadge,
} from "./sentinelShared";
import { getEncontreiResolverStatus } from "./encontreiResolver";
import { getVizerCatalogStatus, getEncontreiCatalogStatus } from "./catalogueSources";
import { checkVizerHealth } from "./vizerDomains";
import {
  INITIAL_LIVE_CHANNELS,
  isLiveChannelBlocked,
  mergeCustomLiveServers,
  liveChannelIdentityKey,
  liveChannelNameFromExternalId,
} from "../../src/data/liveChannels";
import { getPublicLiveChannels } from './externalCatalog';
import {
  getPlayHealthStatus,
  refreshPlayTelemetryShared,
  type PlayHealthStatus,
  type SmokeResult,
} from "./playTelemetry";
import { evaluatePlayDegradation } from "../../src/services/playTelemetryShared";
import {
  getDeadSourceSummary,
  type DeadSourceSummary,
} from "./deadSourceRevalidation";

/**
 * Guardião Byte / Sentinela — letras A–F do plano:
 *  A. Alertas de canal agrupados por fonte/base no painel (alertGroups +
 *     badge com canais/grupos), em vez de 70+ itens individuais.
 *  B. Probe justo (liveChannelProbe/iptv): sonda a mesma forma que o
 *     cliente toca — servidores efetivos = custom mesclado com o
 *     catálogo fresco (mergeCustomLiveServers, incl. custom sob id
 *     pré-rename), externo com proxy/referer/UA pelo live-stream-proxy,
 *     embed vivo conta como online, online exige segmento recente —
 *     sem hairpin, timeout em tudo, 401/403/408/429/500/502/503/504 e
 *     rede transitória = inconclusivo (nunca morte/remoção; exceção é
 *     o 502 agregado do resolver local, ver liveChannelProbe),
 *     re-sondagem de fontes com cache negativo de 45s só após 52s
 *     (re-resolvendo catálogo/custom frescos), e janela do breaker de
 *     fonte (30 min) não confirma nem perpetua queda.
 *  C. Anti-fantasma: alerta inconclusivo/sem titular/pausado expira,
 *     detectedAt original é preservado, isProbing tem teto (watchdog).
 *  D. Instância: estado compartilhado via Firestore — a secundária serve o
 *     snapshot da primária e o check-now dela vira solicitação à primária
 *     (resposta honesta quando pendente), sem badge oscilando.
 *  E. Dispensar/resolver em massa por grupo/fonte (semântica em
 *     sentinelShared.AlertDismissal), filtro fonte/statusCode no painel,
 *     push-resumo para confirmações escalonadas e re-notificação só em
 *     mudança de estado (assinatura), sem re-push por cooldown.
 *  F. Poda automática configurável (desligada por padrão — nenhuma
 *     varredura acontece até o admin ligar): canal confirmado fora há
 *     N dias é ocultado via blockedChannelIds (mecanismo existente,
 *     reversível), com registro em prunedRegistry.
 *  G. Remover canais mortos AGORA (ação manual do dono): oculta na hora
 *     os canais com queda confirmada (dupla bateria), sem esperar a poda
 *     nem só dispensar o alerta — mesmo blockedChannelIds/prunedRegistry,
 *     reversível pela restauração. Suspeito/inconclusivo nunca entra.
 *  H. Remoção AUTOMÁTICA (pedido do dono: canal morto confirmado sai
 *     logo, sem botão): ao confirmar a queda (dupla bateria), o canal é
 *     ocultado na hora pelo mesmo mecanismo reversível, ligado por
 *     padrão. Guarda contra catástrofe: fonte/base com >=10 canais e
 *     >=80% confirmados fora na mesma bateria é queda DA FONTE — segura
 *     a remoção em massa dela e alerta agregado (ver sentinelShared).
 *     Teto de 100 remoções por bateria. Desligável via prune-config
 *     (autoRemove=false) ou env SENTINEL_AUTO_REMOVE=0; o visual do Byte
 *     é o original (sem categorias/grupos), só uma linha de resumo.
 *  I. Saúde do cliente: telemetria agregada de plays (sucesso/falha por
 *     servidor + faixa de tempo até tocar, sem dado pessoal/título/id)
 *     resumida numa linha do balão original; alerta só em degradação
 *     real (amostra mínima + limiar + atividade recente), push pela
 *     assinatura de estado (letra E). Smoke pós-deploy reporta aqui:
 *     falha vira alerta de deploy, sucesso limpa — nunca derruba deploy.
 *  J. Fonte morta da home: revalidação periódica do snapshot de IDs
 *     (deadSourceRevalidation) remove da fileira título sem fonte
 *     confirmada (2 ciclos distintos; transitório nunca conta) e
 *     ressuscita automaticamente. Aqui só o resumo de 1 linha no
 *     status e alerta agregado anti-spam em degradação real (guarda
 *     anti-catástrofe/outage upstream) — sem categoria/filtro/botão.
 */

export interface SentinelAlert {
  id: string;
  category: "tv" | "bug" | "scraper" | "deploy" | "system";
  title: string;
  message: string;
  level: "info" | "warning" | "error";
  actionTab: "channels" | "bugs" | "health" | "deploy" | "users";
  actionUrl: string;
  /** Primeira detecção do episódio — preservado entre baterias (letra C). */
  detectedAt: number;
  metadata?: Record<string, any>;
}

export interface SentinelSuspect {
  channelId: string;
  channelName: string;
  source: string;
  sourceLabel: string;
  statusCode: number;
  error?: string;
  reason?: string;
  state: "suspeito" | "inconclusivo" | "aguardando-re-sondagem";
  detectedAt: number;
  lastSeenAt: number;
}

export interface PrunedChannelRecord {
  channelId: string;
  channelName: string;
  source: string;
  sourceLabel: string;
  downSince: number;
  prunedAt: number;
  afterDays: number;
  /** true = remoção manual imediata ("remover agora"), não poda por prazo. */
  manual?: boolean;
  /** true = remoção automática ao confirmar a queda (letra H). */
  auto?: boolean;
  by?: string;
}

export interface PruneConfig {
  enabled: boolean;
  afterDays: number;
  /**
   * Remoção automática ao confirmar a queda (letra H), LIGADA por padrão:
   * canal morto confirmado sai da lista do cliente sem ação do admin.
   * Desligar volta ao modo manual (alerta + botão prune-now/poda).
   */
  autoRemove: boolean;
}

export interface AutoRemovalSummary {
  count: number;
  at: number;
  sources: Array<{ key: string; label: string; count: number }>;
  /** Fontes seguradas pela guarda anti-catástrofe na última bateria. */
  heldSources: AutoRemovalHeldSource[];
}

export interface SentinelStatus {
  mood: "happy" | "warning" | "alert";
  activeAlerts: SentinelAlert[];
  /** Alertas de canal agrupados por fonte/base (letra A). */
  alertGroups: ChannelAlertGroup[];
  /** Badge claro: canais fora, grupos, outros alertas, dispensados. */
  badge: SentinelBadge;
  /** Falhas ainda não confirmadas / inconclusivas (não entram no badge). */
  suspects: SentinelSuspect[];
  prunedChannels: PrunedChannelRecord[];
  pruneConfig: PruneConfig;
  /** Última remoção automática (resumo simples pro balão do Byte). */
  autoRemoved: AutoRemovalSummary | null;
  /** Saúde do cliente hoje (plays/falha%/mais falho/início médio) + smoke. */
  playHealth?: PlayHealthStatus;
  /** Revalidação de fonte morta da home (letra J); null = nenhum ciclo ainda. */
  deadSources?: DeadSourceSummary | null;
  lastCheckTime: number;
  monitoredCounts: {
    channelsTotal: number;
    channelsDown: number;
    channelsSuspect: number;
    dismissedDown: number;
    pendingBugs: number;
    cookieOk: boolean;
    vizerOk: boolean;
    activeAdmins: number;
  };
  isProbing: boolean;
  instance: {
    id: string;
    isPrimary: boolean;
    /** true quando o status veio do snapshot compartilhado da primária. */
    shared: boolean;
    snapshotAt?: number;
    /** Snapshot velho demais para confiar como "agora" (primária parada?). */
    stale?: boolean;
  };
}

// Estado em memória do Sentinela (instância primária é a dona; ver letra D)
const activeAlerts = new Map<string, SentinelAlert>();
const suspects = new Map<string, SentinelSuspect>(); // alertId -> suspeito
const dismissals = new Map<string, AlertDismissal>(); // alertId -> dispensa
// Assinatura do estado já notificado por push (letra E): re-notifica só
// quando a assinatura muda ou o episódio é novo (assinatura apagada na
// recuperação). Substitui o re-push por cooldown de 2h.
const notifiedState = new Map<string, string>(); // alertId -> assinatura
// Contador de rodadas consecutivas em que cada canal falhou. O push só é
// disparado após CHANNEL_FAILS_BEFORE_PUSH rodadas seguidas fora do ar
// (baterias espaçadas de CHECK_INTERVAL_MS = 20 min), evitando notificar
// oscilações de poucos segundos das fontes externas. Não precisa ser o
// mesmo erro nas duas rodadas — erro é erro, independente do motivo.
const channelConsecutiveFails = new Map<string, number>();
const CHANNEL_FAILS_BEFORE_PUSH = 2;
// Episódio atual de cada canal: primeira detecção (detectedAt original),
// confirmação (base da poda, letra F) e última falha REAL sondada (base
// da janela do breaker de fonte, letra B).
const firstDetectedAt = new Map<string, number>();
const confirmedDownSince = new Map<string, number>();
// Última sondagem CONCLUSIVA de morte nesta instância (não persistido de
// propósito): a remoção automática só remove quem foi re-sondado e
// confirmado morto na bateria atual. Confirmação persistida restaurada
// após restart/deploy NÃO está aqui — exige re-sondagem fresca antes de
// remover (o canal pode ter voltado com o Sentinela fora).
const lastConclusiveDeadAt = new Map<string, number>();
const lastRealFailureAt = new Map<string, number>();
const inconclusiveStreak = new Map<string, number>();
const prunedRegistry = new Map<string, PrunedChannelRecord>();

// Poda por prazo (letra F): DESLIGADA por padrão. Remoção automática
// (letra H): LIGADA por padrão — só desliga via prune-config
// (autoRemove=false, persistido) ou env SENTINEL_AUTO_REMOVE=0.
const envPruneDays = Number(process.env.SENTINEL_PRUNE_AFTER_DAYS || 0);
let pruneConfig: PruneConfig = {
  enabled: envPruneDays > 0 || process.env.SENTINEL_PRUNE_ENABLED === "1",
  afterDays: envPruneDays > 0 ? envPruneDays : 14,
  autoRemove: process.env.SENTINEL_AUTO_REMOVE !== "0",
};
// Resumo da última remoção automática (persistido no ciclo p/ o balão do
// Byte mostrar uma linha simples, sem categoria/grupo).
let lastAutoRemoval: AutoRemovalSummary | null = null;
const PRUNE_MAX_PER_BATTERY = 5;

// Intervalo entre baterias automáticas de verificação de canais (20 min).
// IMPORTANTE: este timer vive no PROCESSO do servidor (daemon PM2 na VPS),
// 100% independente do navegador — fechar aba, fechar navegador ou recarregar
// o painel admin NÃO dispara bateria nenhuma e NÃO reseta o intervalo: a
// página apenas LÊ /api/admin/sentinel/status (leitura pura, sem efeitos
// colaterais). O único gatilho de verificação é o daemon de 20 em 20 min
// (mais o botão "Testar Agora", que é manual e não interfere no ciclo).
const CHECK_INTERVAL_MS = 20 * 60 * 1000;
// Re-sondagem de fontes com cache negativo do resolver (45s): só depois de
// 52s o resultado é uma sondagem de verdade, não o cache da falha anterior.
const RECHECK_AFTER_NEGATIVE_CACHE_MS = 52_000;
// Breaker de fonte do resolver externo: 30 min bloqueada após 2 falhas.
// Dentro dessa janela um 502 do resolver pode ser só o breaker — não
// confirma queda nova nem estende a existente (letra B).
const SOURCE_BREAKER_WINDOW_MS = 32 * 60 * 1000;
// Anti-fantasma (letra C): alerta não re-confirmado em 2h expira da exibição
// (Sentinela pausado, canal sem titular, órfão de restart).
const ALERT_TTL_MS = 2 * 60 * 60 * 1000;
// Inconclusivo repetido: após 3 baterias seguidas sem prova, o episódio
// (alerta + streak) expira em vez de virar fantasma eterno.
const INCONCLUSIVE_EXPIRE_STREAK = 3;
// Watchdog do isProbing: bateria nenhuma pode travar o Sentinela para sempre.
const PROBING_MAX_MS = 15 * 60 * 1000;

// Doc do Firestore onde o ciclo + snapshot compartilhado são persistidos.
const SENTINEL_CYCLE_DOC = "sentinel_cycle"; // system_settings/sentinel_cycle

let isProbing = false;
let probingStartedAt = 0;
let probingGeneration = 0;
let lastCheckTime = 0;
let lastHandledCheckRequestAt = 0;
let deferredRecheckTimer: ReturnType<typeof setTimeout> | null = null;
let lastMonitoredCounts = {
  channelsTotal: INITIAL_LIVE_CHANNELS.length,
  channelsDown: 0,
  channelsSuspect: 0,
  dismissedDown: 0,
  pendingBugs: 0,
  cookieOk: true,
  vizerOk: true,
  activeAdmins: 0,
};

export function sentinelInstanceId(): string {
  return process.env.NODE_APP_INSTANCE ?? "0";
}

export function isPrimaryInstance(): boolean {
  const instance = process.env.NODE_APP_INSTANCE;
  return instance === undefined || instance === "0";
}

function probingActive(now = Date.now()): boolean {
  return isProbing && now - probingStartedAt <= PROBING_MAX_MS;
}

/** Upsert preservando o detectedAt original do episódio (letra C). */
function upsertAlert(alert: SentinelAlert, now: number): SentinelAlert {
  const existing = activeAlerts.get(alert.id);
  const merged: SentinelAlert = {
    ...alert,
    detectedAt: existing ? existing.detectedAt : alert.detectedAt,
    metadata: { ...(alert.metadata || {}), lastSeenAt: now },
  };
  activeAlerts.set(alert.id, merged);
  return merged;
}

/** Apaga todo o estado de episódio de um canal (recuperação/expiração). */
function clearChannelEpisode(alertId: string): void {
  activeAlerts.delete(alertId);
  suspects.delete(alertId);
  channelConsecutiveFails.delete(alertId);
  firstDetectedAt.delete(alertId);
  confirmedDownSince.delete(alertId);
  lastConclusiveDeadAt.delete(alertId);
  lastRealFailureAt.delete(alertId);
  inconclusiveStreak.delete(alertId);
  notifiedState.delete(alertId);
  dismissals.delete(alertId);
}

/** Varre alertas expirados (TTL) — anti-fantasma na leitura e na bateria. */
function expireStaleAlerts(now: number): number {
  let expired = 0;
  for (const alert of Array.from(activeAlerts.values())) {
    if (!isAlertExpired(alert, now, ALERT_TTL_MS)) continue;
    if (alert.id.startsWith("channel:")) clearChannelEpisode(alert.id);
    else {
      activeAlerts.delete(alert.id);
      notifiedState.delete(alert.id);
      dismissals.delete(alert.id);
    }
    expired++;
  }
  // Suspeitos velhos também não ficam pendurados no painel.
  for (const [alertId, suspect] of Array.from(suspects.entries())) {
    if (now - suspect.lastSeenAt > ALERT_TTL_MS) suspects.delete(alertId);
  }
  if (expired > 0) {
    console.log(`[AdminSentinel] ${expired} alerta(s) expirado(s) sem re-confirmação (anti-fantasma).`);
  }
  return expired;
}

// =========================================================================
// PERSISTÊNCIA DO CICLO + SNAPSHOT COMPARTILHADO (Firestore) — letras D/E/F
// O intervalo de 20 min é do processo do servidor e não depende do navegador
// (abrir/fechar/recarregar o painel não interfere em nada). Para o ciclo
// sobreviver a restarts e para as 2 instâncias do cluster PM2 (#0/#1, com
// memórias separadas) enxergarem O MESMO estado, a primária grava no fim de
// cada bateria, em system_settings/sentinel_cycle:
//   - streaks/episódios/dispensas/assinaturas de push/pruned/config de poda
//   - snapshot do painel (alertas, suspeitos, contadores) que a secundária
//     serve em /status — badge não oscila mais entre instâncias.
// A secundária nunca sobrescreve o snapshot: ações dela (dispensar, config)
// escrevem só o campo respectivo, mesclado com o que já está no doc.
// =========================================================================

function serializeMap<V>(map: Map<string, V>): Record<string, V> {
  const out: Record<string, V> = {};
  map.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function persistCycleState(): Promise<void> {
  const db = getAdminDb();
  if (!db) return; // Sem Firestore (dev local) o ciclo vive apenas em memória
  if (!isPrimaryInstance()) return; // Snapshot é da primária (letra D)
  try {
    const now = Date.now();
    expireStaleAlerts(now);
    await db.collection("system_settings").doc(SENTINEL_CYCLE_DOC).set(
      {
        lastBatteryAt: lastCheckTime || now,
        channelFails: serializeMap(channelConsecutiveFails),
        firstDetectedAt: serializeMap(firstDetectedAt),
        confirmedDownSince: serializeMap(confirmedDownSince),
        lastRealFailureAt: serializeMap(lastRealFailureAt),
        inconclusiveStreaks: serializeMap(inconclusiveStreak),
        notifiedState: serializeMap(notifiedState),
        dismissals: serializeMap(dismissals),
        prunedRegistry: serializeMap(prunedRegistry),
        pruneConfig,
        lastAutoRemoval,
        snapshot: {
          alerts: Array.from(activeAlerts.values()),
          suspects: Array.from(suspects.values()),
          monitoredCounts: { ...lastMonitoredCounts },
          playHealth: getPlayHealthStatus(),
          lastCheckTime,
          snapshotAt: now,
          instanceId: sentinelInstanceId(),
        },
        savedAt: now,
      },
      { merge: true }
    );
    cycleDocCache.invalidate(SENTINEL_CYCLE_DOC);
  } catch (err: any) {
    console.warn("[AdminSentinel] Falha ao persistir ciclo no Firestore:", err?.message || err);
  }
}

function mergeNumberMap(target: Map<string, number>, raw: any, keep: "max" | "min"): number {
  if (!raw || typeof raw !== "object") return 0;
  let merged = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number" || value <= 0) continue;
    const current = target.get(key);
    if (current === undefined || (keep === "max" ? value > current : value < current)) {
      target.set(key, value);
      merged++;
    }
  }
  return merged;
}

// Cache do doc do ciclo (TTL 45s + stale-if-error + backoff): o poll de
// check-now lia este doc a cada 15s = 5.760 leituras/dia só pra descobrir
// que ninguém pediu nada — um dos drenos da quota estourada em
// 2026-12-26. Agora a primária escuta o doc (listener abaixo, 1 leitura
// inicial + 1 por escrita) e o poll virou fallback de 5min sem listener;
// status da secundária (poll do painel a cada 30s) também sai do cache.
const cycleDocCache = createFirestoreDocCache({ ttlMs: 45_000 });

async function readCycleDoc(force = false): Promise<any | null> {
  if (!getAdminDb()) return null;
  try {
    const snap = await cycleDocCache.get(SENTINEL_CYCLE_DOC, { force });
    return snap.exists ? snap.data || {} : {};
  } catch (err: any) {
    console.warn("[AdminSentinel] Falha ao ler ciclo do Firestore:", err?.message || err);
    return null;
  }
}

async function restoreCycleState(): Promise<void> {
  const data = await readCycleDoc(true);
  if (!data) return;
  try {
    // Mescla conservadora: maior streak, detectedAt/downSince mais antigos
    // (episódio original), falha real mais recente — sobrevive a restarts e
    // mantém as instâncias com uma única visão do ciclo.
    let restored = 0;
    restored += mergeNumberMap(channelConsecutiveFails, data.channelFails, "max");
    restored += mergeNumberMap(firstDetectedAt, data.firstDetectedAt, "min");
    restored += mergeNumberMap(confirmedDownSince, data.confirmedDownSince, "min");
    restored += mergeNumberMap(lastRealFailureAt, data.lastRealFailureAt, "max");
    restored += mergeNumberMap(inconclusiveStreak, data.inconclusiveStreaks, "max");

    if (data.notifiedState && typeof data.notifiedState === "object") {
      for (const [alertId, signature] of Object.entries(data.notifiedState)) {
        if (typeof signature === "string" && !notifiedState.has(alertId)) {
          notifiedState.set(alertId, signature);
          restored++;
        }
      }
    }
    // Compatibilidade com o formato antigo (notifiedAt/cooldown): quem já
    // foi notificado antes do upgrade não recebe push repetido do mesmo
    // episódio — assinatura "legacy" casa com qualquer estado de canal.
    if (data.notifiedAt && typeof data.notifiedAt === "object") {
      for (const alertId of Object.keys(data.notifiedAt)) {
        if (!notifiedState.has(alertId)) notifiedState.set(alertId, "legacy");
      }
    }
    if (data.dismissals && typeof data.dismissals === "object") {
      for (const [alertId, dismissal] of Object.entries<any>(data.dismissals)) {
        if (dismissal && typeof dismissal.episodeDetectedAt === "number" && !dismissals.has(alertId)) {
          dismissals.set(alertId, dismissal as AlertDismissal);
          restored++;
        }
      }
    }
    if (data.prunedRegistry && typeof data.prunedRegistry === "object") {
      // Registro do doc é autoritativo: canal restaurado na secundária
      // (saiu do doc) não pode ressuscitar na memória da primária e ser
      // regravado no próximo persist. Remoção local ainda não persistida
      // só existe durante a bateria, quando restore não roda.
      const restoredRegistry = new Map<string, PrunedChannelRecord>();
      for (const [channelId, record] of Object.entries<any>(data.prunedRegistry)) {
        if (record && typeof record.prunedAt === "number") {
          restoredRegistry.set(channelId, record as PrunedChannelRecord);
        }
      }
      prunedRegistry.clear();
      restoredRegistry.forEach((record, channelId) => prunedRegistry.set(channelId, record));
    }
    if (data.pruneConfig && typeof data.pruneConfig === "object") {
      // Config gravada pelo painel vence o default/env após o primeiro uso.
      pruneConfig = {
        enabled: data.pruneConfig.enabled === true,
        afterDays:
          typeof data.pruneConfig.afterDays === "number" && data.pruneConfig.afterDays > 0
            ? data.pruneConfig.afterDays
            : pruneConfig.afterDays,
        // Config antiga (sem autoRemove) = ligada, o novo padrão do dono;
        // só desliga quem desligou explicitamente.
        autoRemove: data.pruneConfig.autoRemove !== false && process.env.SENTINEL_AUTO_REMOVE !== "0",
      };
    }
    if (
      data.lastAutoRemoval &&
      typeof data.lastAutoRemoval.count === "number" &&
      typeof data.lastAutoRemoval.at === "number" &&
      (!lastAutoRemoval || data.lastAutoRemoval.at > lastAutoRemoval.at)
    ) {
      lastAutoRemoval = data.lastAutoRemoval as AutoRemovalSummary;
    }
    // Snapshot: adota alertas/suspeitos só com a memória vazia (restart da
    // primária) e se forem recentes — o TTL anti-fantasma filtra o resto.
    const snapshot = data.snapshot;
    if (snapshot && activeAlerts.size === 0 && Array.isArray(snapshot.alerts)) {
      const now = Date.now();
      for (const alert of snapshot.alerts as SentinelAlert[]) {
        if (alert?.id && !isAlertExpired(alert, now, ALERT_TTL_MS)) activeAlerts.set(alert.id, alert);
      }
      if (Array.isArray(snapshot.suspects)) {
        for (const suspect of snapshot.suspects as SentinelSuspect[]) {
          if (suspect?.channelId) suspects.set(`channel:${suspect.channelId}`, suspect);
        }
      }
      if (snapshot.monitoredCounts) {
        lastMonitoredCounts = { ...lastMonitoredCounts, ...snapshot.monitoredCounts };
      }
    }
    if (typeof data.lastBatteryAt === "number" && data.lastBatteryAt > lastCheckTime) {
      lastCheckTime = data.lastBatteryAt;
    }
    if (restored > 0) {
      const mins = lastCheckTime ? Math.max(0, Math.round((Date.now() - lastCheckTime) / 60000)) : "?";
      console.log(`[AdminSentinel] Ciclo restaurado do Firestore: ${restored} registro(s) de episódio/dispensa/push, última verificação há ${mins} min.`);
    }
  } catch (err: any) {
    console.warn("[AdminSentinel] Falha ao restaurar ciclo do Firestore:", err?.message || err);
  }
}

/**
 * Escrita de campo único no doc do ciclo (ações da secundária, letra D):
 * lê o doc, mescla só o campo pedido e grava com merge — nunca sobrescreve
 * o snapshot nem o estado de episódio da primária.
 */
async function updateSharedField(
  field: string,
  merge: (current: any) => any
): Promise<boolean> {
  const db = getAdminDb();
  if (!db) return false;
  try {
    const data = (await readCycleDoc(true)) || {};
    await db
      .collection("system_settings")
      .doc(SENTINEL_CYCLE_DOC)
      .set({ [field]: merge(data[field]), savedAt: Date.now() }, { merge: true });
    cycleDocCache.primeMerge(SENTINEL_CYCLE_DOC, { [field]: merge(data[field]) });
    return true;
  } catch (err: any) {
    console.warn(`[AdminSentinel] Falha ao atualizar campo ${field} do ciclo:`, err?.message || err);
    return false;
  }
}

// =========================================================================
// STATUS (leitura pura — nunca dispara bateria)
// =========================================================================

/**
 * Backfill de metadata.source/sourceLabel em alertas de canal gravados
 * antes do agrupamento por fonte (snapshot legado restaurado do Firestore
 * só tinha channelId/channelName/statusCode): sem isto o grupo caía em
 * "outra" até cada canal ser re-sondado e re-confirmado — e canal
 * inconclusivo nunca saía de "outra". A fonte é derivada dos servidores
 * atuais do canal, a mesma regra de channelSourceInfo da bateria.
 */
let channelSourceCache: { at: number; byId: Map<string, { key: string; label: string; name: string }> } | null = null;

function enrichChannelAlertMetadata(alerts: SentinelAlert[]): void {
  const missing = alerts.filter(
    (a) => a.category === "tv" && a.id.startsWith("channel:") && !a.metadata?.source
  );
  if (missing.length === 0) return;
  const now = Date.now();
  if (!channelSourceCache || now - channelSourceCache.at > 60_000) {
    const byId = new Map<string, { key: string; label: string; name: string }>();
    try {
      for (const ch of getPublicLiveChannels()) {
        const info = channelSourceInfo(ch.servers);
        byId.set(ch.id, { key: info.key, label: info.label, name: ch.name });
      }
    } catch (err: any) {
      console.warn("[AdminSentinel] Falha ao mapear fontes dos canais p/ backfill:", err?.message || err);
    }
    channelSourceCache = { at: now, byId };
  }
  for (const alert of missing) {
    const channelId = alert.id.substring("channel:".length);
    const info = channelSourceCache.byId.get(channelId);
    if (!info) continue;
    alert.metadata = {
      ...(alert.metadata || {}),
      channelId: alert.metadata?.channelId || channelId,
      channelName: alert.metadata?.channelName || info.name,
      source: info.key,
      sourceLabel: info.label,
    };
  }
}

function buildStatus(
  alerts: SentinelAlert[],
  suspectList: SentinelSuspect[],
  counts: typeof lastMonitoredCounts,
  checkTime: number,
  instance: SentinelStatus["instance"],
  dismissalMap: Map<string, AlertDismissal>,
  pruned: PrunedChannelRecord[],
  config: PruneConfig,
  autoRemoved: AutoRemovalSummary | null = lastAutoRemoval,
  playHealth: PlayHealthStatus = getPlayHealthStatus(),
  // Lido do arquivo de estado compartilhado: primária e secundária
  // mostram o mesmo resumo (letra J), sem depender do snapshot.
  deadSources: DeadSourceSummary | null = getDeadSourceSummary()
): SentinelStatus {
  const now = Date.now();
  enrichChannelAlertMetadata(alerts);
  const fresh = alerts.filter((a) => !isAlertExpired(a, now, ALERT_TTL_MS));
  // Canal já removido/podado não alerta: na secundária o snapshot da
  // primária pode ainda trazer o alerta (remoção feita na outra
  // instância) — o registro de podados filtra na leitura, badge cai na
  // hora nas duas instâncias.
  const prunedIds = new Set(pruned.map((p) => p.channelId));
  const notPruned = fresh.filter(
    (a) =>
      !(
        a.category === "tv" &&
        a.id.startsWith("channel:") &&
        prunedIds.has(a.metadata?.channelId || a.id.substring("channel:".length))
      )
  );
  const visible = notPruned.filter((a) => !isDismissalActive(dismissalMap.get(a.id), a, now));
  // dismissedDown é de CANAIS: dispensa de bug/scraper não infla o número.
  const dismissedDown = notPruned.filter(
    (a) => a.category === "tv" && a.id.startsWith("channel:") && isDismissalActive(dismissalMap.get(a.id), a, now)
  ).length;
  const visibleSuspects = suspectList.filter(
    (suspect) => now - suspect.lastSeenAt <= ALERT_TTL_MS && !prunedIds.has(suspect.channelId)
  );
  const sorted = [...visible].sort((a, b) => {
    if (a.level === "error" && b.level !== "error") return -1;
    if (a.level !== "error" && b.level === "error") return 1;
    return b.detectedAt - a.detectedAt;
  });
  const badge = sentinelBadge(sorted, dismissedDown);
  let mood: SentinelStatus["mood"] = "happy";
  if (sorted.some((a) => a.level === "error")) mood = "alert";
  else if (sorted.length > 0) mood = "warning";
  return {
    mood,
    activeAlerts: sorted,
    alertGroups: groupChannelAlerts(sorted),
    badge,
    suspects: visibleSuspects,
    prunedChannels: [...pruned].sort((a, b) => b.prunedAt - a.prunedAt),
    pruneConfig: { ...config },
    autoRemoved,
    playHealth,
    deadSources,
    lastCheckTime: checkTime,
    monitoredCounts: {
      ...counts,
      channelsDown: badge.channelsDown,
      channelsSuspect: visibleSuspects.length,
      dismissedDown,
    },
    isProbing: probingActive(now),
    instance,
  };
}

/**
 * Status local desta instância. Na primária é a verdade; na secundária
 * prefira getSentinelStatusShared() (snapshot da primária, letra D).
 */
export function getSentinelStatus(): SentinelStatus {
  expireStaleAlerts(Date.now());
  return buildStatus(
    Array.from(activeAlerts.values()),
    Array.from(suspects.values()),
    lastMonitoredCounts,
    lastCheckTime,
    { id: sentinelInstanceId(), isPrimary: isPrimaryInstance(), shared: false },
    dismissals,
    Array.from(prunedRegistry.values()),
    pruneConfig
  );
}

/**
 * Status compartilhado (letra D): a secundária serve o snapshot gravado
 * pela primária no Firestore, com as dispensas mais recentes aplicadas —
 * o badge é o mesmo caindo em qualquer instância. Sem snapshot (primária
 * nunca rodou / Firestore fora), responde o estado local marcado stale,
 * sem fingir que é o da primária.
 */
export async function getSentinelStatusShared(): Promise<SentinelStatus> {
  if (isPrimaryInstance()) return getSentinelStatus();
  const data = await readCycleDoc();
  const snapshot = data?.snapshot;
  if (!snapshot || !Array.isArray(snapshot.alerts)) {
    const local = getSentinelStatus();
    local.instance = { ...local.instance, shared: false, stale: true };
    return local;
  }
  const dismissalMap = new Map<string, AlertDismissal>(dismissals);
  if (data.dismissals && typeof data.dismissals === "object") {
    for (const [alertId, dismissal] of Object.entries<any>(data.dismissals)) {
      if (dismissal && typeof dismissal.episodeDetectedAt === "number") {
        dismissalMap.set(alertId, dismissal as AlertDismissal);
      }
    }
  }
  const pruned: PrunedChannelRecord[] =
    data.prunedRegistry && typeof data.prunedRegistry === "object"
      ? (Object.values(data.prunedRegistry) as PrunedChannelRecord[])
      : Array.from(prunedRegistry.values());
  const config: PruneConfig =
    data.pruneConfig && typeof data.pruneConfig === "object"
      ? {
          enabled: data.pruneConfig.enabled === true,
          afterDays: typeof data.pruneConfig.afterDays === "number" ? data.pruneConfig.afterDays : pruneConfig.afterDays,
          autoRemove: data.pruneConfig.autoRemove !== false,
        }
      : pruneConfig;
  const snapshotAt = typeof snapshot.snapshotAt === "number" ? snapshot.snapshotAt : undefined;
  return buildStatus(
    snapshot.alerts as SentinelAlert[],
    Array.isArray(snapshot.suspects) ? (snapshot.suspects as SentinelSuspect[]) : [],
    { ...lastMonitoredCounts, ...(snapshot.monitoredCounts || {}) },
    typeof snapshot.lastCheckTime === "number" ? snapshot.lastCheckTime : lastCheckTime,
    {
      id: sentinelInstanceId(),
      isPrimary: false,
      shared: true,
      snapshotAt,
      // Bateria é a cada 20 min; snapshot com >45 min = primária parada.
      stale: snapshotAt ? Date.now() - snapshotAt > 45 * 60 * 1000 : true,
    },
    dismissalMap,
    pruned,
    config,
    data.lastAutoRemoval && typeof data.lastAutoRemoval.count === "number"
      ? (data.lastAutoRemoval as AutoRemovalSummary)
      : lastAutoRemoval,
    // Snapshot da primária quando existe; senão o agregado compartilhado
    // lido por esta instância (mesmo doc) — nunca número inventado.
    snapshot.playHealth && typeof snapshot.playHealth.plays === "number"
      ? (snapshot.playHealth as PlayHealthStatus)
      : getPlayHealthStatus()
  );
}
/**
 * Registra o token Web Push do Painel Admin (/admin) para alertas do Guardião (Byte).
 * IMPORTANTE:
 * - Salva EXCLUSIVAMENTE em `system_settings/admin_push_tokens`.
 * - NUNCA grava em `usuarios/{uid}.fcmTokens` ou `fcmToken`, pois a coleção `usuarios`
 *   pertence à conta comum de assistir (aplicativo Android/TV), que pode compartilhar
 *   o mesmo e-mail (ex: naylanmoreira350@gmail.com).
 */
export async function registerAdminPushToken(token: string, userEmail?: string): Promise<boolean> {
  if (!token || typeof token !== "string" || !token.trim()) return false;
  const cleanToken = token.trim();
  const db = getAdminDb();
  if (!db) return false;

  try {
    // Token já registrado (cache de 5min): nada a fazer. Sem isto, cada
    // abertura do painel gravava o doc E varria a coleção usuarios
    // inteira (select continua contando 1 leitura/doc) só pra
    // desvincular legado — dreno de quota a cada visita ao /admin.
    const known = await getAdminPushTokens().catch(() => [] as string[]);
    if (known.includes(cleanToken)) return true;

    const FieldValue = getAdminFieldValue();
    const arrayUnion = FieldValue ? FieldValue.arrayUnion : (val: any) => [val];

    // 1. Salva exclusivamente no documento global de tokens do Painel Admin
    const settingsRef = db.collection("system_settings").doc("admin_push_tokens");
    await settingsRef.set(
      {
        tokens: arrayUnion(cleanToken),
        webTokens: arrayUnion(cleanToken),
        updatedAt: Date.now(),
        lastAdminEmail: userEmail || "unknown",
      },
      { merge: true }
    );

    // 2. Desvincula este token do Painel Admin caso código legado o tenha copiado
    // para `usuarios.fcmTokens` (mantendo a conta de assistir 100% separada do Painel Admin).
    if (FieldValue?.arrayRemove) {
      // Desvincula pelo TOKEN (consultas indexadas), não varrendo a
      // coleção inteira por e-mail a cada token novo (quota,
      // auditoria 2026-12-27): quem tem o token gravado é o dono,
      // qualquer que seja a caixa do e-mail.
      const ownerSnaps = await Promise.all(
        ["usuarios", "users"].flatMap((coll) => [
          db.collection(coll).where("fcmTokens", "array-contains", cleanToken).select("fcmToken", "fcmTokens").get(),
          db.collection(coll).where("fcmToken", "==", cleanToken).select("fcmToken", "fcmTokens").get(),
        ]),
      );
      const ownerDocs = new Map<string, any>();
      for (const snap of ownerSnaps) for (const d of snap.docs) ownerDocs.set(d.ref.path, d);
      for (const userDoc of ownerDocs.values()) {
        const userData = userDoc.data() || {};
        const updatePayload: Record<string, any> = {
          fcmTokens: FieldValue.arrayRemove(cleanToken),
        };
        if (userData.fcmToken === cleanToken) {
          const remaining = Array.isArray(userData.fcmTokens)
            ? userData.fcmTokens.filter((t: any) => typeof t === "string" && t.trim() && t.trim() !== cleanToken)
            : [];
          updatePayload.fcmToken = remaining.length > 0 ? remaining[remaining.length - 1] : null;
        }
        await userDoc.ref.update(updatePayload).catch(() => {});
      }
    }

    adminPushTokensCache.invalidate("admin_push_tokens");
    console.log("[AdminSentinel] Token de push do Painel Admin registrado com sucesso.");
    return true;
  } catch (err: any) {
    console.warn("[AdminSentinel] Falha ao registrar token push de admin:", err?.message || err);
    return false;
  }
}

/**
 * Coleta exclusivamente os tokens Web Push registrados pelo Painel Admin (`/admin`).
 * NUNCA puxa `fcmToken`/`fcmTokens` da coleção `usuarios` (mesmo quando o e-mail é
 * `naylanmoreira350@gmail.com`), garantindo que o aplicativo de conta comum de assistir
 * nunca receba alertas técnicos do Painel Admin (Vizer, Encontrei, Canais, Bugs).
 */
const adminPushTokensCache = createFirestoreDocCache({ ttlMs: 5 * 60 * 1000 });

export async function getAdminPushTokens(): Promise<string[]> {
  if (!getAdminDb()) return [];

  const tokens = new Set<string>();

  try {
    // Lê EXCLUSIVAMENTE do cofre do Painel Admin (registrado ao abrir /admin no navegador)
    const settingsDoc = await adminPushTokensCache.get("admin_push_tokens");
    if (settingsDoc.exists) {
      const data = settingsDoc.data;
      const rawList = Array.isArray(data?.webTokens) && data.webTokens.length > 0
        ? data.webTokens
        : Array.isArray(data?.tokens)
          ? data.tokens
          : [];
      for (const t of rawList) {
        if (typeof t === "string" && t.trim()) tokens.add(t.trim());
      }
    }
  } catch (err: any) {
    console.warn("[AdminSentinel] Falha ao ler system_settings/admin_push_tokens:", err?.message);
  }

  return Array.from(tokens);
}

/**
 * Dispara uma notificação Web Push exclusiva para o Painel Admin através do Firebase Cloud Messaging.
 * Usa `webpush.notification` + `data` (sem `notification` top-level nativo Android) para que
 * apenas o Service Worker do navegador do Painel Admin (`/admin`) exiba o alerta,
 * jamais o aplicativo APK de conta comum de assistir.
 */
export async function sendPushToAdmins(alert: SentinelAlert): Promise<number> {
  const messaging = getAdminMessaging();
  if (!messaging) {
    console.warn("[AdminSentinel] Firebase Messaging não inicializado. Notificação não enviada.");
    return 0;
  }

  const tokens = await getAdminPushTokens();
  if (tokens.length === 0) {
    console.info("[AdminSentinel] Nenhum token do Painel Admin registrado para envio de push.");
    return 0;
  }

  try {
    const message = {
      data: {
        title: alert.title,
        body: alert.message,
        url: alert.actionUrl,
        tab: alert.actionTab,
        tag: alert.id,
        level: alert.level,
        source: "admin_sentinel",
      },
      webpush: {
        notification: {
          title: alert.title,
          body: alert.message,
          icon: "/logo.png",
          badge: "/favicon.png",
          vibrate: [200, 100, 200],
          tag: alert.id,
        },
        fcmOptions: {
          link: `https://play-infinity.stream${alert.actionUrl}`,
        },
      },
      tokens,
    };

    // sendEachForMulticast aceita no máximo 500 tokens: cofre de admin
    // acumula token a cada navegador/rotação e um lote único >500
    // derrubava TODOS os alertas do Byte.
    let successCount = 0;
    const invalidTokens: string[] = [];
    for (let i = 0; i < tokens.length; i += 500) {
      const chunk = tokens.slice(i, i + 500);
      const response = await messaging.sendEachForMulticast({ ...message, tokens: chunk });
      successCount += response.successCount;
      response.responses?.forEach((r: any, idx: number) => {
        if (!r?.success && isDeadFcmTokenError(r?.error) && chunk[idx]) {
          invalidTokens.push(chunk[idx]);
        }
      });
    }
    console.log(`[AdminSentinel] Push enviado ao Painel Admin: ${successCount}/${tokens.length} dispositivos alcançados.`);
    if (invalidTokens.length > 0) {
      const db = getAdminDb();
      const FieldValue = getAdminFieldValue();
      if (db && FieldValue?.arrayRemove) {
        await db.collection("system_settings").doc("admin_push_tokens").update({
          tokens: FieldValue.arrayRemove(...invalidTokens),
          webTokens: FieldValue.arrayRemove(...invalidTokens),
        }).catch(() => {});
      }
    }

    return successCount;
  } catch (err: any) {
    console.error("[AdminSentinel] Erro ao disparar push aos administradores:", err);
    return 0;
  }
}

// =========================================================================
// PUSH: resumo para confirmações escalonadas + re-notificação só em mudança
// de estado (letra E). Nada de re-push do mesmo episódio por cooldown:
// a assinatura do estado notificado fica gravada e só muda com episódio
// novo (recuperação apaga), contagem de bugs nova, domínio novo etc.
// =========================================================================

interface RecoveredChannel {
  alertId: string;
  channelName: string;
  wasNotified: boolean;
}

function needsPush(alert: SentinelAlert, forcePush: boolean): boolean {
  if (forcePush) return true;
  const stored = notifiedState.get(alert.id);
  if (!stored) return true;
  if (stored === "legacy" && alert.category === "tv") return false;
  return stored !== alertStateSignature(alert);
}

async function dispatchPushes(opts: {
  forcePush: boolean;
  skipPush: boolean;
  recovered: RecoveredChannel[];
}): Promise<void> {
  if (opts.skipPush) return;
  const now = Date.now();
  const pending = Array.from(activeAlerts.values()).filter(
    (a) => !isDismissalActive(dismissals.get(a.id), a, now) && needsPush(a, opts.forcePush)
  );
  const channelAlerts = pending.filter((a) => a.category === "tv");
  const otherAlerts = pending.filter((a) => a.category !== "tv");

  // Confirmações escalonadas (vários canais confirmando na mesma bateria ou
  // na mesma re-sondagem): 1 push-resumo agrupado por fonte, nunca N pushes.
  if (channelAlerts.length >= 2) {
    const groups = groupChannelAlerts(channelAlerts);
    const bySource = groups.map((g) => `${g.label}: ${g.count}`).join(" · ");
    console.log(`[AdminSentinel] ${channelAlerts.length} canais confirmados (${bySource}). Push-resumo único.`);
    const massSent = await sendPushToAdmins({
      id: `channel:mass_outage_${now}`,
      category: "tv",
      title: `🚨 Byte: ${channelAlerts.length} canais fora do ar (${groups.length} fonte${groups.length === 1 ? "" : "s"})`,
      message: `${bySource}. Toque para ver os grupos no painel e dispensar/resolver em massa.`,
      level: "error",
      actionTab: "channels",
      actionUrl: "/admin?tab=channels",
      detectedAt: now,
      metadata: { count: channelAlerts.length, groups: groups.map((g) => ({ key: g.key, label: g.label, count: g.count })) },
    });
    // Só marca notificado se entregou p/ alguém: sem token/FCM fora, o
    // alerta continua pendente e a próxima bateria tenta de novo (antes
    // a assinatura era gravada e o push se perdia p/ sempre).
    if (massSent > 0) {
      for (const alert of channelAlerts) notifiedState.set(alert.id, alertStateSignature(alert));
    }
  } else if (channelAlerts.length === 1) {
    const sent = await sendPushToAdmins(channelAlerts[0]);
    if (sent > 0) notifiedState.set(channelAlerts[0].id, alertStateSignature(channelAlerts[0]));
  }

  for (const alert of otherAlerts.slice(0, 3)) {
    const sent = await sendPushToAdmins(alert);
    if (sent > 0) notifiedState.set(alert.id, alertStateSignature(alert));
  }

  // Recuperação também é mudança de estado: resumo único quando 2+ canais
  // que tinham sido notificados voltam juntos; volta isolada é silenciosa.
  const recoveredNotified = opts.recovered.filter((r) => r.wasNotified);
  if (recoveredNotified.length >= 2) {
    const names = recoveredNotified.slice(0, 5).map((r) => r.channelName).join(", ");
    await sendPushToAdmins({
      id: `channel:recovered_${now}`,
      category: "tv",
      title: `✅ Byte: ${recoveredNotified.length} canais voltaram ao ar`,
      message: `${names}${recoveredNotified.length > 5 ? " e outros" : ""} recuperados.`,
      level: "info",
      actionTab: "channels",
      actionUrl: "/admin?tab=channels",
      detectedAt: now,
      metadata: { count: recoveredNotified.length },
    });
  }
}

// =========================================================================
// SMOKE PÓS-DEPLOY (letra I): resultado reportado pelo script interno
// (scripts/smoke-post-deploy.cjs) via /api/internal/smoke-result.
// Falha = alerta de deploy + push (anti-spam por release na assinatura);
// sucesso limpa o episódio. Nunca derruba deploy: é só observabilidade.
// Na secundária o alerta vive no snapshot via persistência compartilhada
// do smoke + próxima bateria da primária; o push imediato sai daqui mesmo
// assim (tokens são compartilhados), sem duplicar pelo needsPush local.
// =========================================================================

const SMOKE_ALERT_ID = "system:post_deploy_smoke";

/** Aplica o resultado do smoke ao estado de alertas (sem push). */
function applySmokeResultAlert(result: SmokeResult): SentinelAlert | null {
  if (result.ok) {
    if (activeAlerts.has(SMOKE_ALERT_ID)) {
      activeAlerts.delete(SMOKE_ALERT_ID);
      notifiedState.delete(SMOKE_ALERT_ID);
      dismissals.delete(SMOKE_ALERT_ID);
      console.log("[AdminSentinel] Smoke pós-deploy OK — alerta de deploy limpo.");
    }
    return null;
  }
  const failed = result.checks.filter((c) => !c.ok);
  return upsertAlert(
    {
      id: SMOKE_ALERT_ID,
      category: "deploy",
      title: "🧪 Smoke pós-deploy falhou",
      message:
        `Validação pós-deploy${result.release ? ` da release ${result.release}` : ""} falhou em: ` +
        (failed.map((c) => c.name).join(", ") || "checagem desconhecida") +
        ". O deploy NÃO foi revertido — confira saúde/candidates dos títulos de teste.",
      level: "error",
      actionTab: "deploy",
      actionUrl: "/admin?tab=deploy",
      detectedAt: result.at || Date.now(),
      metadata: {
        smokeRelease: result.release || "sem-release",
        failedChecks: failed.map((c) => c.name),
      },
    },
    Date.now()
  );
}

export async function reportSmokeResultToByte(result: SmokeResult): Promise<void> {
  const alert = applySmokeResultAlert(result);
  if (alert && needsPush(alert, false) && !isDismissalActive(dismissals.get(SMOKE_ALERT_ID), alert, Date.now())) {
    const sent = await sendPushToAdmins(alert);
    if (sent > 0) notifiedState.set(SMOKE_ALERT_ID, alertStateSignature(alert));
  }
  persistCycleState().catch(() => undefined);
}

// ==========================================================================
// FONTE MORTA DA HOME (letra J): a revalidação (deadSourceRevalidation)
// reporta o resumo a cada ciclo. Remoção normal de fonte morta NÃO
// alerta (só a linha de resumo no balão); alerta agregado anti-spam só
// em degradação real — guarda anti-catástrofe disparada (provável
// outage upstream, strikes descartados, nada removido em massa).
// Assinatura de estado (letra E) segura o push: mesmo episódio não
// re-notifica; ciclo limpo apaga o episódio e o próximo alerta de novo.
// ==========================================================================

const DEAD_SOURCE_ALERT_ID = "system:dead_source_degradation";

export async function reportDeadSourceDegradationToByte(
  summary: DeadSourceSummary
): Promise<void> {
  const now = Date.now();
  if (!summary.degradation) {
    if (activeAlerts.has(DEAD_SOURCE_ALERT_ID)) {
      activeAlerts.delete(DEAD_SOURCE_ALERT_ID);
      notifiedState.delete(DEAD_SOURCE_ALERT_ID);
      dismissals.delete(DEAD_SOURCE_ALERT_ID);
      console.log("[AdminSentinel] Revalidação de fonte morta normalizada — alerta limpo.");
      persistCycleState().catch(() => undefined);
    }
    return;
  }
  const alert = upsertAlert(
    {
      id: DEAD_SOURCE_ALERT_ID,
      category: "system",
      title: "⚠️ Byte: revalidação da home degradada",
      message:
        `A revalidação de fontes da home detectou degradação (${summary.degradationReason || "outage upstream provável"}). ` +
        "Nenhum título foi removido em massa: os strikes do ciclo foram descartados até normalizar.",
      level: "warning",
      actionTab: "health",
      actionUrl: "/admin?tab=health",
      detectedAt: now,
      metadata: {
        degradationKind: "dead_source_outage",
        deadTotal: summary.deadTotal,
        suspects: summary.suspects,
      },
    },
    now
  );
  if (needsPush(alert, false) && !isDismissalActive(dismissals.get(DEAD_SOURCE_ALERT_ID), alert, now)) {
    const sent = await sendPushToAdmins(alert);
    if (sent > 0) notifiedState.set(DEAD_SOURCE_ALERT_ID, alertStateSignature(alert));
  }
  persistCycleState().catch(() => undefined);
}

// =========================================================================
// RESULTADO DE CANAL: episódio, dupla verificação, inconclusivo, fantasma
// =========================================================================

interface ChannelRef {
  id: string;
  name: string;
  servers: LiveProbeServer[];
}

type CustomServersMap = Record<string, LiveProbeServer[]>;

/**
 * Servidores EFETIVOS do canal — a mesma lista que o cliente toca:
 * custom do admin mesclado com o catálogo fresco via
 * mergeCustomLiveServers (URL/token/headers novos do catálogo vencem
 * a cópia salva; edição de verdade é preservada), incluindo custom
 * gravado sob id pré-rename (identidade do nome). Sondar a cópia
 * custom crua acusava morte de canal vivo com token girado.
 * Espelho de mergeChannelsWithSettings (src/services/liveChannelService.ts).
 */
function effectiveLiveServers(
  ch: { id: string; name: string; servers?: LiveProbeServer[] },
  customServersMap: CustomServersMap
): LiveProbeServer[] {
  let custom =
    customServersMap[ch.id] && customServersMap[ch.id].length > 0
      ? customServersMap[ch.id]
      : undefined;
  if (!custom) {
    const identityKey = liveChannelIdentityKey(ch.name);
    if (identityKey) {
      for (const [customId, servers] of Object.entries(customServersMap)) {
        if (!servers || servers.length === 0) continue;
        const name = liveChannelNameFromExternalId(customId);
        if (name && liveChannelIdentityKey(name) === identityKey) {
          custom = servers;
          break;
        }
      }
    }
  }
  if (!custom || custom.length === 0) return ch.servers || [];
  return mergeCustomLiveServers(
    (ch.servers || []).map((s) => ({ ...s, name: s.name || "" })),
    custom.map((s) => ({ ...s, name: s.name || "" }))
  );
}

/**
 * Sonda de embed na forma do cliente (/api/embed-player): vivo conta
 * como online; negado pela allowlist ou inalcanzável é inconclusivo
 * (snapshot MinhaTela/allowlist pode oscilar — nunca remover por
 * isso); página buscada sem player é a única prova conclusiva contra.
 */
async function probeEmbedSignal(url: string): Promise<SignalResult> {
  const result = await probeEmbedPlayer(url);
  if (result.alive) return { online: true, statusCode: 200 };
  if (result.status === "ok") {
    return { online: false, statusCode: 200, error: "Embed sem player (página buscada, stub)" };
  }
  return {
    online: false,
    inconclusive: true,
    reason: result.status === "denied" ? "embed-denied" : "embed-unreachable",
    statusCode: result.status === "denied" ? 403 : 0,
    error: `Embed ${result.status} (inconclusivo)`,
  };
}

const probeChannelOptions = { probeEmbed: probeEmbedSignal };

/**
 * Sonda composta do Byte:
 *  - Xtream (/api/iptv/): probeLiveStreamUrl preserva a detecção de
 *    queda do provedor; se ele diz online, a forma do cliente (rota
 *    local → proxy assinado) ainda precisa provar segmento recente.
 *  - DASH (/api/bolodechocolate): probeLiveStreamUrl confere o MPD;
 *    segmento DASH não é sondado (template/timeline) — status
 *    transitório é reclassificado como inconclusivo.
 *  - Resto (direto/proxy resolvido): playlist + segmento recente.
 */
async function probeByteSignal(url: string, timeoutMs: number): Promise<SignalResult> {
  if (url.startsWith("/api/iptv/")) {
    const startedAt = Date.now();
    const base = reclassifySignalResult(await probeLiveStreamUrl(url, timeoutMs));
    if (!base.online) return base;
    // Orçamento total limitado: a prova de segmento usa o que sobrou
    // do orçamento (mínimo de 3s), não um segundo orçamento inteiro.
    const remainingMs = Math.max(3_000, timeoutMs - (Date.now() - startedAt));
    return probeLivePlaylistUrl(url, remainingMs, {
      isHostAllowed: async (hostname) => !(await isPrivateOrLocalHost(hostname)),
    });
  }
  if (url.startsWith("/api/bolodechocolate")) {
    return reclassifySignalResult(await probeLiveStreamUrl(url, timeoutMs));
  }
  return probeLivePlaylistUrl(url, timeoutMs, {
    isHostAllowed: async (hostname) => !(await isPrivateOrLocalHost(hostname)),
  });
}

function setSuspect(
  ch: ChannelRef,
  res: SignalResult,
  state: SentinelSuspect["state"],
  now: number
): void {
  const source = channelSourceInfo(ch.servers);
  const alertId = `channel:${ch.id}`;
  suspects.set(alertId, {
    channelId: ch.id,
    channelName: ch.name,
    source: source.key,
    sourceLabel: source.label,
    statusCode: res.statusCode,
    error: res.error,
    reason: res.reason,
    state,
    detectedAt: firstDetectedAt.get(alertId) || now,
    lastSeenAt: now,
  });
}

/**
 * Aplica o resultado de uma sondagem ao episódio do canal.
 *  - online: encerra o episódio (alerta, streak, dispensa, assinatura).
 *  - unknown/sem titular: encerra o episódio — alerta sem canal sondável
 *    é fantasma (letra C).
 *  - inconclusivo: não conta falha nem zera streak; 3 seguidos expiram o
 *    episódio. Janela do breaker (reason "breaker-fonte") nem isso: só
 *    mantém o alerta vivo sem estender downSince.
 *  - morto conclusivo: bateria automática conta streak (alerta/push só com
 *    dupla verificação); checagem manual não conta para o ciclo de 20 min
 *    e só exibe o que já estava confirmado (letra D).
 */
function applyChannelOutcome(
  ch: ChannelRef,
  res: SignalResult,
  mode: "auto" | "manual",
  now: number,
  recovered: RecoveredChannel[]
): void {
  const alertId = `channel:${ch.id}`;
  const source = channelSourceInfo(ch.servers);

  if (res.online) {
    if (activeAlerts.has(alertId)) {
      recovered.push({
        alertId,
        channelName: ch.name,
        wasNotified: notifiedState.has(alertId),
      });
      console.log(`[AdminSentinel] Canal ${ch.name} recuperado e online novamente.`);
    }
    clearChannelEpisode(alertId);
    return;
  }

  if (res.unknown) {
    if (activeAlerts.has(alertId) || channelConsecutiveFails.has(alertId)) {
      console.log(`[AdminSentinel] Canal ${ch.name} sem sinal verificável/sem titular: episódio encerrado (anti-fantasma).`);
    }
    clearChannelEpisode(alertId);
    return;
  }

  if (res.inconclusive) {
    // Inconclusivo revoga o frescor: sem prova conclusiva NESTA bateria,
    // a remoção automática não usa confirmação de bateria anterior.
    lastConclusiveDeadAt.delete(alertId);
    if (!firstDetectedAt.has(alertId)) firstDetectedAt.set(alertId, now);
    setSuspect(ch, res, "inconclusivo", now);
    if (res.reason === "breaker-fonte") {
      // Breaker da fonte ainda ativo: mantém o alerta confirmado vivo sem
      // contar como nova prova de morte nem estender o downSince.
      const existing = activeAlerts.get(alertId);
      if (existing) {
        existing.metadata = { ...(existing.metadata || {}), source: existing.metadata?.source || source.key, sourceLabel: existing.metadata?.sourceLabel || source.label, lastSeenAt: now, breakerWindow: true };
      }
      console.log(`[AdminSentinel] Canal ${ch.name}: resolver ainda na janela do breaker da fonte (inconclusivo, sem perpetuar).`);
      return;
    }
    // Só bateria automática conta para expirar o episódio; checagem manual
    // inconclusiva apenas registra o suspeito.
    const streak = mode === "auto" ? (inconclusiveStreak.get(alertId) || 0) + 1 : inconclusiveStreak.get(alertId) || 0;
    if (mode === "auto") inconclusiveStreak.set(alertId, streak);
    const existing = activeAlerts.get(alertId);
    if (existing) {
      existing.metadata = { ...(existing.metadata || {}), source: existing.metadata?.source || source.key, sourceLabel: existing.metadata?.sourceLabel || source.label, lastSeenAt: now };
    }
    if (streak >= INCONCLUSIVE_EXPIRE_STREAK) {
      console.log(`[AdminSentinel] Canal ${ch.name}: ${streak} baterias inconclusivas seguidas — episódio expirado (anti-fantasma).`);
      clearChannelEpisode(alertId);
    } else {
      console.log(`[AdminSentinel] Canal ${ch.name} inconclusivo (${res.reason || res.statusCode || res.error}, ${streak}/${INCONCLUSIVE_EXPIRE_STREAK}): não conta como queda.`);
    }
    return;
  }

  // Morto conclusivo.
  lastConclusiveDeadAt.set(alertId, now);
  inconclusiveStreak.delete(alertId);
  if (!firstDetectedAt.has(alertId)) firstDetectedAt.set(alertId, now);
  const detectedAt = firstDetectedAt.get(alertId) || now;

  const buildAlert = (failStreak: number): SentinelAlert => ({
    id: alertId,
    category: "tv",
    title: `🚨 Canal ${ch.name} Fora do Ar!`,
    message: `Nenhuma das alternativas respondeu ao teste (${res.statusCode || res.error || "Sem Sinal"}). Fonte: ${source.label}. Confira no painel.`,
    level: "error",
    actionTab: "channels",
    actionUrl: "/admin?tab=channels",
    detectedAt,
    metadata: {
      channelId: ch.id,
      channelName: ch.name,
      statusCode: res.statusCode,
      error: res.error,
      source: source.key,
      sourceLabel: source.label,
      failStreak,
      downSince: confirmedDownSince.get(alertId) || null,
    },
  });

  if (mode === "manual") {
    // Checagem manual ("Testar Agora"): não conta para o ciclo de 20 min e
    // respeita a dupla verificação na EXIBIÇÃO — canal ainda não confirmado
    // aparece só como suspeito, nunca como alerta novo (letra D).
    const failStreak = channelConsecutiveFails.get(alertId) || 0;
    if (failStreak >= CHANNEL_FAILS_BEFORE_PUSH) {
      if (!confirmedDownSince.has(alertId)) confirmedDownSince.set(alertId, now);
      suspects.delete(alertId);
      upsertAlert(buildAlert(failStreak), now);
    } else {
      setSuspect(ch, res, "suspeito", now);
    }
    console.log(`[AdminSentinel] Canal ${ch.name} fora do ar na checagem manual (não conta para o ciclo de 20 min).`);
    return;
  }

  lastRealFailureAt.set(alertId, now);
  const failStreak = (channelConsecutiveFails.get(alertId) || 0) + 1;
  channelConsecutiveFails.set(alertId, failStreak);
  const confirmedDown = failStreak >= CHANNEL_FAILS_BEFORE_PUSH;
  if (!confirmedDown) {
    setSuspect(ch, res, "suspeito", now);
    console.log(`[AdminSentinel] Canal ${ch.name} falhou (${failStreak}/${CHANNEL_FAILS_BEFORE_PUSH}). Aguardando próxima rodada antes de exibir alerta.`);
    return;
  }
  if (!confirmedDownSince.has(alertId)) confirmedDownSince.set(alertId, now);
  suspects.delete(alertId);
  upsertAlert(buildAlert(failStreak), now);
}

// =========================================================================
// PODA AUTOMÁTICA (letra F) — pronta, desligada por padrão
// Canal confirmado fora há >= afterDays é OCULTADO via blockedChannelIds
// (system_settings/live_channels, mecanismo existente e reversível no
// painel de canais), nunca apagado da fonte. Registro em prunedRegistry
// permite listar e restaurar pelo Byte. Sem varredura enquanto desligada.
// =========================================================================

async function updateBlockedChannelIds(add: string[], remove: string[]): Promise<boolean> {
  const db = getAdminDb();
  if (!db) return false;
  try {
    const ref = db.collection("system_settings").doc("live_channels");
    const FieldValue = getAdminFieldValue();
    if (FieldValue?.arrayUnion && FieldValue?.arrayRemove) {
      // Atômico: read-modify-write perdia atualização concorrente do
      // painel (restaurar/ocultar) ou da outra instância — canal removido
      // ressuscitava ou restaurado voltava a ficar oculto.
      if (remove.length > 0) {
        await ref.set({ blockedChannelIds: FieldValue.arrayRemove(...remove) }, { merge: true });
      }
      if (add.length > 0) {
        await ref.set({ blockedChannelIds: FieldValue.arrayUnion(...add) }, { merge: true });
      }
      // Cache compartilhado acompanha a escrita (sem reler o doc).
      const cached = systemSettingsCache.peek("live_channels");
      if (cached?.data) {
        const current: string[] = Array.isArray(cached.data.blockedChannelIds)
          ? cached.data.blockedChannelIds
          : [];
        systemSettingsCache.primeMerge("live_channels", {
          blockedChannelIds: Array.from(
            new Set([...current.filter((id) => !remove.includes(id)), ...add]),
          ),
        });
      } else {
        systemSettingsCache.invalidate("live_channels");
      }
      return true;
    }
    const snap = await ref.get();
    const current: string[] = snap.exists && Array.isArray(snap.data()?.blockedChannelIds)
      ? snap.data().blockedChannelIds
      : [];
    const next = Array.from(new Set([...current.filter((id) => !remove.includes(id)), ...add]));
    await ref.set({ blockedChannelIds: next }, { merge: true });
    systemSettingsCache.primeMerge("live_channels", { blockedChannelIds: next });
    return true;
  } catch (err: any) {
    console.warn("[AdminSentinel] Falha ao atualizar blockedChannelIds:", err?.message || err);
    return false;
  }
}


/**
 * Oculta canais via blockedChannelIds + registro reversível e encerra os
 * episódios. Só usa alert.id/metadata — aceita o alvo puro (PruneNowTarget,
 * alert: SentinelAlertLike) da seleção automática/manual, sem exigir os
 * campos de apresentação (actionTab/actionUrl) do SentinelAlert completo.
 */
async function executeChannelRemoval(
  targets: PruneNowTarget[],
  fields: { afterDays: number; manual?: boolean; auto?: boolean; by?: string }
): Promise<PrunedChannelRecord[] | null> {
  if (targets.length === 0) return [];
  const now = Date.now();
  const channelIds = targets.map((t) => t.channelId);
  const ok = await updateBlockedChannelIds(channelIds, []);
  if (!ok) return null;
  const records: PrunedChannelRecord[] = targets.map((t) => ({
    channelId: t.channelId,
    channelName: t.alert.metadata?.channelName || t.channelId,
    source: t.alert.metadata?.source || "outra",
    sourceLabel: t.alert.metadata?.sourceLabel || "Outra fonte",
    downSince: t.downSince,
    prunedAt: now,
    afterDays: fields.afterDays,
    ...(fields.manual ? { manual: true } : {}),
    ...(fields.auto ? { auto: true } : {}),
    ...(fields.by ? { by: fields.by } : {}),
  }));
  for (const record of records) prunedRegistry.set(record.channelId, record);
  for (const t of targets) clearChannelEpisode(t.alert.id);
  return records;
}

/**
 * Totais de canais visíveis por fonte/base — denominador da guarda
 * anti-catástrofe. Inclui os já confirmados fora (ainda visíveis nesta
 * bateria); canal já oculto/removido não entra.
 */
function sourceTotalsOf(
  channels: Array<{ id: string; name: string; servers?: LiveProbeServer[] }>,
  customServersMap: CustomServersMap = {}
): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const ch of channels) {
    // Mesma lista efetiva que a bateria sonda e o cliente toca: a
    // fonte do denominador anti-catástrofe não pode divergir da fonte
    // do alerta (custom cru mudava o titular e furava a guarda).
    const key = channelSourceInfo(effectiveLiveServers(ch, customServersMap)).key;
    totals[key] = (totals[key] || 0) + 1;
  }
  return totals;
}

/**
 * REMOÇÃO AUTOMÁTICA (letra H): canal com queda confirmada (dupla
 * bateria) é ocultado na hora, sem botão e sem esperar poda. Roda na
 * primária ao fim de cada bateria/re-sondagem (e no início da bateria
 * pros já confirmados persistidos — os 73 atuais saem na primeira
 * bateria após o deploy, sem o dono apertar nada). Alerta do removido
 * não fica no badge; o Byte informa um resumo simples (lastAutoRemoval)
 * e o push, se houver, é um resumo único. Fonte segurada pela guarda
 * (>=80% de >=10 canais confirmados) gera alerta agregado de queda de
 * fonte e nada dela é removido em massa.
 */
async function currentSourceTotals(): Promise<Record<string, number>> {
  const db = getAdminDb();
  let blockedIds: string[] = [];
  let customServersMap: CustomServersMap = {};
  if (db) {
    try {
      const snap = await readSystemSettingsDoc("live_channels");
      if (snap.exists) {
        const data = snap.data;
        if (Array.isArray(data?.blockedChannelIds)) blockedIds = data.blockedChannelIds;
        if (data?.customServers && typeof data.customServers === "object") customServersMap = data.customServers;
      }
    } catch {
      // Sem leitura, denominador usa o catálogo inteiro (guarda mais frouxa).
    }
  }
  const visible = getPublicLiveChannels().filter((ch) => !isLiveChannelBlocked(ch, blockedIds));
  return sourceTotalsOf(visible, customServersMap);
}

/** Alertas de canal com dispensa ativa do admin (auto-remoção respeita). */
function dismissedChannelAlertIds(now: number): string[] {
  const ids: string[] = [];
  for (const alert of activeAlerts.values()) {
    if (alert.category !== "tv" || !alert.id.startsWith("channel:")) continue;
    if (isDismissalActive(dismissals.get(alert.id), alert, now)) ids.push(alert.id);
  }
  return ids;
}

/**
 * Remoções automáticas recentes por fonte (guarda anti-tranches):
 * registro reversível dentro da janela, exceto remoção manual do admin
 * (decisão dele não segura a automação). Restaurado sai do registro.
 */
function recentlyRemovedBySource(now: number): Record<string, number> {
  const bySource: Record<string, number> = {};
  prunedRegistry.forEach((record) => {
    if (record.manual) return;
    if (now - record.prunedAt > AUTO_REMOVE_RECENT_WINDOW_MS) return;
    bySource[record.source] = (bySource[record.source] || 0) + 1;
  });
  return bySource;
}

function autoRemovalSelection(sourceTotals: Record<string, number>, freshSince?: number) {
  const now = Date.now();
  enrichChannelAlertMetadata(Array.from(activeAlerts.values()));
  return selectAutoRemovalTargets(Array.from(activeAlerts.values()), confirmedDownSince, {
    sourceTotals,
    alreadyPrunedIds: prunedRegistry.keys(),
    dismissedAlertIds: dismissedChannelAlertIds(now),
    recentlyRemovedBySource: recentlyRemovedBySource(now),
    ...(typeof freshSince === "number"
      ? {
          freshAlertIds: Array.from(lastConclusiveDeadAt.entries())
            .filter(([, at]) => at >= freshSince)
            .map(([alertId]) => alertId),
        }
      : {}),
  });
}

/**
 * Re-sondagem fresca dos já confirmados persistidos ANTES da remoção no
 * início da bateria: confirmação restaurada de restart/deploy não prova
 * que o canal continua morto. Sonda só os alvos elegíveis (fora de
 * fonte segurada/dispensados), concorrência maior que a bateria e
 * deadline total — quem não for sondado a tempo NÃO é removido agora;
 * a bateria normal sonda e a remoção do fim (com frescor) decide.
 * Vivo na re-sondagem encerra o episódio; inconclusivo não remove.
 */
const REPROBE_CONCURRENCY = 6;
const REPROBE_DEADLINE_MS = 120_000;
async function reprobePersistedConfirmed(opts: {
  channels: Array<{ id: string; name: string; servers?: LiveProbeServer[] }>;
  customServersMap: CustomServersMap;
  sourceTotals: Record<string, number>;
  recovered: RecoveredChannel[];
}): Promise<number> {
  const startedAt = Date.now();
  if (!pruneConfig.autoRemove || !isPrimaryInstance()) return startedAt;
  const selection = autoRemovalSelection(opts.sourceTotals);
  const byId = new Map(opts.channels.map((ch) => [ch.id, ch]));
  const queue = selection.targets.filter((t) => byId.has(t.channelId));
  if (queue.length === 0) return startedAt;
  console.log(
    `[AdminSentinel] Re-sondando ${queue.length} canal(is) já confirmado(s) antes da remoção automática (confirmação persistida não remove sem prova fresca).`
  );
  let probed = 0;
  await Promise.all(
    Array.from({ length: Math.min(REPROBE_CONCURRENCY, queue.length) }, async () => {
      while (queue.length > 0) {
        if (Date.now() - startedAt > REPROBE_DEADLINE_MS) return;
        const target = queue.shift();
        if (!target) break;
        const ch = byId.get(target.channelId);
        if (!ch) continue;
        const servers = effectiveLiveServers(ch, opts.customServersMap);
        if (!servers.some((s) => s.url)) continue;
        const res = await probeChannelServers(servers, probeByteSignal, false, probeChannelOptions);
        probed++;
        if (res.providerDown || res.inconclusive || res.unknown) {
          // Sem prova fresca de morte: não remove nesta rodada.
          lastConclusiveDeadAt.delete(target.alert.id);
          continue;
        }
        // Online encerra o episódio; morto conclusivo marca o frescor
        // (modo manual: não infla o streak do ciclo de 20 min).
        applyChannelOutcome({ id: ch.id, name: ch.name, servers }, res, "manual", Date.now(), opts.recovered);
      }
    })
  );
  if (queue.length > 0) {
    console.warn(
      `[AdminSentinel] Re-sondagem pré-remoção atingiu o deadline (${REPROBE_DEADLINE_MS / 1000}s): ${queue.length} canal(is) não removido(s) agora — a bateria decide com sondagem fresca.`
    );
  }
  console.log(`[AdminSentinel] Re-sondagem pré-remoção concluída: ${probed} sondado(s).`);
  return startedAt;
}

async function runAutoRemoval(opts: {
  skipPush: boolean;
  sourceTotals: Record<string, number>;
  /** Só remove quem teve morte conclusiva sondada desde este instante. */
  freshSince?: number;
}): Promise<number> {
  if (!pruneConfig.autoRemove || !isPrimaryInstance()) return 0;
  const now = Date.now();
  const selection = autoRemovalSelection(opts.sourceTotals, opts.freshSince);

  // Guarda anti-catástrofe: fonte inteira fora = alerta agregado, sem poda em massa.
  const heldKeys = new Set(selection.heldSources.map((h) => h.source));
  for (const held of selection.heldSources) {
    upsertAlert(
      {
        id: `system:source_outage:${held.source}`,
        category: "system",
        title: `🌐 Fonte ${held.sourceLabel} fora do ar`,
        message: `${held.confirmedDown} de ${held.total} canais da fonte confirmados fora (${Math.round(held.ratio * 100)}%${held.recentRemoved ? `, incluindo ${held.recentRemoved} removidos nas últimas 24h` : ""}). Remoção automática segurada: parece queda da fonte, não canais mortos individuais.`,
        level: "error",
        actionTab: "channels",
        actionUrl: "/admin?tab=channels",
        detectedAt: now,
        metadata: { source: held.source, confirmedDown: held.confirmedDown, total: held.total },
      },
      now
    );
    console.warn(
      `[AdminSentinel] Guarda anti-catástrofe: fonte ${held.source} com ${held.confirmedDown}/${held.total} confirmados fora — remoção automática segurada.`
    );
  }
  for (const alertId of Array.from(activeAlerts.keys())) {
    if (!alertId.startsWith("system:source_outage:")) continue;
    if (!heldKeys.has(alertId.substring("system:source_outage:".length))) {
      activeAlerts.delete(alertId);
      notifiedState.delete(alertId);
    }
  }

  if (selection.targets.length === 0) {
    if (selection.deferredStale > 0) {
      console.log(
        `[AdminSentinel] Remoção automática: ${selection.deferredStale} confirmado(s) sem re-sondagem fresca nesta bateria — não removido(s) por confirmação antiga.`
      );
    }
    if (selection.heldSources.length > 0) {
      lastAutoRemoval = {
        count: lastAutoRemoval?.count || 0,
        at: lastAutoRemoval?.at || now,
        sources: lastAutoRemoval?.sources || [],
        heldSources: selection.heldSources,
      };
    }
    return 0;
  }
  const records = await executeChannelRemoval(selection.targets, { afterDays: 0, auto: true });
  if (!records) {
    console.warn("[AdminSentinel] Remoção automática adiada: não foi possível ocultar canais (Firestore indisponível).");
    return 0;
  }
  const bySource = new Map<string, { key: string; label: string; count: number }>();
  for (const record of records) {
    const entry = bySource.get(record.source) || { key: record.source, label: record.sourceLabel, count: 0 };
    entry.count++;
    bySource.set(record.source, entry);
  }
  lastAutoRemoval = {
    count: records.length,
    at: now,
    sources: Array.from(bySource.values()),
    heldSources: selection.heldSources,
  };
  console.log(
    `[AdminSentinel] Remoção automática: ${records.length} canal(is) morto(s) confirmado(s) removido(s) da lista do cliente (${Array.from(bySource.values()).map((g) => `${g.label}: ${g.count}`).join(" · ")})${selection.deferred > 0 ? `; ${selection.deferred} além do teto saem na próxima bateria` : ""} (reversível na restauração).`
  );
  if (!opts.skipPush) {
    await sendPushToAdmins({
      id: `channel:auto_removed_${now}`,
      category: "tv",
      title: `🧹 Byte: removi ${records.length} canal(is) morto(s)`,
      message: `${Array.from(bySource.values()).map((g) => `${g.label}: ${g.count}`).join(" · ")} — confirmados fora em dupla verificação e removidos da lista do cliente (reversível no painel).`,
      level: "warning",
      actionTab: "channels",
      actionUrl: "/admin?tab=channels",
      detectedAt: now,
      metadata: { count: records.length },
    });
  }
  return records.length;
}

async function runPruneSweep(skipPush: boolean, freshSince = 0): Promise<void> {
  if (!pruneConfig.enabled || pruneConfig.afterDays <= 0) return;
  const now = Date.now();
  const threshold = pruneConfig.afterDays * 24 * 60 * 60 * 1000;
  const candidates = Array.from(confirmedDownSince.entries())
    .filter(([alertId, downSince]) => {
      if (now - downSince < threshold) return false;
      const alert = activeAlerts.get(alertId);
      if (!alert) return false;
      // Canal dispensado pelo admin não é podado por baixo dos panos.
      if (isDismissalActive(dismissals.get(alertId), alert, now)) return false;
      // Nem por confirmação velha: exige morte conclusiva sondada nesta
      // bateria (mesmo frescor da remoção automática).
      if ((lastConclusiveDeadAt.get(alertId) || 0) < freshSince) return false;
      return true;
    })
    .sort((a, b) => a[1] - b[1])
    .slice(0, PRUNE_MAX_PER_BATTERY);
  if (candidates.length === 0) return;

  const channelIds = candidates.map(([alertId]) => alertId.substring("channel:".length));
  const ok = await updateBlockedChannelIds(channelIds, []);
  if (!ok) {
    console.warn("[AdminSentinel] Poda adiada: não foi possível ocultar canais (Firestore indisponível).");
    return;
  }
  const prunedNames: string[] = [];
  for (const [alertId, downSince] of candidates) {
    const alert = activeAlerts.get(alertId);
    const channelId = alertId.substring("channel:".length);
    const record: PrunedChannelRecord = {
      channelId,
      channelName: alert?.metadata?.channelName || channelId,
      source: alert?.metadata?.source || "outra",
      sourceLabel: alert?.metadata?.sourceLabel || "Outra fonte",
      downSince,
      prunedAt: now,
      afterDays: pruneConfig.afterDays,
    };
    prunedRegistry.set(channelId, record);
    prunedNames.push(record.channelName);
    clearChannelEpisode(alertId);
  }
  console.log(`[AdminSentinel] Poda: ${candidates.length} canal(is) ocultado(s) após ${pruneConfig.afterDays} dia(s) fora confirmado: ${prunedNames.join(", ")}.`);
  if (!skipPush) {
    await sendPushToAdmins({
      id: `channel:pruned_${now}`,
      category: "tv",
      title: `🧹 Byte: ${candidates.length} canal(is) podado(s)`,
      message: `${prunedNames.join(", ")} fora há ${pruneConfig.afterDays}+ dias foram ocultados (reversível no painel).`,
      level: "warning",
      actionTab: "channels",
      actionUrl: "/admin?tab=channels",
      detectedAt: now,
      metadata: { count: candidates.length },
    });
  }
}

// =========================================================================
// AÇÕES DO PAINEL: dispensar em massa, config de poda, restaurar podado
// (auth admin é do middleware que monta /api/admin — preservada)
// =========================================================================

export async function dismissSentinelAlerts(opts: {
  alertIds?: string[];
  groupKey?: string;
  days?: number;
  by?: string;
}): Promise<{ dismissed: number; status: SentinelStatus }> {
  const now = Date.now();
  const status = await getSentinelStatusShared();
  let targets = status.activeAlerts;
  if (opts.groupKey) {
    targets = targets.filter((a) => (a.metadata?.source || "outra") === opts.groupKey);
  }
  if (Array.isArray(opts.alertIds) && opts.alertIds.length > 0) {
    const wanted = new Set(opts.alertIds);
    targets = targets.filter((a) => wanted.has(a.id));
  }
  const until =
    typeof opts.days === "number" && opts.days > 0 ? now + opts.days * 24 * 60 * 60 * 1000 : undefined;
  for (const alert of targets) {
    dismissals.set(alert.id, {
      dismissedAt: now,
      episodeDetectedAt: alert.detectedAt,
      ...(until ? { until } : {}),
      ...(opts.by ? { by: opts.by } : {}),
    });
  }
  if (targets.length > 0) {
    if (isPrimaryInstance()) {
      await persistCycleState();
    } else {
      // Secundária: mescla só o campo dismissals (primária adota na próxima
      // bateria via restore; a exibição compartilhada já filtra na leitura).
      const local = serializeMap(dismissals);
      await updateSharedField("dismissals", (current) => ({ ...(current || {}), ...local }));
    }
    console.log(`[AdminSentinel] ${targets.length} alerta(s) dispensado(s)${until ? ` por ${opts.days} dia(s)` : " até o canal voltar e cair de novo"}.`);
  }
  return { dismissed: targets.length, status: await getSentinelStatusShared() };
}

export async function setSentinelPruneConfig(opts: {
  enabled?: boolean;
  afterDays?: number;
  autoRemove?: boolean;
}): Promise<{ config: PruneConfig; status: SentinelStatus }> {
  if (typeof opts.enabled === "boolean") pruneConfig.enabled = opts.enabled;
  if (typeof opts.autoRemove === "boolean") pruneConfig.autoRemove = opts.autoRemove;
  if (typeof opts.afterDays === "number" && opts.afterDays >= 1 && opts.afterDays <= 365) {
    pruneConfig.afterDays = Math.floor(opts.afterDays);
  }
  // Ligar a poda NÃO varre agora: vale a partir da próxima bateria.
  if (isPrimaryInstance()) await persistCycleState();
  else await updateSharedField("pruneConfig", () => ({ ...pruneConfig }));
  return { config: { ...pruneConfig }, status: await getSentinelStatusShared() };
}

export async function restorePrunedChannel(
  channelId: string
): Promise<{ restored: boolean; status: SentinelStatus }> {
  const record = prunedRegistry.get(channelId);
  const ok = await updateBlockedChannelIds([], [channelId]);
  if (ok) {
    prunedRegistry.delete(channelId);
    // Episódio não volta junto: canal restaurado só alerta de novo após
    // dupla bateria confirmando a queda (streak zerado na remoção).
    clearChannelEpisode(`channel:${channelId}`);
    if (isPrimaryInstance()) {
      await persistCycleState();
    } else {
      await updateSharedField("prunedRegistry", (current) => {
        const next = { ...(current || {}) };
        delete next[channelId];
        return next;
      });
    }
    console.log(`[AdminSentinel] Canal podado restaurado pelo admin: ${record?.channelName || channelId}.`);
  }
  return { restored: ok, status: await getSentinelStatusShared() };
}

/**
 * Remover canais mortos AGORA (letra G, ação manual do dono): oculta na
 * hora os canais com alerta de queda CONFIRMADA (dupla bateria —
 * confirmedDownSince), via blockedChannelIds + prunedRegistry (mesmo
 * mecanismo reversível da poda; restauração existente volta a exibir).
 * Diferente de dispensar (só some o alerta, canal continua na lista do
 * cliente) e da poda automática (espera N dias). Escopo opcional por
 * fonte/grupo e/ou channelIds; sem escopo, todos os confirmados visíveis.
 * Suspeito/inconclusivo (403/timeout) nunca é removido. Idempotente:
 * canal já removido não conta de novo. Nas duas instâncias: a secundária
 * lê alertas/confirmações do doc do ciclo, grava blockedChannelIds e
 * mescla o registro; o status compartilhado filtra podados na leitura e
 * a primária adota o registro no restore da próxima bateria (que também
 * encerra o episódio e não sonda canal oculto — sync do catálogo não
 * ressuscita quem está em blockedChannelIds).
 */
export async function pruneConfirmedChannelsNow(opts: {
  source?: string;
  channelIds?: string[];
  by?: string;
}): Promise<{
  pruned: number;
  channelIds: string[];
  failed: boolean;
  status: SentinelStatus;
}> {
  const now = Date.now();
  const primary = isPrimaryInstance();
  // Adota registro/confirmações gravados pela outra instância antes de
  // decidir e de persistir (persist da primária não apaga remoção feita
  // na secundária).
  await restoreCycleState();
  const status = await getSentinelStatusShared();
  // Confirmações: memória local na primária; doc do ciclo na secundária
  // (a memória dela não tem os episódios da primária).
  let confirmed: Map<string, number> | Record<string, number> = confirmedDownSince;
  let alreadyPruned: Iterable<string> = prunedRegistry.keys();
  if (!primary) {
    const data = await readCycleDoc();
    confirmed =
      data?.confirmedDownSince && typeof data.confirmedDownSince === "object"
        ? data.confirmedDownSince
        : {};
    const registryIds =
      data?.prunedRegistry && typeof data.prunedRegistry === "object"
        ? Object.keys(data.prunedRegistry)
        : [];
    alreadyPruned = [...registryIds, ...prunedRegistry.keys()];
  }
  const targets = selectPruneNowTargets(status.activeAlerts, confirmed, {
    source: opts.source,
    channelIds: opts.channelIds,
    alreadyPrunedIds: alreadyPruned,
  });
  if (targets.length === 0) {
    return { pruned: 0, channelIds: [], failed: false, status };
  }
  const channelIds = targets.map((t) => t.channelId);
  const ok = await updateBlockedChannelIds(channelIds, []);
  if (!ok) {
    console.warn("[AdminSentinel] Remoção imediata adiada: não foi possível ocultar canais (Firestore indisponível).");
    return { pruned: 0, channelIds: [], failed: true, status: await getSentinelStatusShared() };
  }
  const records: PrunedChannelRecord[] = targets.map((t) => ({
    channelId: t.channelId,
    channelName: t.alert.metadata?.channelName || t.channelId,
    source: t.alert.metadata?.source || "outra",
    sourceLabel: t.alert.metadata?.sourceLabel || "Outra fonte",
    downSince: t.downSince,
    prunedAt: now,
    afterDays: 0,
    manual: true,
    ...(opts.by ? { by: opts.by } : {}),
  }));
  for (const record of records) prunedRegistry.set(record.channelId, record);
  // Encerra o episódio local (alerta some já; bateria não sonda oculto).
  for (const t of targets) clearChannelEpisode(t.alert.id);
  if (primary) {
    await persistCycleState();
  } else {
    const local = serializeMap(prunedRegistry);
    await updateSharedField("prunedRegistry", (current) => ({
      ...(current || {}),
      ...local,
    }));
  }
  console.log(
    `[AdminSentinel] Remoção imediata: ${records.length} canal(is) morto(s) confirmado(s) ocultado(s)${opts.source ? ` da fonte ${opts.source}` : ""} (reversível na restauração).`
  );
  return {
    pruned: records.length,
    channelIds,
    failed: false,
    status: await getSentinelStatusShared(),
  };
}

// =========================================================================
// BATERIA DE VERIFICAÇÃO + RE-SONDAGEM FORA DO CACHE NEGATIVO (letra B)
// Canal de fonte com resolver (external/saimo) que falha na bateria NÃO é
// re-sondado 2,5s depois — isso só relia o cache negativo de 45s do
// resolver. A confirmação daquela rodada acontece numa re-sondagem diferida
// 52s após a bateria; só ela conta o streak da rodada. Canal direto mantém
// a retentativa imediata de 2,5s (sem cache negativo no caminho).
// =========================================================================

interface DeferredRecheck {
  ch: ChannelRef;
  firstResult: SignalResult;
}

async function processDeferredRechecks(items: DeferredRecheck[], skipPush = false, freshSince = Date.now()): Promise<void> {
  if (items.length === 0) return;
  if (probingActive()) {
    // Outra bateria em curso: adia sem perder a re-sondagem.
    deferredRecheckTimer = setTimeout(() => {
      processDeferredRechecks(items, skipPush, freshSince).catch((err) =>
        console.warn("[AdminSentinel] Falha na re-sondagem diferida:", err)
      );
    }, 30_000);
    deferredRecheckTimer.unref?.();
    return;
  }
  const generation = ++probingGeneration;
  isProbing = true;
  probingStartedAt = Date.now();
  const recovered: RecoveredChannel[] = [];
  try {
    // Re-resolve catálogo + custom FRESCOS: a cópia capturada na
    // bateria pode ter token/URL girados nos 52s de espera (sync do
    // catálogo ou edição do admin) — sondar a cópia velha confirmava
    // morte de canal que o cliente já toca pela URL nova. Falha de
    // leitura mantém a cópia da bateria (não inventa resultado).
    let freshById: Map<string, ChannelRef> | null = null;
    try {
      const db = getAdminDb();
      if (!db) throw new Error("Firebase Admin não inicializado (db = null)");
      let blockedIds: string[] = [];
      let customServersMap: CustomServersMap = {};
      const snap = await readSystemSettingsDoc("live_channels");
      if (snap.exists) {
        const data = snap.data;
        if (Array.isArray(data?.blockedChannelIds)) blockedIds = data.blockedChannelIds;
        if (data?.customServers && typeof data.customServers === "object") {
          customServersMap = data.customServers;
        }
      }
      freshById = new Map(
        getPublicLiveChannels()
          .filter((ch) => !isLiveChannelBlocked(ch, blockedIds))
          .map((ch) => [
            ch.id,
            { id: ch.id, name: ch.name, servers: effectiveLiveServers(ch, customServersMap) },
          ])
      );
    } catch (err: any) {
      console.warn("[AdminSentinel] Re-sondagem diferida sem catálogo fresco:", err?.message || err);
    }
    const queue = [...items];
    await Promise.all(
      Array.from({ length: Math.min(3, queue.length) }, async () => {
        while (queue.length > 0) {
          const item = queue.shift();
          if (!item) break;
          const fresh = freshById?.get(item.ch.id);
          if (freshById && !fresh) {
            // Canal saiu do catálogo ou foi ocultado desde a bateria:
            // episódio encerra, sem sondar cópia fantasma.
            applyChannelOutcome(
              item.ch,
              { online: false, unknown: true, statusCode: 0, error: "Canal fora do catálogo fresco" },
              "auto",
              Date.now(),
              recovered
            );
            continue;
          }
          const ch = fresh || item.ch;
          const res = await probeChannelServers(ch.servers, probeByteSignal, false, probeChannelOptions);
          if (res.providerDown) {
            lastConclusiveDeadAt.delete(`channel:${ch.id}`);
            console.log(`[AdminSentinel] Re-sondagem de ${ch.name}: provedor indisponível (inconclusivo).`);
            continue;
          }
          if (res.online) {
            console.log(`[AdminSentinel] Canal ${ch.name} recuperado na re-sondagem fora do cache negativo (falso alarme evitado).`);
          }
          applyChannelOutcome(ch, res, "auto", Date.now(), recovered);
        }
      })
    );
    await runAutoRemoval({ skipPush, sourceTotals: await currentSourceTotals(), freshSince });
    await dispatchPushes({ forcePush: false, skipPush, recovered });
    await runPruneSweep(skipPush, freshSince);
  } catch (err: any) {
    console.warn("[AdminSentinel] Erro na re-sondagem diferida:", err?.message || err);
  } finally {
    if (generation === probingGeneration) isProbing = false;
    persistCycleState().catch(() => undefined);
  }
}

function scheduleDeferredRechecks(items: DeferredRecheck[], skipPush = false, freshSince = Date.now()): void {
  if (items.length === 0) return;
  if (deferredRecheckTimer) clearTimeout(deferredRecheckTimer);
  console.log(`[AdminSentinel] ${items.length} canal(is) aguardando re-sondagem fora da janela do cache negativo (52s).`);
  deferredRecheckTimer = setTimeout(() => {
    deferredRecheckTimer = null;
    processDeferredRechecks(items, skipPush, freshSince).catch((err) =>
      console.warn("[AdminSentinel] Falha na re-sondagem diferida:", err)
    );
  }, RECHECK_AFTER_NEGATIVE_CACHE_MS);
  deferredRecheckTimer.unref?.();
}

/**
 * Executa uma rodada completa de verificação (TV Ao Vivo, Bugs, Scrapers e Sistema)
 */
export async function runSentinelCheck(forcePush = false, skipPush = false, manual = false): Promise<SentinelStatus> {
  const now0 = Date.now();
  if (probingActive(now0)) {
    return getSentinelStatus();
  }
  if (isProbing) {
    // Watchdog (letra C): bateria travada além do teto não bloqueia o
    // Sentinela para sempre; a geração invalida o finally da bateria velha.
    console.warn(`[AdminSentinel] Watchdog: bateria anterior excedeu ${PROBING_MAX_MS / 60000} min — liberando isProbing.`);
  }
  const generation = ++probingGeneration;
  isProbing = true;
  probingStartedAt = now0;
  const now = now0;
  const recovered: RecoveredChannel[] = [];
  const deferred: DeferredRecheck[] = [];

  try {
    // Restaura o ciclo persistido antes de qualquer decisão: continuidade
    // através de restarts e coerência entre as instâncias #0/#1.
    await restoreCycleState();
    expireStaleAlerts(now);

    const db = getAdminDb();
    const liveChannels = getPublicLiveChannels();

    // =========================================================================
    // 1. VERIFICAÇÃO DE CANAIS DE TV AO VIVO
    // =========================================================================
    let blockedIds: string[] = [];
    let customServersMap: CustomServersMap = {};
    let blockedIdsLoaded = false;
    let blockedIdsError: string | null = null;

    if (db) {
      try {
        const settingsSnap = await readSystemSettingsDoc("live_channels");
        if (settingsSnap.exists) {
          const sData = settingsSnap.data;
          if (Array.isArray(sData?.blockedChannelIds)) blockedIds = sData.blockedChannelIds;
          if (sData?.customServers && typeof sData.customServers === "object") {
            customServersMap = sData.customServers;
          }
        }
        blockedIdsLoaded = true;
      } catch (e: any) {
        blockedIdsError = e?.message || String(e);
        console.warn("[AdminSentinel] Falha ao carregar configurações de canais no Firestore:", blockedIdsError);
      }
    } else {
      blockedIdsError = "Firebase Admin não inicializado (db = null)";
    }

    // Canais ocultados (incl. podados) e removidos do catálogo: episódio
    // encerrado, sem alerta fantasma.
    const activeChannelIds = new Set(liveChannels.map((c) => c.id));
    let ghostCleared = 0;
    for (const alertId of Array.from(activeAlerts.keys())) {
      if (!alertId.startsWith("channel:")) continue;
      const chId = alertId.substring("channel:".length);
      const chObj = liveChannels.find((c) => c.id === chId);
      // Bloqueado casa também por identidade do nome: rename do sync muda
      // o id e o canal bloqueado não ressuscita na sondagem/remoção.
      if ((chObj && isLiveChannelBlocked(chObj, blockedIds)) || blockedIds.includes(chId) || !activeChannelIds.has(chId)) {
        clearChannelEpisode(alertId);
        ghostCleared++;
      }
    }
    if (ghostCleared > 0) {
      console.log(`[AdminSentinel] ${ghostCleared} alerta(s) de canais ocultos/removidos resolvidos automaticamente.`);
    }

    if (!blockedIdsLoaded) {
      // Sem ler os ocultos, não testamos canais cegamente (enxame de falso
      // alerta). Alerta de sistema + TTL anti-fantasma cuidam do resto:
      // alertas de canal antigos expiram se a pausa durar demais.
      upsertAlert(
        {
          id: "system:sentinel_blocked_ids_unavailable",
          category: "system",
          title: "Sentinela não consegue ler canais ocultos",
          message: `Não foi possível ler system_settings/live_channels (${blockedIdsError}). Verifique as regras do Firestore. Verificação de canais de TV pausada até resolver.`,
          level: "warning",
          actionTab: "health",
          actionUrl: "/admin?tab=health",
          detectedAt: now,
          metadata: { error: blockedIdsError },
        },
        now
      );
      lastMonitoredCounts.channelsTotal = liveChannels.length;
    } else if (activeAlerts.has("system:sentinel_blocked_ids_unavailable")) {
      activeAlerts.delete("system:sentinel_blocked_ids_unavailable");
      notifiedState.delete("system:sentinel_blocked_ids_unavailable");
      console.log("[AdminSentinel] Leitura de canais ocultos restaurada.");
    }

    let visibleChannels = liveChannels.filter((ch) => !isLiveChannelBlocked(ch, blockedIds));
    if (blockedIdsLoaded && pruneConfig.autoRemove) {
      // Já confirmados persistidos (ex.: os 73 atuais no primeiro deploy):
      // re-sondagem fresca direcionada ANTES de remover — confirmação de
      // bateria anterior/restart não remove canal que já voltou. Quem
      // confirmar morto agora sai já no início, sem esperar a bateria
      // inteira nem botão; vivo/inconclusivo fica para a bateria normal.
      const sourceTotals = sourceTotalsOf(visibleChannels, customServersMap);
      const reprobeStartedAt = await reprobePersistedConfirmed({
        channels: visibleChannels,
        customServersMap,
        sourceTotals,
        recovered,
      });
      await runAutoRemoval({
        skipPush,
        sourceTotals,
        freshSince: reprobeStartedAt,
      });
      visibleChannels = visibleChannels.filter((ch) => !prunedRegistry.has(ch.id));
    }
    let providerDownDetected = false;
    let providerDownInfo: { name: string; error: string } | null = null;

    if (blockedIdsLoaded) {
      const CONCURRENCY = 3;
      const queue = [...visibleChannels];

      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
          while (queue.length > 0) {
            const ch = queue.shift();
            if (!ch) break;

            // Lista efetiva = a que o cliente toca (custom mesclado
            // com catálogo fresco), nunca a cópia custom crua.
            const servers = effectiveLiveServers(ch, customServersMap);
            const ref: ChannelRef = { id: ch.id, name: ch.name, servers };
            const alertId = `channel:${ch.id}`;

            // Sem alternativa sondável (nem embed): encerra episódio
            // (anti-fantasma) em vez de deixar alerta órfão — antes era
            // um `continue` silencioso. Embed-only é sondável.
            if (!servers.some((s) => s.url)) {
              applyChannelOutcome(
                ref,
                { online: false, unknown: true, statusCode: 0, error: "Sem servidor titular" },
                manual ? "manual" : "auto",
                Date.now(),
                recovered
              );
              continue;
            }

            if (
              providerDownDetected &&
              !servers.some((s) => s.url && (s.isEmbed || !s.url.startsWith("/api/iptv/")))
            ) {
              continue;
            }

            const probeRes = await probeChannelServers(servers, probeByteSignal, providerDownDetected, probeChannelOptions);

            if (probeRes.providerDown) {
              if (!providerDownDetected) {
                providerDownDetected = true;
                providerDownInfo = {
                  name: probeRes.providerName || "up.kiwi",
                  error: probeRes.error || "Indisponível",
                };
                upsertAlert(
                  {
                    id: "system:provider_down_xtream",
                    category: "system",
                    title: `🌐 Provedor ${providerDownInfo.name} indisponível`,
                    message: `${providerDownInfo.error}. Os canais que dependem deste provedor não podem ser testados até a recuperação automática. Não há ação manual necessária.`,
                    level: "error",
                    actionTab: "health",
                    actionUrl: "/admin?tab=health",
                    detectedAt: now,
                    metadata: {
                      provider: providerDownInfo.name,
                      error: probeRes.error,
                      affectedChannelsCount: visibleChannels.filter((c) =>
                        effectiveLiveServers(c, customServersMap).some((s) =>
                          s.url.startsWith("/api/iptv/")
                        )
                      ).length,
                    },
                  },
                  now
                );
                // Alertas individuais de canais Xtream saem de cena enquanto
                // o provedor está fora (episódio/detectedAt preservados).
                let clearedChannelAlerts = 0;
                for (const staleId of Array.from(activeAlerts.keys())) {
                  if (!staleId.startsWith("channel:")) continue;
                  const chId = staleId.substring("channel:".length);
                  const chObj = liveChannels.find((c) => c.id === chId);
                  if (
                    chObj &&
                    effectiveLiveServers(chObj, customServersMap).some((s) =>
                      s.url.startsWith("/api/iptv/")
                    )
                  ) {
                    activeAlerts.delete(staleId);
                    notifiedState.delete(staleId);
                    lastConclusiveDeadAt.delete(staleId);
                    clearedChannelAlerts++;
                  }
                }
                console.log(`[AdminSentinel] Provedor Xtream (${providerDownInfo.name}) indisponível. Pulando teste dos outros canais /api/iptv/. ${clearedChannelAlerts} alerta(s) de canal antigos foram limpos.`);
              }
              continue;
            }

            const mode = manual ? "manual" : "auto";
            const channelNow = Date.now();

            if (probeRes.online || probeRes.unknown || probeRes.inconclusive) {
              applyChannelOutcome(ref, probeRes, mode, channelNow, recovered);
              continue;
            }

            // Morto conclusivo nesta sondagem.
            if (manual) {
              applyChannelOutcome(ref, probeRes, mode, channelNow, recovered);
              continue;
            }

            // Janela do breaker de fonte: já houve falha real recente e o
            // resolver pode estar só bloqueando a fonte por 30 min. Não
            // confirma queda nova nem perpetua a existente (letra B).
            const lastReal = lastRealFailureAt.get(alertId) || 0;
            if (
              hasResolverNegativeCache(servers) &&
              lastReal > 0 &&
              channelNow - lastReal < SOURCE_BREAKER_WINDOW_MS &&
              ((channelConsecutiveFails.get(alertId) || 0) >= 1 || activeAlerts.has(alertId))
            ) {
              applyChannelOutcome(
                ref,
                { ...probeRes, inconclusive: true, reason: "breaker-fonte" },
                mode,
                channelNow,
                recovered
              );
              continue;
            }

            if (hasResolverNegativeCache(servers)) {
              // Re-sondagem diferida para fora do cache negativo de 45s;
              // o streak desta rodada só conta lá (letra B).
              if (!firstDetectedAt.has(alertId)) firstDetectedAt.set(alertId, channelNow);
              setSuspect(ref, probeRes, "aguardando-re-sondagem", channelNow);
              deferred.push({ ch: ref, firstResult: probeRes });
              continue;
            }

            // Canal direto (sem cache negativo): retentativa imediata.
            await new Promise((resolve) => setTimeout(resolve, 2500));
            const retryRes = await probeChannelServers(servers, probeByteSignal, providerDownDetected, probeChannelOptions);
            if (retryRes.online) {
              console.log(`[AdminSentinel] Canal ${ch.name} recuperado na retentativa (falso alarme evitado).`);
            }
            if (!retryRes.providerDown) {
              applyChannelOutcome(ref, retryRes, mode, Date.now(), recovered);
            }
          }
        })
      );

      const providerAlertKey = "system:provider_down_xtream";
      if (!providerDownDetected && activeAlerts.has(providerAlertKey)) {
        activeAlerts.delete(providerAlertKey);
        notifiedState.delete(providerAlertKey);
        console.log("[AdminSentinel] Provedor Xtream recuperado e online novamente.");
      }

      lastMonitoredCounts.channelsTotal = visibleChannels.length;
    }

    // =========================================================================
    // 2. BUGS PENDENTES
    // =========================================================================
    let pendingBugsCount = lastMonitoredCounts.pendingBugs;
    if (db) {
      try {
        // count() agregado (1 leitura/1000 entradas) + limit(1) p/ o
        // título: bateria a cada 20min lia todos os pendentes (quota).
        const pendingQuery = db.collection("bug_reports").where("status", "==", "pending");
        if (typeof pendingQuery.count === "function") {
          const countSnap = await pendingQuery.count().get();
          pendingBugsCount = Number(countSnap.data()?.count) || 0;
        } else {
          pendingBugsCount = (await pendingQuery.get()).size;
        }
        const bugAlertId = "bug:pending_reports";
        if (pendingBugsCount > 0) {
          let firstMediaTitle = "";
          const firstSnap = await pendingQuery.limit(1).get();
          firstSnap.forEach((doc: any) => {
            if (!firstMediaTitle && doc.data()?.mediaTitle) firstMediaTitle = doc.data().mediaTitle;
          });
          upsertAlert(
            {
              id: bugAlertId,
              category: "bug",
              title: `🐞 ${pendingBugsCount === 1 ? "Novo bug reportado por usuário!" : `${pendingBugsCount} bugs reportados aguardando análise!`}`,
              message: firstMediaTitle
                ? `Problema reportado em "${firstMediaTitle}". Toque para analisar no painel.`
                : `${pendingBugsCount} relatos de usuários aguardando resposta.`,
              level: "warning",
              actionTab: "bugs",
              actionUrl: "/admin?tab=bugs",
              detectedAt: now,
              metadata: { count: pendingBugsCount },
            },
            now
          );
        } else {
          activeAlerts.delete(bugAlertId);
          notifiedState.delete(bugAlertId);
          dismissals.delete(bugAlertId);
        }
      } catch (err: any) {
        console.warn("[AdminSentinel] Falha ao consultar bug_reports no Firestore:", err?.message);
      }
    }
    lastMonitoredCounts.pendingBugs = pendingBugsCount;

    // =========================================================================
    // 3. COOKIE DO ENCONTREI / SCRAPERS
    // =========================================================================
    try {
      const resolverStatus = getEncontreiResolverStatus();
      const cookieAlertId = "scraper:encontrei_cookie";
      const isCookieOk = resolverStatus.cookieConfigured && !resolverStatus.breakerActive;
      lastMonitoredCounts.cookieOk = isCookieOk;
      if (!isCookieOk) {
        upsertAlert(
          {
            id: cookieAlertId,
            category: "scraper",
            title: "🍪 Atenção: Cookie do Encontrei Expirado!",
            message: "O catálogo e links do Encontrei não estão respondendo. Atualize o cookie na aba Scrapers.",
            level: "error",
            actionTab: "health",
            actionUrl: "/admin?tab=health",
            detectedAt: now,
          },
          now
        );
      } else {
        activeAlerts.delete(cookieAlertId);
        notifiedState.delete(cookieAlertId);
        dismissals.delete(cookieAlertId);
      }
    } catch (err: any) {
      console.warn("[AdminSentinel] Falha ao verificar status do Encontrei resolver:", err?.message);
    }

    // =========================================================================
    // 3.2 DOMÍNIO DO VIZER — só descoberta (primário é o Encontrei):
    // troca de domínio/falha é warning, nunca erro de catálogo.
    // =========================================================================
    try {
      const vizerRes: any = await checkVizerHealth({ timeoutMs: 20000, phaseTimeoutMs: 14000 });
      const vizerAlertId = "scraper:vizer_domain";
      const isVizerOk = vizerRes.status === "ONLINE";
      const VIZER_FAILS_BEFORE_ALERT = 3;
      lastMonitoredCounts.vizerOk = isVizerOk;
      if (!isVizerOk) {
        const isDomainChange = Boolean(vizerRes.detectedNewDomain || vizerRes.error?.includes("redirecionou"));
        const newDomain = vizerRes.detectedNewDomain || "";
        // Manual ("Testar Agora") não conta p/ o streak: 3 cliques em 1
        // minuto não são 3 baterias de 20 min. Mudança de domínio alerta
        // na hora mesmo manual (fato, não oscilação).
        const nextStreak = manual
          ? (channelConsecutiveFails.get(vizerAlertId) || 0)
          : (channelConsecutiveFails.get(vizerAlertId) || 0) + 1;
        if (!manual) channelConsecutiveFails.set(vizerAlertId, nextStreak);
        if (isDomainChange || nextStreak >= VIZER_FAILS_BEFORE_ALERT) {
          upsertAlert(
            {
              id: vizerAlertId,
              category: "scraper",
              title: isDomainChange
                ? `🌐 Vizer redirecionou pra domínio não validado${newDomain ? `: ${newDomain}` : ""}`
                : "⚠️ Catálogo do Vizer Inacessível!",
              message: isDomainChange
                ? `O Vizer (só descoberta) redirecionou para ${newDomain || "um domínio novo"}, mas ele não passou na validação automática (listagem+busca) e não foi adotado. Migração válida é adotada sozinha, sem deploy; o catálogo primário Encontrei não é afetado.`
                : `O Vizer (só descoberta) falhou em ${nextStreak} verificações seguidas (${vizerRes.error || "Offline"}). O catálogo primário Encontrei e o acervo local continuam operando normalmente.`,
              level: "warning",
              actionTab: "health",
              actionUrl: "/admin?tab=health",
              detectedAt: now,
              metadata: { detectedNewDomain: newDomain, error: vizerRes.error, consecutiveFails: nextStreak },
            },
            now
          );
        }
      } else {
        activeAlerts.delete(vizerAlertId);
        channelConsecutiveFails.delete(vizerAlertId);
        notifiedState.delete(vizerAlertId);
        dismissals.delete(vizerAlertId);
      }
    } catch (err: any) {
      console.warn("[AdminSentinel] Falha ao verificar saúde do Vizer:", err?.message);
    }

    // =========================================================================
    // 3.3 CATÁLOGOS EM MEMÓRIA (vazio = arquivo ausente/corrompido).
    // Encontrei é o primário: vazio é erro. Vizer é só descoberta: warning.
    // =========================================================================
    try {
      const encCatAlertId = "system:encontrei_catalog_empty";
      const encCat = getEncontreiCatalogStatus();
      if (encCat.movies === 0 && encCat.episodes === 0) {
        upsertAlert(
          {
            id: encCatAlertId,
            category: "system",
            title: "📂 Catálogo primário Encontrei está vazio na memória!",
            message:
              "O catálogo primário Encontrei carregou 0 filmes e 0 episódios — provável arquivo .db/.json ausente ou corrompido. Verifique deploy e o data/ da VPS.",
            level: "error",
            actionTab: "health",
            actionUrl: "/admin?tab=health",
            detectedAt: now,
            metadata: { movies: encCat.movies, episodes: encCat.episodes, series: encCat.series },
          },
          now
        );
      } else {
        activeAlerts.delete(encCatAlertId);
        notifiedState.delete(encCatAlertId);
        dismissals.delete(encCatAlertId);
      }
      const vizerCatAlertId = "system:vizer_catalog_empty";
      const cat = getVizerCatalogStatus();
      const isEmpty = cat.movies === 0 && cat.episodes === 0;
      if (isEmpty) {
        upsertAlert(
          {
            id: vizerCatAlertId,
            category: "system",
            title: "📂 Catálogo de descoberta Vizer está vazio na memória",
            message:
              "O catálogo de descoberta Vizer carregou 0 filmes e 0 episódios — provável arquivo .db/.json ausente ou corrompido. O primário Encontrei segue operando; só estreia/episódio fundo fica sem descoberta.",
            level: "warning",
            actionTab: "health",
            actionUrl: "/admin?tab=health",
            detectedAt: now,
            metadata: { movies: cat.movies, episodes: cat.episodes, series: cat.series },
          },
          now
        );
      } else {
        activeAlerts.delete(vizerCatAlertId);
        notifiedState.delete(vizerCatAlertId);
        dismissals.delete(vizerCatAlertId);
      }
    } catch (err: any) {
      console.warn("[AdminSentinel] Falha ao checar catálogos em memória:", err?.message);
    }

    // =========================================================================
    // 3.4 SAÚDE DO CLIENTE (telemetria agregada de plays — letra I)
    // Alerta só em degradação real: amostra mínima, limiar alto e play
    // recente (evaluatePlayDegradation). Push deduplicado pela assinatura
    // kind+nível; recuperação limpa alerta e assinatura (episódio novo
    // alerta de novo). Sem plays suficientes = silêncio, nunca chute.
    // =========================================================================
    try {
      await refreshPlayTelemetryShared(true);
      const playHealth = getPlayHealthStatus();
      const degradation = evaluatePlayDegradation(playHealth, Date.now());
      const degradationAlertId = "system:play_degradation";
      if (degradation) {
        upsertAlert(
          {
            id: degradationAlertId,
            category: "system",
            title:
              degradation.kind === "slow_start"
                ? "🐢 Plays demorando muito pra tocar"
                : "🎬 Muitos plays não estão tocando",
            message: degradation.message,
            level: degradation.level,
            actionTab: "health",
            actionUrl: "/admin?tab=health",
            detectedAt: now,
            metadata: {
              degradationKind: degradation.kind,
              plays: playHealth.plays,
              failureRate: playHealth.failureRate,
              avgStartSec: playHealth.avgStartSec,
              worstServer: playHealth.worstServer?.key || null,
            },
          },
          now
        );
      } else if (activeAlerts.has(degradationAlertId)) {
        activeAlerts.delete(degradationAlertId);
        notifiedState.delete(degradationAlertId);
        dismissals.delete(degradationAlertId);
        console.log("[AdminSentinel] Saúde do cliente recuperada (plays tocando normal).");
      }
      // Smoke pós-deploy: converge o alerta na primária a partir do
      // resultado compartilhado (report pode ter caído na secundária).
      // Só smoke recente (<2h, TTL do alerta) mantém o episódio vivo.
      const lastSmoke = playHealth.lastSmoke;
      if (lastSmoke && Date.now() - lastSmoke.at <= ALERT_TTL_MS) {
        applySmokeResultAlert(lastSmoke);
      }
    } catch (err: any) {
      console.warn("[AdminSentinel] Falha ao avaliar saúde do cliente:", err?.message);
    }

    // =========================================================================
    // 4. PUSH (resumo + mudança de estado) E PODA
    // =========================================================================
    if (blockedIdsLoaded) {
      // Fim da bateria: só remove quem esta bateria sondou e confirmou
      // morto (freshSince = início da bateria). Confirmado antigo que
      // ficou inconclusivo/sem sondagem agora não sai por confirmação
      // velha; os diferidos decidem na re-sondagem fora do cache.
      await runAutoRemoval({
        skipPush,
        // Totais sem os já removidos nesta bateria: eles entram via
        // recentlyRemovedBySource; contar nos dois diluía a guarda
        // anti-catástrofe (denominador inflado) e furava o anti-tranches.
        sourceTotals: sourceTotalsOf(
          visibleChannels.filter((ch) => !prunedRegistry.has(ch.id)),
          customServersMap
        ),
        freshSince: now0,
      });
    }
    await dispatchPushes({ forcePush, skipPush, recovered });
    if (!manual) await runPruneSweep(skipPush, now0);

    const adminTokens = await getAdminPushTokens();
    lastMonitoredCounts.activeAdmins = adminTokens.length;
    // "Última verificação" do painel é a hora em que a bateria TERMINOU,
    // manual ou automática: antes a manual não atualizava o relógio e o
    // "Testar Agora" parecia não ter feito nada (horário congelado). Quem
    // não conta para o ciclo de 20 min é o streak/dupla verificação
    // (applyChannelOutcome), não o timestamp exibido.
    lastCheckTime = Date.now();
  } catch (err: any) {
    console.error("[AdminSentinel] Erro inesperado durante verificação do Sentinela:", err);
  } finally {
    if (generation === probingGeneration) isProbing = false;
    persistCycleState().catch(() => undefined);
  }

  if (!manual && deferred.length > 0) scheduleDeferredRechecks(deferred, skipPush, now0);
  return getSentinelStatus();
}

// =========================================================================
// CHECK-NOW ENTRE INSTÂNCIAS (letra D)
// NÃO-BLOQUEANTE nas duas instâncias: a bateria sonda centenas de canais
// (concorrência 3) e leva bem mais que o timeout de socket do Node (30s),
// o proxy_read_timeout padrão do nginx (60s) e a antiga espera de 45s da
// secundária — segurar a requisição aberta fazia o "Testar Agora" morrer
// no caminho e o painel ficar com o status/horário velhos. Agora a rota
// dispara/solicita e responde na hora com pending=true; o painel acompanha
// pelo polling de status até lastCheckTime avançar (snapshot gravado no
// fim da bateria). Na secundária a solicitação vai no doc do ciclo e a
// primária a executa no poll de 15s — nunca inventa resultado local.
// =========================================================================

export interface SentinelCheckRequestResult {
  status: SentinelStatus;
  checkNow: {
    accepted: boolean;
    pending: boolean;
    message: string;
    instance: string;
    isPrimary: boolean;
  };
}

export async function requestSentinelCheck(forcePush = false): Promise<SentinelCheckRequestResult> {
  if (isPrimaryInstance()) {
    const alreadyProbing = probingActive();
    if (!alreadyProbing) {
      // Dispara sem aguardar: runSentinelCheck marca isProbing de forma
      // síncrona no início, então o status abaixo já reflete a bateria.
      runSentinelCheck(forcePush, !forcePush, true).catch((err) =>
        console.warn("[AdminSentinel] Falha na verificação manual:", err)
      );
    }
    return {
      status: getSentinelStatus(),
      checkNow: {
        accepted: true,
        pending: true,
        message: alreadyProbing
          ? "Já há uma verificação em andamento; o painel atualiza ao concluir."
          : "Verificação manual iniciada; o painel atualiza ao concluir.",
        instance: sentinelInstanceId(),
        isPrimary: true,
      },
    };
  }

  const db = getAdminDb();
  if (!db) {
    return {
      status: await getSentinelStatusShared(),
      checkNow: {
        accepted: false,
        pending: false,
        message: "Instância secundária sem Firestore: não é possível solicitar verificação à primária.",
        instance: sentinelInstanceId(),
        isPrimary: false,
      },
    };
  }

  const requestedAt = Date.now();
  await updateSharedField("checkRequest", () => ({
    id: `check_${requestedAt}`,
    requestedAt,
    forcePush,
    requestedByInstance: sentinelInstanceId(),
  }));

  // Sem espera bloqueante: a primária executa ao receber (listener) e grava o
  // snapshot ao fim da bateria; o painel acompanha pelo status.
  return {
    status: await getSentinelStatusShared(),
    checkNow: {
      accepted: true,
      pending: true,
      message: "Verificação solicitada à instância primária; o painel atualiza ao concluir.",
      instance: sentinelInstanceId(),
      isPrimary: false,
    },
  };
}

async function handleCheckRequestData(data: any): Promise<void> {
  if (!isPrimaryInstance() || probingActive()) return;
  const request = data?.checkRequest;
  if (!request || typeof request.requestedAt !== "number") return;
  if (request.requestedAt <= lastHandledCheckRequestAt) return;
  if (typeof request.fulfilledAt === "number" && request.fulfilledAt >= request.requestedAt) {
    lastHandledCheckRequestAt = request.requestedAt;
    return;
  }
  lastHandledCheckRequestAt = request.requestedAt;
  console.log("[AdminSentinel] Executando verificação manual solicitada pela instância secundária.");
  await runSentinelCheck(request.forcePush === true, request.forcePush !== true, true);
  await updateSharedField("checkRequest", (current) => ({
    ...(current || {}),
    fulfilledAt: Date.now(),
  }));
}

async function pollCheckRequests(): Promise<void> {
  if (!isPrimaryInstance() || probingActive()) return;
  await handleCheckRequestData(await readCycleDoc(true));
}

// Listener do doc do ciclo na primária: check-now da secundária chega na
// hora sem poll de leitura (era 1 leitura/15s = 5.760/dia). Erro do
// listener (ex.: quota) agenda religar em 10min — nunca loop de retry —
// e o poll de fallback (5min) cobre o intervalo.
let cycleListenerActive = false;
function startCycleDocListener(): void {
  if (cycleListenerActive || !isPrimaryInstance()) return;
  const db = getAdminDb();
  if (!db) return;
  try {
    cycleListenerActive = true;
    const unsubscribe = db
      .collection("system_settings")
      .doc(SENTINEL_CYCLE_DOC)
      .onSnapshot(
        (snap: any) => {
          const data = snap?.exists ? snap.data() || {} : {};
          cycleDocCache.prime(SENTINEL_CYCLE_DOC, snap?.exists ? data : null);
          handleCheckRequestData(data).catch((err) =>
            console.warn("[AdminSentinel] Falha ao tratar check-now do listener:", err),
          );
        },
        (err: any) => {
          cycleListenerActive = false;
          try { unsubscribe?.(); } catch { /* já morto */ }
          console.warn("[AdminSentinel] Listener do ciclo caiu (religa em 10min):", err?.message || err);
          const retry = setTimeout(startCycleDocListener, 10 * 60 * 1000);
          retry.unref?.();
        },
      );
  } catch (err: any) {
    cycleListenerActive = false;
    console.warn("[AdminSentinel] Falha ao assinar doc do ciclo:", err?.message || err);
  }
}

/**
 * Inicializa o daemon Sentinela na inicialização do servidor (executa a cada 20 min)
 */
export function startAdminSentinel(): void {
  // Em modo cluster PM2, apenas a instância principal (#0) executa o daemon
  const instance = process.env.NODE_APP_INSTANCE;
  if (instance !== undefined && instance !== "0") {
    console.log(`[AdminSentinel] Instância de cluster secundária (#${instance}). Daemon em segundo plano desativado; status/check-now usam o estado compartilhado da primária.`);
    return;
  }

  console.log("[AdminSentinel] Iniciando daemon do Guardião de Alertas e Monitoramento (instância primária)...");

  // Primeira verificação após 45 segundos: caches frios no boot populam o
  // painel mas não disparam push. O restoreCycleState() interno traz de
  // volta do Firestore os streaks/anti-spam salvos antes da última parada,
  // então o restart NÃO reseta o ciclo de 20 min nem a dupla verificação.
  setTimeout(() => {
    runSentinelCheck(false, true).catch((err) => console.warn("[AdminSentinel] Falha na verificação inicial:", err));
  }, 45000);

  // Baterias automáticas a cada 20 minutos (CHECK_INTERVAL_MS do módulo):
  // testam TODOS os canais visíveis e um canal só gera push se falhar em 2
  // baterias seguidas — erro na 1ª + erro na 2ª, 20 min depois (podem ser
  // erros diferentes). Este setInterval vive no processo do servidor: nada
  // do navegador (abrir/fechar/recarregar painel) o reinicia ou adianta.
  setInterval(() => {
    runSentinelCheck(false, false).catch((err) => console.warn("[AdminSentinel] Falha na verificação periódica:", err));
  }, CHECK_INTERVAL_MS);

  // Solicitações de verificação manual vindas da instância secundária:
  // listener em tempo real; poll de 5min só como fallback sem listener
  // (o poll de 15s lia o Firestore 5.760x/dia e ajudou a estourar a quota).
  startCycleDocListener();
  const pollTimer = setInterval(() => {
    if (cycleListenerActive) return;
    pollCheckRequests().catch((err) => console.warn("[AdminSentinel] Falha no poll de check-now:", err));
  }, 5 * 60 * 1000);
  pollTimer.unref?.();
}
