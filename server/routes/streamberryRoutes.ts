/**
 * ============================================================================
 * PLAY INFINITY — ROTAS STREAMBERRY (VIDARA HD & LULU HD + PROXY HLS ASSINADO)
 * ============================================================================
 *
 * GET /api/streamberry-lookup?provider=vidara|lulu&id=<tmdb>&type=movie|tv&s=1&e=1&name=<titulo>
 * GET /api/streamberry-proxy-iframe?provider=vidara|lulu&id=<tmdb>&type=movie|tv&s=1&e=1&name=<titulo>&t=0
 * GET /api/streamberry-hls?u=<url>&r=<referer>&sig=<hmac>
 */

import { Router, Request, Response } from "express";
import { Readable } from "node:stream";
import { isPrivateOrLocalHost, signProxyUrl, verifyProxySignature } from "../utils/helpers";
import { RedirectBlockedError, fetchWithValidatedRedirects, readTextWithCap, setOwnWrapperHtmlHeaders } from "../utils/httpSecurity";
import { proxyMediaCacheHeaders, proxyMediaFraming } from "../utils/proxyStream";
import { resolveLiveSegmentContentType } from "../utils/liveHlsPlaylist";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";
import {
  buildStreamberryWrapperHtml,
  invalidateStreamberryByMediaUrl,
  invalidateStreamberryIdentitiesByMediaUrl,
  isSafeStreamberryMediaUrl,
  isStreamberryRefererUrl,
  resolveStreamberryProviderStream,
  rewriteStreamberryPlaylist,
  type StreamberryProvider,
} from "../services/streamberryResolver";

export const streamberryRouter = Router();

