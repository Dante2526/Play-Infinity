import zlib from "zlib";
import type { NextFunction, Request, Response } from "express";

/**
 * Gzip de respostas textuais (JS/CSS/HTML/JSON).
 *
 * O Express servia tudo sem compressão: o bundle inicial (~1,9 MB)
 * e os JSON de API viajavam crus da VPS até a borda/cliente. Nginx
 * documentado não tem gzip e nem todo caminho passa por CDN que
 * comprime. Aqui só entra conteúdo textual >= 1 kB, sem Range, sem
 * Content-Encoding prévio e sem no-transform — vídeo, manifesto HLS
 * e proxy de stream nunca são tocados (allowlist de content-type).
 *
 * Assets com hash (/assets/*) são imutáveis: a versão comprimida
 * fica em cache de memória com teto em bytes, então o custo de CPU
 * do gzip é pago uma vez por worker/release, não por request.
 * JSON de API é comprimido por request (pequeno, nível 6).
 */

export const GZIP_MIN_BYTES = 1024;
export const GZIP_ASSET_CACHE_MAX_BYTES = 12 * 1024 * 1024;

const COMPRESSIBLE_TYPE =
  /^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/i;

export function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(",") : header;
  return value
    .split(",")
    .some((part) => {
      const [name, ...params] = part.trim().split(";");
      if (name.trim().toLowerCase() !== "gzip" && name.trim() !== "*") return false;
      const q = params
        .map((p) => p.trim())
        .find((p) => p.toLowerCase().startsWith("q="));
      return !q || Number(q.slice(2)) > 0;
    });
}

export function shouldCompress(input: {
  method: string;
  acceptEncoding?: string | string[];
  contentType?: string;
  contentEncoding?: string;
  cacheControl?: string;
  hasRange: boolean;
  statusCode: number;
  byteLength: number;
}): boolean {
  if (input.method !== "GET" && input.method !== "POST") return false;
  if (input.hasRange) return false;
  if (input.statusCode !== 200) return false;
  if (input.byteLength < GZIP_MIN_BYTES) return false;
  if (input.contentEncoding) return false;
  if (input.cacheControl && /no-transform/i.test(input.cacheControl)) return false;
  if (!input.contentType || !COMPRESSIBLE_TYPE.test(input.contentType)) return false;
  return acceptsGzip(input.acceptEncoding);
}

interface CachedAsset {
  body: Buffer;
  contentType: string;
  cacheControl?: string;
}

const assetCache = new Map<string, CachedAsset>();
let assetCacheBytes = 0;

export function gzipAssetCacheStats(): { entries: number; bytes: number } {
  return { entries: assetCache.size, bytes: assetCacheBytes };
}

function cacheAsset(key: string, entry: CachedAsset): void {
  if (entry.body.length > GZIP_ASSET_CACHE_MAX_BYTES) return;
  const previous = assetCache.get(key);
  if (previous) {
    assetCacheBytes -= previous.body.length;
    assetCache.delete(key);
  }
  while (assetCacheBytes + entry.body.length > GZIP_ASSET_CACHE_MAX_BYTES) {
    const oldest = assetCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    assetCacheBytes -= assetCache.get(oldest)!.body.length;
    assetCache.delete(oldest);
  }
  assetCache.set(key, entry);
  assetCacheBytes += entry.body.length;
}

export function compressionMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.headers.range || !acceptsGzip(req.headers["accept-encoding"])) {
    return next();
  }

  const reqPath = (req as any).path || String(req.url || "").split("?")[0];
  const isHashedAsset = req.method === "GET" && reqPath.startsWith("/assets/");
  if (isHashedAsset) {
    const hit = assetCache.get(reqPath);
    if (hit) {
      res.setHeader("Content-Type", hit.contentType);
      if (hit.cacheControl) res.setHeader("Cache-Control", hit.cacheControl);
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Vary", "Accept-Encoding");
      res.setHeader("Content-Length", String(hit.body.length));
      res.end(hit.body);
      return;
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let passthrough = false;

  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);


  // Só intercepta respostas que podem ser bufferizadas sem segurar
  // stream: asset estático, JSON de API ou HTML. O resto passa direto.
  const mayBuffer =
    isHashedAsset ||
    reqPath === "/" ||
    !reqPath.startsWith("/api/") ||
    // Download sem Range (web <a>) não pode bufferizar 8MB antes
    // do 1º byte nem passar pelo gzip: vídeo nunca comprime.
    (!/(proxy|stream|hls|segment|manifest|playlist)/i.test(reqPath) &&
     reqPath !== "/api/download" && reqPath !== "/api/download-ticket");
  if (!mayBuffer) return next();

  (res as any).write = (chunk: any, encoding?: any, callback?: any): boolean => {
    const cb = typeof encoding === "function" ? encoding : callback;
    if (passthrough) return originalWrite(chunk, encoding, callback);
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : undefined);
    chunks.push(buf);
    total += buf.length;
    // Resposta grande demais para bufferizar com segurança (não é
    // asset/JSON típico): devolve o que juntou e segue em passthrough.
    if (total > 8 * 1024 * 1024) {
      passthrough = true;
      for (const part of chunks) originalWrite(part);
      chunks.length = 0;
    }
    if (cb) cb();
    return true;
  };

  (res as any).end = (chunk?: any, encoding?: any, callback?: any): Response => {
    const cb = typeof chunk === "function" ? chunk : typeof encoding === "function" ? encoding : callback;
    if (passthrough) {
      return originalEnd(chunk, encoding, callback);
    }
    if (chunk && typeof chunk !== "function") {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : undefined);
      chunks.push(buf);
      total += buf.length;
    }
    const body = Buffer.concat(chunks);
    chunks.length = 0;

    const compress = shouldCompress({
      method: req.method,
      acceptEncoding: req.headers["accept-encoding"],
      contentType: String(res.getHeader("content-type") || ""),
      contentEncoding: String(res.getHeader("content-encoding") || ""),
      cacheControl: String(res.getHeader("cache-control") || ""),
      hasRange: Boolean(req.headers.range),
      statusCode: res.statusCode,
      byteLength: body.length,
    });

    if (!compress) {
      if (!res.getHeader("content-length") && body.length) {
        res.setHeader("Content-Length", String(body.length));
      }
      return originalEnd(body, cb);
    }

    zlib.gzip(body, { level: 6 }, (err, compressed) => {
      if (err || compressed.length >= body.length) {
        if (!res.getHeader("content-length")) {
          res.setHeader("Content-Length", String(body.length));
        }
        originalEnd(body, cb);
        return;
      }
      res.removeHeader("Content-Length");
      // ETag do arquivo cru não vale para a variante comprimida.
      res.removeHeader("ETag");
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Vary", "Accept-Encoding");
      res.setHeader("Content-Length", String(compressed.length));
      if (isHashedAsset) {
        cacheAsset(reqPath, {
          body: compressed,
          contentType: String(res.getHeader("content-type") || "application/octet-stream"),
          cacheControl: String(res.getHeader("cache-control") || "") || undefined,
        });
      }
      originalEnd(compressed, cb);
    });
    return res;
  };

  next();
}
