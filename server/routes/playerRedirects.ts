import { Router } from "express";

/**
 * Redirects de player extraídos de videoScrapers.ts (refatoração Fase 1,
 * sem mudança de comportamento): embedplay-direct (403 blacklist) e os
 * proxy-iframe watchplay/vip. Montado na mesma posição relativa em server.ts.
 */
const router = Router();

// ==========================================
// MIXDROP NATIVE STREAM & ARTPLAYER INTEGRATION
// ==========================================

router.get("/api/embedplay-direct", (_req, res) => {
  return res.status(403).json({ 
    error: "Servidor EmbedPlay está bloqueado na blacklist permanente. Use exclusivamente o WatchPlayer." 
  });
});

// Endpoints para Teste de Velocidade Local (Resolve problemas de CORS/Bloqueio em WebViews)


// ==========================================
// PROXY DE REDIRECT PARA RESOLUCAO DE EPISODIOS ABSOLUTOS
// Converte eps > 50 (ex: HxH ep 140) para o indice relativo (ex: S3E4)
// ==========================================
router.get("/api/watchplay-proxy-iframe", async (req, res) => {
  let { id, s, e } = req.query;
  let season = parseInt(s as string) || 1;
  let episode = parseInt(e as string) || 1;

  // Se o episódio for absoluto (> 50), provedores sempre o jogam na Temporada 1
  if (episode > 50) {
    season = 1;
  }

  res.redirect(`https://v2.watchplay.shop/tvshow/${id}/${season}/${episode}?cb=${Date.now()}`);
  });

router.get("/api/vip-proxy-iframe", async (req, res) => {
  let { id, s, e, nixId, name } = req.query;
  let season = parseInt(s as string) || 1;
  let episode = parseInt(e as string) || 1;

  // Se o episódio for absoluto (> 50), provedores sempre o jogam na Temporada 1
  if (episode > 50) {
    season = 1;
  }

  const seriesIdParam = nixId ? `&series_id=${encodeURIComponent(nixId as string)}` : "";
  const nameParam = name ? `&name=${encodeURIComponent(name as string)}` : "";
  res.redirect(`/api/myembed-stream?id=${id}&type=tv&s=${season}&e=${episode}${seriesIdParam}${nameParam}&cb=${Date.now()}`);
  });

  export default router;
