import type { Request, Response } from 'express';
import { once } from 'node:events';
import { proxyMediaFraming } from '../utils/proxyStream';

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
  /** Prazo só pros headers do upstream. Download passa 30s: o teto
   *  fixo de 6s abortava pré-headers lento na VPS saturada e virava
   *  502/renovação em loop; streaming mantém 6s (troca rápida). */
  headerTimeoutMs?: number;
  /** Prazo do peek do 1º byte pré-headers. Download: 8s — usar o
   *  idle de corpo (45s) aqui segurava os headers ao cliente por
   *  45s e o nginx/cliente (60s) matava antes do 1º byte. */
  peekTimeoutMs?: number;
  observe?: (ok: boolean, latencyMs?: number) => void;
  /** Download: anexo só quando a mídia validou (erro não vira .mp4). */
  downloadFilename?: string;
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
      timer = setTimeout(() => controller?.abort(),
        options.headerTimeoutMs ?? Math.min(timeoutMs, 6000));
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
      // Framing (CL/CR/CE) validado ANTES de comprometer headers, mesmo
      // contrato do Saimo MP4: 206 com CL total, gzip descomprimido pelo
      // fetch com CL codificado, 206 sem CR ou em offset errado são o
      // ERR_CONTENT_LENGTH_MISMATCH do <video>. Inválido (ou 2xx sem
      // corpo) é retryable pré-headers: invalida a URL, observa falha e
      // renova 1x com token fresco; repetindo, 502 sem header de mídia.
      // Não-ok (ex.: 416 de Range além do EOF) segue passthrough com
      // CL/CR crus — framing só governa corpo de mídia 200/206, e 200
      // codificado segue chunked sem CL/CR.
      const framing = upstream?.ok && !rejectedMedia ? proxyMediaFraming({
        status: upstream.status,
        contentLength: upstream.headers.get('content-length'),
        contentRange: upstream.headers.get('content-range'),
        contentEncoding: upstream.headers.get('content-encoding'),
        requestedRange: req.headers.range ? String(req.headers.range) : null,
        // Download corta no span (expectedBytes): CL=total da CDN na
        // sonda não vira 502. Streaming segue estrito.
        tolerateFullContentLength: Boolean(options.downloadFilename),
      }) : null;
      const framingInvalid = !!upstream && upstream.ok && !rejectedMedia &&
        (!framing?.ok || !upstream.body);
      if (framingInvalid && options.fileId) options.invalidate?.(options.fileId, url, upstream.status);
      const retryable = !upstream || rejectedMedia || framingInvalid || isStreamtapeMediaTokenInvalidStatus(upstream.status) ||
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
      if (!upstream || rejectedMedia || framingInvalid) { res.status(502).end('Falha ao conectar ao vídeo do StreamTape.'); return; }
      // Peek pré-commit (mesmo contrato Saimo/MixDrop download): corpo
      // que nasce morto (headers ok, EOF/reset sem o 1º byte) vira
      // renovação/502 HTTP, não TypeError de corpo no cliente.
      let peekReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let peekFirst: Uint8Array | null = null;
      if (framing?.ok && upstream.body) {
        peekReader = upstream.body.getReader();
        let peekTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const first = await Promise.race([
            peekReader.read(),
            new Promise<never>((_resolve, reject) => {
              peekTimer = setTimeout(() => {
                // Aborta o FETCH, não só rejeita a corrida: sem abort o
                // socket upstream ficava aberto pingando/segurando a
                // conexão enquanto o retry abria outra (e o cancel do
                // reader podia pendurar atrás do read travado). O
                // controller é por tentativa — o retry cria um novo.
                controller?.abort();
                reject(new Error('peek timeout'));
              }, options.peekTimeoutMs ?? timeoutMs);
            }),
          ]);
          if (!first.done && first.value?.byteLength) peekFirst = first.value;
        } catch { /* morto no peek */ } finally { clearTimeout(peekTimer); }
        if (!peekFirst) {
          controller?.abort();
          try { await peekReader.cancel(); } catch {}
          options.observe?.(false);
          if (options.fileId) options.invalidate?.(options.fileId, url, upstream.status);
          if (attempt === 0 && options.fileId && !disconnected) {
            const fresh = await options.refresh(options.fileId);
            if (disconnected) return;
            if (fresh && allowedMediaUrl(fresh)) { url = fresh; continue; }
          }
          res.status(502).end('StreamTape não entregou o arquivo.'); return;
        }
      }
      res.status(framing?.ok ? framing.status : upstream.status);
      if (framing?.ok && options.downloadFilename && !req.headers.range) {
        res.setHeader('Content-Disposition', `attachment; filename="${options.downloadFilename}"`);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('X-Accel-Buffering', 'no');
      for (const key of ['content-type', 'accept-ranges']) {
        const value = upstream.headers.get(key);
        if (value !== null) res.setHeader(key, value);
      }
      if (framing?.ok) {
        // Só CL/CR validados (CL sintetizado do span quando o 206 vem
        // sem CL); chunked não promete byte nenhum.
        if (framing.contentLength !== null) res.setHeader('content-length', String(framing.contentLength));
        if (framing.contentRange) res.setHeader('content-range', framing.contentRange);
      } else {
        // Passthrough não-ok (416 etc.): CL/CR do upstream são a resposta.
        for (const key of ['content-length', 'content-range']) {
          const value = upstream.headers.get(key);
          if (value !== null) res.setHeader(key, value);
        }
      }
      if (!upstream.body) { res.removeHeader('content-length'); res.end(); return; }
      // Commit explícito: sem flush, um corpo que já nasce truncado
      // (chunk curto + EOF no mesmo tick) destrói o socket antes dos
      // headers saírem e o cliente vê reset sem status/CL em vez do
      // 200/206 prometido que não foi entregue.
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      // Idle-timeout só enquanto espera bytes do upstream (reader.read),
      // nunca enquanto espera o drain de um cliente lento — mesmo padrão do
      // MixDrop. Com pipe()+timer por 'data', backpressure do celular
      // pausava a origem e o timer matava um stream saudável.
      const reader = peekReader || upstream.body.getReader();
      // Contagem contra o CL prometido (expectedBytes do framing):
      // excedente é cortado e encerra limpo; EOF curto é truncado —
      // destroy (nunca end fingindo corpo completo), observa falha e
      // invalida a URL pra próxima tentativa não repetir a mesma cópia
      // (headers já foram: sem retry/renovação neste request).
      const expectedBytes = framing?.ok ? framing.expectedBytes : null;
      const upstreamStatus = upstream.status;
      let sentBytes = 0;
      let pendingFirst = peekFirst;
      try {
        while (!disconnected) {
          if (pendingFirst) {
            let value = pendingFirst;
            pendingFirst = null;
            if (expectedBytes !== null) {
              const remaining = expectedBytes - sentBytes;
              if (remaining <= 0) { res.end(); return; }
              if (value.byteLength > remaining) value = value.subarray(0, remaining);
            }
            sentBytes += value.byteLength;
            if (!res.write(value)) await once(res, 'drain', { signal: client.signal });
            if (expectedBytes !== null && sentBytes >= expectedBytes) { res.end(); return; }
            continue;
          }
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
          if (chunk.done) {
            if (expectedBytes !== null && sentBytes < expectedBytes && !disconnected) {
              options.observe?.(false);
              if (options.fileId) options.invalidate?.(options.fileId, url, upstreamStatus);
              controller?.abort();
              res.destroy();
              return;
            }
            if (!disconnected) res.end();
            return;
          }
          if (!chunk.value.byteLength) continue;
          let value = chunk.value;
          if (expectedBytes !== null) {
            const remaining = expectedBytes - sentBytes;
            if (remaining <= 0) { res.end(); return; }
            if (value.byteLength > remaining) value = value.subarray(0, remaining);
          }
          sentBytes += value.byteLength;
          if (!res.write(value)) await once(res, 'drain', { signal: client.signal });
          if (expectedBytes !== null && sentBytes >= expectedBytes) { res.end(); return; }
        }
      } catch {
        options.observe?.(false);
        // Erro/stall com CL prometido não entregue também é truncado.
        if (!disconnected && expectedBytes !== null && sentBytes < expectedBytes && options.fileId) {
          options.invalidate?.(options.fileId, url, upstreamStatus);
        }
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
