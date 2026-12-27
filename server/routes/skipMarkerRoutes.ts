import { Router } from "express";
import { skipMarkerSources, SkipMarkerQuery } from "../services/skipMarkerSources";

const router = Router();

/**
 * Fontes extras de marcador (intro/recap/créditos) que o cliente não
 * consulta direto: AniSkip (precisa do mapeamento TMDB->MAL) e
 * PublicMetaDB (precisa de API key + sem CORS). Lógica e caches em
 * services/skipMarkerSources.ts.
 *
 * Contrato: GET ?tmdbId&season&episode[&durationSec] -> sempre 200
 * {segments:[{type,startMs,endMs}]}. Sem match/sem rede/sem chave =
 * segments vazio, nunca erro — marcador não pode gerar erro visível
 * nem travar playback. Parâmetro inválido também é vazio (não 400):
 * quem chama é o player, e 4xx no console era exatamente o problema
 * do PublicMetaDB no cliente.
 */
function parseQuery(req: { query: Record<string, unknown> }): SkipMarkerQuery | null {
  const tmdbId = Number(req.query.tmdbId);
  const season = Number(req.query.season);
  const episode = Number(req.query.episode);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return null;
  if (!Number.isInteger(season) || season < 1) return null;
  if (!Number.isInteger(episode) || episode < 1) return null;
  const durationSec = Number(req.query.durationSec);
  return {
    tmdbId,
    season,
    episode,
    durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
  };
}

router.get("/api/skip-markers/aniskip", async (req, res) => {
  const query = parseQuery(req);
  const result = query
    ? await skipMarkerSources.fetchAniSkipResult(query).catch(() => ({ segments: [], transient: true }))
    : { segments: [], transient: false };
  res.setHeader("Cache-Control", result.transient ? "no-store" : "public, max-age=3600");
  return res.json({ segments: result.segments });
});

router.get("/api/skip-markers/introhater", async (req, res) => {
  const imdbId = String(req.query.imdbId || "").trim();
  const season = Number(req.query.season);
  const episode = Number(req.query.episode);
  const valid = /^tt\d+$/.test(imdbId) && Number.isInteger(season) && season >= 1
    && Number.isInteger(episode) && episode >= 1;
  const result = valid
    ? await skipMarkerSources.fetchIntroHaterResult({ imdbId, season, episode }).catch(() => ({ segments: [], transient: true }))
    : { segments: [], transient: false };
  res.setHeader("Cache-Control", result.transient ? "no-store" : "public, max-age=3600");
  return res.json({ segments: result.segments });
});

router.get("/api/skip-markers/publicmetadb", async (req, res) => {
  const query = parseQuery(req);
  const result = query
    ? await skipMarkerSources.fetchPublicMetaDbResult(query).catch(() => ({ segments: [], transient: true }))
    : { segments: [], transient: false };
  res.setHeader("Cache-Control", result.transient ? "no-store" : "public, max-age=3600");
  return res.json({ segments: result.segments });
});

export default router;
