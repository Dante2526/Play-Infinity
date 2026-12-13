import { Capacitor } from '@capacitor/core';
import { INITIAL_LIVE_CHANNELS, dedupeLiveServers, type LiveChannel } from '../data/liveChannels';

let catalogue = INITIAL_LIVE_CHANNELS;
let loadedAt = 0;
let inflight: Promise<LiveChannel[]> | null = null;
// Catálogo admin (com bloqueados) tem cache próprio: nunca polui o
// catálogo público que a página de TV consome via getLiveCatalogue().
let adminCatalogue: LiveChannel[] | null = null;
let adminLoadedAt = 0;
let adminInflight: Promise<LiveChannel[]> | null = null;
export const getLiveCatalogue = () => catalogue;

function parseCatalogue(data: any): LiveChannel[] {
  if (!data?.success || !Array.isArray(data.channels) || !data.channels.length) {
    throw Error('Catálogo de TV inválido');
  }
  return data.channels
    .filter((ch: any) => ch && typeof ch.id === 'string' && typeof ch.name === 'string' && Array.isArray(ch.servers))
    .map((ch: LiveChannel) => ({ ...ch, servers: dedupeLiveServers(ch.servers) }))
    .filter((ch: LiveChannel) => ch.servers.length > 0);
}

/**
 * Catálogo público já vem sem canais bloqueados/removidos (filtro no
 * servidor). `includeBlocked` é só do painel admin (exige token admin;
 * o servidor responde 401/403 sem ele) para enxergar/restaurar ocultos.
 */
export function fetchLiveCatalogue(opts: { includeBlocked?: boolean } = {}): Promise<LiveChannel[]> {
  const origin = Capacitor.isNativePlatform() ? 'https://play-infinity.stream' : '';
  if (opts.includeBlocked) {
    if (adminInflight) return adminInflight;
    if (adminCatalogue && Date.now() - adminLoadedAt < 60000) return Promise.resolve(adminCatalogue);
    adminInflight = (async () => {
      const { getAdminAuthHeaders } = await import('./adminApi');
      const headers = await getAdminAuthHeaders();
      const response = await fetch(`${origin}/api/live-channels?includeBlocked=1`, {
        headers,
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw Error('Não foi possível carregar o catálogo de TV');
      adminCatalogue = parseCatalogue(await response.json());
      adminLoadedAt = Date.now();
      return adminCatalogue;
    })().finally(() => { adminInflight = null; });
    return adminInflight;
  }
  if (inflight) return inflight;
  if (loadedAt && Date.now() - loadedAt < 60000) return Promise.resolve(catalogue);
  inflight = (async () => {
    const response = await fetch(`${origin}/api/live-channels`, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw Error('Não foi possível carregar o catálogo de TV');
    catalogue = parseCatalogue(await response.json());
    loadedAt = Date.now();
    return catalogue;
  })().finally(() => { inflight = null; });
  return inflight;
}
