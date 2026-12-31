/**
 * Rebaixa URL de imagem do TMDB para o tamanho que a superfície
 * realmente exibe. Backdrops vindos do catálogo estático (data.ts) e
 * de registros antigos chegam como /t/p/original/ (2–4 MB) mesmo num
 * card de 320px — em TV fraca isso é download + decode de 4K por card.
 * Só rebaixa (nunca amplia) e só mexe em image.tmdb.org; qualquer
 * outra URL volta intacta.
 */
const SIZE_RANK: Record<string, number> = {
  w92: 92,
  w154: 154,
  w185: 185,
  w300: 300,
  w342: 342,
  w500: 500,
  w780: 780,
  w1280: 1280,
  original: Number.POSITIVE_INFINITY,
};

export type TmdbImageSize = keyof typeof SIZE_RANK;

export function resizeTmdbImageUrl(
  url: string | null | undefined,
  size: TmdbImageSize,
): string {
  if (!url || typeof url !== "string") return url || "";
  const match = url.match(
    /^(https?:\/\/image\.tmdb\.org\/t\/p\/)(w92|w154|w185|w300|w342|w500|w780|w1280|original)(\/.+)$/,
  );
  if (!match) return url;
  const currentRank = SIZE_RANK[match[2]];
  const targetRank = SIZE_RANK[size];
  if (currentRank <= targetRank) return url;
  return `${match[1]}${size}${match[3]}`;
}

/** Tamanho de card: na TV o card tem ~300px e a GPU/decode e fraca —
 * w500/w342 bastam (metade do decode); desktop mantem o tamanho atual. */
export function cardImageSize(desktop: TmdbImageSize, tv: TmdbImageSize): TmdbImageSize {
  try {
    if (typeof document !== "undefined" && document.documentElement.classList.contains("is-smart-tv")) return tv;
  } catch { /* sem DOM */ }
  return desktop;
}
