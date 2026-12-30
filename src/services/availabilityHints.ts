// Lógica pura de confirmação de disponibilidade + selo de áudio da Home.
//
// Verdade na interface: um título entra em hero/lançamentos quando QUALQUER
// servidor homologado confirma fonte (Byse, MixDrop, StreamTape, Saimo,
// Vidara, Lulu, VIP, WatchPlay, AniDigital...), nunca só hosters de arquivo.
// O selo Dublado/Legendado só nasce de hint confirmado pelo backend
// (batch/snapshot); desconhecido = sem selo, nunca inventado.
//
// Contratos consumidos (tolerante a variações de shape):
//  POST /api/check-playable-batch -> { playableIds?, playableMovieIds?,
//    playableSeriesIds?, items?: [{ id, type, playable?, audio?, servers? }] }
//    audio: 'dub' | 'sub' | null quando confirmado.
//  GET /api/available-tmdb-ids -> { movieIds, seriesIds, deadMovieIds?,
//    deadSeriesIds?, updatedAt?, version?, audioHints? }

import { mapTmdbEpisodeToSource, mapTmdbSeasonsToSource } from '../utils/tmdbSourceSeasonMapping.ts';

export type AudioHint = 'dub' | 'sub';
export type MediaKind = 'movie' | 'tv';

export const RELEASE_CHECK_LIMIT = 20; // desconhecidos por fileira/ciclo
export const RELEASE_POSITIVE_TTL_MS = 10 * 60 * 1000;
export const RELEASE_NEGATIVE_TTL_MS = 10 * 60 * 1000;
export const BATCH_POSITIVE_TTL_MS = 60 * 60 * 1000;
export const BATCH_NEGATIVE_TTL_MS = 10 * 60 * 1000;

export const hintKey = (type: MediaKind, id: number): string => `${type}:${id}`;

export function normalizeAudioHint(value: unknown): AudioHint | null {
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return normalizeAudioHint(obj.audio ?? obj.audioHint ?? obj.hint ?? null);
  }
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  // 'pt-br'/'português' genérico não prova dublagem (pode ser legenda): sem selo.
  if (v === 'dub' || v === 'dublado' || v === 'dublada') return 'dub';
  if (v === 'sub' || v === 'leg' || v === 'legendado' || v === 'legendada') return 'sub';
  return null;
}

export const EMBEDDED_AUDIO_HINT_TTL_MS = BATCH_POSITIVE_TTL_MS;

/**
 * Selo exibido: hint fresco (snapshot/confirmado agora) vence o
 * embutido no item/cache; embutido sem carimbo ou vencido expira —
 * selo velho de cache de 24h não pode contradizer a fonte atual.
 */
export function resolveAudioHint(
  fresh: AudioHint | null | undefined,
  embedded: AudioHint | null | undefined,
  embeddedAt: number | null | undefined,
  now: number = Date.now(),
): AudioHint | null {
  if (fresh === 'dub' || fresh === 'sub') return fresh;
  if ((embedded === 'dub' || embedded === 'sub')
    && typeof embeddedAt === 'number' && embeddedAt > 0
    && now - embeddedAt < EMBEDDED_AUDIO_HINT_TTL_MS) return embedded;
  return null;
}

export function audioBadgeLabel(hint: AudioHint | null | undefined): 'Dublado' | 'Legendado' | null {
  if (hint === 'dub') return 'Dublado';
  if (hint === 'sub') return 'Legendado';
  return null;
}

const toIdSet = (value: unknown): Set<number> => {
  const out = new Set<number>();
  if (!Array.isArray(value)) return out;
  for (const raw of value) {
    const id = Number(raw && typeof raw === 'object' ? (raw as any).id ?? (raw as any).tmdbId : raw);
    if (Number.isInteger(id) && id > 0) out.add(id);
  }
  return out;
};

const entryType = (entry: any, fallback?: MediaKind): MediaKind | null => {
  const t = String(entry?.type ?? entry?.mediaType ?? entry?.media_type ?? '').toLowerCase();
  if (t === 'movie') return 'movie';
  if (t === 'tv' || t === 'series' || t === 'serie') return 'tv';
  return fallback ?? null;
};

const entryId = (entry: any): number => Number(entry?.id ?? entry?.tmdbId ?? entry?.tmdb_id ?? 0);

const entryServers = (entry: any): string[] => {
  const raw = entry?.servers ?? entry?.serverNames ?? entry?.sources;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s: any) => (typeof s === 'string' ? s : String(s?.name ?? s?.server ?? s?.id ?? '')))
    .filter(Boolean);
};

