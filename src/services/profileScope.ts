// Escopo de perfil de visualização (adulto/criança) — módulo puro, sem
// imports, para os serviços de histórico/favoritos/assistidos poderem
// separar os dados por perfil sem ciclo de importação.
//
// Retrocompatibilidade (migração): o perfil padrão ("principal") usa
// EXATAMENTE as chaves/campos legados (playinfinity_playback_history,
// historicoReproducao, favoritos, episodiosAssistidos...). Ou seja:
// - quem já usa o app não perde nada: o perfil padrão herda tudo;
// - cliente antigo continua lendo/escrevendo o perfil padrão e nunca
//   enxerga (nem apaga) os dados dos outros perfis, que moram em
//   chaves/campos irmãos sufixados por perfil.

export const DEFAULT_PROFILE_ID = "principal";
export const PROFILES_STORAGE_KEY = "playinfinity_profiles_v1";
export const PROFILES_UPDATED_EVENT = "playinfinity:profiles_updated";
export const PROFILE_SWITCHED_EVENT = "playinfinity:profile_switched";

/** Id de perfil seguro para chave de storage/campo Firestore. */
export function sanitizeProfileId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  return /^[a-zA-Z0-9_-]{1,40}$/.test(id) ? id : DEFAULT_PROFILE_ID;
}

export function isDefaultProfile(profileId: string | null | undefined): boolean {
  return sanitizeProfileId(profileId) === DEFAULT_PROFILE_ID;
}

/**
 * Chave local escopada: padrão = chave legada intacta; demais perfis
 * ganham sufixo `__p_<id>` (limpeza de troca de conta apaga pelo
 * padrão de sufixo — ver safeStorage.clearLocalUserData).
 */
export function scopedStorageKey(baseKey: string, profileId?: string | null): string {
  const id = sanitizeProfileId(profileId ?? readActiveProfileId());
  return id === DEFAULT_PROFILE_ID ? baseKey : `${baseKey}__p_${id}`;
}

type StorageLike = Pick<Storage, "getItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Perfil ativo neste aparelho (troca rápida é por aparelho). */
export function readActiveProfileId(storage: StorageLike | null = defaultStorage()): string {
  try {
    const raw = storage?.getItem(PROFILES_STORAGE_KEY) ?? null;
    if (!raw) return DEFAULT_PROFILE_ID;
    return sanitizeProfileId(JSON.parse(raw)?.activeId);
  } catch {
    return DEFAULT_PROFILE_ID;
  }
}

/**
 * Nome do perfil ativo neste aparelho (p/ nomear quem está tocando
 * no limite de telas do Plus). Sem lista gravada = "Principal".
 */
export function readActiveProfileName(
  storage: StorageLike | null = defaultStorage(),
): string {
  try {
    const raw = storage?.getItem(PROFILES_STORAGE_KEY) ?? null;
    if (!raw) return "Principal";
    const parsed = JSON.parse(raw);
    const activeId = sanitizeProfileId(parsed?.activeId);
    const profiles = Array.isArray(parsed?.profiles) ? parsed.profiles : [];
    const active = profiles.find(
      (p: any) => p && sanitizeProfileId(p.id) === activeId,
    );
    const name = typeof active?.name === "string" ? active.name.trim().slice(0, 40) : "";
    return name || "Principal";
  } catch {
    return "Principal";
  }
}

/**
 * Tipo do perfil ativo ("adult" | "kids"), espelhando o fallback de
 * getActiveProfile: ativo ausente da lista = perfil padrão adulto.
 * Serve p/ detectar o aperto de restrição (adulto -> criança) sem
 * trocar o id — a troca de id sozinha não cobre esse caso.
 */
export function readActiveProfileKind(
  storage: StorageLike | null = defaultStorage(),
): "adult" | "kids" {
  try {
    const raw = storage?.getItem(PROFILES_STORAGE_KEY) ?? null;
    if (!raw) return "adult";
    const parsed = JSON.parse(raw);
    const activeId = sanitizeProfileId(parsed?.activeId);
    const profiles = Array.isArray(parsed?.profiles) ? parsed.profiles : [];
    const active = profiles.find(
      (p: any) => p && sanitizeProfileId(p.id) === activeId,
    );
    return active?.kind === "kids" ? "kids" : "adult";
  } catch {
    return "adult";
  }
}

