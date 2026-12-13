// Navegação da gaveta de episódios (modelo Netflix): tocar numa
// temporada só NAVEGA (lista os episódios dela, vídeo atual continua);
// só tocar num episódio faz commit (fecha e troca a reprodução).
// Lógica pura p/ teste determinístico sem DOM.

export type EpisodeDrawerCommit =
  | { kind: "episode"; episode: number }
  | { kind: "season-episode"; season: number; episode: number };

const validNumber = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n > 0;

/** Temporada exibida ao abrir a gaveta: a que está tocando. */
export function initialBrowseSeason(playingSeason: number): number {
  return validNumber(playingSeason) ? playingSeason : 1;
}

/** Tocar numa temporada muda só a navegação — nunca a reprodução. */
export function browseToSeason(currentBrowseSeason: number, targetSeason: number): number {
  return validNumber(targetSeason) ? targetSeason : currentBrowseSeason;
}

/** Precisa buscar episódios? Só temporada navegada != tocando e sem cache. */
export function shouldFetchBrowseSeason(args: {
  playingSeason: number;
  browseSeason: number;
  cachedSeasons: ReadonlySet<number> | readonly number[];
  tmdbId?: number;
}): boolean {
  if (!validNumber(args.tmdbId)) return false;
  if (!validNumber(args.browseSeason) || args.browseSeason === args.playingSeason) return false;
  const cached = Array.isArray(args.cachedSeasons)
    ? (args.cachedSeasons as readonly number[]).includes(args.browseSeason)
    : (args.cachedSeasons as ReadonlySet<number>).has(args.browseSeason);
  return !cached;
}

/**
 * Tocar num episódio é o único commit: na temporada tocando troca só o
 * episódio; em temporada navegada troca temporada+episódio juntos.
 */
export function resolveEpisodeCommit(args: {
  playingSeason: number;
  browseSeason: number;
  episode: number;
}): EpisodeDrawerCommit | null {
  if (!validNumber(args.episode) || !validNumber(args.browseSeason)) return null;
  if (args.browseSeason === args.playingSeason) {
    return { kind: "episode", episode: args.episode };
  }
  return { kind: "season-episode", season: args.browseSeason, episode: args.episode };
}

/** "Reproduzindo agora" só na temporada tocando, nunca na navegada. */
export function isCurrentDrawerEpisode(args: {
  playingSeason: number;
  browseSeason: number;
  playingEpisode: number;
  episode: number;
}): boolean {
  return args.browseSeason === args.playingSeason && args.episode === args.playingEpisode;
}
