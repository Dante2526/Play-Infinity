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

router.get("/api/watchplay-proxy-iframe", async (req, res) => {
  let { id, s, e, t } = req.query;
  let season = parseInt(s as string) || 1;
  let episode = parseInt(e as string) || 1;

  // Episódio absoluto (>50) só vira T1 quando nenhuma temporada >1 foi
  // pedida: S3E60 é episódio real da T3, forçar T1 toca conteúdo errado.
  if (episode > 50 && season <= 1) {
    season = 1;
  }

  // Rota legada (clientes antigos/deep links): redireciona para a abertura
  // sanitizada same-origin, a mesma que o player atual usa e o probe sonda
  // — nunca mais para o iframe externo cru.
  const target = `https://v2.watchplay.shop/tvshow/${id}/${season}/${episode}`;
  res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(target)}${resumeTimeParam(t)}`);
  });

router.get("/api/vip-proxy-iframe", async (req, res) => {
  let { id, s, e, name, t } = req.query;
  let season = parseInt(s as string) || 1;
  let episode = parseInt(e as string) || 1;

  // Episódio absoluto (>50) só vira T1 quando nenhuma temporada >1 foi
  // pedida: S3E60 é episódio real da T3, forçar T1 toca conteúdo errado.
  if (episode > 50 && season <= 1) {
    season = 1;
  }

  const nameParam = name ? `&name=${encodeURIComponent(name as string)}` : "";
  res.redirect(`/api/myembed-stream?id=${id}&type=tv&s=${season}&e=${episode}${nameParam}${resumeTimeParam(t)}&cb=${Date.now()}`);
  });

  export default router;