/** Compat: sem cache em memória, nada a invalidar na troca de conta. */
export function resetActiveProfileCache(): void {}

// ---------------------------------------------------------------------------
// Classificação indicativa (TMDB) para o perfil criança
// ---------------------------------------------------------------------------

/** Teto do perfil criança: até 12 anos (L/10/12 liberados). */
export const KIDS_MAX_CERTIFICATION_AGE = 12;

/**
 * Idade mínima de uma classificação ("L", "10", "12", "16", "18",
 * "TV-Y7", "TV-PG", "PG-13", "R", "NC-17"...). null = desconhecida
 * (sem classificação no TMDB — quem chama decide pelo contexto).
 */
export function certificationAge(certification: unknown): number | null {
  if (typeof certification !== "string") return null;
  const cert = certification.trim().toUpperCase();
  if (!cert) return null;
  if (cert === "L" || cert === "LIVRE" || cert === "G" || cert === "TV-G" || cert === "TV-Y") return 0;
  if (cert === "TV-Y7" || cert === "TV-Y7-FV") return 7;
  if (cert === "PG" || cert === "TV-PG") return 10;
  if (cert === "PG-13" || cert === "TV-14") return 14;
  if (cert === "R" || cert === "TV-MA") return 18;
  if (cert === "NC-17" || cert === "X" || cert === "AO") return 18;
  const numeric = cert.match(/^(\d{1,2})\+?$/);
  if (numeric) {
    const age = Number(numeric[1]);
    return age >= 0 && age <= 21 ? age : null;
  }
  return null;
}

/**
 * Extrai a classificação dos detalhes TMDB (append_to_response
 * release_dates p/ filme, content_ratings p/ série), preferindo BR e
 * caindo para US. null quando o TMDB não tem classificação.
 */
export function extractTmdbCertification(details: any): string | null {
  if (!details || typeof details !== "object") return null;
  if (typeof details.certification === "string" && details.certification.trim()) {
    return details.certification.trim();
  }
  const pick = (results: any[], getCert: (entry: any) => string | undefined): string | null => {
    if (!Array.isArray(results)) return null;
    for (const country of ["BR", "US"]) {
      const entry = results.find((r) => r && r.iso_3166_1 === country);
      const cert = entry ? getCert(entry) : undefined;
      if (typeof cert === "string" && cert.trim()) return cert.trim();
    }
    return null;
  };
  const fromRatings = pick(details.content_ratings?.results, (e) => e.rating);
  if (fromRatings) return fromRatings;
  return pick(details.release_dates?.results, (e) => {
    const dates = Array.isArray(e.release_dates) ? e.release_dates : [];
    const withCert = dates.find((d: any) => typeof d?.certification === "string" && d.certification.trim());
    return withCert?.certification;
  });
}

export interface KidsFilterableItem {
  certification?: string | null;
  /** Catálogo estático curado grava a classificação em `rating`
   *  ("L"/"12"/"16"...); nota TMDB é decimal ("7.9"/"7.9 ★") e não
   *  casa com o padrão de classificação — mesmo critério dos Detalhes. */
  rating?: string | number | null;
  adult?: boolean;
  genres?: Array<string | { name?: string }> | number[];
  genre_ids?: number[];
  title?: string;
  name?: string;
  isAnime?: boolean;
  isDorama?: boolean;
  original_language?: string;
  id?: number;
  tmdbId?: number;
}

/** Classificação conhecida do item: campo próprio ou `rating` curado
 *  em formato de classificação ("L"/"10"/"12"/"16"/"18"). Nota TMDB
 *  decimal/com estrela NÃO é classificação. null = desconhecida. */
