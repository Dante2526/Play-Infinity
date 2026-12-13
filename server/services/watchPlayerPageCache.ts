/**
 * Cache curto + dedup da página HTML do WatchPlayer (v2.watchplay.shop).
 *
 * A mesma página é buscada pelo probe de saúde (playbackHealth) e, logo
 * depois, pela abertura do player — e de novo a cada retry/troca de
 * episódio de volta. Sem cache, cada uma dessas é um fetch upstream novo
 * dentro do deadline de abertura. Aqui:
 *  - sucesso (HTTP 200) fica 60s: a página embute a URL do manifesto, que
 *    pode ser assinada — TTL curto para não servir manifesto vencido;
 *  - não-200 fica 15s (negativo curto): fail-fast repetido sem congelar
 *    um episódio que acabou de entrar no ar;
 *  - chamadas concorrentes para a mesma URL compartilham UM fetch.
 *
 * Trade-off de banda: só o HTML da página passa pela VPS. Assets e o
 * stream de vídeo continuam indo direto da CDN do provedor para o
 * navegador do cliente (base href + URLs absolutas na sanitização) —
 * zero-banda de vídeo preservado.
 */

export interface WatchPlayerPage {
  status: number;
  /** URL final após redirect manual (ou a pedida, se não houve). */
  finalUrl: string;
  html: string;
  /** Location do redirect para login/admin/painel, quando barrado. */
  blockedRedirect: boolean;
}

export type WatchPlayerPageFetch = (url: string, timeoutMs: number) => Promise<WatchPlayerPage>;

export const WATCH_PLAYER_PAGE_OK_TTL_MS = 60 * 1000;
export const WATCH_PLAYER_PAGE_NEGATIVE_TTL_MS = 15 * 1000;

interface PageCacheEntry {
  page: WatchPlayerPage;
  expiresAt: number;
  bytes: number;
}

// Orçamento em BYTES além do teto de entradas: 300 páginas de até 2MB
// = 600MB num heap de 384MB/worker. Mesmo padrão do htmlCache embed.
export const WATCH_PLAYER_PAGE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const WATCH_PLAYER_PAGE_CACHE_MAX_ENTRIES = 300;

const pageCache = new Map<string, PageCacheEntry>();
const pageInflight = new Map<string, Promise<WatchPlayerPage>>();
let pageCacheBytes = 0;

function pageCacheDelete(url: string): void {
  const hit = pageCache.get(url);
  if (hit) pageCacheBytes -= hit.bytes;
  pageCache.delete(url);
}

export async function fetchWatchPlayerPageCached(
  url: string,
  timeoutMs: number,
  fetchImpl: WatchPlayerPageFetch,
  now: number = Date.now()
): Promise<WatchPlayerPage> {
  const cached = pageCache.get(url);
  if (cached && cached.expiresAt > now) return cached.page;
  if (cached) pageCacheDelete(url);

  const inflight = pageInflight.get(url);
  if (inflight) return inflight;

  const promise = (async (): Promise<WatchPlayerPage> => {
    try {
      const page = await fetchImpl(url, timeoutMs);
      const ttl = page.status === 200 && !page.blockedRedirect
        ? WATCH_PLAYER_PAGE_OK_TTL_MS
        : WATCH_PLAYER_PAGE_NEGATIVE_TTL_MS;
      // Tetos rígidos de entradas E bytes (poda só de expirados não
      // segurava páginas frescas) e HTML gigante nunca entra no cache.
      const bytes = page.html?.length || 0;
      if (bytes <= 2 * 1024 * 1024) {
        pageCacheDelete(url);
        while (
          pageCache.size >= WATCH_PLAYER_PAGE_CACHE_MAX_ENTRIES ||
          pageCacheBytes + bytes > WATCH_PLAYER_PAGE_CACHE_MAX_BYTES
        ) {
          const oldest = pageCache.keys().next().value;
          if (oldest === undefined) break;
          pageCacheDelete(oldest);
        }
        pageCache.set(url, { page, expiresAt: Date.now() + ttl, bytes });
        pageCacheBytes += bytes;
      }
      return page;
    } finally {
      pageInflight.delete(url);
    }
  })();
  pageInflight.set(url, promise);
  return promise;
}
