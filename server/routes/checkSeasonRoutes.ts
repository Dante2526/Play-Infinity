import { Router } from "express";
import { seasonAvailabilityCache, seasonAvailabilityCacheTtlMs, watchPlayerWorkingPrefixCache, WATCH_PLAYER_WORKING_PREFIX_TTL_MS as PREFIX_CACHE_TTL } from "../utils/caches";
import { getCatalogSeasonEpisodes } from "../services/catalogSeasonEvidence";
import { applyCatalogOverlay } from "../services/catalogueSync";
import { isWatchPlayerUnavailablePage, verifyWatchPlayerHtmlStreamVerdict } from "../services/playbackChecks";
import { classifyHttpFailureStatus, fetchWithValidatedRedirects, readTextWithCap } from "../utils/httpSecurity";
import { isPrivateOrLocalHost, isSuperflixDetected, validateSafeUrlAsync } from "../utils/helpers";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";

/**
 * Catálogo local só é DEFINITIVO (front pode ocultar episódio) quando
 * cobre TODOS os episódios pedidos 1..count. Catálogo vazio ou com
 * tamanho >= count mas buraco no meio (ex.: 1–24,27,28 p/ count=26)
 * NÃO prova ausência do que falta — outro servidor pode ter (foi o
 * caso Hora de Aventura T7E25/E26, só no Saimo). Tamanho não é cobertura.
 */
export function checkSeasonCatalogVerified(catalog: Iterable<number>, count: number): boolean {
  if (!Number.isInteger(count) || count < 1) return false;
  const set = new Set(catalog);
  for (let ep = 1; ep <= count; ep++) {
    if (!set.has(ep)) return false;
  }
  return true;
}

/**
 * Alvos de sondagem: só episódios pedidos que o catálogo NÃO tem.
 * Episódio já no catálogo entra na resposta pela união — sondar ele
 * de novo no upstream era fan-out puro (temporada de 26 com 24 no
 * catálogo gerava 26 fetches Watch + verificações de stream p/ provar
 * 2). Agora gera 2.
 */
