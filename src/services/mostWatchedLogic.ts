// Lógica pura do ranking "Mais Assistidos" (cliente + servidor).
//
// O ranking nasce de reproduções reais registradas em /api/track-play.
// Dois defeitos poluíam a fileira:
// 1. Chamadores de episódio (agenda/notificações) abriam o player com
//    título "SÉRIE - T4:E1 \"Nome do episódio\"" e esse texto virava o
//    título do item no ranking.
// 2. O registro não enviava arte; título novo ganhava uma foto genérica
//    de cinema (Unsplash) como se fosse a capa.
// Aqui o item é normalizado para filme/série: título sem sufixo de
// episódio, arte real do título (backdrop/poster) e nada de foto
// genérica disfarçada de capa. Views semeadas (seed histórico com
// contagem inventada) são descontadas pela baseline: só reprodução
// acima da baseline conta como audiência verdadeira.

export interface MostWatchedLike {
  id?: number | string;
  tmdbId?: number | string;
  imdbId?: string;
  title?: string;
  type?: string;
  mediaType?: string;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  quality?: string;
  playerUrl?: string;
  views?: number;
  lastWatched?: string;
  genres?: string[];
  genre_ids?: number[];
  adult?: boolean;
  original_language?: string;
  certification?: string;
}

export interface MostWatchedCard {
  id: number;
  tmdbId: number;
  imdbId?: string;
  title: string;
  type: "movie" | "series";
  imageUrl: string;
  backdropUrl?: string;
  posterUrl?: string;
  quality?: string;
  playerUrl?: string;
  views: number;
  lastWatched: string;
  genres?: string[];
  genre_ids?: number[];
  adult?: boolean;
  original_language?: string;
  certification?: string;
}

/** Foto genérica que o servidor usava como "capa" de título novo. */
export const GENERIC_MOST_WATCHED_ARTWORK =
  "https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=800&q=80";

const EPISODE_SUFFIX =
  /\s*[-–—·|]\s*(?:T\d{1,3}\s*:\s*E\d{1,4}|S\d{1,3}E\d{1,4})\b.*$/i;
const EPISODE_PAREN_SUFFIX =
  /\s*\(\s*(?:T\d{1,3}\s*:\s*E\d{1,4}|S\d{1,3}E\d{1,4})\s*\)\s*$/i;

/** Título do filme/série, sem " - T4:E1 Nome do episódio" no fim. */
export function cleanMostWatchedTitle(raw: unknown): string {
  const title = String(raw || "").replace(/\s+/g, " ").trim();
  const cleaned = title
    .replace(EPISODE_SUFFIX, "")
    .replace(EPISODE_PAREN_SUFFIX, "")
    .trim();
  return cleaned || title;
}

export function hasEpisodeSuffix(raw: unknown): boolean {
  const title = String(raw || "");
  return EPISODE_SUFFIX.test(title) || EPISODE_PAREN_SUFFIX.test(title);
}

