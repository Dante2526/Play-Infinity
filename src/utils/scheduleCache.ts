// Contrato puro do cache da agenda (playinfinity_schedule_cache_v3),
// compartilhado por calendário, sino e getScheduleForFavorites.

export const SCHEDULE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Assinatura do cache: conta + perfil + favoritos. Só favoriteIds
 * vazava entre contas/perfis no mesmo aparelho quando os ids
 * coincidiam (ex.: principal de duas contas, ou dois perfis seguindo
 * as mesmas séries — a agenda exibida era a gravada pelo outro escopo).
 */
export function scheduleCacheSignature(
  favoriteIds: number[],
  uid: string | null | undefined,
  profileId: string,
): string {
  const ids = [...favoriteIds].sort((a, b) => a - b).join(',');
  return `${uid || 'guest'}|${profileId}|${ids}`;
}

/**
 * Cache válido p/ o escopo atual? Perfil e favoritos precisam bater
 * exatamente; uid bate ou um dos lados é 'guest' (boot antes do Auth
 * restaurar / gravação pré-login — os episódios derivam só dos ids, e
 * conta trocada de verdade tem uid conhecido dos dois lados).
 * Assinatura antiga (só ids) nunca casa: invalida uma vez.
 */
export function scheduleCacheMatches(
  parsed: any,
  favoriteIds: number[],
  uid: string | null | undefined,
  profileId: string,
  now: number = Date.now(),
): boolean {
  if (!parsed || !Array.isArray(parsed.episodes)) return false;
  if (typeof parsed.savedAt !== 'number' || now - parsed.savedAt >= SCHEDULE_CACHE_TTL_MS) return false;
  if (typeof parsed.signature !== 'string') return false;
  const [cachedUid, cachedProfileId, cachedIds] = parsed.signature.split('|');
  const [currentUid, currentProfileId, currentIds] =
    scheduleCacheSignature(favoriteIds, uid, profileId).split('|');
  if (cachedProfileId !== currentProfileId || cachedIds !== currentIds) return false;
  return cachedUid === currentUid || cachedUid === 'guest' || currentUid === 'guest';
}
