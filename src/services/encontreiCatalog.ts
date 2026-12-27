import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { CLIENT_LOOKUP_DEADLINE_MS, createDeadlineSignal } from './playbackRecovery';
const getApiBase = getApiBaseUrl;

export interface EncontreiResult {
  mixdrop: string | null;
  mixdrop_encontrei?: string | null;
  mixdrop_vizer?: string | null;
  streamtape?: string | null;
  doodstream?: string | null;
  byse?: string | null;
  /** Áudio por provedor ("Dublado"/"Legendado"); ausente = desconhecido. */
  server_audio?: Record<string, string>;
  download_sources?: Array<{ provider: "mixdrop" | "streamtape" | "saimo"; fileId: string; source: string; audio: string }>;
  audio: string;
  server_name: string;
  source?: string;
  season?: number;
  episode?: number;
}

// Teto LRU: maratona longa cacheava 1 entrada/episódio p/ sempre na
// sessão (fileIds de centenas de episódios retidos sem uso).
const ENCONTREI_CACHE_MAX = 120;
/** Negativo (lookup sem nenhuma fonte) expira rápido: título que entra
 * no catálogo / lookup que falhou não envenena a sessão inteira (M7). */
export const ENCONTREI_NEGATIVE_TTL_MS = 60 * 1000;
/** Positivo tem TTL próprio: fileId morto não fica pra sempre. */
export const ENCONTREI_POSITIVE_TTL_MS = 10 * 60 * 1000;

export function encontreiResultHasSource(result: EncontreiResult | null): boolean {
  return Boolean(result && (
    result.mixdrop || result.mixdrop_encontrei || result.mixdrop_vizer ||
    result.streamtape || result.doodstream || result.byse ||
    (result.download_sources && result.download_sources.length > 0)
  ));
}
export function encontreiCacheTtlMs(result: EncontreiResult | null): number {
  return encontreiResultHasSource(result)
    ? ENCONTREI_POSITIVE_TTL_MS
    : ENCONTREI_NEGATIVE_TTL_MS;
}
/**
 * Chave inclui presença de nome (M7): lookup sem nome (cast/download)
 * que volta vazio não contamina o lookup do player com nome — e vice-
 * versa. refresh continua furando a leitura do cache.
 */
export function encontreiCacheKey(base: string, name?: string): string {
  return `${base}:${name && name.trim() ? 'named' : 'anon'}`;
}

interface EncontreiCacheEntry { value: EncontreiResult | null; expiresAt: number }
const _cache = new Map<string, EncontreiCacheEntry>();
function cacheGet(key: string, now = Date.now()): EncontreiResult | null | undefined {
  const entry = _cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) { _cache.delete(key); return undefined; }
  _cache.delete(key);
  _cache.set(key, entry); // LRU: hit renova a posição (não o TTL)
  return entry.value;
}
function cacheSet(key: string, value: EncontreiResult | null, now = Date.now()): void {
  if (_cache.has(key)) _cache.delete(key);
  while (_cache.size >= ENCONTREI_CACHE_MAX) {
    _cache.delete(_cache.keys().next().value!);
  }
  _cache.set(key, { value, expiresAt: now + encontreiCacheTtlMs(value) });
}

// CRITICAL: sempre faz await mesmo no cache hit, pra dar tempo pro
// React cleanup rodar entre renders. Sem isso, cache retorna sincrónamente
// e o cancelled=false do cleanup anterior nunca é checado.
const yieldToEventLoop = () => new Promise(r => setTimeout(r, 0));

// Deadline do lookup: o fileId é aguardado na troca p/ MixDrop segurando
// a capa — fetch pendurado prendia a troca para sempre. Timeout = null
// (quem chama segue pelo fallback), sem cachear o null aqui.
async function fetchLookupJson(url: string): Promise<any | null> {
  const deadline = createDeadlineSignal(CLIENT_LOOKUP_DEADLINE_MS.catalogue);
  try {
    const res = await fetch(url, { signal: deadline.signal });
    if (!res.ok) return null;
    return await res.json();
  } finally {
    deadline.clear();
  }
}

