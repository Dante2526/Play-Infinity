export type PlaybackHealthState = 'available' | 'unavailable' | 'unknown';
export type PlaybackHealthAudio = 'dub' | 'leg' | 'unknown';
export interface PlaybackHealthResult {
  mediaKind?: 'hls' | 'mp4';
  /** Áudio da fonte quando o probe sabe (dub = dublado PT-BR); ausente = não sabe. */
  audio?: PlaybackHealthAudio;
  state: PlaybackHealthState;
  checkedAt: number;
  reason: string;
}

/**
 * Falha de lookup/resolver → saúde. Só 404/410 é prova de ausência
 * (unavailable); timeout/rede (status null), 400, 403, 429 e 5xx (502 do
 * lookup incluso) são transitórios: unknown, nunca unavailable — senão um
 * soluço do upstream esconde o servidor do seletor como se não tivesse o
 * conteúdo. Lookup 200 com available=false é tratado na rota (definitivo,
 * salvo contradição com hint de catálogo).
 */
export function lookupFailureHealth(status: number | null | undefined): Omit<PlaybackHealthResult, 'checkedAt'> {
  if (status === 404 || status === 410) return { state: 'unavailable', reason: 'not_found' };
  return { state: 'unknown', reason: status ? 'upstream_' + status : 'network' };
}

/** Bounded per-worker cache and admission control; concurrent viewers share probes. */
export function createPlaybackHealthCache(options: { timeoutMs?: number; concurrency?: number; maxEntries?: number } = {}) {
  const cache = new Map<string, { result: PlaybackHealthResult; expires: number }>();
  const inflight = new Map<string, Promise<PlaybackHealthResult>>();
  let active = 0;
  return async (key: string, probe: (signal: AbortSignal) => Promise<Omit<PlaybackHealthResult, 'checkedAt'>>) => {
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    if (inflight.has(key)) return inflight.get(key)!;
    // Do not create a backlog of scraping tasks when the VPS is busy.
    if (active >= (options.concurrency ?? 6)) {
      return { state: 'unknown' as const, checkedAt: Date.now(), reason: 'busy' };
    }
    active++;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let released = false;
    let pending: Promise<PlaybackHealthResult>;
    const release = () => {
      if (released) return;
      released = true;
      if (graceTimer) clearTimeout(graceTimer);
      active--;
      if (inflight.get(key) === pending) inflight.delete(key);
    };
    const work = Promise.resolve().then(() => probe(controller.signal))
      .catch(() => ({ state: 'unknown' as const, reason: 'network' }));
    // Slot de admissão só volta quando o probe real termina (ou o teto do
    // órfão vence): liberar no timeout com probe ainda rodando furava o
    // teto de concorrência sob carga, igual ao pool de fontes.
    void work.then(release, release);
    const deadline = new Promise<Omit<PlaybackHealthResult, 'checkedAt'>>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ state: 'unknown', reason: 'timeout' });
        if (!released) {
          graceTimer = setTimeout(release, options.timeoutMs ?? 7000);
          if (typeof (graceTimer as any)?.unref === 'function') (graceTimer as any).unref();
        }
      }, options.timeoutMs ?? 7000);
    });
    pending = Promise.race([work, deadline]).then(result => {
      const value = { ...result, checkedAt: Date.now() };
      if (cache.size >= (options.maxEntries ?? 2000)) cache.delete(cache.keys().next().value!);
      cache.set(key, { result: value, expires: Date.now() + (result.state === 'available' ? 60000 : 15000) });
      return value;
    }).finally(() => {
      clearTimeout(timer);
      controller.abort();
    });
    inflight.set(key, pending);
    return pending;
  };
}

/** Read a tiny prefix, then cancel, even when an origin ignores Range. */
export async function readHealthPrefix(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = value.subarray(0, limit - size);
      chunks.push(piece); size += piece.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

export async function probeHealthMedia(url: string, signal: AbortSignal, fetchImpl = fetch): Promise<Omit<PlaybackHealthResult, 'checkedAt'>> {
  const response = await fetchImpl(url, { signal, headers: { Range: 'bytes=0-1023' } });
  const prefix = await readHealthPrefix(response, 1024);
  if (response.status === 404 || response.status === 410) return { state: 'unavailable', reason: 'not_found' };
  if (!response.ok) return { state: 'unknown', reason: 'upstream_' + response.status };
  const text = new TextDecoder().decode(prefix).trimStart();
  const type = response.headers.get('content-type') || '';
  // HTTP 200 can also be a login/error page: it is not evidence of media.
  const mp4 = prefix.length >= 12 && new TextDecoder().decode(prefix.subarray(4, 8)) === 'ftyp';
  // Masters HLS do FirePlayer (Saimo) têm linhas EXT-X-MEDIA gigantes (URIs
  // assinadas) — nos 1024 bytes do prefixo pode não aparecer nem #EXTINF nem
  // #EXT-X-STREAM-INF. Qualquer tag #EXT-X-* após #EXTM3U é playlist HLS
  // legítima; página de login não começa com #EXTM3U.
  const hls = text.startsWith('#EXTM3U') && /#EXT(?:INF|-X-[A-Z-]+):/.test(text);
  const transportStream = prefix.length >= 189 && prefix[0] === 0x47 && prefix[188] === 0x47;
  if (mp4 || hls || (type.includes('video/mp2t') && transportStream)) return { state: 'available', reason: 'media_verified', ...(mp4 ? { mediaKind: 'mp4' as const } : hls ? { mediaKind: 'hls' as const } : {}) };
  return { state: 'unknown', reason: 'unverified_body' };
}
