import { createMediaSourcePool, type PoolResolveResult } from '../mediaSourcePool';
import { readHealthPrefix } from '../playbackHealth';
import { allowedByseMediaUrl, BYSE_USER_AGENT } from './core';
export function createByseSourcePool(options: {
  resolve: (id: string, refresh?: boolean) => Promise<PoolResolveResult>;
  fetch: typeof fetch;
  timeoutMs?: number;
  ttlMs?: number;
}) {
  const fresh = new Set<string>();
  const pool = createMediaSourcePool({
    // Cold Byse resolution pays a CPU-heavy PoW: serialize cold candidates
    // instead of racing them (MixDrop/StreamTape keep parallel measurement).
    expensiveColdResolution: true,
    timeoutMs: options.timeoutMs ?? 35000,
    ttlMs: options.ttlMs ?? 10 * 60 * 1000,
    resolve: (id, refresh) => {
      const force = fresh.delete(id);
      return options.resolve(id, refresh || force);
    },
    probe: async (url, signal) => {
      // Never follow a redirect outside the same allowlist enforced by the proxy.
      for (let hop = 0; hop < 4; hop++) {
        if (!allowedByseMediaUrl(url)) return false;
        const r = await options.fetch(url, { signal, redirect: 'manual', headers: { 'User-Agent': BYSE_USER_AGENT, 'Accept-Encoding': 'identity' } });
        if (r.status >= 300 && r.status < 400) { const next = r.headers.get('location'); await r.body?.cancel(); if (!next) return false; url = new URL(next, url).href; continue; }
        // 429/5xx da CDN é transitório (busy), não fonte morta: o pool não
        // pode penalizar nem descer de camada de áudio por isso.
        if (r.status === 429 || r.status >= 500) { await r.body?.cancel().catch(() => {}); return { busy: true as const }; }
        const prefix = await readHealthPrefix(r, 1024);
        return r.ok && new TextDecoder().decode(prefix).trimStart().startsWith('#EXTM3U');
      }
      return false;
    },
  });
  return {
    ...pool,
    refresh(id: string) {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return;
      if (fresh.size >= 1000) fresh.delete(fresh.values().next().value!);
      fresh.add(id);
      pool.report(id, false);
    }
  };
}