export async function findMovieByTmdbId(tmdbId: number, refresh: boolean = false, name?: string): Promise<EncontreiResult | null> {
  const cacheKey = encontreiCacheKey(`movie:${tmdbId}`, name);
  const cached = !refresh ? cacheGet(cacheKey) : undefined;
  if (cached !== undefined) {
    await yieldToEventLoop();
    return cached;
  }
  try {
    const data = await fetchLookupJson(`${getApiBase()}/api/encontrei-lookup?tmdb_id=${tmdbId}&type=movie${refresh ? '&refresh=1' : ''}${name ? `&name=${encodeURIComponent(name)}` : ''}`);
    if (!data) { return null; }
    if (data.error) { return null; }
    const result: EncontreiResult = {
      mixdrop: data.mixdrop || null,
      mixdrop_encontrei: data.mixdrop_encontrei || null,
      mixdrop_vizer: data.mixdrop_vizer || null,
      streamtape: data.streamtape || null,
      doodstream: data.doodstream || null,
      byse: data.byse || null,
      server_audio: data.server_audio || undefined,
      download_sources: Array.isArray(data.download_sources) ? data.download_sources : undefined,
      // Áudio desconhecido é "" — nunca "Dublado" inventado.
      audio: data.audio || '', server_name: data.server_name || 'MixDrop',
      source: data.source || 'catálogo local',
    };
    cacheSet(cacheKey, result);
    return result;
  } catch { return null; }
}

export async function findEpisode(tmdbId: number, season: number, episode: number, refresh: boolean = false, name?: string): Promise<EncontreiResult | null> {
  const cacheKey = encontreiCacheKey(`tv:${tmdbId}:${season}:${episode}`, name);
  const cached = !refresh ? cacheGet(cacheKey) : undefined;
  if (cached !== undefined) {
    await yieldToEventLoop();
    return cached;
  }
  try {
    const data = await fetchLookupJson(`${getApiBase()}/api/encontrei-lookup?tmdb_id=${tmdbId}&type=tv&season=${season}&episode=${episode}${refresh ? '&refresh=1' : ''}${name ? `&name=${encodeURIComponent(name)}` : ''}`);
    if (!data) { return null; }
    if (data.error) { return null; }
    const result: EncontreiResult = {
      mixdrop: data.mixdrop || null,
      mixdrop_encontrei: data.mixdrop_encontrei || null,
      mixdrop_vizer: data.mixdrop_vizer || null,
      streamtape: data.streamtape || null,
      doodstream: data.doodstream || null,
      byse: data.byse || null,
      server_audio: data.server_audio || undefined,
      download_sources: Array.isArray(data.download_sources) ? data.download_sources : undefined,
      // Áudio desconhecido é "" — nunca "Dublado" inventado.
      audio: data.audio || '', server_name: data.server_name || 'MixDrop',
      source: data.source || 'catálogo local',
      season: data.season, episode: data.episode,
    };
    cacheSet(cacheKey, result);
    return result;
  } catch { return null; }
}

export function buildMixdropStreamUrl(fileId: string | undefined | null, context?: { id: number; season?: number; episode?: number; name?: string; time?: number; paused?: boolean; exclude?: string[] }): string | null {
  if (!fileId && !context?.id) return null;
  const params = new URLSearchParams();
  if (fileId) params.set('url', `https://mxdrop.top/e/${fileId}`);
  if (context?.id) {
    params.set('id', String(context.id));
    if (context.season !== undefined && context.episode !== undefined) { params.set('s', String(context.season)); params.set('e', String(context.episode)); }
    if (context.name) params.set('name', context.name);
    if (context.time && context.time > 0) params.set('t', String(context.time));
    if (context.paused) params.set('paused', '1');
    if (context.exclude?.length) params.set('exclude', context.exclude.join(','));
  }
  return '/api/md-stream?' + params;
}

export interface EncontreiMovie { servers: { mixdrop?: string; streamtape?: string; doodstream?: string }; audio: string; server_name: string; }
export interface EncontreiEpisode { season: number; episode: number; servers: { mixdrop?: string; streamtape?: string; doodstream?: string }; audio: string; server_name: string; }
