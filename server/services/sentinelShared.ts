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

/**
 * Remoção AUTOMÁTICA de canal morto confirmado (pedido do dono: canal
 * offline que não presta mais sai logo, sem botão e sem esperar poda).
 * Mesmo critério do prune-now (dupla bateria via confirmedDownSince;
 * suspeito/inconclusivo 403/timeout nunca entra), com guarda contra
 * catástrofe: se uma fonte/base com pelo menos
 * AUTO_REMOVE_SOURCE_MIN_CHANNELS canais tem >= 80% deles confirmados
 * fora na mesma bateria, isso é queda DA FONTE (resolver/upstream), não
 * 80% de canais mortos independentes — a fonte é SEGURADA (heldSources),
 * gera alerta agregado e nada dela é removido em massa até a proporção
 * cair. Caso atual do dono (72 de ~328 do catálogo Saimo ≈ 22%) fica bem
 * abaixo do limiar e é removido normalmente. Fonte pequena (<10 canais)
 * nunca é segurada: 1 canal de fonte dinâmica morto sai como os outros.
 * Teto por bateria evita esvaziar o catálogo num erro de probe em massa;
 * o excedente (mais antigos primeiro) sai na bateria seguinte.
 */
export const AUTO_REMOVE_SOURCE_MIN_CHANNELS = 10;
export const AUTO_REMOVE_SOURCE_HELD_RATIO = 0.8;
export const AUTO_REMOVE_MAX_PER_BATTERY = 100;
/**
 * Janela da guarda anti-tranches: remoções automáticas recentes da mesma
 * fonte entram no numerador E no denominador. Sem isso, uma queda de
 * fonte era esvaziada aos poucos — cada bateria removia <80% do que
 * RESTAVA (79 de 100, depois 16 de 21, …) sem nunca disparar a guarda.
 */
export const AUTO_REMOVE_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface AutoRemovalHeldSource {
  source: string;
  sourceLabel: string;
  /** Confirmados fora agora + removidos recentes da janela. */
  confirmedDown: number;
  /** Visíveis agora + removidos recentes da janela. */
  total: number;
  ratio: number;
  /** Removidos automáticos recentes incluídos na conta (anti-tranches). */
  recentRemoved?: number;
}

export interface AutoRemovalSelection {
  targets: PruneNowTarget[];
  heldSources: AutoRemovalHeldSource[];
  /** Confirmados além do teto da bateria (saem na próxima). */
  deferred: number;
  /** Confirmados sem re-sondagem fresca nesta bateria (não removidos). */
  deferredStale: number;
}