/** Playlist HLS pelo conteúdo (cobre variante extensionless, sem .m3u8). */
export function isStreamberryManifestText(text: string): boolean {
  return String(text || "").replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

/** Status que indicam URL/token de resolução morto (cache deve cair). */
export function isStreamberryUpstreamGoneStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/**
 * Invalidação cirúrgica: token morto derruba só a resolução daquele
 * título (match por m3u8/pasta em invalidateStreamberryByMediaUrl), sem
 * clear global nem throttle — rajada de segmentos do mesmo token é
 * idempotente (segunda chamada não acha mais nada) e os demais títulos
 * seguem cacheados.
 */
export function shouldInvalidateStreamberryCache(
  status: number,
  _lastInvalidationAt?: number,
  _now?: number
): boolean {
  return isStreamberryUpstreamGoneStatus(status);
}

function invalidateStreamberryDeadMedia(status: number, mediaUrl: string): void {
  // 206 é pedaço pedido por Range, nunca prova de morte: não invalida.
  if (status === 206) return;
  if (!shouldInvalidateStreamberryCache(status)) return;
  invalidateStreamberryByMediaUrl(mediaUrl);
}

/**
 * Manifesto morto (401/403/404/410, ex.: pausa longa): invalida E
 * re-resolve a identidade servindo o manifesto NOVO nesta requisição —
 * antes só invalidava e o heartbeat seguinte devolvia a mesma URL
 * morta do cache 2h/6h (renovação ilusória). Uma tentativa só.
 */
export async function reResolveStreamberryManifest(
  status: number,
  mediaUrl: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ text: string; finalUrl: string; referer: string } | null> {
  if (status === 206 || !shouldInvalidateStreamberryCache(status)) return null;
  if (!/\.m3u8?(\?|$)/i.test(mediaUrl)) {
    invalidateStreamberryDeadMedia(status, mediaUrl);
    return null;
  }
  const identities = invalidateStreamberryIdentitiesByMediaUrl(mediaUrl);
  const identity = identities.identities[0];
  if (!identity) return null;
  // Deadline TOTAL da re-resolução (extração + manifesto novo): sem
  // timeout/signal o fetch do manifesto novo pendurava pra sempre —
  // o timer da rota abortava um controller que este fetch não ouvia.
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 12000;
  const deadlineAt = Date.now() + timeoutMs;
  try {
    const resolved = await resolveStreamberryProviderStream({
      ...identity,
      force: true,
      deadlineMs: Math.max(1, deadlineAt - Date.now()),
    });
    if (!resolved.available || !resolved.m3u8 || resolved.m3u8 === mediaUrl) return null;
    if (!isSafeStreamberryMediaUrl(resolved.m3u8)) return null;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    const upstream = await fetchWithValidatedRedirects(resolved.m3u8, {
      headers: {
        "User-Agent": STREAM_USER_AGENT,
        "Accept-Language": "pt-BR,pt;q=0.9",
        "Accept-Encoding": "identity",
        ...(resolved.referer ? { Referer: resolved.referer } : {}),
      },
      signal: opts.signal,
      timeoutMs: remainingMs,
      maxRedirects: 4,
      checkPrivateHost: isPrivateOrLocalHost,
      validateUrl: (u) => isSafeStreamberryMediaUrl(u.toString()),
    });
    if (!upstream.ok) { try { await upstream.body?.cancel(); } catch {} return null; }
    const { text, exceeded } = await readTextWithCap(upstream, 2 * 1024 * 1024, {
      timeoutMs: Math.max(1, deadlineAt - Date.now()),
      idleTimeoutMs: 5000,
    });
    if (exceeded || !isStreamberryManifestText(text)) return null;
    return { text, finalUrl: upstream.url || resolved.m3u8, referer: resolved.referer || "" };
  } catch {
    return null;
  }
}

/**
 * Range do cliente só vai pra segmento: em manifesto (.m3u8) um probe
 * bytes=0-0 devolvia 206 com "#" e o manifesto "inválido" invalidava o
 * cache saudável + 502 — mesmo contrato de saimo/watchplayer.
 */
export function streamberryUpstreamRangeHeader(
  url: string,
  range: string | undefined,
): string | undefined {
  if (!range) return undefined;
  return /\.m3u8?(\?|$)/i.test(url) ? undefined : range;
}

/** Peek é manifesto inteiro ou prefixo dele (probe truncado "#", "#EX"…)? */
export function isStreamberryManifestPeek(text: string): boolean {
  const t = String(text || "").replace(/^\uFEFF/, "").trimStart();
  return t.length > 0 && ("#EXTM3U".startsWith(t.slice(0, 7)) || t.startsWith("#EXTM3U"));
}

/**
 * Content-Type de segmento streamberry: delega ao helper canônico
 * (TS mascarado de text/css/image/* vira video/MP2T; .m4s/.aac/.vtt/
 * .key preservados pela extensão) p/ não divergir dos proxies irmãos.
 */
export function resolveStreamberrySegmentContentType(
  url: string,
  upstreamContentType: string
): string {
  return resolveLiveSegmentContentType(url, upstreamContentType);
}

const SEGMENT_IDLE_TIMEOUT_MS = 12000;

/**
 * Próximo chunk com timeout de OCIOSIDADE do upstream. O relógio só corre
 * enquanto esperamos o upstream; enquanto o cliente drena (backpressure),
 * nenhum timer está armado — cliente lento não é punido, upstream travado é.
 * (O arm-on-data anterior abortava cliente lento: com o buffer cheio, os
 * eventos de data param e o idle disparava contra quem só estava devagar.)
 */
async function nextChunkWithIdleTimeout(
  iterator: AsyncIterator<Buffer>,
  idleMs: number,
  onStall: () => void
): Promise<IteratorResult<Buffer>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onStall();
          reject(new Error("upstream idle timeout"));
        }, idleMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Escreve respeitando backpressure; false se o cliente já foi embora. */
