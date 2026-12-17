import type { Request, Response } from 'express';
import { once } from 'node:events';

/** Status que provam token/arquivo morto: invalidar cache e renovar 1x. */
export function isStreamtapeMediaTokenInvalidStatus(status: number | undefined | null): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

function allowedMediaUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password &&
      ['tapecontent.net', 'streamtape.com', 'streamtape.net', 'streamtape.cc', 'streamtape.site']
        .some(host => url.hostname === host || url.hostname.endsWith('.' + host));
  } catch { return false; }
}

/** Retry only before response headers: never splice bytes from different tokens. */
export async function proxyStreamtapeMedia(req: Request, res: Response, options: {
  url: string; fileId: string;
  refresh: (fileId: string) => Promise<string | null>;
  /** Chamado quando o upstream prova que a URL morreu (401/403/404/410 ou
   * página HTML/JSON no lugar do vídeo): quem chama apaga essa URL do cache. */
  invalidate?: (fileId: string, url: string, status: number) => void;
  timeoutMs?: number;
  observe?: (ok: boolean, latencyMs?: number) => void;
}) {
  if (!allowedMediaUrl(options.url)) { res.status(400).end('URL de streaming inválida.'); return; }
  const timeoutMs = options.timeoutMs ?? 15000;
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: '*/*', 'Accept-Encoding': 'identity', Referer: 'https://streamtape.com/', Origin: 'https://streamtape.com',
    ...(req.headers.range ? { Range: String(req.headers.range) } : {}),
  };
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disconnected = false;
  const client = new AbortController();
  const stop = () => {
    if (res.writableEnded) return; // close pós-finish não é desconexão
    disconnected = true;
    clearTimeout(timer);
    controller?.abort();
    if (!client.signal.aborted) client.abort();
  };
  res.once('close', stop);
  let url = options.url;
  try {
    for (let attempt = 0; attempt < 2 && !disconnected; attempt++) {
      controller = new AbortController();
      clearTimeout(timer);
      timer = setTimeout(() => controller?.abort(), Math.min(timeoutMs, 6000));
      const started = Date.now();
      let upstream: globalThis.Response | undefined;
      try {
        upstream = await fetch(url, { headers, signal: controller.signal });
        clearTimeout(timer);
      } catch {
        clearTimeout(timer);
        if (disconnected) return;
      }
      const rejectedMedia = upstream?.ok && /text\/html|application\/json/i.test(upstream.headers.get('content-type') || '');
      const tokenInvalid = !!upstream && (isStreamtapeMediaTokenInvalidStatus(upstream.status) || rejectedMedia);
      if (tokenInvalid && options.fileId) options.invalidate?.(options.fileId, url, upstream!.status);
      const retryable = !upstream || rejectedMedia || isStreamtapeMediaTokenInvalidStatus(upstream.status) ||
        [429, 500, 502, 503, 504].includes(upstream.status);
      if (retryable) options.observe?.(false);
      else if (upstream?.ok) options.observe?.(true, Date.now() - started);
      if (attempt === 0 && retryable && options.fileId) {
        await upstream?.body?.cancel().catch(() => {});
        // The resolver has its own bounded deadline; client disconnect cancels
        // this response and prevents any subsequent CDN request.
        const fresh = await options.refresh(options.fileId);
        if (disconnected) return;
        if (fresh && allowedMediaUrl(fresh)) { url = fresh; continue; }
        res.status(502).end('StreamTape temporariamente indisponível.'); return;
      }
      if (!upstream || rejectedMedia) { res.status(502).end('Falha ao conectar ao vídeo do StreamTape.'); return; }
      res.status(upstream.status);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('X-Accel-Buffering', 'no');
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const value = upstream.headers.get(key);
        if (value !== null) res.setHeader(key, value);
      }
      if (!upstream.body) { res.end(); return; }
      // Idle-timeout só enquanto espera bytes do upstream (reader.read),
      // nunca enquanto espera o drain de um cliente lento — mesmo padrão do
      // MixDrop. Com pipe()+timer por 'data', backpressure do celular
      // pausava a origem e o timer matava um stream saudável.
      const reader = upstream.body.getReader();
      try {
        while (!disconnected) {
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await Promise.race([
              reader.read(),
              new Promise<never>((_, reject) => {
                idleTimer = setTimeout(() => {
                  reject(new Error('CDN stopped sending bytes'));
                  controller?.abort();
                }, timeoutMs);
              }),
            ]);
          } finally { clearTimeout(idleTimer); }
          if (chunk.done) { res.end(); return; }
          if (!chunk.value.byteLength) continue;
          if (!res.write(chunk.value)) await once(res, 'drain', { signal: client.signal });
        }
      } catch {
        options.observe?.(false);
        controller?.abort();
        if (!disconnected) res.destroy();
      } finally {
        void reader.cancel().catch(() => {});
      }
      return;
    }
  } catch {
    clearTimeout(timer);
    controller?.abort();
    if (disconnected) return;
    if (res.headersSent) res.destroy();
    else res.status(502).end('Erro de comunicação com o StreamTape.');
  } finally {
    clearTimeout(timer);
    res.off('close', stop);
  }
}
