/**
 * ============================================================================
 * PLAY INFINITY — ROTAS MEUSANIMES (LOOKUP SQLite/LIVE + PROXY MP4 + WRAPPER)
 * ============================================================================
 *
 * GET /api/meusanimes-lookup?tmdb_id=<id>&type=tv|movie&s=1&e=1&name=<titulo>&audio=dub|leg
 * GET /api/meusanimes-proxy-iframe?tmdb_id=<id>&type=tv|movie&s=1&e=1&name=<titulo>&audio=dub|leg&t=0
 * GET /api/meusanimes-stream?u=<bloggerUrl>&sig=<hmac>[&refresh=1]
 */

import { Router, Request, Response } from "express";
import { Readable } from "node:stream";
import { signProxyUrl, verifyProxySignature } from "../utils/helpers";
import { RedirectBlockedError, fetchWithValidatedRedirects, setOwnWrapperHtmlHeaders } from "../utils/httpSecurity";
import { pipeUpstreamToResponse, proxyMediaCacheHeaders, proxyMediaFraming } from "../utils/proxyStream";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";
import {
  MEUSANIMES_UA,
  buildMeusAnimesWrapperHtml,
  extractMeusAnimesMp4,
  invalidateBloggerMp4Cache,
  isSafeMeusAnimesMediaUrl,
  isSafeMeusAnimesSourceUrl,
  resolveMeusAnimesStream,
} from "../services/meusanimesResolver";

export const meusanimesRouter = Router();

const STREAM_IDLE_TIMEOUT_MS = 15_000;
const STREAM_CONNECT_TIMEOUT_MS = 12_000;

function parseLookupQuery(req: Request) {
  const name = String(req.query.name || "").trim();
  const type: "tv" | "movie" = String(req.query.type || "tv") === "movie" ? "movie" : "tv";
  const season = req.query.s !== undefined ? Number(req.query.s) : undefined;
  const episode = req.query.e !== undefined ? Number(req.query.e) : undefined;
  const audio: "dub" | "leg" = String(req.query.audio || "dub").toLowerCase() === "leg" ? "leg" : "dub";
  const rawId = req.query.tmdb_id ?? req.query.id;
  const tmdbId = rawId !== undefined ? Number(rawId) : undefined;
  const force = req.query.refresh === "1" || req.query.force === "1";
  return { name, type, season, episode, audio, tmdbId, force };
}

/**
 * GET /api/meusanimes-lookup
 * Consulta SQLite primeiro e cai pro modo live se não encontrar.
 * Devolve `streamUrl` assinado pronto para probe de mídia ou reprodução.
 */
meusanimesRouter.get("/api/meusanimes-lookup", async (req: Request, res: Response) => {
  const q = parseLookupQuery(req);
  if ((!q.tmdbId || !Number.isFinite(q.tmdbId)) && (!q.name || q.name.length < 2)) {
    return res.status(400).json({ available: false, error: "tmdb_id ou name inválido" });
  }

  const ac = new AbortController();
  res.once("close", () => { if (!res.writableEnded) ac.abort(); });

  const resolution = await resolveMeusAnimesStream({
    tmdbId: q.tmdbId,
    name: q.name,
    type: q.type,
    season: q.season,
    episode: q.episode,
    audio: q.audio,
    force: q.force,
    signal: ac.signal,
  });

  if (!resolution.sourceUrl) {
    return res.json({
      available: false,
      dub: false,
      leg: false,
      source: resolution.source,
      reason: resolution.reason || "not_found",
    });
  }

  const u = encodeURIComponent(resolution.sourceUrl);
  const sig = signProxyUrl(resolution.sourceUrl);
  return res.json({
    available: true,
    dub: resolution.dub,
    leg: resolution.leg,
    audio: resolution.audio,
    source: resolution.source,
    title: resolution.title || null,
    streamUrl: `/api/meusanimes-stream?u=${u}&sig=${sig}`,
  });
});

/**
 * GET /api/meusanimes-stream?u=<bloggerUrl>&sig=<hmac>
 * Proxy MP4 com suporte completo a HTTP Range (206 Partial Content),
 * validação HMAC, allowlist SSRF e auto-renovação 1x se o token do
 * GoogleVideo expirar (401/403/404/410).
 */