async function writeChunkRespectingBackpressure(res: Response, chunk: Buffer): Promise<boolean> {
  if (res.writableEnded || res.destroyed) return false;
  if (res.write(chunk)) return true;
  await new Promise<void>((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
  return !res.writableEnded && !res.destroyed;
}


const STREAM_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseQuery(req: Request) {
  const rawProvider = String(req.query.provider || "vidara").toLowerCase();
  const provider: StreamberryProvider = rawProvider === "lulu" ? "lulu" : "vidara";
  const rawType = String(req.query.type || "movie").toLowerCase();
  const type: "movie" | "tv" = rawType === "tv" || rawType === "series" ? "tv" : "movie";
  const id = String(req.query.id || req.query.tmdb_id || "").trim().slice(0, 24);
  const name = String(req.query.name || "").trim().slice(0, 160);
  const season =
    type === "tv"
      ? Math.max(1, Math.min(999, parseInt(String(req.query.s || req.query.season || "1"), 10) || 1))
      : undefined;
  const episode =
    type === "tv"
      ? Math.max(1, Math.min(9999, parseInt(String(req.query.e || req.query.episode || "1"), 10) || 1))
      : undefined;
  const initialTime = Math.max(0, Math.floor(Number(req.query.t) || 0));
  const force = req.query.refresh === "1" || req.query.force === "1";
  return { provider, id, type, name, season, episode, initialTime, force };
}

function buildSignedHlsUrl(targetUrl: string, referer?: string): string {
  const ref = referer || "";
  const signPayload = `${targetUrl}|${ref}`;
  const sig = signProxyUrl(signPayload);
  const params = new URLSearchParams({ u: targetUrl, sig });
  if (ref) params.set("r", ref);
  return `/api/streamberry-hls?${params.toString()}`;
}

streamberryRouter.get("/api/streamberry-lookup", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const params = parseQuery(req);
  if (!params.name) {
    return res.status(400).json({ available: false, error: "Título obrigatório" });
  }
  try {
    const resolved = await resolveStreamberryProviderStream(params);
    if (!resolved.available || !resolved.m3u8) {
      return res.status(200).json({
        available: false,
        provider: params.provider,
        audio: resolved.audio,
        // Motivo sem dado sensível: monitor/admin distinguem rate-limit
        // (429 do upstream) e falha transitória de extração de título
        // sem fonte de verdade — available=false sozinho misturava os
        // três e o monitor pintava SEM_FONTE num Rauls que o Vidara tem
        // (2026-12-16: amarelo transitório, lookup seguinte available).
        reason: resolved.rateLimited
          ? "rate_limited"
          : resolved.failureKind === "transient"
            ? "transient"
            : "no_source",
      });
    }
    const remoteAddr = req.socket?.remoteAddress || "";
    const isInternalLoopback =
      !req.headers["x-forwarded-for"] &&
      (remoteAddr === "127.0.0.1" || remoteAddr === "::1" || remoteAddr === "::ffff:127.0.0.1");

    return res.status(200).json({
      available: true,
      provider: params.provider,
      audio: resolved.audio,
      title: resolved.title,
      ...(isInternalLoopback
        ? { streamUrl: buildSignedHlsUrl(resolved.m3u8, resolved.referer) }
        : {}),
    });
  } catch {
    return res.status(502).json({ available: false, provider: params.provider, error: "Erro ao consultar Streamberry" });
  }
});

streamberryRouter.get("/api/streamberry-proxy-iframe", async (req: Request, res: Response) => {
  setOwnWrapperHtmlHeaders(res);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const params = parseQuery(req);
  const label = params.provider === "lulu" ? "Lulu HD" : "Vidara HD";
  if (!params.name) {
    return res.status(400).send(buildSilentPlayerErrorPage({ reason: `${label}: título ausente` }));
  }
  try {
    const resolved = await resolveStreamberryProviderStream(params);
    if (!resolved.available || !resolved.m3u8) {
      return res.status(502).send(buildSilentPlayerErrorPage({ reason: `${label}: fonte indisponível` }));
    }
    const proxiedManifest = buildSignedHlsUrl(resolved.m3u8, resolved.referer);
    const html = buildStreamberryWrapperHtml(proxiedManifest, params.initialTime, resolved.audio, label);
    return res.status(200).send(html);
  } catch {
    return res.status(502).send(buildSilentPlayerErrorPage({ reason: `${label}: erro ao carregar stream` }));
  }
});

const STREAMBERRY_KEY_CACHE_TTL_MS = 10 * 60 * 1000;
const streamberryKeyCache = new Map<string, { body: Buffer; ct: string; expiresAt: number }>();

function isStreamberryKeyUrl(url: string): boolean {
  return /(?:^|\/)[^/]*\.key(\?|$)/i.test(url);
}

streamberryRouter.get("/api/streamberry-hls", async (req: Request, res: Response) => {
  const targetUrl = String(req.query.u || "");
  const referer = String(req.query.r || "");
  const sig = String(req.query.sig || "");

  if (!targetUrl || !targetUrl.startsWith("https://")) {
    return res.status(400).send("URL inválida");
  }
  if (!sig || !verifyProxySignature(`${targetUrl}|${referer}`, sig)) {
    return res.status(403).send("Assinatura inválida");
  }
  if (!isSafeStreamberryMediaUrl(targetUrl)) {
    return res.status(403).send("Host não permitido");
  }
  if (referer && !isStreamberryRefererUrl(referer)) {
    return res.status(403).send("Referer não permitido");
  }

  try {
    const parsedHost = new URL(targetUrl).hostname;
    if (await isPrivateOrLocalHost(parsedHost)) {
      return res.status(403).send("Host privado não permitido");
    }
  } catch {
    return res.status(400).send("URL inválida");
  }

  const isKeyRequest = isStreamberryKeyUrl(targetUrl);
  if (isKeyRequest) {
    const cachedKey = streamberryKeyCache.get(targetUrl);
    if (cachedKey && cachedKey.expiresAt > Date.now()) {
      res.status(200);
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Content-Type", cachedKey.ct);
      const cachedKeyHeaders = proxyMediaCacheHeaders({ status: 200, requestedRange: undefined, publicMaxAge: 300 });
      res.setHeader("Cache-Control", cachedKeyHeaders.cacheControl);
      if (cachedKeyHeaders.vary) res.setHeader("Vary", cachedKeyHeaders.vary);
      res.setHeader("Content-Length", String(cachedKey.body.byteLength));
      return res.end(cachedKey.body);
    }
    if (cachedKey) streamberryKeyCache.delete(targetUrl);
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  };
  arm(15000);
  // Um único handler de close p/ a requisição inteira: aborta o fetch e,
  // quando o stream de segmento já existe, também o derruba (antes eram
  // dois res.once("close") redundantes registrados em fases diferentes).
  let stallUpstream: (() => void) | null = null;
  res.once("close", () => {
    if (!res.writableEnded) {
      if (timer) clearTimeout(timer);
      controller.abort();
      if (stallUpstream) stallUpstream();
    }
  });

  try {
    const headers: Record<string, string> = {
      "User-Agent": STREAM_USER_AGENT,
      "Accept-Language": "pt-BR,pt;q=0.9",
      // Sem identity o fetch descomprime gzip/br mas mantém CL/CE da
      // representação codificada: repassar o CL = CONTENT_LENGTH_MISMATCH.
      "Accept-Encoding": "identity",
    };
    if (referer) {
      headers.Referer = referer;
      try {
        headers.Origin = new URL(referer).origin;
      } catch {
        /* ignore */
      }
    }
    const clientRange = typeof req.headers.range === "string" && req.headers.range
      ? req.headers.range
      : undefined;
    const fetchUpstream = (includeRange: boolean) => {
      const h = { ...headers };
      const range = includeRange
        ? streamberryUpstreamRangeHeader(targetUrl, clientRange)
        : undefined;
      if (range) h.Range = range;
      return fetchWithValidatedRedirects(targetUrl, {
        headers: h,
        signal: controller.signal,
        maxRedirects: 4,
        checkPrivateHost: isPrivateOrLocalHost,
        validateUrl: (u) => isSafeStreamberryMediaUrl(u.toString()),
      });
    };

    let upstream = await fetchUpstream(true);
    if (!upstream.ok && upstream.status !== 206) {
      const status = upstream.status;
      try { await upstream.body?.cancel(); } catch {}
      // Re-resolução com deadline próprio + signal da rota (cliente
      // fechou aborta extração/manifesto novo, não pendura o worker).
      arm(12000);
      const renewed = await reResolveStreamberryManifest(status, targetUrl, {
        signal: controller.signal,
        timeoutMs: 12000,
      });
      if (timer) clearTimeout(timer);
      if (renewed) {
        const rewritten = rewriteStreamberryPlaylist(renewed.text, renewed.finalUrl, (absUrl) =>
          buildSignedHlsUrl(absUrl, renewed.referer)
        );
        res.status(200);
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-cache");
        return res.send(rewritten);
      }
      return res.status(502).send(`Upstream HTTP ${status}`);
    }

    let finalUrl = upstream.url || targetUrl;
    let ct = (upstream.headers.get("content-type") || "").toLowerCase();
    let isManifest =
      /\.m3u8?(\?|$)/i.test(finalUrl) ||
      ct.includes("mpegurl") ||
      ct.includes("vnd.apple");

    // Manifesto conhecido que mesmo assim veio 206 (redirect pra .m3u8
    // ou upstream honrando Range indevido): busca inteiro sem Range —
    // nunca julga nem invalida cache pelo pedaço.
    if (isManifest && upstream.status === 206) {
      try { await upstream.body?.cancel(); } catch { /* ignore */ }
      arm(15000);
      upstream = await fetchUpstream(false);
      if (!upstream.ok && upstream.status !== 206) {
        if (timer) clearTimeout(timer);
        invalidateStreamberryDeadMedia(upstream.status, targetUrl);
        return res.status(502).send(`Upstream HTTP ${upstream.status}`);
      }
      finalUrl = upstream.url || targetUrl;
      ct = (upstream.headers.get("content-type") || "").toLowerCase();
      isManifest =
        /\.m3u8?(\?|$)/i.test(finalUrl) ||
        ct.includes("mpegurl") ||
        ct.includes("vnd.apple");
    }

    if (isManifest) {
      // O timer inicial continua armado durante a leitura do corpo:
      // manifesto é pequeno, o teto total não pune cliente lento (a
      // resposta só sai depois de lida) e evita corpo pendurado.
      const { text, exceeded } = await readTextWithCap(upstream, 2 * 1024 * 1024);
      if (timer) clearTimeout(timer);
      if (exceeded) return res.status(502).send("Manifesto HLS excedeu limite");
      if (!isStreamberryManifestText(text)) {
        // 200 com HTML de login/erro = resolução morta disfarçada: mesma
        // invalidação dos status "gone" (404 é só o código sentinela aqui).
        // 206 truncado nunca invalida (pedaço não prova ausência).
        if (upstream.status !== 206) invalidateStreamberryDeadMedia(404, targetUrl);
        return res.status(502).send("Manifesto HLS inválido");
      }
      const rewritten = rewriteStreamberryPlaylist(text, finalUrl, (absUrl) =>
        buildSignedHlsUrl(absUrl, referer)
      );
      res.status(200);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-cache");
      return res.send(rewritten);
    }

    if (!upstream.body) {
      if (timer) clearTimeout(timer);
      return res.end();
    }
    const nodeStream = Readable.fromWeb(upstream.body as any);
    const iterator = nodeStream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    const stall = () => {
      controller.abort();
      nodeStream.destroy();
    };
    stallUpstream = stall;

    // Primeiro chunk decide: playlist extensionless (sem .m3u8 e sem CT de
    // manifesto) com conteúdo #EXTM3U é manifesto, não segmento mp2t.
    // Peek mínimo: "#EXTM3U" pode vir partido entre chunks pequenos.
    const peekChunks: Buffer[] = [];
    let peekBytes = 0;
    let peekDone = false;
    while (peekBytes < 16 && !peekDone) {
      const part = await nextChunkWithIdleTimeout(iterator, SEGMENT_IDLE_TIMEOUT_MS, stall);
      if (part.done) peekDone = true;
      else {
        const buf = Buffer.from(part.value as any);
        peekChunks.push(buf);
        peekBytes += buf.byteLength;
      }
    }
    const first = { done: peekDone && peekBytes === 0, value: Buffer.concat(peekChunks) };
    if (timer) clearTimeout(timer);
    const firstChunk: Buffer | null = first.done ? null : first.value;

    // Playlist extensionless pedida com Range veio 206 truncada (probe
    // bytes=0-0 → "#"): descarta e busca inteira sem Range pra reescrever
    // — nunca entrega #EXTM3U como video/mp2t nem invalida cache.
    if (
      firstChunk &&
      upstream.status === 206 &&
      isStreamberryManifestPeek(firstChunk.toString("utf-8"))
    ) {
      nodeStream.destroy();
      arm(15000);
      const retry = await fetchUpstream(false);
      if (!retry.ok && retry.status !== 206) {
        if (timer) clearTimeout(timer);
        invalidateStreamberryDeadMedia(retry.status, targetUrl);
        return res.status(502).send(`Upstream HTTP ${retry.status}`);
      }
      const { text, exceeded } = await readTextWithCap(retry, 2 * 1024 * 1024);
      if (timer) clearTimeout(timer);
      if (exceeded) return res.status(502).send("Manifesto HLS excedeu limite");
      if (!isStreamberryManifestText(text)) {
        if (retry.status !== 206) invalidateStreamberryDeadMedia(404, targetUrl);
        return res.status(502).send("Manifesto HLS inválido");
      }
      const rewritten = rewriteStreamberryPlaylist(text, retry.url || targetUrl, (absUrl) =>
        buildSignedHlsUrl(absUrl, referer)
      );
      res.status(200);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-cache");
      return res.send(rewritten);
    }

    if (
      firstChunk &&
      upstream.status === 200 &&
      isStreamberryManifestText(firstChunk.toString("utf-8"))
    ) {
      const chunks: Buffer[] = [firstChunk];
      let total = firstChunk.byteLength;
      const deadline = Date.now() + SEGMENT_IDLE_TIMEOUT_MS;
      for (;;) {
        const next = await nextChunkWithIdleTimeout(
          iterator,
          Math.max(1, deadline - Date.now()),
          stall
        );
        if (next.done) break;
        const buf = Buffer.from(next.value as any);
        total += buf.byteLength;
        if (total > 2 * 1024 * 1024) {
          stall();
          return res.status(502).send("Manifesto HLS excedeu limite");
        }
        chunks.push(buf);
      }
      const text = Buffer.concat(chunks).toString("utf-8");
      const rewritten = rewriteStreamberryPlaylist(text, finalUrl, (absUrl) =>
        buildSignedHlsUrl(absUrl, referer)
      );
      res.status(200);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-cache");
      return res.send(rewritten);
    }

    // Framing validado ANTES dos headers (mesmo contrato Saimo/Byse):
    // CL/CR crus com gzip/br descomprimido pelo fetch, 206 com CL total
    // ou sem CR são o ERR_CONTENT_LENGTH_MISMATCH. 200 codificado segue
    // chunked sem CL; 206 inválido é 502 honesto (hls.js recria/fallback).
    const framing = proxyMediaFraming({
      status: upstream.status,
      contentLength: upstream.headers.get("content-length"),
      contentRange: upstream.headers.get("content-range"),
      contentEncoding: upstream.headers.get("content-encoding"),
      requestedRange: streamberryUpstreamRangeHeader(targetUrl, clientRange) ?? null,
    });
    if (!framing.ok) {
      stall();
      return res.status(502).send("Segmento com enquadramento inválido");
    }
    res.status(framing.status);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("X-Accel-Buffering", "no");
    const mediaCache = proxyMediaCacheHeaders({ status: framing.status, requestedRange: streamberryUpstreamRangeHeader(targetUrl, clientRange), publicMaxAge: 300 });
    res.setHeader("Cache-Control", mediaCache.cacheControl);
    if (mediaCache.vary) res.setHeader("Vary", mediaCache.vary);
    res.setHeader("Accept-Ranges", "bytes");
    // CDN mascara TS como text/css ou image/* (vira mp2t), mas .m4s/.aac/
    // .vtt mantêm o tipo real pela extensão.
    const resolvedCt = resolveStreamberrySegmentContentType(finalUrl, ct);
    res.setHeader("Content-Type", resolvedCt);
    if (framing.contentLength !== null) {
      res.setHeader("Content-Length", String(framing.contentLength));
    }
    if (framing.contentRange) res.setHeader("Content-Range", framing.contentRange);

    // Chave AES-128 pequena (16–64 bytes): cacheia em memória por 10 min
    // para evitar pagar ~2,4s de RTT de novo na retomada/reabertura do Lulu HD.
    if (isKeyRequest && framing.status === 200 && firstChunk && firstChunk.byteLength <= 64) {
      const keyChunks: Buffer[] = [firstChunk];
      let keyLen = firstChunk.byteLength;
      let keyOverflow = false;
      for (;;) {
        const next = await nextChunkWithIdleTimeout(iterator, SEGMENT_IDLE_TIMEOUT_MS, stall);
        if (next.done) break;
        const chunk = Buffer.from(next.value as any);
        keyLen += chunk.byteLength;
        keyChunks.push(chunk);
        if (keyLen > 64) { keyOverflow = true; break; }
      }
      const keyBuf = Buffer.concat(keyChunks);
      if (!keyOverflow && framing.expectedBytes !== null && keyBuf.byteLength < framing.expectedBytes) {
        invalidateStreamberryDeadMedia(404, targetUrl);
        stall();
        if (!res.writableEnded) res.destroy();
        return;
      }
      if (!keyOverflow && keyBuf.byteLength > 0) {
        if (streamberryKeyCache.size >= 200) {
          const oldest = streamberryKeyCache.keys().next().value;
          if (oldest !== undefined) streamberryKeyCache.delete(oldest);
        }
        streamberryKeyCache.set(targetUrl, { body: keyBuf, ct: resolvedCt, expiresAt: Date.now() + STREAMBERRY_KEY_CACHE_TTL_MS });
        return res.end(keyBuf);
      }
      if (!await writeChunkRespectingBackpressure(res, keyBuf)) { stall(); return; }
      for (;;) {
        const next = await nextChunkWithIdleTimeout(iterator, SEGMENT_IDLE_TIMEOUT_MS, stall);
        if (next.done) break;
        if (!await writeChunkRespectingBackpressure(res, Buffer.from(next.value as any))) { stall(); return; }
      }
      return res.end();
    }

    // Contagem contra o prometido: excedente corta, EOF curto destrói
    // (nunca end() fingindo corpo completo) e derruba a resolução
    // cacheada — a identidade persistente mantém a re-resolução viva.
    const expectedBytes = framing.expectedBytes;
    let sentBytes = 0;
    const writeCounted = async (chunk: Buffer): Promise<boolean> => {
      let buf = chunk;
      if (expectedBytes !== null) {
        const remaining = expectedBytes - sentBytes;
        if (remaining <= 0) return true;
        if (buf.byteLength > remaining) buf = buf.subarray(0, remaining);
      }
      sentBytes += buf.byteLength;
      return writeChunkRespectingBackpressure(res, buf);
    };
    if (firstChunk && !(await writeCounted(firstChunk))) {
      stall();
      return;
    }
    for (;;) {
      if (expectedBytes !== null && sentBytes >= expectedBytes) break;
      const next = await nextChunkWithIdleTimeout(iterator, SEGMENT_IDLE_TIMEOUT_MS, stall);
      if (next.done) break;
      if (!(await writeCounted(Buffer.from(next.value as any)))) {
        stall();
        return;
      }
    }
    if (expectedBytes !== null && sentBytes < expectedBytes) {
      invalidateStreamberryDeadMedia(404, targetUrl);
      stall();
      if (!res.writableEnded) res.destroy();
      return;
    }
    return res.end();
  } catch (err: any) {
    if (timer) clearTimeout(timer);
    if (err instanceof RedirectBlockedError) {
      if (!res.headersSent) return res.status(err.statusCode).send(err.message);
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      return res.status(502).send("Streamberry HLS proxy error");
    }
    if (!res.writableEnded) res.destroy();
  }
});

export default streamberryRouter;
