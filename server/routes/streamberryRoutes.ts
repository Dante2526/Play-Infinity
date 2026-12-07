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
import { RedirectBlockedError, fetchWithValidatedRedirects, readTextWithCap } from "../utils/httpSecurity";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";
import {
  buildStreamberryWrapperHtml,
  isSafeStreamberryMediaUrl,
  isStreamberryCdnUrl,
  resolveStreamberryProviderStream,
  rewriteStreamberryPlaylist,
  type StreamberryProvider,
} from "../services/streamberryResolver";

export const streamberryRouter = Router();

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
      return res.status(200).json({ available: false, provider: params.provider, audio: resolved.audio });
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
  if (referer && !isStreamberryCdnUrl(referer)) {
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

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  };
  arm(15000);
  res.once("close", () => {
    if (!res.writableEnded) {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  });

  try {
    const headers: Record<string, string> = {
      "User-Agent": STREAM_USER_AGENT,
      "Accept-Language": "pt-BR,pt;q=0.9",
    };
    if (referer) {
      headers.Referer = referer;
      try {
        headers.Origin = new URL(referer).origin;
      } catch {
        /* ignore */
      }
    }
    if (typeof req.headers.range === "string" && req.headers.range) {
      headers.Range = req.headers.range;
    }

    const upstream = await fetchWithValidatedRedirects(targetUrl, {
      headers,
      signal: controller.signal,
      maxRedirects: 4,
      checkPrivateHost: isPrivateOrLocalHost,
      validateUrl: (u) => isSafeStreamberryMediaUrl(u.toString()),
    });
    if (timer) clearTimeout(timer);

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).send(`Upstream HTTP ${upstream.status}`);
    }

    const finalUrl = upstream.url || targetUrl;
    const ct = (upstream.headers.get("content-type") || "").toLowerCase();
    const isManifest =
      /\.m3u8(\?|$)/i.test(finalUrl) ||
      ct.includes("mpegurl") ||
      ct.includes("vnd.apple");

    if (isManifest) {
      const { text, exceeded } = await readTextWithCap(upstream, 2 * 1024 * 1024);
      if (exceeded) return res.status(502).send("Manifesto HLS excedeu limite");
      const trimmed = text.trimStart();
      if (!trimmed.startsWith("#EXTM3U") || trimmed.startsWith("<")) {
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

    res.status(upstream.status);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300");
    // Alguns CDNs (ex.: Vidara) mascaram segmentos MPEG-TS como text/css ou image/*;
    // normalizar para video/mp2t garante reprodução nativa em Safari/iOS/Smart TVs com nosniff.
    const isMediaContentType = /^(?:video\/|audio\/|application\/octet-stream)/i.test(ct);
    res.setHeader("Content-Type", isMediaContentType ? ct : "video/mp2t");
    const cl = upstream.headers.get("content-length");
    if (cl) res.setHeader("Content-Length", cl);
    const cr = upstream.headers.get("content-range");
    if (cr) res.setHeader("Content-Range", cr);

    if (!upstream.body) return res.end();
    const nodeStream = Readable.fromWeb(upstream.body as any);
    arm(12000);
    nodeStream.on("data", () => arm(12000));
    const cleanupStream = () => {
      if (timer) clearTimeout(timer);
      nodeStream.destroy();
    };
    res.once("close", cleanupStream);
    nodeStream.once("end", () => {
      if (timer) clearTimeout(timer);
    });
    nodeStream.on("error", () => {
      if (timer) clearTimeout(timer);
      if (!res.headersSent) res.status(502).end();
      else res.destroy();
    });
    nodeStream.pipe(res);
  } catch (err: any) {
    if (timer) clearTimeout(timer);
    if (err instanceof RedirectBlockedError) {
      if (!res.headersSent) return res.status(err.statusCode).send(err.message);
      return;
    }
    if (!res.headersSent) {
      return res.status(502).send("Streamberry HLS proxy error");
    }
  }
});

export default streamberryRouter;
