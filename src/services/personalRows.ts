import { mapTmdbEpisodeToSource, mapTmdbSeasonsToSource } from "../utils/tmdbSourceSeasonMapping.ts";

// Fileiras pessoais da Home (item 1): regras puras e determinísticas,
// sem rede/storage/telemetria. Quem busca dados é a HomePage reaproveitando
// histórico por episódio, favoritos/cronograma e TMDB similar existentes.
//
// Invariantes:
// - Sem histórico de reprodução, nenhuma fileira nova aparece (Home intacta):
//   favoritos sozinhos não ligam as fileiras; eles só enriquecem "novos
//   episódios" de quem já assiste.
// - Um título aparece em UMA fileira pessoal só: "pra terminar em ~30 min"
//   é subconjunto do Continuar, então esses títulos saem do Continuar e
//   vão para a fileira própria (mesmo card/play/menu); novos episódios e
//   "porque você assistiu" excluem tudo que já está nas anteriores.

export interface PersonalHistoryLike {
  id?: string | number;
  tmdbId?: number;
  title?: string;
  type?: string;
  mediaType?: string;
  season?: number;
  episode?: number;
  currentTime?: number;
  duration?: number;
  progressPercent?: number;
  completed?: boolean;
  updatedAt?: number;
}

export interface NewEpisodeCandidate {
  seriesId?: number;
  tmdbId?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  airDate?: string;
  status?: string;
  isWatched?: boolean;
  /** Fonte confirmada p/ ESTE episódio (mesma evidência do sino). */
  sourceConfirmed?: boolean;
  [key: string]: any;
}

/** "Terminar em ~30 min": restam até 35 min (o "~" do rótulo). */
export const FINISH_SOON_MAX_REMAINING_SECONDS = 35 * 60;
/** Abaixo disso já é regra de concluído/próximo episódio, não "terminar". */
export const FINISH_SOON_MIN_REMAINING_SECONDS = 60;
/** Não é "terminar" se mal começou: exige avanço real no título. */
export const FINISH_SOON_MIN_WATCHED_SECONDS = 120;
export const FINISH_SOON_MIN_PROGRESS_PERCENT = 20;
export const FINISH_SOON_LIMIT = 12;
export const NEW_EPISODES_LIMIT = 12;
export const NEW_EPISODES_MAX_AGE_DAYS = 30;
export const BECAUSE_YOU_WATCHED_LIMIT = 12;
/** "Assistiu X" de verdade: >= 5 min, concluído ou metade do título. */
export const BECAUSE_YOU_WATCHED_MIN_SECONDS = 300;

export function normalizePersonalType(type?: string): "movie" | "series" {
  const t = typeof type === "string" ? type.trim().toLowerCase() : "";
  return t === "series" || t === "tv" ? "series" : "movie";
}

/** Chave de identidade do título entre fileiras: `movie:123`/`series:123`. */
export function personalTitleKey(item?: {
  id?: string | number;
  tmdbId?: number;
  seriesId?: number;
  type?: string;
  mediaType?: string;
} | null): string | null {
  if (!item) return null;
  const rawId = item.tmdbId ?? item.seriesId ?? item.id;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return `${normalizePersonalType(item.mediaType || item.type)}:${id}`;
}

export function personalTitleKeys(items?: any[] | null): Set<string> {
  const keys = new Set<string>();
  for (const item of items || []) {
    const key = personalTitleKey(item);
    if (key) keys.add(key);
  }
  return keys;
}

/**
 * Concluído — mesmos limiares de isResumeCompleted (ContinueWatchingRow) /
 * isCompletedPosition: marcador, >=95% ou restam <60s com >=50% assistido.
 * Espelhado aqui para o serviço seguir puro/sem importar componente.
 */
export function isPersonalCompleted(item?: PersonalHistoryLike | null): boolean {
  if (!item) return false;
  if (item.completed) return true;
  const currentTime = Number(item.currentTime) || 0;
  const duration = Number(item.duration) || 0;
  if (currentTime <= 0 || duration <= 0) return false;
  const percent = Number(item.progressPercent) || (currentTime / duration) * 100;
  if (percent >= 95) return true;
  return duration >= 180 && percent >= 50 && duration - currentTime < 60;
}

