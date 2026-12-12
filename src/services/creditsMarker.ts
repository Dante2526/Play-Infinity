// Marcador de créditos (bônus opcional) — TheIntroDB API v4, sem auth.
//
// Desenho: playback NUNCA bloqueia nisto. Uma consulta assíncrona por
// episódio (quando a duração real fica conhecida, p/ enviar duration_ms e
// validar sanidade), timeout curto, falha silenciosa total, cache longo
// (positivo e negativo) em memória + localStorage. Sem marcador válido, o
// comportamento é idêntico ao fallback por tempo restante
// (nextEpisodeTransition.ts).
//
// Identidade: o app tem tmdbId (sempre) e imdbId (às vezes); não tem
// tvdb_id nos metadados do player. A API aceita TMDB/IMDb como fallback
// de identidade; enviamos tmdb_id + season + episode + duration_ms (ou
// imdb_id quando não há TMDB). A assinatura exata p/ TMDB/episódio não foi
// confirmada contra a API real (sem tráfego de teste): o parse é tolerante
// a vários formatos de resposta e qualquer divergência vira "sem
// marcador" — nunca erro visível.
//
// AniSkip (anime): follow-up documentado, não integrado agora — exige
// mapeamento p/ MAL id, que o app não tem; sem isso a consulta seria
// chute. Anime segue no fallback por tempo restante (limiares adaptativos
// já cobrem episódio de ~23min).

export interface CreditsMarker {
  startSec: number;
  endSec: number | null;
}

export interface CreditsMarkerQuery {
  tmdbId?: number | null;
  imdbId?: string | null;
  season: number;
  episode: number;
  /** Duração real conhecida (s), p/ duration_ms e sanidade. */
  durationSec: number;
}

export const CREDITS_MARKER_TIMEOUT_MS = 2_500;
export const CREDITS_MARKER_POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CREDITS_MARKER_NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STORAGE_KEY = "playinfinity_credits_markers_v1";
const MAX_STORED_ENTRIES = 300;

const API_BASE = "https://api.theintrodb.org/v4/media";

/** URL da consulta, ou null sem identidade utilizável. */
export function buildCreditsMarkerUrl(query: CreditsMarkerQuery): string | null {
  const params = new URLSearchParams();
  if (query.tmdbId && Number.isInteger(query.tmdbId) && query.tmdbId > 0) {
    params.set("tmdb_id", String(query.tmdbId));
  } else if (query.imdbId && /^tt\d+$/.test(query.imdbId.trim())) {
    params.set("imdb_id", query.imdbId.trim());
  } else {
    return null;
  }
  if (Number.isInteger(query.season) && query.season >= 1) params.set("season", String(query.season));
  if (Number.isInteger(query.episode) && query.episode >= 1) params.set("episode", String(query.episode));
  if (Number.isFinite(query.durationSec) && query.durationSec > 0) {
    params.set("duration_ms", String(Math.round(query.durationSec * 1000)));
  }
  return `${API_BASE}?${params.toString()}`;
}

function segmentBounds(seg: any): { startMs: number; endMs: number | null } | null {
  if (!seg || typeof seg !== "object") return null;
  const startMs = Number(seg.start_ms ?? seg.startMs ?? seg.start);
  if (!Number.isFinite(startMs) || startMs < 0) return null;
  // `start` sem sufixo pode vir em segundos em formatos alternativos:
  // valores < 10000 com duração de episódio em ms são tratados como s.
  const start = seg.start_ms === undefined && seg.startMs === undefined && startMs < 10_000
    ? startMs * 1000
    : startMs;
  const rawEnd = seg.end_ms ?? seg.endMs ?? seg.end;
  let end: number | null = null;
  if (rawEnd !== undefined && rawEnd !== null) {
    const endNum = Number(rawEnd);
    if (Number.isFinite(endNum) && endNum > 0) {
      end = seg.end_ms === undefined && seg.endMs === undefined && endNum < 10_000 ? endNum * 1000 : endNum;
    }
  }
  return { startMs: start, endMs: end };
}

/**
 * Parse tolerante da resposta: aceita {segments:[{type:"credits",...}]},
 * {credits:[{...}]}, {data:{...}} e arrays soltos. Devolve o segmento de
 * créditos mais tardio (créditos finais, não um "credits" de abertura) ou
 * null. Nunca lança.
 */
export function parseCreditsMarker(data: unknown): { marker: CreditsMarker; responseDurationMs: number | null } | null {
  try {
    const root: any = (data as any)?.data ?? data;
    if (!root || typeof root !== "object") return null;
    const responseDurationMs = Number(root.duration_ms ?? root.durationMs);
    const candidates: any[] = [];
    const collect = (list: unknown, typeFilter: boolean) => {
      if (!Array.isArray(list)) return;
      for (const seg of list) {
        if (typeFilter && String(seg?.type || "").toLowerCase() !== "credits") continue;
        candidates.push(seg);
      }
    };
    collect(root.segments, true);
    collect(root.credits, false);
    if (Array.isArray(root)) collect(root, true);
    let best: { startMs: number; endMs: number | null } | null = null;
    for (const seg of candidates) {
      const bounds = segmentBounds(seg);
      if (!bounds) continue;
      if (!best || bounds.startMs > best.startMs) best = bounds;
    }
    if (!best) return null;
    return {
      marker: {
        startSec: best.startMs / 1000,
        endSec: best.endMs !== null ? best.endMs / 1000 : null,
      },
      responseDurationMs: Number.isFinite(responseDurationMs) && responseDurationMs > 0
        ? responseDurationMs
        : null,
    };
  } catch {
    return null;
  }
}

