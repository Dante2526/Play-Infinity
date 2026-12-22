import { Router } from "express";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { doc, updateDoc, increment, collection, query, orderBy, limit, getDocs } from "firebase/firestore";
import { seasonAvailabilityCache } from "../utils/caches";
import { db } from "../../server";
import { validateSafeUrl, sanitizeString, checkTrackPlayRateLimit, isPrivateOrLocalHost } from "../utils/helpers";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { WatchedItem, mostWatchedMemoryCache, getMostWatched, scheduleAsyncSaveMostWatched, syncMostWatchedFromDisk, MAX_MOST_WATCHED_ITEMS } from "../services/mostWatched";
import { customStreamStore, type CustomStreamItem } from "../services/customStreams";
import { cleanMostWatchedTitle, hasEpisodeSuffix, isRealMostWatchedArtwork, findMostWatchedMatch, trimMostWatchedItems, mostWatchedKey } from "../../src/services/mostWatchedLogic";
import { verifyWatchPlayerHtmlStreamVerdict } from "./encontreiLookup";
import { setBoundedMapEntry } from "../utils/boundedCache";
import { readTextWithCap } from "../utils/httpSecurity";

const episodesAvailabilityCache = new Map<string, { timestamp: number; episodes: number[] }>();
const episodesAvailabilityInflight = new Map<string, Promise<{ episodes: number[]; complete: boolean }>>();
const EPISODES_CACHE_TTL = 30 * 60 * 1000; // 30 minutos

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { success: false, error: "Limite de tentativas excedido para o webhook." },
  standardHeaders: true,
  legacyHeaders: false,
});

