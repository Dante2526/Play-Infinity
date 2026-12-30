import { createMediaSourcePool, type PoolProbeResult, type PoolResolveResult } from './mediaSourcePool';
import { readHealthPrefix } from './playbackHealth';
import { isPlaceholderMp4Size } from './placeholderMedia';
export type { CatalogueMediaSource as StreamtapeSource } from './mediaSourcePool';
export function createStreamtapeSourcePool(options: {
  resolve: (fileId: string, refresh?: boolean) => Promise<PoolResolveResult>;
  probe?: (url: string, signal: AbortSignal) => Promise<PoolProbeResult>;
  timeoutMs?: number; ttlMs?: number; now?: () => number;
}) {
  const probe = options.probe || (async (url: string, signal: AbortSignal) => {
    const response = await fetch(url, { signal, headers: { Range: 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Referer: 'https://streamtape.com/', Origin: 'https://streamtape.com' } });
    // 429/5xx da CDN = busy transitório, não fonte morta (não desce áudio).
    if (response.status === 429 || response.status >= 500) { await response.body?.cancel().catch(() => {}); return { busy: true as const }; }
    const bytes = await readHealthPrefix(response, 1024);
    // ftyp sozinho aprova placeholder anti-cópia de ~60s (poucos MB).
    return response.ok && bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === 'ftyp' && !isPlaceholderMp4Size(response.headers, response.status);
  });
  return createMediaSourcePool({ ...options, probe });
}
