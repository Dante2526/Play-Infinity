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

// Gêneros que, sem classificação conhecida, já indicam conteúdo fora do
// perfil criança (ids TMDB + nomes pt-BR/en usados no catálogo).
const KIDS_BLOCKED_GENRE_IDS = new Set([27, 53, 80, 10752, 9648]); // terror, thriller, crime, guerra, mistério
const KIDS_BLOCKED_GENRE_NAMES = [
  "terror", "horror", "thriller", "crime", "guerra", "war", "mistério", "misterio", "mystery",
];

/**
 * Um título pode aparecer no perfil criança?
 * - Classificação conhecida manda: acima do teto (12) sai, até 12 fica.
 * - Sem classificação no TMDB: cai nas heurísticas já usadas na Área
 *   Kids (gênero adulto/terror/crime fora); o restante fica — esconder
 *   tudo sem classificação esvaziaria o catálogo infantil.
 * - `adult: true` do TMDB nunca entra.
 */
export function isAllowedForKids(item: KidsFilterableItem | null | undefined): boolean {
  if (!item || typeof item !== "object") return false;
  if (item.adult === true) return false;
  const age = certificationAge(item.certification);
  if (age !== null) return age <= KIDS_MAX_CERTIFICATION_AGE;
  const genreIds = Array.isArray(item.genre_ids) ? item.genre_ids : [];
  if (genreIds.some((id) => KIDS_BLOCKED_GENRE_IDS.has(Number(id)))) return false;
  const genres = Array.isArray(item.genres) ? item.genres : [];
  for (const genre of genres) {
    const name = (typeof genre === "string" ? genre : typeof genre === "object" && genre ? genre.name || "" : "").toLowerCase();
    if (KIDS_BLOCKED_GENRE_NAMES.some((blocked) => name === blocked || name.includes(blocked))) {
      return false;
    }
  }
  return true;
}