export function knownKidsCertificationAge(
  item: KidsFilterableItem | null | undefined,
): number | null {
  if (!item || typeof item !== "object") return null;
  const age = certificationAge(item.certification);
  if (age !== null) return age;
  const rating = typeof item.rating === "string" ? item.rating.trim().toUpperCase() : "";
  if (/^(L|LIVRE|\d{1,2})$/.test(rating)) return certificationAge(rating);
  return null;
}

/**
 * Um título pode aparecer no perfil criança? (decisão do dono,
 * 2026-12-16: título sem classificação TMDB NÃO entra no kids)
 * - Classificação conhecida manda: acima do teto (12) sai, até 12 fica.
 * - Sem classificação conhecida: FORA, em qualquer superfície (home,
 *   busca, provider, sagas, similares, favoritos, detalhes/play). A
 *   heurística de gênero não libera mais título sem classificação.
 * - `adult: true` do TMDB nunca entra.
 */
export function isAllowedForKids(item: KidsFilterableItem | null | undefined): boolean {
  if (!item || typeof item !== "object") return false;
  if (item.adult === true) return false;
  const age = knownKidsCertificationAge(item);
  if (age === null) return false;
  return age <= KIDS_MAX_CERTIFICATION_AGE;
}

// ---------------------------------------------------------------------------
// Superfícies do perfil criança (rodada 6): Live, downloads e gate de
// reprodução nos detalhes. Puros p/ teste determinístico.
// ---------------------------------------------------------------------------

/**
 * Canal ao vivo visível no perfil criança: só a categoria Infantil do
 * catálogo oficial. Canal personalizado/importado nunca entra — quem
 * cadastrou pode ter rotulado qualquer stream como "Infantil".
 * `isCustom` sozinho NÃO reprova: editar servidor de canal oficial (ou
 * admin anexar servidor) marca isCustom no merge, e o canal oficial
 * Infantil sumia p/ criança. Quem decide é `isOfficial` (carimbado só
 * na construção a partir do catálogo, nunca vindo do storage custom).
 */
export function isLiveChannelAllowedForKids(
  channel: { category?: string; isCustom?: boolean; isOfficial?: boolean } | null | undefined,
): boolean {
  if (!channel || channel.category !== "Infantil") return false;
  return channel.isOfficial === true || channel.isCustom !== true;
}

export interface KidsLiveChannelLike {
  category?: string;
  isCustom?: boolean;
  isOfficial?: boolean;
  servers?: unknown[];
  officialServers?: unknown[];
}

/**
 * Versão kids de UM canal (troca p/ perfil criança com o Live já
 * tocando, abertura e zapping): null = não pode tocar p/ criança.
 * - Fora do Infantil oficial: null.
 * - Com snapshot oficial: servidores viram SÓ os oficiais (o canal
 *   ativo adulto podia estar tocando servidor custom mesclado).
 * - Sem snapshot oficial mas marcado custom (merge sem prova de quais
 *   servidores são oficiais): null — fechar é melhor que seguir no
 *   servidor custom sem como removê-lo.
 * - Oficial sem edição: o próprio canal (mesma referência).
 */
export function resolveKidsLiveChannel<T extends KidsLiveChannelLike>(
  channel: T | null | undefined,
): T | null {
  if (!channel || !isLiveChannelAllowedForKids(channel)) return null;
  if (Array.isArray(channel.officialServers) && channel.officialServers.length > 0) {
    return channel.servers === channel.officialServers
      ? channel
      : { ...channel, servers: channel.officialServers };
  }
  if (channel.isCustom === true) return null;
  return channel;
}

/**
 * Lista Live do perfil criança: filtra Infantil oficial e troca os
 * servidores pelos OFICIAIS do catálogo (servidor custom local/admin
 * mesclado num canal oficial não toca p/ criança).
 */
export function filterLiveChannelsForKids<T extends KidsLiveChannelLike>(channels: T[]): T[] {
  const out: T[] = [];
  for (const channel of channels || []) {
    const resolved = resolveKidsLiveChannel(channel);
    if (resolved) out.push(resolved);
  }
  return out;
}

