/**
 * newEpisodeAudience.ts — audiência DIRECIONADA do push de episódio
 * novo (item 8), lógica pura sem Firestore/rede.
 *
 * Regra: só recebe quem favorita (qualquer perfil) OU assiste a
 * série, e não desligou a preferência. Nunca broadcast: o
 * catalogWatcher consulta por array-contains (`favoritos` legado +
 * `favoritosTodosPerfis` plano + `seriesAssistindo`) e esta seleção
 * ainda confere cada documento antes de coletar token (defesa em
 * profundidade contra doc desatualizado/índice velho), incluindo a
 * proteção contra filme homônimo de mesmo id nos favoritos.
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
 * Tipos conhecidos do favorito homônimo: `favoritosTipos` (principal)
 * + `favoritosTiposPorPerfil` (demais). Retorna os tipos registrados
 * p/ este id nas listas onde ele aparece como favorito.
 */
function favoriteTypesFor(data: any, tmdbId: number): Array<'movie' | 'series'> {
  const types: Array<'movie' | 'series'> = [];
  const pushType = (map: unknown) => {
    if (!map || typeof map !== "object") return;
    const value = (map as Record<string, unknown>)[String(tmdbId)];
    if (value === 'movie' || value === 'series') types.push(value);
  };
  if (idListContains(data.favoritos, tmdbId) || idListContains(data.favorites, tmdbId)) {
    pushType(data.favoritosTipos);
  }
  const byProfile = data.favoritosPorPerfil;
  if (byProfile && typeof byProfile === "object") {
    for (const [pid, list] of Object.entries(byProfile as Record<string, unknown>)) {
      if (!idListContains(list, tmdbId)) continue;
      const typesByProfile = data.favoritosTiposPorPerfil;
      if (typesByProfile && typeof typesByProfile === "object") {
        pushType((typesByProfile as Record<string, unknown>)[pid]);
      }
    }
  }
  return types;
}

/**
 * O id aparece como favorito em ALGUM perfil (principal legado ou
 * `favoritosPorPerfil`)? Antes a audiência ignorava os perfis não-
 * principais: favorito só no perfil 2/kids nunca recebia push.
 */
function isFavoriteInAnyProfile(data: any, tmdbId: number): boolean {
  if (idListContains(data.favoritos, tmdbId)) return true;
  if (idListContains(data.favorites, tmdbId)) return true;
  if (idListContains(data.favoritosTodosPerfis, tmdbId)) return true;
  const byProfile = data.favoritosPorPerfil;
  if (byProfile && typeof byProfile === "object") {
    for (const list of Object.values(byProfile as Record<string, unknown>)) {
      if (idListContains(list, tmdbId)) return true;
    }
  }
  return false;
}

/**
 * O usuário assiste/favorita esta série? Fontes, todas já existentes
 * no doc: `favoritos` + `favoritosPorPerfil`/`favoritosTodosPerfis`
 * (todos os perfis), `seriesAssistindo`, `historicoReproducao`
 * (chaves `series:{id}` / `series:{id}:sXeY` ou itens com tmdbId/id
 * de série) e `episodiosAssistidos` (chaves `{id}_sXeY` verdadeiras).
 *
 * Homônimo: ids de favoritos são só números — filme e série de mesmo
 * id colidem. Se o tipo conhecido do favorito é só 'movie' (nenhum
 * perfil registrou 'series') e não há evidência de série assistida,
 * NÃO é audiência da série. Tipo desconhecido (legado) mantém o
 * comportamento histórico.
 */
export function userWatchesSeries(data: any, tmdbId: number): boolean {
  if (!data || typeof data !== "object" || !(tmdbId > 0)) return false;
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
  const historyByProfile = data.historicoReproducaoPorPerfil;
  if (historyByProfile && typeof historyByProfile === "object") {
    for (const map of Object.values(historyByProfile as Record<string, unknown>)) {
      if (map && typeof map === "object"
        && userWatchesSeries({ historicoReproducao: map }, tmdbId)) {
        return true;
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

  if (!isFavoriteInAnyProfile(data, tmdbId)) return false;
  const types = favoriteTypesFor(data, tmdbId);
  // Só filme conhecido e nenhuma evidência de série acima: homônimo.
  if (types.length > 0 && !types.includes('series')) return false;
  return true;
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
