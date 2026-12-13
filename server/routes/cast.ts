import { Router } from "express";
import axios from "axios";
import * as cheerio from "cheerio";
import { readTextWithCap } from "../utils/httpSecurity";

const router = Router();

  router.get("/api/find-cast-source", async (req, res) => {
    try {
      const tmdbId = String(req.query.tmdbId || "");
      const mediaType = String(req.query.mediaType || "");
      const season = Number(req.query.season || 1);
      const episode = Number(req.query.episode || 1);
      const imdbId = String(req.query.imdbId || "");

      // Parâmetros iam crus para as URLs upstream (path/query injection).
      if (!/^[1-9]\d{0,9}$/.test(tmdbId) ||
          !["movie", "series", "tv"].includes(mediaType) ||
          (imdbId && !/^tt\d{5,12}$/.test(imdbId)) ||
          !Number.isInteger(season) || season < 1 || season > 999 ||
          !Number.isInteger(episode) || episode < 1 || episode > 9999) {
        return res.status(400).json({ success: false, error: "Parâmetros inválidos" });
      }

      // Mesma heurística do watchplayer para checar página não encontrada
      const isCheckUnavailable = (content: string, url: string, status: number): boolean => {
        if (status >= 400) return true;
        const lowerUrl = (url || "").toLowerCase();
        if (lowerUrl.includes("/login") || lowerUrl.includes("/admin") || lowerUrl.includes("/painel")) return true;
        const lower = (content || "").toLowerCase();
        return (
          lower.includes("login-card") ||
          lower.includes("login-page") ||
          lower.includes("entrar | myplayer") ||
          lower.includes("painel administrativo") ||
          (lower.includes("myplayer") && (lower.includes("bem-vindo") || lower.includes("bem vindo"))) ||
          lower.includes("série não encontrada") ||
          lower.includes("serie não encontrada") ||
          lower.includes("filme não encontrado") ||
          lower.includes("acesso protegido")
        );
      };

      const checkUrl = async (url: string) => {
        try {
          const controller = new AbortController();
          const id = setTimeout(() => controller.abort(), 4000);
          const response = await fetch(url, {
            signal: controller.signal,
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              "Referer": new URL(url).origin
            }
          });
          // Timeout cobre também o corpo e a leitura é limitada:
          // antes clearTimeout vinha antes do text() sem teto.
          const { text, exceeded } = await readTextWithCap(response, 1024 * 1024);
          clearTimeout(id);
          if (exceeded) return false;
          return !isCheckUnavailable(text, url, response.status);
        } catch (e) {
          return false;
        }
      };

      // 1. Tentar WatchPlayer
      const movieId = imdbId || tmdbId;
      const wpUrl = `https://v2.watchplay.shop/${mediaType === "movie" ? "movie" : "tvshow"}/${mediaType === "movie" ? movieId : tmdbId}${mediaType === "series" ? `/${season}/${episode}` : ""}`;
      const isWpOk = await checkUrl(wpUrl);
      if (isWpOk) {
        return res.json({ success: true, url: wpUrl, source: "watchplayer" });
      }

      // 2. Tentar VIP Player
      const vipId = mediaType === "series" ? `${tmdbId}-${season}-${episode}` : tmdbId;
      const vipUrl = `https://myfilmes.vip/api/player?id=${vipId}`;
      const isVipOk = await checkUrl(vipUrl);
      if (isVipOk) {
        return res.json({ success: true, url: vipUrl, source: "vip" });
      }

      return res.json({ success: false, error: "Nenhum servidor direto retornou player válido" });
    } catch (err: any) {
      res.status(500).json({ success: false, error: "Erro interno" });
    }
  });

export default router;