/** Extrai hints de áudio de mapas {id: 'dub'} / {'movie:123': {audio:'sub'}}. */
function collectAudioMap(raw: unknown, into: Map<string, AudioHint>, fallbackType?: MediaKind, untyped?: Map<number, AudioHint>): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const hint = normalizeAudioHint(value);
    if (!hint) continue;
    const typed = /^(movie|tv|series):(\d+)$/.exec(key);
    if (typed) {
      into.set(hintKey(typed[1] === 'movie' ? 'movie' : 'tv', Number(typed[2])), hint);
    } else if (/^\d+$/.test(key) && fallbackType) {
      into.set(hintKey(fallbackType, Number(key)), hint);
    } else if (/^\d+$/.test(key) && untyped) {
      // Sem tipo: guarda à parte. Filme e série compartilham o espaço
      // numérico — aplicar aos dois lados pintava o selo do título errado.
      // Quem tem contexto (batch) resolve pelo tipo pedido; snapshot, sem
      // contexto, descarta (selo errado é pior que selo nenhum).
      untyped.set(Number(key), hint);
    }
  }
}

export interface BatchConfirmation {
  playable: boolean;
  audio: AudioHint | null;
  servers: string[];
}

/**
 * Interpreta a resposta do batch para os itens pedidos. Confirmado = id nos
 * conjuntos playable* OU entrada por item com playable/servers/audio (o
 * contrato só manda audio quando confirmado). Sem entrada = não confirmado
 * nesta resposta (o chamador decide cache negativo só em resposta ok).
 */
export function parsePlayableBatch(
  data: any,
  requested: Array<{ id: number; type: MediaKind }>,
): Map<string, BatchConfirmation> {
  const out = new Map<string, BatchConfirmation>();
  if (!data || typeof data !== 'object') return out;
  const playableAll = toIdSet(data.playableIds ?? data.playable_ids);
  const playableMovies = toIdSet(data.playableMovieIds ?? data.playable_movie_ids);
  const playableSeries = toIdSet(data.playableSeriesIds ?? data.playable_series_ids);
  const hasSets = playableAll.size > 0 || playableMovies.size > 0 || playableSeries.size > 0
    || Array.isArray(data.playableIds) || Array.isArray(data.playableMovieIds) || Array.isArray(data.playableSeriesIds);

  const audioMap = new Map<string, AudioHint>();
  const untypedAudio = new Map<number, AudioHint>();
  collectAudioMap(data.audioHints ?? data.audioById ?? data.audio, audioMap, undefined, untypedAudio);
  collectAudioMap(data.movieAudioHints, audioMap, 'movie');
  collectAudioMap(data.seriesAudioHints, audioMap, 'tv');

  const entries = [data.items, data.results, data.details, data.playable]
    .find((v) => Array.isArray(v)) as any[] | undefined;
  const byKey = new Map<string, any>();
  const untypedEntries = new Map<number, any>();
  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = entryId(entry);
    if (!id) continue;
    const type = entryType(entry);
    if (type) byKey.set(hintKey(type, id), entry);
    else untypedEntries.set(id, entry);
    const hint = normalizeAudioHint(entry.audio ?? entry.audioHint);
    if (hint) {
      if (type) audioMap.set(hintKey(type, id), hint);
      else untypedAudio.set(id, hint);
    }
  }

  // Entrada/hint sem tipo só vale se o id foi pedido num tipo só; pedido
  // como filme E série, é ambíguo e não confirma nem ganha selo.
  const requestedTypesById = new Map<number, Set<MediaKind>>();
  for (const req of requested) {
    const set = requestedTypesById.get(req.id) || new Set<MediaKind>();
    set.add(req.type);
    requestedTypesById.set(req.id, set);
  }
  for (const [id, entry] of untypedEntries) {
    const types = requestedTypesById.get(id);
    if (types && types.size === 1) byKey.set(hintKey([...types][0], id), entry);
  }
  for (const [id, hint] of untypedAudio) {
    const types = requestedTypesById.get(id);
    if (types && types.size === 1) audioMap.set(hintKey([...types][0], id), hint);
  }

  for (const req of requested) {
    const key = hintKey(req.type, req.id);
    const entry = byKey.get(key);
    const servers = entry ? entryServers(entry) : [];
    const audio = audioMap.get(key) ?? null;
    let playable: boolean;
    if (entry && typeof entry.playable === 'boolean') playable = entry.playable;
    else if (entry && typeof entry.available === 'boolean') playable = entry.available;
    else if (hasSets) {
      // playableIds é a UNIÃO sem tipo: com os conjuntos tipados presentes
      // ela não pode confirmar o lado errado do mesmo id numérico.
      const hasTypedSets = Array.isArray(data.playableMovieIds) || Array.isArray(data.playableSeriesIds)
        || Array.isArray(data.playable_movie_ids) || Array.isArray(data.playable_series_ids);
      playable = (!hasTypedSets && playableAll.has(req.id))
        || (req.type === 'movie' ? playableMovies.has(req.id) : playableSeries.has(req.id))
        || servers.length > 0
        || audio !== null;
    } else {
      playable = servers.length > 0 || audio !== null;
    }
    out.set(key, { playable, audio: playable ? audio : null, servers });
  }
  return out;
}