export function personalRemainingSeconds(item?: PersonalHistoryLike | null): number | null {
  if (!item) return null;
  const duration = Number(item.duration) || 0;
  const currentTime = Number(item.currentTime) || 0;
  if (duration <= 0 || currentTime < 0 || currentTime >= duration) return null;
  return Math.floor(duration - currentTime);
}

export function isMeaningfullyWatched(item?: PersonalHistoryLike | null): boolean {
  if (!item || !personalTitleKey(item)) return false;
  if (isPersonalCompleted(item)) return true;
  const currentTime = Number(item.currentTime) || 0;
  if (currentTime >= BECAUSE_YOU_WATCHED_MIN_SECONDS) return true;
  const duration = Number(item.duration) || 0;
  const percent = Number(item.progressPercent) || (duration > 0 ? (currentTime / duration) * 100 : 0);
  return currentTime >= FINISH_SOON_MIN_WATCHED_SECONDS && percent >= 50;
}

/**
 * Sementes do "Porque você assistiu X": títulos realmente assistidos,
 * mais recentes primeiro. A Home tenta em ordem até uma renderizar
 * recomendações suficientes (o rótulo sempre nomeia a semente usada).
 * Sem histórico significativo -> [] -> fileira não existe.
 */
export function pickBecauseYouWatchedSeeds(
  history?: PersonalHistoryLike[] | null,
  limit: number = 3,
): PersonalHistoryLike[] {
  const seen = new Set<string>();
  return [...(history || [])]
    .filter((item) => isMeaningfullyWatched(item))
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .filter((item) => {
      const key = personalTitleKey(item);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, Math.max(0, limit));
}

/**
 * Títulos para "Pra terminar em ~30 min": em andamento (não concluído),
 * restando entre 1 e ~35 min, com avanço real. Ordena pelo que termina
 * antes; empate pelo mais recente.
 */
export function selectFinishSoon(
  history?: PersonalHistoryLike[] | null,
  limit: number = FINISH_SOON_LIMIT,
): PersonalHistoryLike[] {
  const seen = new Set<string>();
  return [...(history || [])]
    .filter((item) => {
      if (!item || isPersonalCompleted(item)) return false;
      const remaining = personalRemainingSeconds(item);
      if (remaining === null) return false;
      if (remaining <= FINISH_SOON_MIN_REMAINING_SECONDS) return false;
      if (remaining > FINISH_SOON_MAX_REMAINING_SECONDS) return false;
      const currentTime = Number(item.currentTime) || 0;
      if (currentTime < FINISH_SOON_MIN_WATCHED_SECONDS) return false;
      const duration = Number(item.duration) || 0;
      const percent = Number(item.progressPercent) || (duration > 0 ? (currentTime / duration) * 100 : 0);
      return percent >= FINISH_SOON_MIN_PROGRESS_PERCENT;
    })
    .sort((a, b) => {
      const ra = personalRemainingSeconds(a) ?? Number.MAX_SAFE_INTEGER;
      const rb = personalRemainingSeconds(b) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
    })
    .filter((item) => {
      const key = personalTitleKey(item);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, Math.max(0, limit));
}

/**
 * Particiona os cards já formatados do Continuar: quem está em
 * `finishKeys` sai do Continuar e forma a fileira "terminar em ~30 min"
 * (ordenada pelo menor tempo restante). Nenhum título nas duas.
 */
export function partitionContinueAndFinish(
  formattedItems?: any[] | null,
  finishKeys?: Set<string> | null,
): { continueItems: any[]; finishItems: any[] } {
  const continueItems: any[] = [];
  const finishItems: any[] = [];
  const seen = new Set<string>();
  for (const item of formattedItems || []) {
    const key = personalTitleKey(item);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    if (key && finishKeys && finishKeys.has(key)) finishItems.push(item);
    else continueItems.push(item);
  }
  finishItems.sort((a, b) => {
    const ra = personalRemainingSeconds(a) ?? Number.MAX_SAFE_INTEGER;
    const rb = personalRemainingSeconds(b) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
  return { continueItems, finishItems };
}

function episodeOrder(season?: number, episode?: number): number {
  const s = Number(season) || 0;
  const e = Number(episode) || 0;
  return s * 100000 + e;
}

/**
 * "Novos episódios das suas séries": episódio já lançado (hoje ou até
 * 30 dias atrás), não assistido, à frente do ponto onde o usuário está
 * na série e fora das fileiras anteriores (`excludeKeys`). Um card por
 * série (o episódio mais novo), mais recentes primeiro.
 * `today` é injetável (YYYY-MM-DD) para teste determinístico.
 */
export function selectNewEpisodeCandidates(
  candidates?: NewEpisodeCandidate[] | null,
  options?: {
    history?: PersonalHistoryLike[] | null;
    excludeKeys?: Set<string> | null;
    today?: string;
    maxAgeDays?: number;
    limit?: number;
  },
): NewEpisodeCandidate[] {
  const nowLocal = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = options?.today || `${nowLocal.getFullYear()}-${pad(nowLocal.getMonth() + 1)}-${pad(nowLocal.getDate())}`;
  const maxAgeDays = options?.maxAgeDays ?? NEW_EPISODES_MAX_AGE_DAYS;
  const limit = options?.limit ?? NEW_EPISODES_LIMIT;
  const oldest = (() => {
    const d = new Date(`${today}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return "";
    d.setUTCDate(d.getUTCDate() - maxAgeDays);
    return d.toISOString().split("T")[0];
  })();

  const pointerByKey = new Map<string, PersonalHistoryLike>();
  for (const item of options?.history || []) {
    const key = personalTitleKey(item);
    if (key && normalizePersonalType(item.mediaType || item.type) === "series") {
      pointerByKey.set(key, item);
    }
  }

  const bestByKey = new Map<string, NewEpisodeCandidate>();
  for (const candidate of candidates || []) {
    if (!candidate || candidate.isWatched) continue;
    // Lançamento no TMDB não é fonte: sem sourceConfirmed === true o
    // episódio não entra na fileira (mesmo gate do sino/calendário).
    // A via histórico descartava o campo e anunciava episódio sem
    // servidor; undefined (inconclusivo/cache antigo) também não entra.
    if (candidate.sourceConfirmed !== true) continue;
    if (candidate.status && candidate.status !== "released" && candidate.status !== "today") continue;
    const airDate = typeof candidate.airDate === "string" ? candidate.airDate : "";
    if (!airDate || airDate > today || (oldest && airDate < oldest)) continue;
    const key = personalTitleKey({ ...candidate, type: "series" });
    if (!key) continue;
    if (options?.excludeKeys && options.excludeKeys.has(key)) continue;
    const pointer = pointerByKey.get(key);
    if (pointer && pointer.season && pointer.episode) {
      const candidateOrder = episodeOrder(candidate.seasonNumber, candidate.episodeNumber);
      const pointerOrder = episodeOrder(pointer.season, pointer.episode);
      // Já passou desse episódio (ou está nele): não é novo para ele.
      // Episódio seguinte ao concluído é o card "próximo" do Continuar,
      // que o excludeKeys já retira daqui.
      if (candidateOrder <= pointerOrder) continue;
    }
    const prev = bestByKey.get(key);
    if (
      !prev ||
      episodeOrder(candidate.seasonNumber, candidate.episodeNumber) >
        episodeOrder(prev.seasonNumber, prev.episodeNumber)
    ) {
      bestByKey.set(key, candidate);
    }
  }

  return [...bestByKey.values()]
    .sort((a, b) => String(b.airDate || "").localeCompare(String(a.airDate || "")))
    .slice(0, Math.max(0, limit));
}

/**
 * Recomendações do "porque você assistiu"/"parecido com esse": sem o
 * próprio título, sem repetir e fora de `excludeKeys` (histórico,
 * favoritos e fileiras pessoais anteriores).
 */
export function filterPersonalRecommendations(
  items?: any[] | null,
  excludeKeys?: Set<string> | null,
  limit: number = BECAUSE_YOU_WATCHED_LIMIT,
): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const item of items || []) {
    const key = personalTitleKey(item);
    if (!key || seen.has(key)) continue;
    if (excludeKeys && excludeKeys.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export interface NextEpisodeSeasonInfo {
  season_number?: number;
  episode_count?: number;
  air_date?: string | null;
}

export interface ConfirmedNextEpisode {
  season: number;
  episode: number;
}

/**
 * Próximo episódio CONFIRMADO depois de um episódio concluído, validado
 * contra os dados da série (temporadas/contagens + último episódio
 * exibido do TMDB) — nunca o "+1" cego que inventava episódio fantasma
 * no fim da temporada/série e rotulava a temporada errada no rollover.
 *
 * Retorna:
 * - { season, episode }: próximo existe e já foi exibido (ordem <=
 *   last_episode_to_air; série encerrada usa as contagens finais);
 * - null: comprovadamente não há próximo exibido (fim de temporada sem
 *   temporada seguinte exibida / fim de série) — o card sai do Continuar;
 * - undefined: inconclusivo (sem dados p/ provar) — o card fica como
 *   "concluído" no episódio atual, sem inventar o seguinte.
 */
export function resolveConfirmedNextEpisode(input: {
  tmdbId?: number | null;
  season?: number | null;
  episode?: number | null;
  seasons?: NextEpisodeSeasonInfo[] | null;
  lastEpisodeToAir?: { season_number?: number; episode_number?: number; air_date?: string | null } | null;
  seriesStatus?: string | null;
  today?: string;
}): ConfirmedNextEpisode | null | undefined {
  const season = Number(input.season);
  const episode = Number(input.episode);
  if (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1) {
    return undefined;
  }
  const order = (s: number, e: number) => s * 100000 + e;
  // Histórico é numeração da fonte; temporadas/último exibido vêm do
  // TMDB. Série por partes (Black Clover T5 = TMDB T2) comparava
  // maçã com laranja e nunca confirmava o próximo.
  const seasons = mapTmdbSeasonsToSource(input.tmdbId, input.seasons || [])
    .map((s) => ({
      season: Number(s?.season_number),
      count: Number(s?.episode_count),
      airDate: typeof s?.air_date === "string" ? s.air_date : "",
    }))
    .filter((s) => Number.isInteger(s.season) && s.season >= 1 && Number.isInteger(s.count) && s.count > 0)
    .sort((a, b) => a.season - b.season);
  if (seasons.length === 0) return undefined;

  const current = seasons.find((s) => s.season === season);
  // Episódio assistido além da contagem do TMDB: numeração do catálogo
  // diverge (absoluta/temporada reagrupada) — inconclusivo, nunca
  // declarar fim de série nem pular pra temporada seguinte.
  if (current && episode > current.count) return undefined;
  let candidate: ConfirmedNextEpisode | null = null;
  if (current && episode < current.count) {
    candidate = { season, episode: episode + 1 };
  } else {
    const nextSeason = seasons.find((s) => s.season > season);
    if (nextSeason) candidate = { season: nextSeason.season, episode: 1 };
  }
  // Sem candidato nas contagens: fim de temporada/série conhecido.
  // Temporada atual ausente das contagens (catálogo à frente do TMDB)
  // é inconclusivo, não ausência provada.
  if (!candidate) return current ? null : undefined;

  const mappedLast = mapTmdbEpisodeToSource(
    input.tmdbId,
    Number(input.lastEpisodeToAir?.season_number),
    Number(input.lastEpisodeToAir?.episode_number),
  );
  const lastSeason = mappedLast.season;
  const lastEpisode = mappedLast.episode;
  if (Number.isInteger(lastSeason) && lastSeason >= 1 && Number.isInteger(lastEpisode) && lastEpisode >= 1) {
    // Candidato além do último exibido ainda não saiu (anunciado ≠
    // assistível): não é próximo confirmado.
    return order(candidate.season, candidate.episode) <= order(lastSeason, lastEpisode)
      ? candidate
      : null;
  }

  const ended = /^(ended|canceled|cancelled)$/i.test(String(input.seriesStatus || ""));
  if (ended) return candidate;
  // Sem last_episode_to_air e série em andamento: a contagem pode
  // incluir episódio anunciado/não exibido — inconclusivo.
  return undefined;
}
