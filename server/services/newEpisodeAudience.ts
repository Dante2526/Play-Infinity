/**
 * newEpisodeAudience.ts — audiência DIRECIONADA do push de episódio
 * novo (item 8), lógica pura sem Firestore/rede.
 *
 * Regra: só recebe quem favorita OU assiste a série, e não desligou
 * a preferência. Nunca broadcast: o catalogWatcher consulta por
 * array-contains (`favoritos` legado + `seriesAssistindo` novo) e
 * esta seleção ainda confere cada documento antes de coletar token
 * (defesa em profundidade contra doc desatualizado/índice velho).
 *
 * Retrocompatível: campo de preferência ausente = ligado
 * (comportamento histórico); `seriesAssistindo` ausente = só
 * favoritos, como antes.
 */

/** Extrai tokens FCM de um doc (legado `fcmToken` + `fcmTokens`). */
export function extractFcmTokens(data: any): string[] {
  const tokens = new Set<string>();
  if (!data || typeof data !== "object") return [];
  if (typeof data.fcmToken === "string" && data.fcmToken.trim()) {
    tokens.add(data.fcmToken.trim());
  }
  if (Array.isArray(data.fcmTokens)) {
    for (const t of data.fcmTokens) {
      if (typeof t === "string" && t.trim()) tokens.add(t.trim());
    }
  }
  return [...tokens];
}

/** Preferência de episódio novo: ausente = ligado; só `false`
 *  explícito (campo direto ou aninhado) desliga. */
export function wantsNewEpisodePush(data: any): boolean {
  if (!data || typeof data !== "object") return false;
  // Quem negou/dispensou notificações explicitamente não recebe, mesmo
  // com token velho no doc (token nativo é salvo até sem permissão).
  // Campo ausente (doc legado) segue ligado, como antes.
  if (data.notifPermission === "denied" || data.notifPermission === "dismissed") return false;
  if (data.notifNovoEpisodio === false) return false;
  if (data.preferencias && data.preferencias.notifNovoEpisodio === false) {
    return false;
  }
  if (data.offlinePrefs && data.offlinePrefs.newEpisodePush === false) {
    return false;
  }
  return true;
}

function idListContains(list: unknown, tmdbId: number): boolean {
  if (!Array.isArray(list)) return false;
  return list.some((entry) => Number(entry) === tmdbId);
}

/**
 * O usuário assiste/favorita esta série? Fontes, todas já existentes
 * no doc: `favoritos`, `seriesAssistindo` (novo, opcional),
 * `historicoReproducao` (chaves `series:{id}` / `series:{id}:sXeY`
 * ou itens com tmdbId/id de série) e `episodiosAssistidos`
 * (chaves `{id}_sXeY` verdadeiras).
 */
export function userWatchesSeries(data: any, tmdbId: number): boolean {
  if (!data || typeof data !== "object" || !(tmdbId > 0)) return false;
  if (idListContains(data.favoritos, tmdbId)) return true;
  if (idListContains(data.favorites, tmdbId)) return true;
  if (idListContains(data.seriesAssistindo, tmdbId)) return true;

  const history = data.historicoReproducao;
  if (history && typeof history === "object") {
    for (const [key, item] of Object.entries(history as Record<string, any>)) {
      if (key === `series:${tmdbId}` || key.startsWith(`series:${tmdbId}:`)) {
        return true;
      }
      if (item && typeof item === "object") {
        const type = String(item.type || item.mediaType || "").toLowerCase();
        if (
          (type === "series" || type === "tv") &&
          Number(item.tmdbId ?? item.id) === tmdbId
        ) {
          return true;
        }
      }
    }
  }

  const watched = data.episodiosAssistidos || data.watchedEpisodes;
  if (watched && typeof watched === "object") {
    const prefix = `${tmdbId}_s`;
    for (const [key, value] of Object.entries(watched as Record<string, any>)) {
      if (value === true && key.startsWith(prefix) && /_e\d+$/.test(key)) {
        return true;
      }
    }
  }
  return false;
}

export interface NewEpisodeRecipients {
  /** Tokens únicos, prontos para multicast em lotes. */
  tokens: string[];
  /** Contadores agregados p/ log — nenhum id/token pessoal. */
  eligibleUsers: number;
  skippedByPref: number;
  skippedNotWatching: number;
}

/**
 * Seleciona destinatários a partir dos docs candidatos (já filtrados
 * por array-contains no Firestore). Dedupe por documento e por
 * token: quem favorita E assiste recebe uma vez só.
 */
export function selectNewEpisodeRecipients(
  docs: Array<{ id: string; data: any }>,
  tmdbId: number,
): NewEpisodeRecipients {
  const seenDocs = new Set<string>();
  const tokens = new Set<string>();
  let eligibleUsers = 0;
  let skippedByPref = 0;
  let skippedNotWatching = 0;
  for (const docSnap of docs || []) {
    if (!docSnap || seenDocs.has(docSnap.id)) continue;
    seenDocs.add(docSnap.id);
    if (!userWatchesSeries(docSnap.data, tmdbId)) {
      skippedNotWatching++;
      continue;
    }
    if (!wantsNewEpisodePush(docSnap.data)) {
      skippedByPref++;
      continue;
    }
    const userTokens = extractFcmTokens(docSnap.data);
    if (userTokens.length === 0) continue;
    eligibleUsers++;
    for (const token of userTokens) tokens.add(token);
  }
  return {
    tokens: [...tokens],
    eligibleUsers,
    skippedByPref,
    skippedNotWatching,
  };
}
