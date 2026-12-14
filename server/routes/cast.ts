import { Router } from "express";
import { signProxyUrl } from "../utils/helpers";
import { resolveStreamberryProviderStream } from "../services/streamberryResolver";

const router = Router();

/**
 * Fonte DIRETA pra cast (Chromecast/Web Video Caster): a TV busca a URL
 * sozinha, então só serve stream reproduzível (HLS/MP4) — página embed
 * do WatchPlayer/VIP era devolvida aqui e o CastModal rejeitava em
 * isDirectCastUrl(), ou seja, cast sem MixDrop sempre falhava depois de
 * "encontrar" fonte. Agora resolve até o HLS direto (Vidara/Lulu via
 * Streamberry, servido pelo proxy assinado same-origin que a TV alcança)
 * ou responde erro honesto sem entregar embed.
 */
router.get("/api/find-cast-source", async (req, res) => {
  try {
    const tmdbId = String(req.query.tmdbId || "");
    const rawMediaType = String(req.query.mediaType || "");
    // "tv" e "series" são o mesmo tipo: normalizar na entrada (antes
    // "tv" caía no ramo de filme do VIP e omitia /season/episode).
    const mediaType = rawMediaType === "tv" ? "series" : rawMediaType;
    const season = Number(req.query.season || 1);
    const episode = Number(req.query.episode || 1);
    const imdbId = String(req.query.imdbId || "");
    const name = String(req.query.name || "").trim().slice(0, 160);

    // Parâmetros iam crus para as URLs upstream (path/query injection).
    if (!/^[1-9]\d{0,9}$/.test(tmdbId) ||
        !["movie", "series"].includes(mediaType) ||
        (imdbId && !/^tt\d{5,12}$/.test(imdbId)) ||
        !Number.isInteger(season) || season < 1 || season > 999 ||
        !Number.isInteger(episode) || episode < 1 || episode > 9999) {
      return res.status(400).json({ success: false, error: "Parâmetros inválidos" });
    }

    if (!name) {
      return res.json({
        success: false,
        error: "Sem fonte direta pra cast deste título agora",
      });
    }

    const type = mediaType === "series" ? "tv" as const : "movie" as const;
    const attempts = await Promise.allSettled(
      (["vidara", "lulu"] as const).map((provider) =>
        resolveStreamberryProviderStream({
          id: tmdbId,
          type,
          season,
          episode,
          name,
          provider,
          deadlineMs: 9000,
        }),
      ),
    );
    const resolved = attempts
      .flatMap((a) => (a.status === "fulfilled" ? [a.value] : []))
      .filter((r) => r.available && r.m3u8);
    // Dublado pt-BR primeiro (prioridade do produto), depois qualquer um.
    const best = resolved.find((r) => r.audio === "dub") || resolved[0];
    if (!best?.m3u8) {
      return res.json({
        success: false,
        error: "Sem fonte direta pra cast deste título agora",
      });
    }

    const referer = best.referer || "";
    const sig = signProxyUrl(`${best.m3u8}|${referer}`);
    const params = new URLSearchParams({ u: best.m3u8, sig });
    if (referer) params.set("r", referer);
    return res.json({
      success: true,
      url: `/api/streamberry-hls?${params.toString()}`,
      source: best.provider,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: "Erro interno" });
  }
});

export default router;
