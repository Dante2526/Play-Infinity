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
// t=<segundos> de retomada atravessa o redirect: descartá-lo fazia a
// URL final perder a posição pedida (deep link/cliente antigo).
const resumeTimeParam = (raw: unknown): string => {
  const t = Math.floor(Number(raw) || 0);
  return t > 0 ? `&t=${t}` : "";
};

// id entra em path/query do redirect: sem validação, "../" atravessava
// o path upstream e "&" injetava parâmetro (type/s/e forjados) no
// destino. Só id opaco simples (numérico ou tt...) atravessa.
const validRedirectId = (raw: unknown): string | null => {
  const id = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
};
const clampSeasonEpisode = (raw: unknown): number => {
  const n = Math.floor(Number(raw) || 1);
  return Math.min(10000, Math.max(1, n));
};

router.get("/api/watchplay-proxy-iframe", async (req, res) => {
  let { s, e, t } = req.query;
  const id = validRedirectId(req.query.id);
  if (!id) return res.status(400).json({ error: "id inválido." });
  let season = clampSeasonEpisode(s);
  let episode = clampSeasonEpisode(e);

  // Episódio absoluto (>50) só vira T1 quando nenhuma temporada >1 foi
  // pedida: S3E60 é episódio real da T3, forçar T1 toca conteúdo errado.
  if (episode > 50 && season <= 1) {
    season = 1;
  }

  // Rota legada (clientes antigos/deep links): redireciona para a abertura
  // sanitizada same-origin, a mesma que o player atual usa e o probe sonda
  // — nunca mais para o iframe externo cru.
  const target = `https://v2.watchplay.shop/tvshow/${encodeURIComponent(id)}/${season}/${episode}`;
  res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(target)}${resumeTimeParam(t)}`);
  });

router.get("/api/vip-proxy-iframe", async (req, res) => {
  let { s, e, name, t } = req.query;
  const id = validRedirectId(req.query.id);
  if (!id) return res.status(400).json({ error: "id inválido." });
  let season = clampSeasonEpisode(s);
  let episode = clampSeasonEpisode(e);

  // Episódio absoluto (>50) só vira T1 quando nenhuma temporada >1 foi
  // pedida: S3E60 é episódio real da T3, forçar T1 toca conteúdo errado.
  if (episode > 50 && season <= 1) {
    season = 1;
  }

  const nameParam = typeof name === "string" && name ? `&name=${encodeURIComponent(name)}` : "";
  res.redirect(`/api/myembed-stream?id=${encodeURIComponent(id)}&type=tv&s=${season}&e=${episode}${nameParam}${resumeTimeParam(t)}&cb=${Date.now()}`);
  });

  export default router;