export function checkSeasonProbeTargets(catalog: Iterable<number>, count: number): number[] {
  const set = new Set(catalog);
  const targets: number[] = [];
  for (let ep = 1; ep <= count; ep++) {
    if (!set.has(ep)) targets.push(ep);
  }
  return targets;
}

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
const checkEpisodeInflight = new Map<string, Promise<boolean | null>>();

  // API 6.5: Verificação Real de Disponibilidade de Episódios por Temporada
  // Usada pelo front-end (src/services/episodeAvailability.ts) para esconder da grade de
  // episódios qualquer episódio que ainda não tenha streaming disponível em nenhum servidor
  // homologado (ex: temporada anunciada com 50 episódios mas só 40 realmente no ar).
  router.get("/api/check-season", async (req, res) => {
    // Deadline de sondagem é 25s (CHECK_SEASON_DEADLINE_MS) + catálogo/
    // serialização na VPS saturada: perto demais do socket global de
    // 30s, que resetava a resposta antes dela sair. Socket com folga,
    // sem restore manual (Node restaura sozinho no keep-alive).
    req.socket?.setTimeout(60_000);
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
          inconclusiveEpisodes: cached.inconclusiveEpisodes || [],
          totalAvailable: cached.episodes.length,
          cached: true,
          // Preserva a origem do resultado: sondagem parcial em cache NÃO
          // vira "verificada" só porque veio do cache (o front ocultaria
          // episódios reais). Entrada legada sem a flag é tratada como não
          // verificada, o lado seguro.
          verifiedFromCatalog: cached.verifiedFromCatalog === true,
        });
      }

      // 1. Verifica se a temporada possui episódios nos catálogos locais
      const numericId = parseInt(tmdbId, 10);
      const catalogEpisodeNumbers = new Set<number>();

      try {
        applyCatalogOverlay();
        // Todos os catálogos locais (Encontrei/Vizer/Saimo/AniDigital/
        // MeusAnimes-UI) — título só-Saimo não nasce inconclusivo.
        for (const epNum of getCatalogSeasonEpisodes(numericId, season)) {
          catalogEpisodeNumbers.add(epNum);
        }
      } catch (err) {
        console.warn("[check-season] Aviso ao checar catálogos locais:", err);
      }

      // Se o catálogo não tem NENHUM episódio para esta temporada, retorna vazio imediatamente
      // (evita false positives de live checks que ignoram o parâmetro 'season'
      // e o fan-out de sondar a temporada inteira). Mas catálogo vazio NÃO
      // é prova de ausência — outro servidor pode ter a temporada — então
      // verifiedFromCatalog=false e tudo inconclusivo: o front mantém a
      // grade do TMDB visível em vez de esconder episódio que existe.
      if (catalogEpisodeNumbers.size === 0) {
        const inconclusiveEpisodes = checkSeasonProbeTargets(catalogEpisodeNumbers, count);
        // Negativo do catálogo: TTL curto (a temporada pode entrar no
        // catálogo a qualquer momento), não os 20 min do resultado completo.
        seasonAvailabilityCache.set(
          cacheKey,
          { episodes: [], inconclusiveEpisodes, timestamp: Date.now(), verifiedFromCatalog: false },
          { ttl: seasonAvailabilityCacheTtlMs({ episodeCount: 0, requestedCount: count, verifiedFromCatalog: false }) }
        );
        return res.json({
          success: true,
          id: tmdbId,
          season,
          availableEpisodes: [],
          inconclusiveEpisodes,
          totalAvailable: 0,
          cached: false,
          verifiedFromCatalog: false,
        });
      }

      // Definitivo só com cobertura total 1..count (tamanho >= count com
      // buraco no meio escondia episódio que outro servidor tem).
      if (checkSeasonCatalogVerified(catalogEpisodeNumbers, count)) {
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

      const cachedPrefixObj = watchPlayerWorkingPrefixCache.get(tmdbId);
      const prefix = (cachedPrefixObj && (Date.now() - cachedPrefixObj.timestamp < PREFIX_CACHE_TTL)) ? cachedPrefixObj.prefix : "tvshow";
      // Tri-state por episódio: true = stream provado; false = ausência
      // provada NESTE provedor (404/410, página de ausência sem stream,
      // playlist morta); null = inconclusivo (timeout/rede/429/5xx/403,
      // redirect p/ login, corpo estourado, CDN inconclusiva).
      // Transitório NUNCA vira ausência: null sai em
      // inconclusiveEpisodes e o front mantém o episódio visível.
      // (O fallback Vizer/VIP antigo era código morto p/ episódio fora
      // do catálogo — retornava false na primeira linha — e check de
      // temporada não prova episódio; saiu junto, menos upstream.)
      const checkEpisodeUncached = async (episode: number): Promise<boolean | null> => {
        const url = `https://v2.watchplay.shop/${prefix}/${encodeURIComponent(tmdbId)}/${season}/${episode}`;
        const commonHeaders = {
          "Referer": "https://v2.watchplay.shop/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        };

        // Redirect NUNCA seguido no escuro: cada salto revalidado
        // (allowlist via validateSafeUrlAsync + blacklist/superflix +
        // host privado via checkPrivateHost) — antes o Location era
        // buscado direto, SSRF p/ rede interna/metadata e corpo do
        // redirect sem cancel. Parede de login/admin/painel segue
        // inconclusiva (validateUrl reprova -> RedirectBlockedError
        // -> catch -> null, nunca ausência provada). timeoutMs é o
        // deadline TOTAL (headers+redirects+corpo): o timer interno
        // só limpa no fim/cancel do corpo (finally do helper), sem
        // timer manual vazando nos returns antecipados.
        const isAllowedCheckSeasonUrl = async (candidate: URL): Promise<boolean> => {
          if (candidate.protocol !== "https:") return false;
          if (/\/(?:login|admin|painel)(?:\/|$)/i.test(candidate.pathname)) return false;
          if (isServerBlacklisted(candidate.href) || isSuperflixDetected(candidate.href, candidate.href)) return false;
          return (await validateSafeUrlAsync(candidate.href)).valid;
        };
        try {
          if (!(await isAllowedCheckSeasonUrl(new URL(url)))) return null;
          const upstream = await fetchWithValidatedRedirects(url, {
            headers: commonHeaders,
            timeoutMs: 8000,
            maxRedirects: 4,
            checkPrivateHost: isPrivateOrLocalHost,
            validateUrl: isAllowedCheckSeasonUrl,
          });

          if (upstream.status >= 400) {
            try { await upstream.body?.cancel(); } catch {}
            return classifyHttpFailureStatus(upstream.status) === "transient" ? null : false;
          }
          // 3xx sem Location (ou não-seguível) não é página do episódio:
          // inconclusivo, corpo cancelado p/ não prender a conexão.
          if (upstream.status >= 300) {
            try { await upstream.body?.cancel(); } catch {}
            return null;
          }

          const { text: html, exceeded: htmlExceeded } = await readTextWithCap(upstream, 1024 * 1024);
          if (htmlExceeded) return null;
          // Frase de ausência só decide sem URL de stream na página;
          // com stream, o veredito da playlist decide.
          if (isWatchPlayerUnavailablePage(html, upstream.url || url, upstream.status)) return false;
          const verdict = await verifyWatchPlayerHtmlStreamVerdict(html, 2200);
          if (verdict === "live") return true;
          if (verdict === "dead") return false;
          return null;
        } catch {
          return null; // timeout/rede: inconclusivo, nunca ausência
        }
      };

      // Verifica os episódios em paralelo com um limite de concorrência, para não
      // sobrecarregar o servidor de origem nem travar a requisição por muito tempo.
      const checkEpisode = (episode: number): Promise<boolean | null> => {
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
      // Só sonda quem o catálogo não tem (ver checkSeasonProbeTargets).
      const probeTargets = checkSeasonProbeTargets(catalogEpisodeNumbers, count);
      const probeResults = new Map<number, boolean | null>();
      let cursor = 0;
      const deadlineAt = Date.now() + CHECK_SEASON_DEADLINE_MS;
      const workers = Array.from({ length: Math.min(CONCURRENCY, probeTargets.length) }, async () => {
        while (cursor < probeTargets.length && Date.now() < deadlineAt) {
          const episode = probeTargets[cursor++];
          probeResults.set(episode, await checkEpisode(episode));
        }
      });
      await Promise.all(workers);
      const probeComplete = probeResults.size >= probeTargets.length;
      // Deadline cortou: alvo não sondado é inconclusivo, não ausente.
      const inconclusiveEpisodes = probeTargets
        .filter((ep) => probeResults.get(ep) === null || !probeResults.has(ep))
        .sort((a, b) => a - b);

      const availableEpisodes = Array.from(
        new Set([
          ...Array.from(catalogEpisodeNumbers),
          ...probeTargets.filter((ep) => probeResults.get(ep) === true),
        ])
      ).sort((a, b) => a - b);

      // Sondagem vazia/parcial é transitória (falha de probe != episódio
      // inexistente): TTL negativo curto em vez de congelar a grade por
      // 20 min. Só sondagem completa ganha TTL maior — e mesmo assim
      // continua verifiedFromCatalog=false no hit. Com inconclusivo no
      // meio, o TTL também é o curto: re-sonda logo em vez de congelar
      // o "não confirmado" como se fosse grade.
      // Sondagem cortada pelo deadline não cacheia: o parcial de hoje
      // não pode virar a grade dos próximos minutos.
      if (probeComplete) {
        seasonAvailabilityCache.set(
          cacheKey,
          { episodes: availableEpisodes, inconclusiveEpisodes, timestamp: Date.now(), verifiedFromCatalog: false },
          {
            ttl: inconclusiveEpisodes.length > 0
              ? seasonAvailabilityCacheTtlMs({ episodeCount: 0, requestedCount: count, verifiedFromCatalog: false })
              : seasonAvailabilityCacheTtlMs({ episodeCount: availableEpisodes.length, requestedCount: count, verifiedFromCatalog: false }),
          }
        );
      }

      res.json({
        success: true,
        id: tmdbId,
        season,
        availableEpisodes,
        inconclusiveEpisodes,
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
