import { createMediaSourcePool, type PoolResolveResult } from '../mediaSourcePool';
import { readHealthPrefix } from '../playbackHealth';
import { allowedByseMediaUrl, BYSE_USER_AGENT } from './core';
import { hlsManifestDurationSeconds, hlsVariantUrl, isPlaceholderDuration } from '../placeholderMedia';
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
        if (!r.ok) { await r.body?.cancel().catch(() => {}); return false; }
        // Manifesto inteiro (teto 512KB): #EXTM3U sozinho aprova cópia-
        // placeholder anti-cópia de ~60s (Reacher T1E6). Master -> segue
        // uma variante (allowlist de novo) e soma EXTINF; duração <120s
        // é cópia morta, pool cai pra próxima. Sem EXTINF legível,
        // mantém o veredito antigo (fail-open).
        const manifest = new TextDecoder().decode(await readHealthPrefix(r, 512 * 1024));
        if (!manifest.trimStart().startsWith('#EXTM3U')) return false;
        let duration = hlsManifestDurationSeconds(manifest);
        if (duration === null) {
          const variant = hlsVariantUrl(manifest, url);
          if (variant && allowedByseMediaUrl(variant)) {
            const vr = await options.fetch(variant, { signal, redirect: 'manual', headers: { 'User-Agent': BYSE_USER_AGENT, 'Accept-Encoding': 'identity' } });
            if (vr.ok) duration = hlsManifestDurationSeconds(new TextDecoder().decode(await readHealthPrefix(vr, 512 * 1024)));
            else await vr.body?.cancel().catch(() => {});
          }
        }
        return !isPlaceholderDuration(duration);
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
