import { getApiBaseUrl } from '../utils/apiBaseUrl';
export type ServerHealth = { state: 'available' | 'unavailable' | 'unknown'; checkedAt: number; reason: string; iframeUrl?:string; mediaKind?: 'hls' | 'mp4'; audio?: 'dub' | 'leg' | 'unknown' };
export type ServerHealthMap = Record<string, ServerHealth>;

export const PLAYBACK_HEALTH_AVAILABLE_TTL_MS = 75000;
export const PLAYBACK_HEALTH_OTHER_TTL_MS = 20000;

/** Health expirado não prova nada: nem available provado, nem absent eterno. */
export function isPlaybackHealthExpired(value: ServerHealth | undefined, now = Date.now()): boolean {
  if (!value || !Number.isFinite(value.checkedAt)) return false;
  return now - value.checkedAt > (value.state === 'available'
    ? PLAYBACK_HEALTH_AVAILABLE_TTL_MS
    : PLAYBACK_HEALTH_OTHER_TTL_MS);
}

export function playbackHealthState(health: ServerHealthMap, key: string): ServerHealth['state'] {
  const value = health[key];
  if (!value || isPlaybackHealthExpired(value)) return 'unknown';
  return value.state;
}

/**
 * Normaliza o mapa por checkedAt (M2): entrada expirada vira inconclusiva
 * re-sondável (state unknown, sem áudio/mídia/URL velhos) em vez de mandar
 * na cascata/seletor após reprodução longa. Sem checkedAt finito mantém o
 * valor (fixtures/chamadas legadas; produção sempre grava checkedAt).
 */
export function normalizePlaybackHealth(health: ServerHealthMap, now = Date.now()): ServerHealthMap {
  let changed = false;
  const out: ServerHealthMap = {};
  for (const [key, value] of Object.entries(health || {})) {
    if (value && isPlaybackHealthExpired(value, now)) {
      changed = true;
      out[key] = { state: 'unknown', checkedAt: value.checkedAt, reason: 'expired' };
    } else {
      out[key] = value;
    }
  }
  return changed ? out : health;
}

/**
 * Keep provider/audio priority within each tier; unknown is still eligible.
 * WatchPlay é reserva (Near, 15/12/2026): dentro do mesmo tier de saúde,
 * atrás dos provados — mesma evidência, só ordem. A lista de entrada já
 * traz o Watch por último (playerServers); o desempate aqui garante a
 * cascata mesmo se a ordem de entrada mudar.
 */
export function rankPlaybackServers<T extends { key: string }>(servers: T[], health: ServerHealthMap): T[] {
  const tier = (key: string) => playbackHealthState(health, key) === 'available' ? 0 : playbackHealthState(health, key) === 'unavailable' ? 2 : 1;
  return servers.filter(server => tier(server.key) < 2).sort((a, b) =>
    tier(a.key) - tier(b.key) ||
    Number(a.key === 'srv_watchplay') - Number(b.key === 'srv_watchplay'));
}

export function chooseHealthStartupServer<T extends { key: string }>(servers: T[], health: ServerHealthMap, selected: string, playbackStarted: boolean, attempted: Set<string>): T | undefined {
  // Catalogue-backed players own bounded intra-provider source cycles.
  // Exhaust Encontrei/Vizer before a background poll changes providers.
  if (['srv_streamtape', 'srv_mixdrop', 'srv_byse'].includes(selected) || playbackStarted || playbackHealthState(health, selected) === 'available') return undefined;
  return rankPlaybackServers(servers, health).find(server => server.key !== selected && playbackHealthState(health, server.key) === 'available' && !attempted.has(server.key));
}

export async function fetchPlaybackHealth(input: {
  id: string; type: 'movie' | 'tv'; season: number; episode: number; servers: string[]; name?: string;
}, signal: AbortSignal): Promise<ServerHealthMap> {
  const origin = getApiBaseUrl();
  const query = new URLSearchParams({ id: input.id, type: input.type, s: String(input.season), e: String(input.episode), servers: input.servers.filter(key=>key!=='srv_byse').join(','), name: input.name || '' });
  const response = await fetch(origin + '/api/playback-health?' + query, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Health check unavailable');
  const data = await response.json();
  const identity = `${input.type}:${input.id}:${input.type === 'tv' ? `${input.season}:${input.episode}` : ''}`;
  if (data.identity !== identity) throw new Error('Health check content mismatch');
  const result: ServerHealthMap = {};
  for (const key of input.servers) {
    const value = data.servers?.[key];
    if (value && ['available', 'unavailable', 'unknown'].includes(value.state) && Number.isFinite(value.checkedAt)) result[key] = value;
  }
  return result;
}
