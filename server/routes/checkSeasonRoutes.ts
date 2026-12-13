import { Router } from "express";
import { seasonAvailabilityCache, seasonAvailabilityCacheTtlMs, watchPlayerWorkingPrefixCache, WATCH_PLAYER_WORKING_PREFIX_TTL_MS as PREFIX_CACHE_TTL } from "../utils/caches";
import { checkVipSeason, checkVizerSeason, getEncontreiSeasonEpisodes, verifyWatchPlayerHtmlHasLiveStream } from "./encontreiLookup";
import { readTextWithCap } from "../utils/httpSecurity";

// Extraído de videoScrapers.ts (Fase 3 da refatoração, sem mudança de
// comportamento). O watchPlayerWorkingPrefixCache é o singleton de
// ../utils/caches, compartilhado com /api/watchplayer-stream.
const router = Router();

// Deadline TOTAL da sondagem: count=100 com concorrência 5 e até ~10s
// por episódio somava minutos segurando socket/worker. Estourado o
// orçamento, devolve o que o catálogo prova (verified=false) sem
// cachear o parcial como grade definitiva.
export const CHECK_SEASON_DEADLINE_MS = 25000;
// Dedup inflight por episódio: viewers simultâneos da mesma temporada
// compartilham o probe de cada episódio em vez de multiplicar fetches.
const checkEpisodeInflight = new Map<string, Promise<boolean>>();

  // API 6.5: Verificação Real de Disponibilidade de Episódios por Temporada
  // Usada pelo front-end (src/services/episodeAvailability.ts) para esconder da grade de
  // episódios qualquer episódio que ainda não tenha streaming disponível em nenhum servidor
  // homologado (ex: temporada anunciada com 50 episódios mas só 40 realmente no ar).
  router.get("/api/check-season", async (req, res) => {
    try {
      const tmdbId = String(req.query.tmdbId || "").trim();
      const season = Number(req.query.season);
      const rawCount = Number(req.query.count || 24);
      // Temporada longa (>100 eps, anime) é legítima no cliente: clamp
      // p/ 100 como antes (catálogo devolve todos; probe cobre os 100
      // primeiros e verified=false não oculta o resto). Rejeitar com
      // 400 derrubava a grade verificada dessas temporadas.
      const count = Math.min(rawCount, 100);

      if (!/^[1-9]\d{0,9}$/.test(tmdbId) ||
          !Number.isInteger(season) || season < 1 || season > 999 ||
          !Number.isInteger(rawCount) || rawCount < 1) {
        return res.status(400).json({ success: false, error: "Parâmetros inválidos." });
      }

      const forceRefresh = req.query.force_refresh === "true" || req.query.force_refresh === "1" || Boolean(req.query._cb);
      const cacheKey = `${tmdbId}_${season}_${count}`;
      const cached = !forceRefresh ? seasonAvailabilityCache.get(cacheKey) : null;
      if (cached) {
        return res.json({
          success: true,
          id: tmdbId,
          season,
          availableEpisodes: cached.episodes,
          totalAvailable: cached.episodes.length,
          cached: true,
          // Preserva a origem do resultado: sondagem parcial em cache NÃO
          // vira "verificada" só porque veio do cache (o front ocultaria
          // episódios reais). Entrada legada sem a flag é tratada como não
          // verificada, o lado seguro.
          verifiedFromCatalog: cached.verifiedFromCatalog === true,
        });
      }

      // 1. Verifica se a temporada possui episódios no catálogo Encontrei (MixDrop)
      const numericId = parseInt(tmdbId, 10);
      const catalogEpisodeNumbers = new Set<number>();

      try {
        // Encontrei (MixDrop) — usa índice em memória (sem re-parsear 14 MB por request)
        for (const epNum of getEncontreiSeasonEpisodes(numericId, season)) {
          catalogEpisodeNumbers.add(epNum);
        }
      } catch (err) {
        console.warn("[check-season] Aviso ao checar catálogos locais:", err);
      }

      // Se o catálogo não tem NENHUM episódio para esta temporada, retorna vazio imediatamente
      // (evita false positives de live checks que ignoram o parâmetro 'season')
      if (catalogEpisodeNumbers.size === 0) {
        // Negativo do catálogo: TTL curto (a temporada pode entrar no
        // catálogo a qualquer momento), não os 20 min do resultado completo.
        seasonAvailabilityCache.set(
          cacheKey,
          { episodes: [], timestamp: Date.now(), verifiedFromCatalog: true },
          { ttl: seasonAvailabilityCacheTtlMs({ episodeCount: 0, requestedCount: count, verifiedFromCatalog: true }) }
        );
        return res.json({
          success: true,
          id: tmdbId,
          season,
          availableEpisodes: [],
          totalAvailable: 0,
          cached: false,
          verifiedFromCatalog: true,
        });
      }

      // Se temos todos os episódios solicitados já no catálogo local, podemos retornar direto
      if (catalogEpisodeNumbers.size >= count) {
        const sortedEps = Array.from(catalogEpisodeNumbers).sort((a, b) => a - b);
        seasonAvailabilityCache.set(
          cacheKey,
          { episodes: sortedEps, timestamp: Date.now(), verifiedFromCatalog: true },
          { ttl: seasonAvailabilityCacheTtlMs({ episodeCount: sortedEps.length, requestedCount: count, verifiedFromCatalog: true }) }
        );
        return res.json({
          success: true,
          id: tmdbId,
          season,
          availableEpisodes: sortedEps,
          totalAvailable: sortedEps.length,
          cached: false,
          // Resposta definitiva baseada no catálogo local (confiável): o front pode
          // ocultar episódios "fantasma" com segurança.
          verifiedFromCatalog: true,
        });
      }

      // Mesma heurística já usada em /api/watchplayer-stream para detectar quando o
      // WatchPlayer devolve uma página de "não encontrado" / login em vez do player real.
      const isCheckUnavailable = (content: string, url: string, status: number): boolean => {
        if (status >= 400) return true;
        const lowerUrl = (url || "").toLowerCase();
        if (lowerUrl.includes("/login") || lowerUrl.includes("/admin") || lowerUrl.includes("/painel")) return true;
        const lower = (content || "").toLowerCase();
        return (
          lower.includes("login-card") ||
          lower.includes("login-page") ||
          lower.includes("entrar • myplayer") ||
          lower.includes("painel administrativo") ||
          (lower.includes("myplayer") && (lower.includes("bem-vindo") || lower.includes("bem vindo"))) ||
          lower.includes("série não encontrada") ||
          lower.includes("serie não encontrada") ||
          lower.includes("filme não encontrado") ||
          lower.includes("acesso protegido por sessão segura")
        );
      };

      const cachedPrefixObj = watchPlayerWorkingPrefixCache.get(tmdbId);
      const prefix = (cachedPrefixObj && (Date.now() - cachedPrefixObj.timestamp < PREFIX_CACHE_TTL)) ? cachedPrefixObj.prefix : "tvshow";
      const checkEpisodeUncached = async (episode: number): Promise<boolean> => {
        // Só provedores homologados contam para a grade de episódios.
        const fallbackCheck = async (): Promise<boolean> => {
          if (catalogEpisodeNumbers.size > 0 && !catalogEpisodeNumbers.has(episode)) {
            return false;
          }
          try {
            const vizerOk = await checkVizerSeason(numericId, season);
            if (vizerOk) return true;
          } catch {}
          try {
            const vipOk = await checkVipSeason(numericId, season);
            if (vipOk) return true;
          } catch {}
          return false;
        };

        const url = `https://v2.watchplay.shop/${prefix}/${encodeURIComponent(tmdbId)}/${season}/${episode}`;
        const commonHeaders = {
          "Referer": "https://v2.watchplay.shop/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        };

        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 8000);

          let upstream = await fetch(url, {
            headers: commonHeaders,
            redirect: "manual",
            signal: controller.signal,
          });

          if (upstream.status >= 300 && upstream.status < 400) {
            const loc = upstream.headers.get("location") || "";
            if (loc.includes("/login") || loc.includes("/admin") || loc.includes("/painel")) {
              clearTimeout(timeoutId);
              return await fallbackCheck();
            }
            try {
              const redirectedUrl = new URL(loc, url).toString();
              upstream = await fetch(redirectedUrl, { headers: commonHeaders, signal: controller.signal });
            } catch {
              clearTimeout(timeoutId);
              return await fallbackCheck();
            }
          }

          if (upstream.status >= 400) {
            clearTimeout(timeoutId);
            return await fallbackCheck();
          }

          const { text: html, exceeded: htmlExceeded } = await readTextWithCap(upstream, 1024 * 1024);
          clearTimeout(timeoutId);
          if (htmlExceeded) return await fallbackCheck();
          const wpHtmlOk = !isCheckUnavailable(html, upstream.url || url, upstream.status);
          const wpAvailable = wpHtmlOk && (await verifyWatchPlayerHtmlHasLiveStream(html, 2200));
          if (wpAvailable) return true;
          return await fallbackCheck();
        } catch {
          return await fallbackCheck();
        }
      };

      // Verifica os episódios em paralelo com um limite de concorrência, para não
      // sobrecarregar o servidor de origem nem travar a requisição por muito tempo.
      const checkEpisode = (episode: number): Promise<boolean> => {
        const key = `${tmdbId}:${season}:${episode}`;
        const existing = checkEpisodeInflight.get(key);
        if (existing) return existing;
        const job = checkEpisodeUncached(episode).finally(() => {
          if (checkEpisodeInflight.get(key) === job) checkEpisodeInflight.delete(key);
        });
        checkEpisodeInflight.set(key, job);
        return job;
      };

      const CONCURRENCY = 5;
      const isAvailable: boolean[] = new Array(count).fill(false);
      let cursor = 0;
      let probedCount = 0;
      const deadlineAt = Date.now() + CHECK_SEASON_DEADLINE_MS;
      const workers = Array.from({ length: Math.min(CONCURRENCY, count) }, async () => {
        while (cursor < count && Date.now() < deadlineAt) {
          const idx = cursor++;
          isAvailable[idx] = await checkEpisode(idx + 1);
          probedCount++;
        }
      });
      await Promise.all(workers);
      const probeComplete = probedCount >= count;

      const availableEpisodes = Array.from(
        new Set([
          ...Array.from(catalogEpisodeNumbers),
          ...isAvailable
            .map((ok, idx) => (ok ? idx + 1 : null))
            .filter((n): n is number => n !== null)
        ])
      ).sort((a, b) => a - b);

      // Sondagem vazia/parcial é transitória (falha de probe != episódio
      // inexistente): TTL negativo curto em vez de congelar a grade por
      // 20 min. Só sondagem completa ganha TTL maior — e mesmo assim
      // continua verifiedFromCatalog=false no hit.
      // Sondagem cortada pelo deadline não cacheia: o parcial de hoje
      // não pode virar a grade dos próximos minutos.
      if (probeComplete) {
        seasonAvailabilityCache.set(
          cacheKey,
          { episodes: availableEpisodes, timestamp: Date.now(), verifiedFromCatalog: false },
          { ttl: seasonAvailabilityCacheTtlMs({ episodeCount: availableEpisodes.length, requestedCount: count, verifiedFromCatalog: false }) }
        );
      }

      res.json({
        success: true,
        id: tmdbId,
        season,
        availableEpisodes,
        totalAvailable: availableEpisodes.length,
        cached: false,
        // Resposta baseada em sondagem de rede (não definitiva): o front NÃO deve
        // ocultar episódios declarados pelo TMDB com base nisso — uma falha de
        // probe não significa que o episódio não existe.
        verifiedFromCatalog: false,
      });
    } catch (err) {
      console.error("[check-season] Erro ao verificar disponibilidade da temporada:", err);
      res.status(500).json({ success: false, error: "Falha ao verificar disponibilidade da temporada." });
    }
  });

export default router;
