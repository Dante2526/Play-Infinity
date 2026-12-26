import { Router } from "express";
import { tmdbCache } from "../utils/caches";
import { getSaimoStore } from "../services/saimoSqliteStore";
import { readTextWithCap } from "../utils/httpSecurity";

const router = Router();
const _tmdbProxyInflight = new Map<string, Promise<{ status: number; data: any }>>();

// TMDB Proxy (Oculta a chave de API do cliente, evita vazamento no DevTools e cacheia em LRU 15min)
router.get(["/api/tmdb", "/api/tmdb/*"], async (req, res) => {
    try {
      const tmdbPath = (req.params as any)[0] || (req.query.path as string) || "";
      const query = new URLSearchParams(req.query as any);
      query.delete("path");

      const cleanPath = tmdbPath.replace(/^\/+/, "");
      // Path validado segmento a segmento: "..", "?" ou "#" crus
      // escapavam do prefixo /3/ e chamavam outro endpoint TMDB com a
      // nossa chave (quota drenada por cliente não autenticado).
      if (!cleanPath || cleanPath.length > 512 ||
          !cleanPath.split("/").every(seg => /^[A-Za-z0-9._~-]+$/.test(seg) && seg !== "." && seg !== "..")) {
        return res.status(400).json({ error: "Caminho inválido." });
      }
      const cacheKey = `${cleanPath}?${query.toString()}`;

      const cached = tmdbCache.get(cacheKey);
      if (cached) {
        res.setHeader("Cache-Control", "public, max-age=900");
        return res.status(cached.status).json(cached.data);
      }

      let inflight = _tmdbProxyInflight.get(cacheKey);
      if (!inflight) {
        inflight = (async () => {
          const apiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY || "";
          query.set("api_key", apiKey);
          const url = `https://api.themoviedb.org/3/${cleanPath}?${query.toString()}`;
          const response = await fetch(url, {
            signal: AbortSignal.timeout(8000),
            headers: { "accept": "application/json" }
          });
          const { text: tmdbText, exceeded: tmdbExceeded } = await readTextWithCap(response, 4 * 1024 * 1024);
          if (tmdbExceeded) throw new Error("TMDB response too large");
          let data: any;
          try {
            data = JSON.parse(tmdbText);
          } catch {
            return { status: response.ok ? 502 : response.status, data: { error: "Resposta inválida do TMDB." } };
          }

          // Auto-correção de digitação (typo): se a busca no TMDB retornar vazia,
          // consulta títulos aproximados no catálogo local do Saimo (ex.: Matcbox -> Matchbox)
          if (cleanPath.startsWith("search/") && (!data?.results || data.results.length === 0)) {
            const rawQuery = query.get("query") || "";
            const saimoStore = getSaimoStore();
            const corrected = saimoStore?.findFuzzyTitle(rawQuery);
            if (corrected && corrected.toLowerCase() !== rawQuery.toLowerCase()) {
              const retryQuery = new URLSearchParams(query);
              retryQuery.set("query", corrected);
              const retryUrl = `https://api.themoviedb.org/3/${cleanPath}?${retryQuery.toString()}`;
              try {
                const retryRes = await fetch(retryUrl, {
                  signal: AbortSignal.timeout(5000),
                  headers: { "accept": "application/json" }
                });
                const { text: retryText, exceeded: retryExceeded } = await readTextWithCap(retryRes, 4 * 1024 * 1024);
                const retryData = retryExceeded ? null : JSON.parse(retryText);
                if (retryRes.ok && retryData?.results && retryData.results.length > 0) {
                  data = retryData;
                }
              } catch {}
            }
          }

          if (response.ok && data && typeof data === "object") {
            tmdbCache.set(cacheKey, { status: response.status, data });
          }
          return { status: response.status, data };
        })();
        _tmdbProxyInflight.set(cacheKey, inflight);
      }

      try {
        const result = await inflight;
        if (result.status === 200) {
          res.setHeader("Cache-Control", "public, max-age=120, stale-while-revalidate=300");
        }
        return res.status(result.status).json(result.data);
      } finally {
        // Só apaga se ainda é ESTA promise: waiter antigo apagando sem
        // identidade removia a entrada de uma busca nova já registrada
        // (dedupe perdido / fetch duplicado sob concorrência).
        if (_tmdbProxyInflight.get(cacheKey) === inflight) {
          _tmdbProxyInflight.delete(cacheKey);
        }
      }
    } catch (err: any) {
      const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
      console.error("[TMDB Proxy Error]:", err);
      return res.status(isTimeout ? 504 : 500).json({
        error: isTimeout ? "Tempo limite excedido ao consultar o TMDB." : "Erro interno no proxy do TMDB."
      });
    }
  });

export default router;
