/**
 * Lógica pura do Sentinela (Byte): agrupamento de alertas de canal por
 * fonte/base, badge, dispensa, expiração anti-fantasma e assinatura de
 * estado para re-notificação só em mudança. Sem I/O — testável isolado.
 * O estado e os efeitos (Firestore, push, probe) vivem em adminSentinel.ts.
 */

export interface SentinelAlertLike {
  id: string;
  category: string;
  level: string;
  title: string;
  message: string;
  detectedAt: number;
  metadata?: Record<string, any>;
}

export interface ChannelAlertGroup {
  /** Chave da fonte/base (ex.: "saimo-externo", "host:cdn.exemplo.com"). */
  key: string;
  /** Rótulo humano (ex.: "Saimo (catálogo externo)"). */
  label: string;
  count: number;
  alertIds: string[];
  channelIds: string[];
  /** statusCode -> quantidade de canais (para filtro/resumo no painel). */
  statusCodes: Record<string, number>;
  /** detectedAt mais antigo do grupo (queda mais velha). */
  oldestDetectedAt: number;
  /** lastSeenAt mais recente do grupo. */
  lastSeenAt: number;
}

export interface SentinelBadge {
  /** Canais fora do ar visíveis (não dispensados). */
  channelsDown: number;
  /** Grupos de fonte/base com canais fora. */
  channelGroups: number;
  /** Alertas que não são de canal (bugs, scrapers, sistema). */
  otherAlerts: number;
  /** Total de itens que o badge representa (canais + outros). */
  total: number;
  /** Canais fora mas dispensados pelo admin (fora do badge). */
  dismissedDown: number;
}

/** Agrupa alertas de canal (category "tv", id "channel:<id>") por fonte/base. */
export function groupChannelAlerts(alerts: SentinelAlertLike[]): ChannelAlertGroup[] {
  const groups = new Map<string, ChannelAlertGroup>();
  for (const alert of alerts) {
    if (alert.category !== "tv" || !alert.id.startsWith("channel:")) continue;
    const meta = alert.metadata || {};
    const key = typeof meta.source === "string" && meta.source ? meta.source : "outra";
    const label = typeof meta.sourceLabel === "string" && meta.sourceLabel ? meta.sourceLabel : key;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label,
        count: 0,
        alertIds: [],
        channelIds: [],
        statusCodes: {},
        oldestDetectedAt: alert.detectedAt,
        lastSeenAt: 0,
      };
      groups.set(key, group);
    }
    group.count++;
    group.alertIds.push(alert.id);
    const channelId =
      typeof meta.channelId === "string" && meta.channelId
        ? meta.channelId
        : alert.id.substring("channel:".length);
    group.channelIds.push(channelId);
    const code = meta.statusCode != null ? String(meta.statusCode) : "sem-codigo";
    group.statusCodes[code] = (group.statusCodes[code] || 0) + 1;
    if (alert.detectedAt < group.oldestDetectedAt) group.oldestDetectedAt = alert.detectedAt;
    const lastSeen = typeof meta.lastSeenAt === "number" ? meta.lastSeenAt : alert.detectedAt;
    if (lastSeen > group.lastSeenAt) group.lastSeenAt = lastSeen;
  }
  // Maior grupo primeiro; empate pelo mais antigo (mais urgente).
  return Array.from(groups.values()).sort(
    (a, b) => b.count - a.count || a.oldestDetectedAt - b.oldestDetectedAt
  );
}

export function sentinelBadge(visibleAlerts: SentinelAlertLike[], dismissedDown = 0): SentinelBadge {
  const channelAlerts = visibleAlerts.filter(
    (a) => a.category === "tv" && a.id.startsWith("channel:")
  );
  const groups = groupChannelAlerts(visibleAlerts);
  const otherAlerts = visibleAlerts.length - channelAlerts.length;
  return {
    channelsDown: channelAlerts.length,
    channelGroups: groups.length,
    otherAlerts,
    total: visibleAlerts.length,
    dismissedDown,
  };
}

/**
 * Dispensa de alerta (letra E). Semântica definida:
 *  - Dispensado vale para o EPISÓDIO atual da queda (episodeDetectedAt =
 *    detectedAt original do alerta). Enquanto o canal continuar fora no
 *    mesmo episódio, o alerta não ressuscita no próximo ciclo nem após
 *    restart (a dispensa é persistida).
 *  - Se o canal VOLTAR (online) a dispensa é apagada: se cair de novo, é
 *    episódio novo (detectedAt novo) e alerta normalmente.
 *  - Opcionalmente `until` limita a dispensa a X dias: vencido o prazo com
 *    o canal ainda fora, o alerta reaparece (e pode ser dispensado de novo).
 */