// Chaves de fonte conhecidas numa resposta /api/encontrei-lookup. Qualquer
// servidor homologado confirma — não só Byse/MixDrop/StreamTape.
const LOOKUP_SOURCE_KEYS = [
  'byse', 'mixdrop', 'mixdrop_encontrei', 'mixdrop_vizer', 'streamtape',
  'doodstream', 'saimo', 'vidara', 'lulu', 'lulustream', 'vip', 'myembed',
  'watchplay', 'watchplayer', 'anidigital', 'meusanimes', 'ani', 'filemoon', 'voe',
  'streamwish', 'vidhide', 'rpmshare', 'upns', 'player',
] as const;

const truthySource = (value: unknown): boolean => {
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return ['url', 'link', 'embed', 'src', 'id', 'fileId', 'file_id']
      .some((k) => typeof obj[k] === 'string' ? (obj[k] as string).trim().length > 0 : !!obj[k]);
  }
  return false;
};

/** Fallback unitário: a resposta do lookup confirma fonte em algum servidor? */
export function lookupResponseHasSource(data: any): boolean {
  if (!data || typeof data !== 'object' || data.error) return false;
  if (data.playable === true || data.available === true) return true;
  if (entryServers(data).length > 0) return true;
  return LOOKUP_SOURCE_KEYS.some((key) => truthySource(data[key]))
    || (Array.isArray(data.download_sources) && data.download_sources.length > 0);
}

export interface RuntimeSnapshot {
  movieIds: Set<number>;
  seriesIds: Set<number>;
  deadMovieIds: Set<number>;
  deadSeriesIds: Set<number>;
  audio: Map<string, AudioHint>;
  updatedAt: string | null;
  version: string | null;
}

/** Parse tolerante do snapshot runtime; null = inutilizável (fallback embutido). */
export function parseRuntimeSnapshot(data: any): RuntimeSnapshot | null {
  if (!data || typeof data !== 'object') return null;
  const movieIds = toIdSet(data.movieIds ?? data.movie_ids ?? data.movies);
  const seriesIds = toIdSet(data.seriesIds ?? data.series_ids ?? data.series);
  // Shape legado {ids:[...]} sem separação: vale para os dois tipos.
  const legacy = toIdSet(data.ids);
  for (const id of legacy) { movieIds.add(id); seriesIds.add(id); }
  const deadMovieIds = toIdSet(data.deadMovieIds ?? data.dead_movie_ids);
  const deadSeriesIds = toIdSet(data.deadSeriesIds ?? data.dead_series_ids);
  const deadLegacy = toIdSet(data.deadIds ?? data.dead_ids);
  for (const id of deadLegacy) { deadMovieIds.add(id); deadSeriesIds.add(id); }

  const audio = new Map<string, AudioHint>();
  collectAudioMap(data.audioHints ?? data.audioById ?? data.audio, audio);
  collectAudioMap(data.movieAudioHints, audio, 'movie');
  collectAudioMap(data.seriesAudioHints, audio, 'tv');
  const entries = [data.items, data.results].find((v) => Array.isArray(v)) as any[] | undefined;
  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = entryId(entry);
    const hint = normalizeAudioHint(entry.audio ?? entry.audioHint);
    if (!id || !hint) continue;
    const type = entryType(entry);
    if (type) audio.set(hintKey(type, id), hint);
    // Sem tipo no snapshot: ambíguo entre filme/série de mesmo id, descarta.
  }

  const usable = movieIds.size > 0 || seriesIds.size > 0
    || deadMovieIds.size > 0 || deadSeriesIds.size > 0;
  if (!usable) return null;
  return {
    movieIds,
    seriesIds,
    deadMovieIds,
    deadSeriesIds,
    audio,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
    version: data.version != null ? String(data.version) : null,
  };
}

/**
 * Decisão do snapshot runtime para um título:
 *  false = morto confirmado (dead*Ids) — exclui mesmo se o embutido tinha;
 *  true  = presente no runtime;
 *  null  = sem opinião — quem chama usa o snapshot embutido (união: o runtime
 *          adiciona e mata, nunca esconde catálogo por omissão).
 */