/**
 * Sanidade do marcador contra a duração REAL desta versão/encode:
 * - start dentro da duração e não antes de 70% dela (créditos no meio do
 *   episódio = outra versão/marcador errado);
 * - faltando no máximo min(300s, max(60s, 25% da duração)) a partir do
 *   start (créditos de 10min não existem; se "começam" aí, é divergência);
 * - end coerente (depois do start, até duração + 30s de tolerância,
 *   segmento de no máximo 360s);
 * - duration_ms da resposta, se presente, a até 10% ou 120s da real.
 * Inválido => null (fallback por tempo restante).
 */
export function validateCreditsMarker(
  marker: CreditsMarker | null,
  durationSec: number,
  responseDurationMs?: number | null,
): CreditsMarker | null {
  if (!marker || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const { startSec, endSec } = marker;
  if (!Number.isFinite(startSec) || startSec <= 0 || startSec >= durationSec) return null;
  if (startSec < durationSec * 0.7) return null;
  const maxCreditsSec = Math.min(300, Math.max(60, durationSec * 0.25));
  if (durationSec - startSec > maxCreditsSec) return null;
  if (endSec !== null) {
    if (!Number.isFinite(endSec) || endSec <= startSec) return null;
    if (endSec > durationSec + 30) return null;
    if (endSec - startSec > 360) return null;
  }
  if (responseDurationMs) {
    const diffSec = Math.abs(responseDurationMs / 1000 - durationSec);
    if (diffSec > Math.max(120, durationSec * 0.1)) return null;
  }
  return marker;
}

// ── Cache (memória + localStorage), positivo e negativo ──────────────────

interface CacheEntry {
  marker: CreditsMarker | null;
  savedAt: number;
}

const memoryCache = new Map<string, CacheEntry>();

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function creditsMarkerCacheKey(query: CreditsMarkerQuery): string | null {
  const id = query.tmdbId && query.tmdbId > 0
    ? `tmdb:${query.tmdbId}`
    : query.imdbId
      ? `imdb:${query.imdbId.trim()}`
      : null;
  if (!id) return null;
  return `${id}:s${query.season}e${query.episode}`;
}

function entryFresh(entry: CacheEntry, now: number): boolean {
  const ttl = entry.marker ? CREDITS_MARKER_POSITIVE_TTL_MS : CREDITS_MARKER_NEGATIVE_TTL_MS;
  return now - entry.savedAt >= 0 && now - entry.savedAt <= ttl;
}

function readStored(storage: StorageLike | null): Record<string, CacheEntry> {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStored(storage: StorageLike | null, key: string, entry: CacheEntry, now: number) {
  if (!storage) return;
  try {
    const all = readStored(storage);
    all[key] = entry;
    // Poda: vencidos primeiro, depois os mais antigos até o teto.
    for (const [k, v] of Object.entries(all)) {
      if (!v || typeof v.savedAt !== "number" || !entryFresh(v, now)) delete all[k];
    }
    const keys = Object.keys(all).sort((a, b) => all[a].savedAt - all[b].savedAt);
    while (keys.length > MAX_STORED_ENTRIES) delete all[keys.shift()!];
    storage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* quota/TV sem storage: cache só em memória */ }
}

/** Cache hit fresco (positivo ou negativo), ou undefined p/ buscar. */
export function readCreditsMarkerCache(
  query: CreditsMarkerQuery,
  now: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): CreditsMarker | null | undefined {
  const key = creditsMarkerCacheKey(query);
  if (!key) return null;
  const mem = memoryCache.get(key);
  if (mem && entryFresh(mem, now)) return mem.marker;
  const stored = readStored(storage)[key];
  if (stored && typeof stored.savedAt === "number" && entryFresh(stored, now)) {
    memoryCache.set(key, stored);
    return stored.marker ?? null;
  }
  return undefined;
}

export function writeCreditsMarkerCache(
  query: CreditsMarkerQuery,
  marker: CreditsMarker | null,
  now: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
) {
  const key = creditsMarkerCacheKey(query);
  if (!key) return;
  const entry: CacheEntry = { marker, savedAt: now };
  memoryCache.set(key, entry);
  writeStored(storage, key, entry, now);
}

/** Só p/ testes: limpa a memória entre casos. */
export function clearCreditsMarkerMemoryCache() {
  memoryCache.clear();
}

/**
 * Busca o marcador (cache -> rede com timeout -> sanidade -> cache).
 * Falha silenciosa total: qualquer erro/timeout/formato inesperado vira
 * null (e negativo cacheado, p/ não martelar a API a cada episódio).
 * `fetcher` injetável p/ testes sem rede.
 */
export async function fetchCreditsMarker(
  query: CreditsMarkerQuery,
  opts: {
    fetcher?: typeof fetch;
    storage?: StorageLike | null;
    now?: number;
    timeoutMs?: number;
  } = {},
): Promise<CreditsMarker | null> {
  const now = opts.now ?? Date.now();
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const cached = readCreditsMarkerCache(query, now, storage);
  if (cached !== undefined) {
    // Mesmo cacheado, revalida contra a duração real DESTA versão.
    return validateCreditsMarker(cached, query.durationSec);
  }
  const url = buildCreditsMarkerUrl(query);
  if (!url) return null;
  const fetcher = opts.fetcher ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? CREDITS_MARKER_TIMEOUT_MS);
  try {
    const res = await fetcher(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json().catch(() => null);
    const parsed = parseCreditsMarker(data);
    const marker = parsed
      ? validateCreditsMarker(parsed.marker, query.durationSec, parsed.responseDurationMs)
      : null;
    writeCreditsMarkerCache(query, marker, now, storage);
    return marker;
  } catch {
    writeCreditsMarkerCache(query, null, now, storage);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