const router = Router();

  router.post("/api/novo-episodio", webhookLimiter, async (req, res) => {
    // 1. Verificação de Chave de Autenticação
    const webhookSecret = process.env.WEBHOOK_SECRET?.trim();
    if (!webhookSecret) {
      // Sem fallback hardcoded: webhook recusado até configurar a env na VPS.
      console.warn("[Webhook] WEBHOOK_SECRET não configurada — /api/novo-episodio recusado (503).");
      return res.status(503).json({
        success: false,
        error: "Webhook não configurado no servidor.",
      });
    }

    const authHeader = req.headers["authorization"] || "";
    const customHeader = req.headers["x-webhook-secret"] || "";

    const bearerToken = typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const providedKey = (typeof customHeader === "string" ? customHeader.trim() : "") || bearerToken;

    if (!providedKey) {
      return res.status(401).json({
        success: false,
        error: "Acesso não autorizado. Chave do webhook inválida ou ausente.",
      });
    }

    // Comparação em tempo constante para prevenir timing attacks
    const providedBuf = Buffer.from(providedKey, "utf8");
    const expectedBuf = Buffer.from(webhookSecret, "utf8");
    const sameLength = providedBuf.length === expectedBuf.length;
    
    const isSafe = sameLength ? crypto.timingSafeEqual(providedBuf, expectedBuf) : false;

    if (!sameLength || !isSafe) {
      return res.status(401).json({
        success: false,
        error: "Acesso não autorizado. Chave do webhook inválida ou ausente (informe via header x-webhook-secret ou Authorization: Bearer).",
      });
    }

    const { title, type = "series", season, episode, playerUrl, imageUrl } = req.body;

    if (!title || !playerUrl) {
      return res.status(400).json({
        success: false,
        error: "Campos obrigatórios: title (título) e playerUrl (URL do player/iframe)",
      });
    }

    // 2. Sanitização da URL do player para evitar injeções maliciosas ou SSRF
    const urlValidation = validateSafeUrl(playerUrl);
    if (!urlValidation.valid) {
      return res.status(400).json({
        success: false,
        error: `URL do player inválida ou não autorizada: ${urlValidation.error}`,
      });
    }

    // validateSafeUrl só olha allowlist + IP textual: domínio da
    // blacklist que também consta na allowlist legada (ex.: família
    // Superflix) e host allowlisted resolvendo p/ IP privado/local
    // (DNS) entravam no catálogo e iam pro iframe do cliente. Mesma
    // dupla checagem das outras rotas de mídia, antes de gravar.
    if (isServerBlacklisted(urlValidation.parsedUrl!.toString())) {
      return res.status(400).json({
        success: false,
        error: "URL do player inválida ou não autorizada: servidor bloqueado na blacklist permanente.",
      });
    }
    if (await isPrivateOrLocalHost(urlValidation.parsedUrl!.hostname)) {
      return res.status(400).json({
        success: false,
        error: "URL do player inválida ou não autorizada: endereço privado ou local bloqueado (Anti-SSRF).",
      });
    }

    // imageUrl é opcional e era gravada crua (javascript:/host privado/
    // blacklist iam pro cliente): só http(s) público fora da blacklist
    // entra; o resto cai na arte padrão sem recusar o episódio.
    let safeImageUrl = "https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=800&q=80";
    if (typeof imageUrl === "string" && imageUrl.trim()) {
      try {
        const parsedImage = new URL(imageUrl.trim());
        if (
          (parsedImage.protocol === "http:" || parsedImage.protocol === "https:") &&
          !parsedImage.username && !parsedImage.password &&
          !isServerBlacklisted(parsedImage.toString()) &&
          !(await isPrivateOrLocalHost(parsedImage.hostname))
        ) {
          safeImageUrl = parsedImage.toString();
        }
      } catch {}
    }

    const newItem: CustomStreamItem = {
      // UUID: Date.now() colidia no mesmo ms (e entre os 2 workers PM2).
      id: "custom-" + crypto.randomUUID(),
      title: String(title).slice(0, 150),
      type: type === "movie" ? "movie" : "series",
      season: season ? Number(season) : undefined,
      episode: episode ? Number(episode) : undefined,
      playerUrl: urlValidation.parsedUrl!.toString(),
      imageUrl: safeImageUrl,
      createdAt: new Date().toISOString(),
    };

    // Store compartilhado/persistente entre workers (data/custom-streams.json),
    // com deduplicação e teto — array em memória sumia no outro worker/restart.
    const stored = customStreamStore.add(newItem);

    console.log(`[Webhook] Novo item recebido com sucesso: ${stored.item.title} (${stored.item.type})`);

    return res.status(stored.inserted ? 201 : 200).json({
      success: true,
      message: stored.inserted
        ? "Episódio adicionado e disponível instantaneamente!"
        : "Episódio já existia e foi atualizado.",
      item: stored.item,
    });
  });

  // API 3: Listar episódios/filmes recebidos via endpoint
  router.get("/api/custom-episodes", (_req, res) => {
    res.json({
      success: true,
      items: customStreamStore.list(),
    });
  });

  // API 3.5: Mais Assistidos pelos usuários — só audiência real
  // (baseline do seed descontada), título sem sufixo de episódio, arte
  // real do título, sem duplicados. Devolve até 30 candidatos: a home
  // filtra fonte confirmada e exibe os 10 primeiros que passarem.
  router.get("/api/most-watched", (_req, res) => {
    try {
      res.json({
        success: true,
        items: getMostWatched(30),
      });
    } catch (err: any) {
      console.error("[API most-watched] Erro:", err);
      // Erro não vira ranking inventado: lista vazia esconde a fileira.
      res.status(500).json({ success: false, error: "Erro interno", items: [] });
    }
  });

  // API 3.6: Registrar reprodução iniciada por um usuário (Protegido por rate-limit e sanitização)
  router.post("/api/track-play", (req, res) => {
    try {
      // req.ip com trust proxy=1 (server.ts): o Express só confia no
      // hop do Nginx e devolve o IP real que ele anexou. Ler o
      // x-forwarded-for bruto pegava o primeiro valor, que o cliente
      // forja à vontade — anti-inflação contornável trocando o header.
      const clientIp = String(req.ip || req.socket.remoteAddress || "127.0.0.1")
        .replace(/^::ffff:/i, "");
      const { tmdbId, imdbId, title, type, imageUrl, backdropUrl, posterUrl, quality, playerUrl } = req.body;

      // 1. Sanitização e validação de título. Título de episódio
      // ("SÉRIE - T4:E1 ...", vindo de agenda/notificações) vira o
      // título da série: o ranking é de filme/série, não de episódio.
      const cleanTitle = cleanMostWatchedTitle(sanitizeString(title, 160));
      if (!cleanTitle || cleanTitle.length < 1) {
        return res.status(400).json({ success: false, error: "Título inválido ou não fornecido." });
      }

      // Validação estrita de campos (antes da chave de desduplicação para isolar movie vs series com mesmo TMDB ID)
      const safeType = type === "series" ? "series" : "movie";
      const safeTmdbId = Number(tmdbId);
      if (!Number.isInteger(safeTmdbId) || safeTmdbId <= 0) {
        // Sem TMDB o card não abre o título nem prova fonte: não entra
        // no ranking (registro ignorado, reprodução segue normal).
        return res.json({ success: true, ignored: true, message: "Sem TMDB: fora do ranking" });
      }
      const dedupeKey = `tmdb:${safeType}:${safeTmdbId}`;

      // 2. Verificação de rate-limit e anti-inflação de views por IP
      const rateCheck = checkTrackPlayRateLimit(clientIp, dedupeKey);
      if (!rateCheck.allowed) {
        return res.status(429).json({ success: false, error: rateCheck.error || "Muitas requisições. Aguarde um momento." });
      }

      const allowedQualities = ["HD", "FHD", "4K", "CAM", "SD"];
      const safeQuality = allowedQualities.includes(quality) ? quality : "HD";
      // Arte só entra se for real do título; foto genérica nunca vira
      // capa. Sem arte, o item fica fora da fileira até uma reprodução
      // com backdrop/poster curar o registro.
      const art = (v: any) => {
        const url = sanitizeString(v, 500);
        return isRealMostWatchedArtwork(url) ? url : undefined;
      };
      const safeBackdropUrl = art(backdropUrl);
      const safePosterUrl = art(posterUrl);
      const safeImageUrl = safeBackdropUrl || art(imageUrl) || safePosterUrl;
      const safePlayerUrl = sanitizeString(playerUrl, 500);

      // Cluster PM2: adota o que o outro worker já persistiu antes de
      // incrementar, pra views não divergirem entre workers.
      syncMostWatchedFromDisk();
      // Identidade é tipo+TMDB (filme e série com mesmo TMDB ID nunca
      // colidem; título/id soltos não fundem títulos diferentes).
      // Legado sem type só é adotado com ID+título batendo.
      let existing = findMostWatchedMatch(
        mostWatchedMemoryCache, safeType, safeTmdbId, cleanTitle,
      );

      if (existing) {
        // Adoção do legado: grava tipo/ID canônicos sem perder views.
        existing.type = safeType;
        existing.tmdbId = safeTmdbId;
        existing.id = safeTmdbId;
        // Incrementa view apenas se passou da janela de cooldown do IP (anti-flood)
        if (rateCheck.shouldIncrement) {
          existing.views += 1;
        }
        existing.lastWatched = new Date().toISOString();
        // Cura registro poluído: título de episódio e foto genérica
        // são substituídos pelo título/arte verdadeiros desta reprodução.
        if (hasEpisodeSuffix(existing.title) || !existing.title) existing.title = cleanTitle;
        if (safePlayerUrl && (!existing.playerUrl || existing.playerUrl.includes("watchplay.shop"))) existing.playerUrl = safePlayerUrl;
        if (safeImageUrl && !isRealMostWatchedArtwork(existing.imageUrl)) existing.imageUrl = safeImageUrl;
        if (safeBackdropUrl && !isRealMostWatchedArtwork(existing.backdropUrl)) existing.backdropUrl = safeBackdropUrl;
        if (safePosterUrl && !isRealMostWatchedArtwork(existing.posterUrl)) existing.posterUrl = safePosterUrl;
        if (!existing.imdbId && imdbId) existing.imdbId = sanitizeString(imdbId, 20) || undefined;
        existing.quality = safeQuality;
      } else {
        const newItem: WatchedItem = {
          id: safeTmdbId,
          tmdbId: safeTmdbId,
          imdbId: sanitizeString(imdbId, 20) || undefined,
          title: cleanTitle,
          type: safeType,
          imageUrl: safeImageUrl,
          backdropUrl: safeBackdropUrl,
          posterUrl: safePosterUrl,
          quality: safeQuality,
          playerUrl: safePlayerUrl || undefined,
          views: 1,
          lastWatched: new Date().toISOString(),
        };
        mostWatchedMemoryCache.push(newItem);
        existing = newItem;

        // Teto de 100 sem congelar a lista: o título que acabou de
        // entrar (1 view) é protegido e quem sai é o menor views/
        // mais antigo. Sort+splice puro removia justamente o novo.
        if (mostWatchedMemoryCache.length > MAX_MOST_WATCHED_ITEMS) {
          const kept = trimMostWatchedItems(
            mostWatchedMemoryCache,
            MAX_MOST_WATCHED_ITEMS,
            new Set([mostWatchedKey(newItem)]),
          );
          mostWatchedMemoryCache.splice(0, mostWatchedMemoryCache.length, ...kept);
        }
      }

      // Persistência assíncrona não-bloqueante no disco com debounce
      scheduleAsyncSaveMostWatched();

      res.json({
        success: true,
        message: rateCheck.shouldIncrement ? "Visualização registrada com sucesso" : "Reprodução já contabilizada recentemente",
        item: existing,
      });
    } catch (err: any) {
      console.error("[API track-play] Erro:", err);
      res.status(500).json({ success: false, error: "Erro interno" });
    }
  });

  // ========================================================
  // Integração Asaas (Assinaturas e Pagamentos)
  // ========================================================
  export const getAsaasHeaders = () => ({
    "access_token": process.env.ASAAS_API_KEY || "",
    "Content-Type": "application/json"
  });
  export const getAsaasBaseUrl = () => process.env.ASAAS_ENVIRONMENT === "sandbox" ? "https://sandbox.asaas.com/api/v3" : "https://api.asaas.com/v3";

  // Criar Assinatura e retornar link de pagamento (Seguro: Preço e userId definidos exclusivamente pelo servidor)
  router.get("/api/series/available-episodes", async (req, res) => {
    try {
      const rawId = String(req.query.id || "").trim();
      const season = Number(req.query.season || 1);
      const total = Number(req.query.total || 24);

      // Validação estrita: id/season/total iam crus para a URL upstream
      // (path injection) e season negativo/huge passava. Sem cliente
      // interno, esta rota é superfície pública de amplificação.
      if (!/^(?:[1-9]\d{0,9}|tt\d{5,12})$/.test(rawId) ||
          !Number.isInteger(season) || season < 1 || season > 999 ||
          !Number.isInteger(total) || total < 1 || total > 100) {
        return res.status(400).json({ success: false, error: "Parâmetros inválidos" });
      }

      // Se for IMDb tt..., converte para TMDB se possível
      let resolvedId = rawId;
      if (rawId.startsWith("tt")) {
        try {
          const tmdbApiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY;
          if (tmdbApiKey) {
            const findRes = await fetch(
              `https://api.themoviedb.org/3/find/${rawId}?api_key=${tmdbApiKey}&external_source=imdb_id`,
              { signal: AbortSignal.timeout(3000) }
            );
            if (findRes.ok) {
              const { text, exceeded } = await readTextWithCap(findRes, 256 * 1024);
              const findData = exceeded ? null : JSON.parse(text);
              if (findData?.tv_results?.[0]?.id) {
                resolvedId = String(findData.tv_results[0].id);
              }
            }
          }
        } catch {}
      }
      if (!/^[1-9]\d{0,9}$/.test(resolvedId)) {
        return res.status(400).json({ success: false, error: "ID não resolvido" });
      }

      // A chave inclui `total`: sem isso, total=1 cacheava [1] e uma
      // chamada total=24 recebia só o episódio 1 por 30min.
      const cacheKey = `${resolvedId}_${season}_${total}`;
      const cached = episodesAvailabilityCache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < EPISODES_CACHE_TTL) {
        return res.json({
          success: true,
          id: resolvedId,
          season,
          availableEpisodes: cached.episodes,
          totalAvailable: cached.episodes.length,
          cached: true,
          complete: true,
        });
      }

      // Dedup inflight: N viewers da mesma temporada compartilham UMA
      // sondagem (antes: 100 fetches paralelos POR requisição).
      let inflight = episodesAvailabilityInflight.get(cacheKey);
      if (!inflight) {
        inflight = (async () => {
          // Tri-state por episódio: timeout/429/5xx é "unknown", não
          // ausência — resultado com unknown não entra no cache.
          const checkEpisode = async (ep: number): Promise<"live" | "dead" | "unknown"> => {
            try {
              const wpRes = await fetch(`https://v2.watchplay.shop/tvshow/${resolvedId}/${season}/${ep}`, {
                headers: {
                  "Referer": "https://v2.watchplay.shop/",
                  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                },
                signal: AbortSignal.timeout(3500),
              });
              if (wpRes.status === 404 || wpRes.status === 410) return "dead";
              if (wpRes.status !== 200) return "unknown";
              const { text: html, exceeded } = await readTextWithCap(wpRes, 1024 * 1024);
              if (exceeded) return "unknown";
              return await verifyWatchPlayerHtmlStreamVerdict(html, 2200);
            } catch {
              return "unknown";
            }
          };
          // Concorrência limitada (6), nunca 100 sockets de uma vez.
          const verdicts: Array<"live" | "dead" | "unknown"> = new Array(total).fill("unknown");
          let cursor = 0;
          const workers = Array.from({ length: Math.min(6, total) }, async () => {
            while (cursor < total) {
              const idx = cursor++;
              verdicts[idx] = await checkEpisode(idx + 1);
            }
          });
          await Promise.all(workers);
          const episodes = verdicts
            .map((v, idx) => (v === "live" ? idx + 1 : null))
            .filter((n): n is number => n !== null);
          const complete = verdicts.every((v) => v !== "unknown");
          // Só resultado conclusivo cacheia (parcial transitório
          // congelava a grade por 30min).
          if (complete) {
            setBoundedMapEntry(episodesAvailabilityCache, cacheKey, {
              timestamp: Date.now(),
              episodes,
            }, 500);
          }
          return { episodes, complete };
        })().finally(() => {
          if (episodesAvailabilityInflight.get(cacheKey) === inflight) {
            episodesAvailabilityInflight.delete(cacheKey);
          }
        });
        episodesAvailabilityInflight.set(cacheKey, inflight);
      }
      const { episodes: availableEpisodes, complete } = await inflight;

      return res.json({
        success: true,
        id: resolvedId,
        season,
        // Verdade na interface: sem episódio provado, lista vazia —
        // nunca inventar a temporada inteira como disponível.
        availableEpisodes,
        totalAvailable: availableEpisodes.length,
        cached: false,
        complete,
      });
    } catch (err: any) {
      console.error("[Available Episodes Error]:", err);
      return res.status(500).json({ success: false, error: "Erro interno" });
    }
  });

  // API: Proxy de Dados do Playerflix / VIP Player

export default router;