export function runtimeAvailability(
  snapshot: RuntimeSnapshot | null,
  type: MediaKind | null,
  id: number,
): boolean | null {
  if (!snapshot || !id) return null;
  if (type === 'movie') {
    if (snapshot.deadMovieIds.has(id)) return false;
    if (snapshot.movieIds.has(id)) return true;
    return null;
  }
  if (type === 'tv') {
    if (snapshot.deadSeriesIds.has(id)) return false;
    if (snapshot.seriesIds.has(id)) return true;
    return null;
  }
  const alive = snapshot.movieIds.has(id) || snapshot.seriesIds.has(id);
  const deadMovie = snapshot.deadMovieIds.has(id);
  const deadSeries = snapshot.deadSeriesIds.has(id);
  if (alive) return true;
  if (deadMovie && deadSeries) return false;
  return null;
}

export interface CandidateEntry<T> {
  item: T;
  source: number;
  index: number;
}

/** Dedupe entre fontes preservando a primeira ocorrência (ordem da fileira). */
export function mergeCandidates<T extends { id: number }>(sources: T[][]): Array<CandidateEntry<T>> {
  const seen = new Set<number>();
  const out: Array<CandidateEntry<T>> = [];
  sources.forEach((list, source) => {
    (list || []).forEach((item, index) => {
      if (!item || !Number.isInteger(item.id) || item.id <= 0 || seen.has(item.id)) return;
      seen.add(item.id);
      out.push({ item, source, index });
    });
  });
  return out;
}

/**
 * Fila de confirmação do ciclo: até `limit` desconhecidos, round-robin entre
 * fontes (a fonte por data não fica faminta atrás da de popularidade) e,
 * dentro da fonte, quem foi tentado há mais tempo primeiro. Confirmados e
 * negativos ainda válidos ficam fora.
 */
export function pickCheckQueue<T extends { id: number }>(
  entries: Array<CandidateEntry<T>>,
  opts: {
    limit?: number;
    confirmedIds: Set<number>;
    negativeUntil: Map<number, number>;
    lastAttempt: Map<number, number>;
    now: number;
  },
): Array<CandidateEntry<T>> {
  const limit = opts.limit ?? RELEASE_CHECK_LIMIT;
  const bySource = new Map<number, Array<CandidateEntry<T>>>();
  for (const entry of entries) {
    if (opts.confirmedIds.has(entry.item.id)) continue;
    const negative = opts.negativeUntil.get(entry.item.id);
    if (negative && negative > opts.now) continue;
    const list = bySource.get(entry.source) || [];
    list.push(entry);
    bySource.set(entry.source, list);
  }
  for (const list of bySource.values()) {
    list.sort((a, b) =>
      ((opts.lastAttempt.get(a.item.id) || 0) - (opts.lastAttempt.get(b.item.id) || 0))
      || (a.index - b.index));
  }
  const queues = [...bySource.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
  const out: Array<CandidateEntry<T>> = [];
  let progressed = true;
  while (out.length < limit && progressed) {
    progressed = false;
    for (const queue of queues) {
      if (out.length >= limit) break;
      const next = queue.shift();
      if (next) { out.push(next); progressed = true; }
    }
  }
  return out;
}

export interface SeasonTarget {
  season: number;
  episode: number;
}

/**
 * Temporada recente de uma série (temporada nova de série antiga vira
 * lançamento): episódio mais recente no ar dentro da janela, ou a temporada
 * mais nova com estreia dentro da janela. Null = nada recente conhecido.
 */
export function recentSeasonTarget(
  details: {
    id?: number;
    seasons?: Array<{ season_number?: number; episode_count?: number; air_date?: string | null }> | null;
    last_episode_to_air?: { season_number?: number; episode_number?: number; air_date?: string | null } | null;
  } | null | undefined,
  now: number,
  windowDays = 180,
): SeasonTarget | null {
  if (!details) return null;
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  const recent = (date?: string | null): boolean => {
    if (!date) return false;
    const ts = Date.parse(date);
    return Number.isFinite(ts) && ts <= now + 24 * 60 * 60 * 1000 && now - ts <= windowMs;
  };
  const last = details.last_episode_to_air;
  if (last && Number(last.season_number) > 0 && recent(last.air_date)) {
    // Alvo é sondado na fonte: numeração TMDB de série por partes
    // (Black Clover T2) sondava episódio antigo como se fosse o novo.
    return mapTmdbEpisodeToSource(
      details.id,
      Number(last.season_number),
      Math.max(1, Number(last.episode_number) || 1),
    );
  }
  const seasons = mapTmdbSeasonsToSource(details.id, details.seasons || [])
    .filter((s) => Number(s.season_number) > 0 && Number(s.episode_count) > 0 && recent(s.air_date))
    .sort((a, b) => Number(b.season_number) - Number(a.season_number));
  if (seasons.length) return { season: Number(seasons[0].season_number), episode: 1 };
  return null;
}
