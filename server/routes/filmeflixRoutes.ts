/**
 * ============================================================================
 * PLAY INFINITY — ROTAS FILMEFLIX / VIDMOLY HD
 * ============================================================================
 *
 * GET /api/filmeflix-lookup?id=<tmdb>&type=movie|tv&s=1&e=1&name=<titulo>
 * GET /api/filmeflix-proxy-iframe?id=<tmdb>&type=movie|tv&s=1&e=1&name=<titulo>&t=0
 */

import { Router, Request, Response } from "express";
import {
  resolveFilmeFlixStream,
  buildFilmeFlixWrapperHtml,
  invalidateFilmeFlixByM3u8,
  isVidmolyCdnUrl,
} from "../services/filmeflixResolver";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";

export const filmeflixRouter = Router();

function parseQueryParams(req: Request) {
  const rawType = String(req.query.type || "movie").toLowerCase();
  const type: "movie" | "tv" = rawType === "tv" || rawType === "series" ? "tv" : "movie";
  const id = String(req.query.id || req.query.tmdb_id || "").trim().slice(0, 24);
  const name = String(req.query.name || "").trim().slice(0, 160);
  const season = type === "tv" ? Math.max(1, Math.min(999, parseInt(String(req.query.s || req.query.season || "1"), 10) || 1)) : undefined;
  const episode = type === "tv" ? Math.max(1, Math.min(9999, parseInt(String(req.query.e || req.query.episode || "1"), 10) || 1)) : undefined;
  const year = String(req.query.year || "").replace(/[^0-9]/g, "").slice(0, 4) || undefined;
  const initialTime = Math.max(0, Math.floor(Number(req.query.t) || 0));
  const force = req.query.refresh === "1" || req.query.force === "1";
  return { id, type, name, season, episode, year, initialTime, force };
}

filmeflixRouter.get("/api/filmeflix-lookup", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const params = parseQueryParams(req);
  if (!params.name) {
    return res.status(400).json({ available: false, error: "Título obrigatório" });
  }
  try {
    const resolved = await resolveFilmeFlixStream(params);
    if (!resolved.available || !resolved.m3u8) {
      return res.status(200).json({ available: false, audio: resolved.audio });
    }
    const remoteAddr = req.socket?.remoteAddress || "";
    const isInternalLoopback =
      !req.headers["x-forwarded-for"] &&
      (remoteAddr === "127.0.0.1" || remoteAddr === "::1" || remoteAddr === "::ffff:127.0.0.1");
    return res.status(200).json({
      available: true,
      audio: resolved.audio,
      title: resolved.title,
      // Exposto apenas para probes internos locais (socket loopback sem X-Forwarded-For); clientes públicos recebem só metadados
      ...(isInternalLoopback ? { streamUrl: resolved.m3u8 } : {}),
    });
  } catch {
    return res.status(502).json({ available: false, error: "Erro ao consultar VidMoly" });
  }
});

filmeflixRouter.get("/api/filmeflix-proxy-iframe", async (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const params = parseQueryParams(req);
  if (!params.name) {
    return res
      .status(400)
      .send(buildSilentPlayerErrorPage({ reason: "VidMoly: título ausente" }));
  }
  try {
    const resolved = await resolveFilmeFlixStream(params);
    if (!resolved.available || !resolved.m3u8) {
      return res
        .status(502)
        .send(buildSilentPlayerErrorPage({ reason: "VidMoly: fonte indisponível" }));
    }
    const html = buildFilmeFlixWrapperHtml(resolved.m3u8, params.initialTime, resolved.audio);
    return res.status(200).send(html);
  } catch {
    return res
      .status(502)
      .send(buildSilentPlayerErrorPage({ reason: "VidMoly: erro ao carregar stream" }));
  }
});

/**
 * Beacon do wrapper quando o token VidMoly morre (HLS NETWORK_ERROR
 * fatal): derruba só as resoluções cacheadas com esse m3u8 exato. Só
 * aceita URL de CDN VidMoly; o efeito máximo é forçar re-resolução
 * daquele título (equivalente ao ?refresh=1 já existente).
 */
filmeflixRouter.get("/api/filmeflix-invalidate", (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const url = String(req.query.u || "").trim().slice(0, 2048);
  if (!url || !isVidmolyCdnUrl(url)) return res.status(400).json({ ok: false });
  return res.json({ ok: true, removed: invalidateFilmeFlixByM3u8(url) });
});
filmeflixRouter.post("/api/filmeflix-invalidate", (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const url = String(req.query.u || "").trim().slice(0, 2048);
  if (!url || !isVidmolyCdnUrl(url)) return res.status(400).json({ ok: false });
  return res.json({ ok: true, removed: invalidateFilmeFlixByM3u8(url) });
});

export default filmeflixRouter;