export function selectAutoRemovalTargets(
  alerts: SentinelAlertLike[],
  confirmedDownSince: Map<string, number> | Record<string, number> | null | undefined,
  opts: {
    /** Total de canais visíveis por fonte/base (denominador da guarda). */
    sourceTotals?: Record<string, number>;
    alreadyPrunedIds?: Iterable<string>;
    maxPerBattery?: number;
    /**
     * Alertas dispensados pelo admin (dispensa ativa no episódio): a
     * remoção automática NÃO passa por cima da dispensa — mesmo critério
     * da poda por prazo. (O prune-now manual continua sendo ação
     * explícita do admin e não usa esta seleção.)
     */
    dismissedAlertIds?: Iterable<string>;
    /**
     * Remoções automáticas recentes por fonte (janela
     * AUTO_REMOVE_RECENT_WINDOW_MS): entram no numerador e no
     * denominador da guarda, impedindo esvaziar a fonte em tranches.
     */
    recentlyRemovedBySource?: Record<string, number>;
    /**
     * Quando fornecido, só remove quem foi re-sondado e confirmado morto
     * NESTA bateria (alertIds frescos). Confirmação persistida de
     * bateria anterior/restart sem re-sondagem fresca nunca remove —
     * o canal pode ter voltado enquanto o Sentinela estava fora.
     * A guarda anti-catástrofe continua olhando TODOS os confirmados.
     */
    freshAlertIds?: Iterable<string>;
  } = {}
): AutoRemovalSelection {
  const dismissed = new Set(opts.dismissedAlertIds || []);
  const allConfirmed = selectPruneNowTargets(alerts, confirmedDownSince, {
    alreadyPrunedIds: opts.alreadyPrunedIds,
  });
  // A GUARDA olha todos os confirmados (inclusive dispensados): dispensar
  // alerta não pode esconder queda de fonte do cálculo anti-catástrofe.
  // Só a REMOÇÃO respeita a dispensa.
  const all = allConfirmed.filter((t) => !dismissed.has(t.alert.id));
  const totals = opts.sourceTotals || {};
  const recent = opts.recentlyRemovedBySource || {};
  const bySource = new Map<string, PruneNowTarget[]>();
  for (const target of allConfirmed) {
    const source = target.alert.metadata?.source || "outra";
    const list = bySource.get(source) || [];
    list.push(target);
    bySource.set(source, list);
  }
  const heldSources: AutoRemovalHeldSource[] = [];
  const held = new Set<string>();
  // forEach (não for-of em entries()): iterador de Map rebaixado sem
  // downlevelIteration vira loop por índice e nunca executa — a guarda
  // precisa segurar em qualquer alvo de transpilação.
  bySource.forEach((list, source) => {
    const recentRemoved = Math.max(0, Math.floor(recent[source] || 0));
    const knownTotal = totals[source] || 0;
    const total = knownTotal + recentRemoved;
    const confirmedDown = list.length + recentRemoved;
    // Denominador desconhecido (fonte fora do mapa de totais) com >=10
    // confirmados: não dá pra provar que é <80% — segura em vez de
    // remover no escuro.
    const unknownDenominator = knownTotal === 0 && confirmedDown >= AUTO_REMOVE_SOURCE_MIN_CHANNELS;
    if (unknownDenominator || (total >= AUTO_REMOVE_SOURCE_MIN_CHANNELS && confirmedDown / total >= AUTO_REMOVE_SOURCE_HELD_RATIO)) {
      held.add(source);
      heldSources.push({
        source,
        sourceLabel: list[0].alert.metadata?.sourceLabel || source,
        confirmedDown,
        total: Math.max(total, confirmedDown),
        ratio: total > 0 ? confirmedDown / total : 1,
        ...(recentRemoved > 0 ? { recentRemoved } : {}),
      });
    }
  });
  const eligible = all
    .filter((t) => !held.has(t.alert.metadata?.source || "outra"))
    .sort((a, b) => a.downSince - b.downSince);
  const fresh = opts.freshAlertIds ? new Set(opts.freshAlertIds) : null;
  const freshEligible = fresh ? eligible.filter((t) => fresh.has(t.alert.id)) : eligible;
  const max =
    typeof opts.maxPerBattery === "number" && opts.maxPerBattery > 0
      ? Math.floor(opts.maxPerBattery)
      : AUTO_REMOVE_MAX_PER_BATTERY;
  return {
    targets: freshEligible.slice(0, max),
    heldSources,
    deferred: Math.max(0, freshEligible.length - max),
    deferredStale: eligible.length - freshEligible.length,
  };
}

export function alertStateSignature(alert: SentinelAlertLike): string {
  const meta = alert.metadata || {};
  const parts = [alert.category, alert.level];
  if (alert.id === "bug:pending_reports") parts.push(`count:${meta.count ?? "?"}`);
  if (typeof meta.detectedNewDomain === "string" && meta.detectedNewDomain) {
    parts.push(`domain:${meta.detectedNewDomain}`);
  }
  if (typeof meta.provider === "string" && meta.provider) parts.push(`provider:${meta.provider}`);
  // Saúde do cliente: re-notifica só se o TIPO de degradação mudar
  // (failure_rate -> slow_start) ou o nível escalar — não a cada bateria
  // com a taxa oscilando 31% -> 33%.
  if (typeof meta.degradationKind === "string" && meta.degradationKind) {
    parts.push(`degradation:${meta.degradationKind}`);
  }
  // Smoke pós-deploy: mesma release falhando de novo não re-pusha;
  // release nova falhando é episódio novo e notifica.
  if (typeof meta.smokeRelease === "string" && meta.smokeRelease) {
    parts.push(`smoke:${meta.smokeRelease}`);
  }
  return parts.join("|");
}