export interface AlertDismissal {
  dismissedAt: number;
  episodeDetectedAt: number;
  until?: number;
  by?: string;
}

export function isDismissalActive(
  dismissal: AlertDismissal | undefined | null,
  alert: SentinelAlertLike,
  now: number
): boolean {
  if (!dismissal) return false;
  if (dismissal.episodeDetectedAt !== alert.detectedAt) return false; // episódio novo
  if (typeof dismissal.until === "number" && now >= dismissal.until) return false; // prazo vencido
  return true;
}

/**
 * Anti-fantasma (letra C): alerta não re-confirmado dentro do TTL expira.
 * Cobre Sentinela pausado, canal que parou de ser sondado e alerta órfão
 * de restart. lastSeenAt é atualizado a cada bateria que re-confirma.
 */
export function isAlertExpired(alert: SentinelAlertLike, now: number, ttlMs: number): boolean {
  const lastSeen =
    typeof alert.metadata?.lastSeenAt === "number" ? alert.metadata.lastSeenAt : alert.detectedAt;
  return now - lastSeen > ttlMs;
}

/**
 * Assinatura de estado para push (letra E): re-notifica só quando o estado
 * muda de verdade — episódio novo é tratado apagando a assinatura na
 * recuperação; aqui entram nível e os campos que mudam o significado
 * (contagem de bugs, domínio novo do Vizer, provedor). statusCode de canal
 * NÃO entra: 404 -> 502 no mesmo episódio não é notícia nova.
 */
/**
 * Remoção imediata de canais mortos ("remover agora", pedido do dono):
 * seleciona SÓ alertas de canal com queda CONFIRMADA (dupla bateria —
 * presença em confirmedDownSince). Suspeito/inconclusivo (403/timeout,
 * que nem vira alerta) e alerta sem confirmação registrada nunca entram.
 * Escopo opcional por fonte/grupo e/ou channelIds; sem escopo, todos os
 * confirmados visíveis. Canal já removido/podado é pulado (idempotente).
 */
export interface PruneNowTarget {
  alert: SentinelAlertLike;
  channelId: string;
  downSince: number;
}

export function selectPruneNowTargets(
  alerts: SentinelAlertLike[],
  confirmedDownSince: Map<string, number> | Record<string, number> | null | undefined,
  opts: { source?: string; channelIds?: string[]; alreadyPrunedIds?: Iterable<string> } = {}
): PruneNowTarget[] {
  const confirmed = (alertId: string): number | undefined => {
    if (!confirmedDownSince) return undefined;
    const value =
      confirmedDownSince instanceof Map
        ? confirmedDownSince.get(alertId)
        : confirmedDownSince[alertId];
    return typeof value === "number" && value > 0 ? value : undefined;
  };
  const wantedIds =
    Array.isArray(opts.channelIds) && opts.channelIds.length > 0
      ? new Set(opts.channelIds)
      : null;
  const alreadyPruned = new Set(opts.alreadyPrunedIds || []);
  const seen = new Set<string>();
  const targets: PruneNowTarget[] = [];
  for (const alert of alerts) {
    if (alert.category !== "tv" || !alert.id.startsWith("channel:")) continue;
    const downSince = confirmed(alert.id);
    if (downSince === undefined) continue; // sem dupla bateria: não remove
    const meta = alert.metadata || {};
    const channelId =
      typeof meta.channelId === "string" && meta.channelId
        ? meta.channelId
        : alert.id.substring("channel:".length);
    if (!channelId || seen.has(channelId) || alreadyPruned.has(channelId)) continue;
    if (opts.source && (meta.source || "outra") !== opts.source) continue;
    if (wantedIds && !wantedIds.has(channelId)) continue;
    seen.add(channelId);
    targets.push({ alert, channelId, downSince });
  }
  return targets;
}

export function alertStateSignature(alert: SentinelAlertLike): string {
  const meta = alert.metadata || {};
  const parts = [alert.category, alert.level];
  if (alert.id === "bug:pending_reports") parts.push(`count:${meta.count ?? "?"}`);
  if (typeof meta.detectedNewDomain === "string" && meta.detectedNewDomain) {
    parts.push(`domain:${meta.detectedNewDomain}`);
  }
  if (typeof meta.provider === "string" && meta.provider) parts.push(`provider:${meta.provider}`);
  return parts.join("|");
}