meusanimesRouter.get("/api/meusanimes-stream", async (req: Request, res: Response) => {
  const targetUrl = String(req.query.u || "").trim();
  const sig = String(req.query.sig || "").trim();
  const forceRefresh = req.query.refresh === "1";

  if (!targetUrl || !sig || !verifyProxySignature(targetUrl, sig)) {
    return res.status(403).send("Invalid proxy signature");
  }
  if (!isSafeMeusAnimesSourceUrl(targetUrl) || isServerBlacklisted(targetUrl)) {
    return res.status(403).send("Blocked upstream URL");
  }

  const ac = new AbortController();
  let clientClosed = false;
  res.once("close", () => {
    if (!res.writableEnded) {
      clientClosed = true;
      ac.abort();
    }
  });

  const requestedRange = typeof req.headers.range === "string" ? req.headers.range : undefined;

  async function fetchUpstreamMp4(forceExtract: boolean) {
    const extracted = await extractMeusAnimesMp4(targetUrl, {
      force: forceExtract,
      signal: ac.signal,
    });
    if (!extracted || !isSafeMeusAnimesMediaUrl(extracted.mp4Url)) {
      return { extracted: null, upstream: null };
    }
    const headers: Record<string, string> = {
      "User-Agent": MEUSANIMES_UA,
      Accept: "*/*",
      "Accept-Encoding": "identity",
      Referer: extracted.referer,
      Origin: new URL(extracted.referer).origin,
    };
    if (extracted.cookie) headers.Cookie = extracted.cookie;
    if (requestedRange) headers.Range = requestedRange;

    const timer = setTimeout(() => ac.abort(new Error("connect_timeout")), STREAM_CONNECT_TIMEOUT_MS);
    try {
      const upstream = await fetchWithValidatedRedirects(extracted.mp4Url, {
        headers,
        signal: ac.signal,
        maxRedirects: 5,
        validateUrl: (url) => isSafeMeusAnimesMediaUrl(url.toString()),
      });
      return { extracted, upstream };
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    let { extracted, upstream } = await fetchUpstreamMp4(forceRefresh);
    // Auto-renovação 1x quando link assinado do GoogleVideo expira
    if (
      !forceRefresh &&
      upstream &&
      (upstream.status === 401 || upstream.status === 403 || upstream.status === 404 || upstream.status === 410)
    ) {
      try { await upstream.body?.cancel(); } catch { /* ignore */ }
      invalidateBloggerMp4Cache(targetUrl);
      ({ extracted, upstream } = await fetchUpstreamMp4(true));
    }

    if (clientClosed || res.destroyed || res.writableEnded) {
      try { await upstream?.body?.cancel(); } catch { /* ignore */ }
      return;
    }

    if (!extracted || !upstream) {
      return res.status(502).send("MeusAnimes MP4 unavailable");
    }

    const framing = proxyMediaFraming({
      status: upstream.status,
      contentLength: upstream.headers.get("content-length"),
      contentRange: upstream.headers.get("content-range"),
      contentEncoding: upstream.headers.get("content-encoding"),
      requestedRange,
    });

    if (framing.ok === false) {
      try { await upstream.body?.cancel(); } catch { /* ignore */ }
      if (upstream.status === 401 || upstream.status === 403 || upstream.status === 404 || upstream.status === 410) {
        invalidateBloggerMp4Cache(targetUrl);
      }
      return res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).send(framing.reason);
    }

    res.status(framing.status);
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "video/mp4");
    res.setHeader("Accept-Ranges", "bytes");
    const cacheHdrs = proxyMediaCacheHeaders({
      status: framing.status,
      requestedRange,
      publicMaxAge: 300,
      privateOnly: true,
    });
    res.setHeader("Cache-Control", cacheHdrs.cacheControl);
    if (cacheHdrs.vary) res.setHeader("Vary", cacheHdrs.vary);
    if (framing.contentLength !== null) {
      res.setHeader("Content-Length", String(framing.contentLength));
    }
    if (framing.contentRange) {
      res.setHeader("Content-Range", framing.contentRange);
    }

    if (!upstream.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstream.body as any);
    await pipeUpstreamToResponse(nodeStream, res, {
      idleMs: STREAM_IDLE_TIMEOUT_MS,
      onTimeout: () => ac.abort(new Error("idle_timeout")),
      expectedBytes: framing.expectedBytes,
    });
  } catch (err: any) {
    if (err instanceof RedirectBlockedError) {
      if (!res.headersSent) return res.status(err.statusCode).send(err.message);
      return;
    }
    if (clientClosed || res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      return res.status(502).send("MeusAnimes stream fetch error");
    }
    if (!res.writableEnded) res.destroy();
  }
});

/**
 * GET /api/meusanimes-proxy-iframe
 * Wrapper HTML same-origin com <video> MP4 + protocolo WATCHPLAY para a
 * NetflixPlayerSkin (mesmo contrato do /api/anidigital-proxy-iframe).
 */
meusanimesRouter.get("/api/meusanimes-proxy-iframe", async (req: Request, res: Response) => {
  setOwnWrapperHtmlHeaders(res);
  const q = parseLookupQuery(req);
  const rawT = Number(req.query.t);
  const initialTime = Number.isFinite(rawT) && rawT > 0 ? rawT : 0;

  if ((!q.tmdbId || !Number.isFinite(q.tmdbId)) && (!q.name || q.name.length < 2)) {
    return res.status(400).send("tmdb_id ou name inválido");
  }

  const ac = new AbortController();
  res.once("close", () => { if (!res.writableEnded) ac.abort(); });

  const resolution = await resolveMeusAnimesStream({
    tmdbId: q.tmdbId,
    name: q.name,
    type: q.type,
    season: q.season,
    episode: q.episode,
    audio: q.audio,
    force: q.force,
    signal: ac.signal,
  });

  if (!resolution.sourceUrl) {
    return res.status(404).send(
      buildSilentPlayerErrorPage({
        reason: "MeusAnimes: episódio não encontrado no catálogo",
      })
    );
  }

  const u = encodeURIComponent(resolution.sourceUrl);
  const sig = signProxyUrl(resolution.sourceUrl);
  const streamUrl = `/api/meusanimes-stream?u=${u}&sig=${sig}`;
  const identity = q.tmdbId
    ? (q.type === "tv" ? `${q.tmdbId}:${q.season || 1}:${q.episode || 1}` : String(q.tmdbId))
    : "";
  const html = buildMeusAnimesWrapperHtml(streamUrl, initialTime, resolution.audio, identity);

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(html);
});