/** Arte utilizável como capa: URL http(s) e não a foto genérica. */
export function isRealMostWatchedArtwork(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const url = raw.trim();
  if (!/^https?:\/\//i.test(url)) return false;
  // A foto genérica pode voltar com parâmetros de crop diferentes.
  if (url.includes("images.unsplash.com/photo-1536440136628-849c177e76a1")) return false;
  return true;
}

function positiveInt(raw: unknown): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function mostWatchedType(raw: MostWatchedLike): "movie" | "series" {
  const t = String(raw?.type || raw?.mediaType || "").toLowerCase();
  return t === "series" || t === "tv" ? "series" : "movie";
}

export function mostWatchedKey(raw: MostWatchedLike): string {
  const tmdbId = positiveInt(raw?.tmdbId) || positiveInt(raw?.id);
  const type = mostWatchedType(raw || {});
  if (tmdbId) return `${type}:${tmdbId}`;
  const title = cleanMostWatchedTitle(raw?.title).toUpperCase();
  return title ? `${type}:title:${title}` : "";
}

/** O registro declara o tipo (movie/series/tv), ou é legado sem tipo? */
export function hasExplicitMostWatchedType(raw: MostWatchedLike): boolean {
  const t = String(raw?.type || raw?.mediaType || "").toLowerCase();
  return t === "movie" || t === "series" || t === "tv";
}

/**
 * Acha o registro de uma reprodução (tipo+TMDB). Filme e série com o
 * mesmo TMDB ID são títulos diferentes (namespaces separados) e nunca
 * fundem; mesmo título também não funde sem o ID bater. Resíduo legado:
 * registro antigo sem `type` só é adotado quando ID e título batem —
 * sem essa prova ele fica como está (contagem preservada no arquivo) e
 * a reprodução cria o registro tipado ao lado.
 */
export function findMostWatchedMatch<T extends MostWatchedLike>(
  items: readonly T[],
  type: "movie" | "series",
  tmdbId: number,
  title: string,
): T | undefined {
  const key = `${type}:${tmdbId}`;
  const exact = (items || []).find((it) => it && mostWatchedKey(it) === key);
  if (exact) return exact;
  const wanted = cleanMostWatchedTitle(title).toUpperCase();
  if (!wanted) return undefined;
  return (items || []).find((it) =>
    it
    && !hasExplicitMostWatchedType(it)
    && (positiveInt(it.tmdbId) || positiveInt(it.id)) === tmdbId
    && cleanMostWatchedTitle(it.title).toUpperCase() === wanted,
  );
}

/**
 * Teto do cache sem congelar a lista: mantém os mais assistidos
 * (desempate: reprodução mais recente) e SEMPRE protege quem acabou
 * de ser assistido (protectedKeys + o lastWatched mais novo). Sem a
 * proteção, título novo com 1 view era o último da ordenação e o
 * corte o removia na hora — depois de 100 títulos nada novo entrava,
 * embora a API respondesse sucesso. Quem sai é o menor views e, no
 * empate, o assistido há mais tempo (fim do ranking, fora da fileira).
 */
export function trimMostWatchedItems<T extends MostWatchedLike>(
  items: readonly T[],
  limit: number,
  protectedKeys: ReadonlySet<string> = new Set(),
): T[] {
  const ranked = [...(items || [])].sort((a, b) => {
    const byViews = (Number(b.views) || 0) - (Number(a.views) || 0);
    if (byViews !== 0) return byViews;
    return String(b.lastWatched || "").localeCompare(String(a.lastWatched || ""));
  });
  if (limit <= 0) return [];
  if (ranked.length <= limit) return ranked;
  const newest = [...ranked].sort((a, b) =>
    String(b.lastWatched || "").localeCompare(String(a.lastWatched || "")))[0];
  const keep = new Set<T>();
  for (const item of ranked) {
    if (keep.size >= limit) break;
    if (item === newest || protectedKeys.has(mostWatchedKey(item))) keep.add(item);
  }
  for (const item of ranked) {
    if (keep.size >= limit) break;
    keep.add(item);
  }
  return ranked.filter((item) => keep.has(item));
}

/**
 * Normaliza um registro bruto. Retorna null quando não dá pra exibir
 * com verdade: sem TMDB (clique não abre o título), sem título ou sem
 * arte real do título (nunca foto genérica como capa).
 * A imagem do card landscape é o backdrop; poster é o reserva.
 */
export function normalizeMostWatchedItem(
  raw: MostWatchedLike | null | undefined,
): MostWatchedCard | null {
  if (!raw || typeof raw !== "object") return null;
  const tmdbId = positiveInt(raw.tmdbId) || positiveInt(raw.id);
  if (!tmdbId) return null;
  const title = cleanMostWatchedTitle(raw.title);
  if (!title) return null;
  const backdropUrl = isRealMostWatchedArtwork(raw.backdropUrl) ? raw.backdropUrl : undefined;
  const posterUrl = isRealMostWatchedArtwork(raw.posterUrl) ? raw.posterUrl : undefined;
  const imageUrl =
    backdropUrl ||
    (isRealMostWatchedArtwork(raw.imageUrl) ? raw.imageUrl : undefined) ||
    posterUrl;
  if (!imageUrl) return null;
  const views = Number(raw.views);
  return {
    id: tmdbId,
    tmdbId,
    imdbId: typeof raw.imdbId === "string" && raw.imdbId ? raw.imdbId : undefined,
    title,
    type: mostWatchedType(raw),
    imageUrl,
    backdropUrl,
    posterUrl,
    quality: typeof raw.quality === "string" && raw.quality ? raw.quality : undefined,
    playerUrl: typeof raw.playerUrl === "string" && raw.playerUrl ? raw.playerUrl : undefined,
    views: Number.isFinite(views) && views > 0 ? views : 0,
    lastWatched: typeof raw.lastWatched === "string" ? raw.lastWatched : "",
    // Metadados kids preservados quando o registro os traz; sem eles o
    // card não prova segurança p/ perfil criança (ver HomePage).
    genres: Array.isArray(raw.genres) ? raw.genres.filter(g => typeof g === "string") : undefined,
    genre_ids: Array.isArray(raw.genre_ids) ? raw.genre_ids.filter(g => Number.isInteger(g)) : undefined,
    adult: raw.adult === true ? true : undefined,
    original_language: typeof raw.original_language === "string" ? raw.original_language : undefined,
    certification: typeof raw.certification === "string" ? raw.certification : undefined,
  };
}

/**
 * Ranking verdadeiro a partir dos registros brutos:
 * - desconta a baseline semeada (contagem inventada do seed) por chave;
 * - funde duplicados do mesmo filme/série (ex.: entrada com título de
 *   episódio + entrada limpa), somando views reais;
 * - descarta item sem arte real/TMDB e views reais <= 0;
 * - ordena por views reais, desempate pela reprodução mais recente.
 * `seedByKey` também fornece título/arte canônicos do seed quando o
 * registro persistido está poluído (título de episódio/foto genérica).
 */
export function rankMostWatched(
  items: readonly MostWatchedLike[] | null | undefined,
  options: {
    seedByKey?: ReadonlyMap<string, MostWatchedLike>;
    limit?: number;
  } = {},
): MostWatchedCard[] {
  const limit = options.limit ?? 10;
  const merged = new Map<string, MostWatchedCard & { rawViews: number }>();

  for (const raw of items || []) {
    if (!raw || typeof raw !== "object") continue;
    const key = mostWatchedKey(raw);
    if (!key) continue;
    const seed = options.seedByKey?.get(key);
    // Registro poluído herda título/arte canônicos do seed, se houver.
    const candidate: MostWatchedLike = seed
      ? {
          ...seed,
          ...raw,
          title: hasEpisodeSuffix(raw.title) ? seed.title : raw.title || seed.title,
          imageUrl: isRealMostWatchedArtwork(raw.imageUrl) ? raw.imageUrl : seed.imageUrl,
          backdropUrl: isRealMostWatchedArtwork(raw.backdropUrl) ? raw.backdropUrl : seed.backdropUrl,
          posterUrl: isRealMostWatchedArtwork(raw.posterUrl) ? raw.posterUrl : seed.posterUrl,
        }
      : raw;
    const card = normalizeMostWatchedItem(candidate);
    if (!card) continue;
    const rawViews = Number(raw.views);
    const views = Number.isFinite(rawViews) && rawViews > 0 ? rawViews : 0;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, { ...card, views: 0, rawViews: views });
      continue;
    }
    prev.rawViews += views;
    if (card.lastWatched > prev.lastWatched) prev.lastWatched = card.lastWatched;
    // Título limpo mais curto vence o título de episódio já limpo igual;
    // arte com backdrop vence arte só com poster.
    if (!prev.backdropUrl && card.backdropUrl) {
      prev.backdropUrl = card.backdropUrl;
      prev.imageUrl = card.imageUrl;
    }
    if (!prev.posterUrl && card.posterUrl) prev.posterUrl = card.posterUrl;
    if (!prev.playerUrl && card.playerUrl) prev.playerUrl = card.playerUrl;
    if (!prev.imdbId && card.imdbId) prev.imdbId = card.imdbId;
  }

  const ranked: MostWatchedCard[] = [];
  for (const [key, item] of merged) {
    const baseline = Number(options.seedByKey?.get(key)?.views) || 0;
    const realViews = item.rawViews - baseline;
    if (realViews <= 0) continue;
    const { rawViews: _rawViews, ...card } = item;
    ranked.push({ ...card, views: realViews });
  }
  ranked.sort((a, b) => {
    if (b.views !== a.views) return b.views - a.views;
    return String(b.lastWatched).localeCompare(String(a.lastWatched));
  });
  return ranked.slice(0, Math.max(0, limit));
}
