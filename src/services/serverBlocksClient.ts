// Cliente da lista de servidores bloqueados pelo admin por tmdbId.
// Extraído de VideoPlayerModal.tsx (Fase 1 da refatoração, sem mudança de comportamento).

// Cache em memória dos server blocks por tmdbId (TTL curto + invalidação instantânea)
const _serverBlocksCache = new Map<number, { timestamp: number; keys: Set<string> }>();
const SERVER_BLOCKS_CACHE_TTL = 15 * 1000;
const SERVER_BLOCKS_CACHE_MAX = 100; // TTL não removia: 1 entrada/título p/ sempre

if (typeof window !== "undefined") {
  window.addEventListener("playinfinity:server_blocks_changed", () => {
    _serverBlocksCache.clear();
  });
}

/**
 * Busca lista de server_keys bloqueados para um tmdbId.
 * Retorna Set vazio se não há blocks ou se fetch falha.
 */
export async function fetchBlockedServers(tmdbId: number | string | undefined, forceRefresh = false): Promise<Set<string>> {
  if (!tmdbId) return new Set();
  const id = Number(tmdbId);
  if (isNaN(id)) return new Set();

  const cached = _serverBlocksCache.get(id);
  if (!forceRefresh && cached && Date.now() - cached.timestamp < SERVER_BLOCKS_CACHE_TTL) {
    return cached.keys;
  }

  // Timeout curto fail-open: a escolha do servidor aguarda esta lista, e
  // um /api/server-blocks pendurado (VPS reiniciando) travava a abertura
  // para sempre, sem watchdog (ele só existe com iframe montado).
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`/api/server-blocks?tmdb_id=${id}&_t=${Date.now()}`, { cache: "no-store", signal: controller.signal });
    if (!res.ok) return cached?.keys || new Set();
    const data = await res.json();
    const keys = new Set<string>(data.blockedServerKeys || []);
    if (_serverBlocksCache.has(id)) _serverBlocksCache.delete(id);
    while (_serverBlocksCache.size >= SERVER_BLOCKS_CACHE_MAX) {
      _serverBlocksCache.delete(_serverBlocksCache.keys().next().value!);
    }
    _serverBlocksCache.set(id, { timestamp: Date.now(), keys });
    return keys;
  } catch {
    return cached?.keys || new Set();
  } finally {
    clearTimeout(timeoutId);
  }
}