/**
 * Download visível/reproduzível neste perfil? Downloads moram no
 * aparelho (sem escopo), então o registro carimba o perfil dono.
 * Adulto vê tudo (inclusive legado sem carimbo); criança só vê o que
 * foi baixado no próprio perfil — legado sem dono fica oculto p/ ela
 * (não confiscado: continua visível no perfil adulto).
 */
export function isDownloadVisibleToProfile(
  ownerProfileId: string | null | undefined,
  activeProfileId: string | null | undefined,
  kidsProfile: boolean,
): boolean {
  if (!kidsProfile) return true;
  if (typeof ownerProfileId !== "string" || !ownerProfileId.trim()) return false;
  return sanitizeProfileId(ownerProfileId) === sanitizeProfileId(activeProfileId);
}

/**
 * Decisão pura: este registro pode tocar offline neste perfil?
 * Tocar já baixado nunca passa pelo gate Plus (nada confiscado);
 * perfil criança só toca download do próprio perfil (legado sem
 * dono = só adulto), igual à aba Downloads.
 */
export function canPlayDownloadOffline(
  item: { hasOfflineBlob?: boolean; profileId?: string } | null | undefined,
  activeProfileId: string,
  kidsProfile: boolean,
): boolean {
  if (!item?.hasOfflineBlob) return false;
  return isDownloadVisibleToProfile(item.profileId, activeProfileId, kidsProfile);
}

/**
 * Índice puro dos episódios baixados tocáveis neste perfil:
 * temporada -> números de episódio (ordenados, sem duplicata).
 * É a fonte da maratona em modo avião: sem rede, TMDB/catálogo não
 * respondem e a lista de episódios/temporadas precisa nascer do que
 * está no aparelho. Kids só enxerga download do próprio perfil
 * (mesma decisão de canPlayDownloadOffline); sem blob pronto, fora.
 */
export function offlineEpisodeIndexForSeries(
  items: Array<{
    tmdbId?: number; type?: string; season?: number; episode?: number;
    hasOfflineBlob?: boolean; profileId?: string;
  }> | null | undefined,
  tmdbId: number | null | undefined,
  activeProfileId: string,
  kidsProfile: boolean,
): Record<number, number[]> {
  const id = Number(tmdbId);
  if (!Number.isFinite(id) || id <= 0 || !Array.isArray(items)) return {};
  const index: Record<number, number[]> = {};
  for (const item of items) {
    if (!item || item.type !== "series" || Number(item.tmdbId) !== id) continue;
    const season = Number(item.season);
    const episode = Number(item.episode);
    if (!Number.isInteger(season) || season < 1) continue;
    if (!Number.isInteger(episode) || episode < 1) continue;
    if (!canPlayDownloadOffline(item, activeProfileId, kidsProfile)) continue;
    const list = index[season] || (index[season] = []);
    if (!list.includes(episode)) list.push(episode);
  }
  for (const season of Object.keys(index)) index[Number(season)].sort((a, b) => a - b);
  return index;
}

export type KidsPlaybackGate = "allowed" | "blocked" | "pending";

/**
 * Gate de reprodução dos detalhes no perfil criança (decisão do dono,
 * 2026-12-16: sem classificação TMDB não entra):
 * - classificação desconhecida e detalhes TMDB ainda a caminho =
 *   pending (não reproduz no escuro, mas também não declara bloqueado
 *   antes da prova chegar — isAllowedForKids já reprova o incógnito);
 * - detalhes assentados sem classificação = blocked (allowedByMetadata
 *   falso pela regra estrita), igual a classificação >12/adult/
 *   heurística kids reprovando.
 */
export function resolveKidsPlaybackGate(input: {
  kidsProfile: boolean;
  allowedByMetadata: boolean;
  certificationKnown: boolean;
  detailsPending: boolean;
}): KidsPlaybackGate {
  if (!input.kidsProfile) return "allowed";
  if (!input.certificationKnown && input.detailsPending) return "pending";
  if (!input.allowedByMetadata) return "blocked";
  return "allowed";
}
