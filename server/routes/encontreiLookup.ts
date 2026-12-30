/**
 * Endpoint de lookup duplo catálogo: encontrei-catalog.json (PRIMÁRIO,
 * domínio estável, mais filmes) + vizer-catalog.json (DESCOBERTA:
 * estreia/episódio fundo; domínio troca a cada poucos dias)
 * 
 * Em vez do frontend baixar 11MB+26MB de JSON, faz 1 request rápida:
 *   GET /api/encontrei-lookup?tmdb_id=299534&type=movie
 *   GET /api/encontrei-lookup?tmdb_id=126027&type=tv&season=4&episode=1
 *   GET /api/encontrei-lookup?tmdb_id=126027&type=tv&season=4&episode=1&refresh=1
 * 
 * Retorna: { mixdrop: "...", mixdrop_encontrei: "...", mixdrop_vizer: "...",
 *            audio: "Dublado", source: "vizer|encontrei|encontrei-live|vizer-live" }
 * 
 * Backend carrega AMBOS catálogos 1x (cacheado em memória):
 *   - vizer-catalog.json: 65.246 eps + 5.593 filmes (todos com Mixdrop, mais episódios)
 *   - encontrei-catalog.json: 27.629 eps + 6.694 filmes (mais filmes)
 * 
 * Lookup order:
 *   1. Se refresh=1, pula direto pro resolver live (encontrei → vizer)
 *   2. Procura em encontrei-catalog (primário; empate de áudio fica nele)
 *   3. Vizer completa o que falta (descoberta) e pode vencer só com
 *      dublado provado contra legendado do primário
 *   4. Se não achar em nenhum catálogo, chama resolver live (encontrei → vizer)
 *   5. Se não achar em nenhum, retorna 200 com { error: "Não encontrado" }
 */
import { Router } from "express";
import { readHealthPrefix } from '../services/playbackHealth';
import { SqliteEpisodeIndex } from "../services/vizerSqliteStore";
import {
  loadCatalogs,
  getEncontreiSeasonEpisodes,
  getEncontreiMovieIndex,
  getEncontreiEpisodeIndex,
  getEncontreiSeriesSeasonsIndex,
  getVizerMovieIndex,
  getVizerEpisodeIndex,
  getVizerSeriesSeasonsIndex,
  getEncontreiCatalog,
  getVizerCatalog,
  getVizerSqliteStore,
  tmdbToSerieIdMap as _tmdbToSerieIdMap,
  verifiedSeasonsCache as _verifiedSeasonsCache,
} from "../services/catalogueStore";
export { getEncontreiSeasonEpisodes } from "../services/catalogueStore";

import { getSaimoStore } from "../services/saimoSqliteStore";
import { cleanCatalogFileId, chooseCatalogLookupEntry } from "../utils/encontreiParsing";
import { setBoundedMapEntry } from "../utils/boundedCache";
import { readTextWithCap } from "../utils/httpSecurity";
export { parseEpisodesListSeason, parseVideoboxSearchLinks, cleanCatalogFileId, pickMixdrop, isEncontreiHtmlChallenge, encNormTitle, encSlugMatchesTitle } from "../utils/encontreiParsing";

import { checkVipSeason, checkVipMovie, verifyWatchPlayerHtmlHasLiveStream, checkWatchPlayerMovie, checkVipSeasonState, checkVipMovieState, checkWatchPlayerMovieState } from "../services/playbackChecks";
export { checkVipSeason, checkVipMovie, verifyWatchPlayerHtmlHasLiveStream, checkWatchPlayerMovie } from "../services/playbackChecks";
export { verifyWatchPlayerHtmlStreamVerdict } from "../services/playbackChecks";

// Resolvers live e fontes de catálogo (Fase 4): implementação em
// server/services/{vizerResolver,encontreiResolver,catalogueSources}.ts;
// re-exportados aqui para preservar os imports públicos existentes.
import { checkVizerSeason, resolveVizerEpisode, resolveVizerMovie } from "../services/vizerResolver";
export { checkVizerSeason, resolveVizerEpisode, resolveVizerMovie } from "../services/vizerResolver";
import { resolveEncontreiEpisode, resolveEncontreiMovie, ENC_BASE, ENC_UA, once, getEncCookieDownUntil } from "../services/encontreiResolver";
export { resolveEncontreiEpisode, resolveEncontreiMovie, getEncontreiResolverStatus } from "../services/encontreiResolver";
import { getByseSources, getPlaybackCataloguePresence } from "../services/catalogueSources";
import { getAnidigitalStore } from "../services/anidigitalSqliteStore";
import { getMeusAnimesStore } from "../services/meusanimesSqliteStore";
import { getMeusAnimesSeasonEpisodesForUiSeason } from "../services/meusanimesResolver";
import {
  PlayableProbeCache, getProbeCacheKey, normalizeBatchItems, evidenceFromPresence,
  evidenceFromCatalogEntry, evidenceFromSaimoEntry, mergeEvidence, mapWithConcurrency,
  type BatchConfirmedItem, type BatchItemInput, type BatchType, type PresenceEvidence, type ProbeOutcome,
} from "../services/playableBatch";
import { applyCatalogOverlay, audioHintFromEntry, buildSnapshotVersion, getAvailableIdsSnapshot, readDeadSourceIds } from "../services/catalogueSync";
export { getVizerCatalogStatus, getEncontreiCatalogStatus, getStreamtapeSources, getMixdropSources, getByseSources, getPlaybackCataloguePresence } from "../services/catalogueSources";

const router = Router();

/** Cópias baixáveis (MixDrop/StreamTape) dos dois catálogos, com o
 * áudio de CADA cópia: o download rotaciona de fonte num 502 sem
 * descer de dublado p/ legendado no escuro. */
export function buildDownloadSources(encontreiEntry: any, vizerEntry: any, saimoEntry?: any, saimoTarget?: { tmdbId: number; type: "movie" | "tv"; season?: number; episode?: number }) {
  const sources: Array<{ provider: "mixdrop" | "streamtape" | "saimo"; fileId: string; source: "encontrei" | "vizer" | "saimo"; audio: string }> = [];
  for (const [source, entry] of [["encontrei", encontreiEntry], ["vizer", vizerEntry]] as const) {
    for (const provider of ["mixdrop", "streamtape"] as const) {
      const fileId = cleanCatalogFileId(entry?.servers?.[provider]);
      if (!fileId) continue;
      sources.push({
        provider,
        fileId,
        source,
        audio: entry?.server_audio?.[provider] || entry?.audio || "",
      });
    }
  }
  // Saimo Turbo: MP4 progressivo baixável quando o catálogo Saimo tem
  // cópia não-HLS (manifesto .m3u8/.txt/embedplayer2 não vira arquivo).
  // Áudio provado pela lista (saimo_dub/saimo_leg), uma fonte por áudio.
  if (saimoEntry && saimoTarget) {
    const isMp4 = (u: any) => typeof u === "string" && u && !/(\.m3u8|\.txt)(\?|$)/i.test(u) && !u.includes("embedplayer2.xyz") && !u.includes("desativado.invalid");
    for (const [audio, list] of [["dub", saimoEntry.servers?.saimo_dub], ["leg", saimoEntry.servers?.saimo_leg]] as const) {
      if (!Array.isArray(list) || !list.some(isMp4)) continue;
      const base = saimoTarget.type === "tv"
        ? `saimo:${saimoTarget.tmdbId}:tv:${saimoTarget.season}:${saimoTarget.episode}`
        : `saimo:${saimoTarget.tmdbId}:movie`;
      sources.push({ provider: "saimo", fileId: `${base}:${audio}`, source: "saimo", audio: audio === "dub" ? "Dublado" : "Legendado" });
    }
  }
  return sources;
}

function saimoDownloadEntry(tmdbId: number, type: "movie" | "tv", season: number, episode: number) {
  try {
    const store = getSaimoStore();
    if (!store) return undefined;
    return (type === "tv" ? store.findEpisode(tmdbId, season, episode) : store.findMovie(tmdbId)) || undefined;
  } catch { return undefined; }
}

// Check VIP de EPISÓDIO EXATO (tri-state): o check de temporada sonda o
// E1 e não prova outro episódio — modo estrito (notificação) e o probe
// E2 de temporada precisam da sonda no episódio alvo. Mesmo caminho
// leve do check de temporada (HTML com hlsUrl, sem baixar mídia),
// cache próprio por S:E (positivo 30min / negativo 5min; inconclusivo
// 401/403/429/5xx/timeout não cacheia ausência).
const vipEpisodeCache = new Map<string, { ok: boolean; timestamp: number }>();
const vipEpisodeInFlight = new Map<string, Promise<boolean | null>>();
export function checkVipEpisodeState(
  tmdbId: number,
  season: number,
  episode: number,
): Promise<boolean | null> {
  const key = `${tmdbId}:${season}:${episode}`;
  const cached = vipEpisodeCache.get(key);
  if (cached && Date.now() - cached.timestamp < (cached.ok ? 30 * 60 * 1000 : 5 * 60 * 1000)) {
    return Promise.resolve(cached.ok);
  }
  const existing = vipEpisodeInFlight.get(key);
  if (existing) return existing;
  const job = (async (): Promise<boolean | null> => {
    try {
      const port = process.env.PORT || 3000;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2500);
      try {
        const res = await fetch(
          `http://localhost:${port}/api/myembed-stream?id=${tmdbId}&type=tv&s=${season}&e=${episode}`,
          { signal: controller.signal },
        );
        if (!res.ok) {
          if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
            return null;
          }
          setBoundedMapEntry(vipEpisodeCache, key, { ok: false, timestamp: Date.now() }, 1000);
          return false;
        }
        const { text: html, exceeded } = await readTextWithCap(res, 1024 * 1024);
        if (exceeded) return null;
        const ok = html.includes("var hlsUrl =") || html.includes("embedplayer") || html.includes("master.m3u8");
        setBoundedMapEntry(vipEpisodeCache, key, { ok, timestamp: Date.now() }, 1000);
        return ok;
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return null;
    }
  })().finally(() => {
    if (vipEpisodeInFlight.get(key) === job) vipEpisodeInFlight.delete(key);
  });
  vipEpisodeInFlight.set(key, job);
  return job;
}

// Cache de temporadas verificadas em memória
// Apenas para PROBES (seasons não presentes no catálogo). Seasons do catálogo
// são sempre derivadas live do índice em memória — nunca cached.
const VERIFIED_SEASONS_CACHE_TTL = 5 * 60 * 1000; // 5min (reduzido de 20min)

// Source numbering is authoritative for shows whose TMDB season grouping differs.
// This is a listing, not a guarantee that every provider file is currently playable.
const seasonListingCache = new Map<string, { expires: number; episodes: number[] }>();
router.get('/api/catalog-season', async (req, res) => {
  const id = Number(req.query.tmdb_id), season = Number(req.query.season);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isInteger(season) || season < 1 || season > 999) {
    return res.status(400).json({ error: 'Conteúdo inválido' });
  }
  res.setHeader('Cache-Control', 'no-store');
  try {
    loadCatalogs();
    const key = `${id}:${season}`;
    // Episódios do índice Vizer somam sempre (Encontrei e Vizer publicam em ritmos diferentes).
    const vizerNumbers: number[] = [];
    const vizerEpisodeIndex = getVizerEpisodeIndex();
    if (vizerEpisodeIndex instanceof SqliteEpisodeIndex) {
      vizerNumbers.push(...vizerEpisodeIndex.seasonEpisodes(id, season));
    } else {
      const prefix = `${id}:${season}:`;
      for (const [k, ep] of vizerEpisodeIndex as Map<string, any>) {
        if (k.startsWith(prefix) && Number.isInteger(ep.episode) && ep.episode > 0) vizerNumbers.push(ep.episode);
      }
    }
    // Episódios do MeusAnimes mapeados para a temporada da UI também somam
    // (ex.: Black Clover T5 tem 1..9 no Encontrei e 1..13 no MeusAnimes T2).
    const meusAnimesNumbers = getMeusAnimesSeasonEpisodesForUiSeason(id, season);
    const union = (a: number[]) => [...new Set([...a, ...vizerNumbers, ...meusAnimesNumbers])].sort((x, y) => x - y);
    const cached = seasonListingCache.get(key);
    if (cached && cached.expires > Date.now()) {
      return res.json({ season, episodes: union(cached.episodes), source: 'encontrei-live' });
    }
    const serieId = _tmdbToSerieIdMap.get(id);
    const cookie = (process.env.ENCONTREI_COOKIE || '').trim();
    if (serieId && cookie && Date.now() >= getEncCookieDownUntil()) {
      const episodes = await once(`season-list:${key}`, async () => {
        const url = `${ENC_BASE}/index.php?app=videobox&module=video&controller=view&do=episodesList&id=${serieId}&season=${season}&audio=Dublado`;
        try {
          const response = await fetch(url, {
            headers: { 'User-Agent': ENC_UA, Cookie: cookie, Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            redirect: 'manual', signal: AbortSignal.timeout(4000),
          });
          if (!response.ok) { await response.body?.cancel(); return null; }
          const json = JSON.parse(new TextDecoder().decode(await readHealthPrefix(response, 512 * 1024)));
          const rows = Array.isArray(json?.episodes) ? json.episodes : Array.isArray(json) ? json : json?.[season];
          if (!Array.isArray(rows)) return null;
          const numbers: number[] = rows.map((ep: any) => Number(ep.number));
          const valid = [...new Set(numbers.filter(n => Number.isInteger(n) && n > 0 && n <= 9999))].sort((a, b) => a - b);
          return valid.length ? valid : null;
        } catch { return null; }
      });
      if (episodes) {
        if (seasonListingCache.size >= 100) seasonListingCache.delete(seasonListingCache.keys().next().value!);
        seasonListingCache.set(key, { expires: Date.now() + 5 * 60 * 1000, episodes });
        return res.json({ season, episodes: union(episodes), source: 'encontrei-live' });
      }
    }
    // A partial local snapshot must not be padded to the TMDB episode count.
    const episodes = union(getEncontreiSeasonEpisodes(id, season));
    return res.json({ season, episodes, source: 'snapshot' });
  } catch {
    return res.status(503).json({ error: 'Lista de episódios temporariamente indisponível' });
  }
});

router.get("/api/series-seasons-available", async (req, res) => {
  try {
    // force_refresh=true limpa cache de probes pra essa série
    // (útil pra debug sem precisar reiniciar VPS)
    const forceRefresh = req.query.force_refresh === "true" || req.query.force_refresh === "1";
    if (forceRefresh) {
      // Limpa TODAS as entradas de probe cache dessa série (qualquer set de seasons)
      const keysToDelete: string[] = [];
      for (const key of _verifiedSeasonsCache.keys()) {
        if (key.startsWith(`${parseInt(req.query.tmdb_id as string, 10)}:probe:`)) {
          keysToDelete.push(key);
        }
      }
      keysToDelete.forEach(k => _verifiedSeasonsCache.delete(k));
    }
    loadCatalogs();
    const tmdbId = Number(req.query.tmdb_id);
    if (!Number.isInteger(tmdbId) || tmdbId < 1 || tmdbId > 9999999999) {
      return res.status(400).json({ error: "tmdb_id inválido" });
    }

    let candidateSeasons: number[] = [];
    if (req.query.candidate_seasons) {
      // Teto na lista: string gigante virava split/parse sem limite e
      // seasons absurdas iam crus para as URLs de probe.
      candidateSeasons = [...new Set(String(req.query.candidate_seasons).slice(0, 1024)
        .split(",")
        .map(n => Number(n.trim()))
        .filter(n => Number.isInteger(n) && n >= 1 && n <= 999))].slice(0, 100);
    }
    if (candidateSeasons.length === 0) {
      candidateSeasons = [1];
    }

    // ============================================================================
    // ARQUITETURA ANTI-CACHE-STALE:
    // ============================================================================
    // 1. catalogSeasons: sempre derivado do índice em memória (vizer + encontrei).
    //    O índice é recarregado quando o arquivo do catálogo muda (mtime check
    //    em tryLoadCatalog). Portanto, sempre que o catálogo ganha uma temporada
    //    nova (ex: T5 do Ghosts adicionado), ela aparece imediatamente no
    //    próximo request — sem depender de cache invalidation.
    //
    // 2. probedSeasons: seasons que NÃO estão no catálogo mas são candidates
    //    (ex: T6 do Ghosts que o TMDB anuncia mas o catálogo ainda não tem).
    //    Essas exigem sondagem network (WatchPlayer e demais homologados) — lento, faz
    //    sentido cachear. Mas o cache só guarda RESULTADO DE PROBE, não o
    //    resultado de catálogo. Então mesmo se o cache ficar velho, ele só
    //    afeta seasons que não estão no catálogo — nunca esconde catalogSeasons.
    // ============================================================================

    const vizerSeasons = getVizerSeriesSeasonsIndex().get(tmdbId) || [];
    const encontreiSeasons = getEncontreiSeriesSeasonsIndex().get(tmdbId) || [];
    const catalogSeasons = Array.from(
      new Set([...vizerSeasons, ...encontreiSeasons])
    ).sort((a, b) => a - b);

    // Seasons que precisam de probe network (estão em candidates mas NÃO
    // em catálogo): TODAS as candidatas — o slice(0,4) escondia a
    // temporada nova de série longa (candidatas fora do catálogo além
    // da 4ª nunca eram sondadas). Concorrência/deadline abaixo seguram
    // o custo; a lista de candidatas já vem com teto na entrada.
    const seasonsToProbe = candidateSeasons.filter(
      s => !catalogSeasons.includes(s)
    );

    // Descoberta da PRÓXIMA temporada da fonte: série cuja fonte numera
    // além do TMDB (Black Clover: fonte T5 = TMDB T2, candidatas [1,2],
    // catálogo até T4) nunca sondava a T5 — ela só aparecia quando o
    // sync gravava no índice. Quando o catálogo já alcança/passou as
    // candidatas do TMDB, sonda maxCatálogo+1 na mesma evidência
    // (Encontrei live/VIP/Watch/Vizer, cache de probe segura o custo).
    let discoverySeason: number | null = null;
    if (catalogSeasons.length > 0) {
      const maxCatalogSeason = catalogSeasons[catalogSeasons.length - 1];
      const maxCandidateSeason = candidateSeasons.length ? Math.max(...candidateSeasons) : 0;
      const nextSourceSeason = maxCatalogSeason + 1;
      if (
        maxCatalogSeason >= maxCandidateSeason
        && nextSourceSeason <= 999
        && !catalogSeasons.includes(nextSourceSeason)
        && !seasonsToProbe.includes(nextSourceSeason)
      ) {
        seasonsToProbe.push(nextSourceSeason);
        discoverySeason = nextSourceSeason;
      }
    }

    // Cache só pra probes (TTL 20min)
    const probeCacheKey = `${tmdbId}:probe:${seasonsToProbe.join(",")}`;
    let probedSeasons: number[] = [];
    let probeCached = false;

    const cached = _verifiedSeasonsCache.get(probeCacheKey);
    if (cached && Date.now() - cached.timestamp < VERIFIED_SEASONS_CACHE_TTL) {
      probedSeasons = cached.seasons;
      probeCached = true;
    }

    // Sonda network só pras seasons que não estão no catálogo e não estão em cache
    if (!probeCached && seasonsToProbe.length > 0) {
      // Sonda UM episódio nos provedores homologados (Encontrei live,
      // VIP exato, WatchPlayer com stream real).
      const probeEpisode = async (season: number, episode: number): Promise<boolean> => {
        try {
          if (process.env.ENCONTREI_COOKIE) {
            const encLive = await resolveEncontreiEpisode(tmdbId, season, episode);
            if (encLive && (encLive.mixdrop || encLive.streamtape || encLive.doodstream)) {
              return true;
            }
          }
        } catch {}
        try {
          const vipOk = episode === 1
            ? await checkVipSeason(tmdbId, season)
            : (await checkVipEpisodeState(tmdbId, season, episode)) === true;
          if (vipOk) return true;
        } catch {}
        try {
          const wpUrl = `https://v2.watchplay.shop/tvshow/${tmdbId}/${season}/${episode}`;
          const controller = new AbortController();
          const t = setTimeout(() => controller.abort(), 2500);
          const wpRes = await fetch(wpUrl, {
            headers: {
              "Referer": "https://v2.watchplay.shop/",
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            },
            signal: controller.signal,
          });
          if (wpRes.status === 200) {
            const { text, exceeded } = await readTextWithCap(wpRes, 1024 * 1024);
            clearTimeout(t);
            if (!exceeded && await verifyWatchPlayerHtmlHasLiveStream(text, 2200)) return true;
          } else {
            clearTimeout(t);
            try { await wpRes.body?.cancel(); } catch {}
          }
        } catch {}
        return false;
      };

      const probeSeason = async (season: number): Promise<boolean> => {
        // E1 primeiro (caso comum); Vizer lista a temporada inteira.
        if (await probeEpisode(season, 1)) return true;
        try {
          if (await checkVizerSeason(tmdbId, season)) return true;
        } catch {}
        // Antes de reprovar a temporada, sonda o episódio SEGUINTE:
        // temporada cuja fonte começa no E2 (E1 ausente/dublado
        // atrasado) era escondida pela sonda só-E1.
        return probeEpisode(season, 2);
      };

      // Todas as candidatas com concorrência limitada e deadline:
      // timeout NÃO é prova de ausência — usa os positivos já
      // concluídos e não cacheia o resultado parcial.
      const completed = new Map<number, boolean>();
      const deadlineMs = Math.min(15000, 5500 + seasonsToProbe.length * 750);
      const deadlineAt = Date.now() + deadlineMs;
      let probeTimedOut = false;
      let probeTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        probeTimer = setTimeout(() => { probeTimedOut = true; resolve(); }, deadlineMs);
      });
      await Promise.race([
        mapWithConcurrency(seasonsToProbe, 4, async (season) => {
          completed.set(season, await probeSeason(season).catch(() => false));
        }),
        timeoutPromise,
      ]);
      clearTimeout(probeTimer);
      probedSeasons = seasonsToProbe.filter((s) => completed.get(s) === true);

      // Cadeia de descoberta: achou a próxima temporada da fonte
      // (Tokyo Revengers: catálogo só T1, fonte até T4; La Casa:
      // Partes 4/5 além do TMDB), continua sondando a seguinte até
      // a primeira negativa — teto de 6 elos sob o mesmo deadline.
      if (!probeTimedOut && discoverySeason !== null && completed.get(discoverySeason) === true) {
        let chainSeason = discoverySeason + 1;
        for (let hop = 0; hop < 6 && chainSeason <= 999; hop++, chainSeason++) {
          if (catalogSeasons.includes(chainSeason) || probedSeasons.includes(chainSeason)) continue;
          const remainingMs = deadlineAt - Date.now();
          if (remainingMs <= 250) {
            probeTimedOut = true;
            break;
          }
          let hopTimer: ReturnType<typeof setTimeout> | undefined;
          let hopTimedOut = false;
          const found = await Promise.race([
            probeSeason(chainSeason).catch(() => false),
            new Promise<boolean>((resolve) => {
              hopTimer = setTimeout(() => { hopTimedOut = true; resolve(false); }, remainingMs);
            }),
          ]);
          clearTimeout(hopTimer);
          if (hopTimedOut) {
            probeTimedOut = true;
            break;
          }
          if (!found) break;
          completed.set(chainSeason, true);
          probedSeasons.push(chainSeason);
          seasonsToProbe.push(chainSeason);
        }
        probedSeasons.sort((a, b) => a - b);
      }

      if (!probeTimedOut && completed.size === seasonsToProbe.length) {
        setBoundedMapEntry(_verifiedSeasonsCache, probeCacheKey, {
          timestamp: Date.now(),
          seasons: probedSeasons,
        }, 1000);
      }
    }

    // Resultado final: catálogo (sempre live) + probes (cached ou fresco)
    const verified = Array.from(
      new Set([...catalogSeasons, ...probedSeasons])
    ).sort((a, b) => a - b);

    // Fallback se nada encontrado
    const finalSeasons = verified.length > 0 ? verified : [1];

    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.json({
      success: true,
      hasCatalog: catalogSeasons.length > 0 || probedSeasons.length > 0,
      tmdbId,
      seasons: finalSeasons,
      // Debug info (opcional — pode ajudar a diagnosticar futuros problemas)
      _debug: {
        catalogSeasons,
        probedSeasons,
        probeCached,
        seasonsToProbe,
      },
    });
  } catch (err: any) {
    console.error("[series-seasons-available] Erro:", err);
    return res.status(500).json({ error: "Erro interno" });
  }
});

// Batch unificado leve: confirma por qualquer servidor a partir de índices
// locais + hints de presença já pagos (sem rede, sem baixar mídia). A única
// sonda continua sendo VIP/Watch (a que já existia), com teto de 25 por
// requisição, concorrência 4, dedupe inflight e cache positivo/negativo.
// Resposta legada preservada (playableMovieIds/playableSeriesIds/
// playableIds) + `items` por item confirmado: {id,type,audio,servers},
// audio 'dub'|'sub'|null (null = desconhecido, nunca inventado).
// Item de série pode trazer season/episode alvo (temporada nova): presença,
// índices locais e sonda VIP avaliam aquele episódio/temporada, não o 1x1
// (série com temporada nova mas S1 fora do catálogo não fica de fora).
const _playableProbeCache = new PlayableProbeCache();
const BATCH_PROBE_MAX = 25;
const BATCH_PROBE_CONCURRENCY = 4;

router.all("/api/check-playable-batch", async (req, res) => {
  try {
    loadCatalogs();
    applyCatalogOverlay();
    const queryIds = typeof req.query.ids === "string" ? req.query.ids.split(",") : undefined;
    const items = normalizeBatchItems(req.body?.items, req.body?.ids ?? queryIds);
    // Modo estrito (notificação de episódio novo): só o episódio EXATO
    // confirma e dá áudio. Sem ele, o catálogo mantém o comportamento
    // atual (temporada listada confirma a série p/ fileiras/busca).
    const exactEpisode = req.body?.exactEpisode === true || req.query.exact_episode === "1";
    const saimoStore = getSaimoStore();

    const confirmed = new Map<string, BatchConfirmedItem>();
    const unverified: BatchItemInput[] = [];

    // Evidência local (sem rede) para um tipo: hints de presença de todos
    // os servidores + índices Vizer/Encontrei/Saimo/AniDigital. TV avalia o
    // episódio alvo (season/episode do item, já validados/clampados no
    // normalize; ausente = 1x1 legado). getPlaybackCataloguePresence aceita
    // S/E e resolve episódio exato (catálogo/Saimo/AniDigital/peeks VIP por
    // temporada/presença registrada) só lendo caches/stores — sem rede.
    const localEvidence = (item: BatchItemInput, type: BatchType) => {
      const season = item.season ?? 1;
      const episode = item.episode ?? 1;
      const presence = getPlaybackCataloguePresence(
        item.id, type === "tv" ? season : undefined, type === "tv" ? episode : undefined, item.name,
      );
      const parts: PresenceEvidence[] = [evidenceFromPresence(presence)];
      let inIndex = parts[0].servers.length > 0;
      if (type === "movie") {
        for (const entry of [getEncontreiMovieIndex().get(item.id), getVizerMovieIndex().get(item.id)]) {
          if (entry) { inIndex = true; parts.push(evidenceFromCatalogEntry(entry)); }
        }
        const saimo = evidenceFromSaimoEntry(saimoStore?.findMovie(item.id));
        if (saimo.listed) { inIndex = true; parts.push(saimo); }
        try {
          if (getAnidigitalStore()?.movieIndex.has(item.id)) inIndex = true;
        } catch { /* store indisponível */ }
      } else {
        for (const entry of [getEncontreiEpisodeIndex().get(`${item.id}:${season}:${episode}`), getVizerEpisodeIndex().get(`${item.id}:${season}:${episode}`)]) {
          if (entry) { inIndex = true; parts.push(evidenceFromCatalogEntry(entry)); }
        }
        // Temporada alvo presente no índice confirma a temporada nova mesmo
        // se o episódio exato ainda não chegou (dublagem atrasada); sem alvo
        // (1x1) mantém o legado: qualquer temporada indexada confirma.
        // Com alvo, temporada antiga indexada NÃO confirma a nova.
        // MODO ESTRITO: temporada listada (Vizer/Encontrei/Saimo/
        // AniDigital) NUNCA confirma — só entrada/presença do episódio
        // exato acima (índice S:E, Saimo findEpisode, presença exata).
        const seasonListed = (index: { get(id: number): number[] | undefined; has(id: number): boolean }) => {
          if (exactEpisode) return false;
          const seasons = index.get(item.id);
          if (Array.isArray(seasons) && seasons.includes(season)) return true;
          return season === 1 && episode === 1 && index.has(item.id);
        };
        if (seasonListed(getVizerSeriesSeasonsIndex()) || seasonListed(getEncontreiSeriesSeasonsIndex())) inIndex = true;
        const saimo = evidenceFromSaimoEntry(saimoStore?.findEpisode(item.id, season, episode));
        if (saimo.listed) { inIndex = true; parts.push(saimo); }
        try {
          if (saimoStore && seasonListed(saimoStore.seriesSeasonsIndex)) inIndex = true;
          const anidigitalStore = getAnidigitalStore();
          if (anidigitalStore && seasonListed(anidigitalStore.seriesSeasonsIndex)) inIndex = true;
          const meusanimesStore = getMeusAnimesStore();
          if (meusanimesStore && seasonListed(meusanimesStore.seriesSeasonsIndex)) inIndex = true;
        } catch { /* store indisponível */ }
      }
      return { inIndex, ...mergeEvidence(...parts) };
    };

    // Mesma série pode vir com alvos S/E distintos: a resposta mantém um
    // item por tipo:id, fundindo servidores/áudio das confirmações.
    // No modo estrito a chave inclui S:E e o item devolve season/episode:
    // confirmação do E3 nunca pode ser lida como confirmação do E4.
    const confirm = (type: BatchType, item: BatchItemInput, evidence: PresenceEvidence) => {
      const season = item.season ?? 1;
      const episode = item.episode ?? 1;
      const key = exactEpisode && type === "tv" ? `${type}:${item.id}:${season}:${episode}` : `${type}:${item.id}`;
      const previous = confirmed.get(key);
      const merged = previous ? mergeEvidence(previous, evidence) : evidence;
      confirmed.set(key, {
        id: item.id,
        type,
        audio: merged.audio,
        servers: merged.servers,
        ...(exactEpisode && type === "tv" ? { season, episode } : {}),
      } as BatchConfirmedItem);
    };

    for (const item of items) {
      const types: BatchType[] = item.type ? [item.type] : ["movie", "tv"];
      let found = false;
      for (const type of types) {
        const evidence = localEvidence(item, type);
        if (evidence.inIndex) {
          confirm(type, item, evidence);
          found = true;
        }
      }
      if (!found) unverified.push(item);
    }

    // Sonda leve existente (VIP/Watch) só p/ não confirmados, com limite.
    // TV sonda a temporada alvo via checkVipSeason (caminho leve já existente,
    // avalia o episódio 1 daquela temporada — sem baixar mídia). Watch TV não
    // tem caminho leve equivalente (só filme), então não entra na sonda.
    const probeOne = async (item: BatchItemInput): Promise<ProbeOutcome> => {
      // VIP/Watch são dublados PT-BR (mesma evidência dos hints).
      // Tri-state: null = inconclusivo (403/timeout) — não confirma e
      // não cacheia ausência (PlayableProbeCache ignora inconclusive).
      // Estrito: VIP sonda o episódio EXATO (a sonda de temporada é o
      // E1 e devolvia "dublado" p/ episódio que o VIP nem tem).
      const vipSeason = () => (exactEpisode
        ? checkVipEpisodeState(item.id, item.season ?? 1, item.episode ?? 1)
        : checkVipSeasonState(item.id, item.season ?? 1)).catch(() => null);
      const vipMovie = () => checkVipMovieState(item.id).catch(() => null);
      const watchMovie = () => checkWatchPlayerMovieState(item.id).catch(() => null);
      if (item.type === "tv") {
        const ok = await vipSeason();
        return { playable: ok === true, inconclusive: ok === null, type: "tv", servers: ok ? ["srv_vip"] : [], audio: ok ? "dub" : null };
      }
      if (item.type === "movie") {
        const vip = await vipMovie();
        if (vip === true) return { playable: true, type: "movie", servers: ["srv_vip"], audio: "dub" };
        const ok = await watchMovie();
        return { playable: ok === true, inconclusive: vip === null || ok === null, type: "movie", servers: ok ? ["srv_watchplay"] : [], audio: ok ? "dub" : null };
      }
      const vipS = await vipSeason();
      if (vipS === true) return { playable: true, type: "tv", servers: ["srv_vip"], audio: "dub" };
      const vipM = await vipMovie();
      if (vipM === true) return { playable: true, type: "movie", servers: ["srv_vip"], audio: "dub" };
      const ok = await watchMovie();
      return { playable: ok === true, inconclusive: vipS === null || vipM === null || ok === null, type: "movie", servers: ok ? ["srv_watchplay"] : [], audio: ok ? "dub" : null };
    };

    await mapWithConcurrency(unverified.slice(0, BATCH_PROBE_MAX), BATCH_PROBE_CONCURRENCY, async (item) => {
      const outcome = await _playableProbeCache.run(
        // Cache estrito separado: positivo de temporada (catálogo) não
        // confirma episódio exato, nem o contrário envenena o catálogo.
        getProbeCacheKey(item.id, item.type, item.season, item.episode) + (exactEpisode ? ":exact" : ""),
        () => probeOne(item),
      );
      if (outcome.playable) confirm(outcome.type, item, outcome);
    });

    const confirmedItems = [...confirmed.values()];
    const playableMovieIds = confirmedItems.filter((i) => i.type === "movie").map((i) => i.id);
    const playableSeriesIds = confirmedItems.filter((i) => i.type === "tv").map((i) => i.id);
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.json({
      success: true,
      playableMovieIds,
      playableSeriesIds,
      playableIds: [...new Set([...playableMovieIds, ...playableSeriesIds])],
      items: confirmedItems,
    });
  } catch (err: any) {
    console.error("[check-playable-batch] Erro:", err);
    res.setHeader("Cache-Control", "no-store");
    return res.status(500).json({ error: "Erro interno" });
  }
});

// Snapshot de IDs disponíveis regenerado em runtime pelo sync de catálogo
// (fallback: coleta dos índices / snapshot commitado do build) + IDs mortos
// lidos tolerante de data/dead-source-ids.json (outra frente escreve).
router.get("/api/available-tmdb-ids", (req, res) => {
  try {
    const snapshot = getAvailableIdsSnapshot();
    const dead = readDeadSourceIds();
    // Hash do conteúdo, não só tamanhos: trocar um morto por outro com o
    // mesmo total servia 304 com a lista velha (morto de volta / vivo fora).
    const audioVersion = buildSnapshotVersion(
      Object.keys(snapshot.audioHints || {}).map((k) => Number(k.split(":")[1]) || 0),
      Object.values(snapshot.audioHints || {}).map((v) => (v === "dub" ? 1 : 2)),
    );
    const etag = `"${snapshot.version}-${buildSnapshotVersion(dead.deadMovieIds, dead.deadSeriesIds)}-${audioVersion}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    if (req.headers["if-none-match"] === etag) return res.status(304).end();
    return res.json({
      movieIds: snapshot.movieIds,
      seriesIds: snapshot.seriesIds,
      deadMovieIds: dead.deadMovieIds,
      deadSeriesIds: dead.deadSeriesIds,
      audioHints: snapshot.audioHints || {},
      updatedAt: snapshot.updatedAt,
      version: snapshot.version,
    });
  } catch (err: any) {
    console.error("[available-tmdb-ids] Erro:", err);
    res.setHeader("Cache-Control", "no-store");
    return res.status(500).json({ error: "Erro interno" });
  }
});

router.get("/api/encontrei-lookup", async (req, res) => {
  try {
    loadCatalogs();
    
    const tmdbId = parseInt(req.query.tmdb_id as string, 10);
    const type = (req.query.type as string) || "movie";
    const season = parseInt(req.query.season as string, 10) || 1;
    const episode = parseInt(req.query.episode as string, 10) || 1;
    // refresh=1: pula o catálogo estático e vai direto pro resolver live.
    // Usado quando o frontend constatou que o mixdrop fileId do catálogo morreu.
    const forceLive = req.query.refresh === "1";
    // name (opcional): título da série/filme — permite ao resolver live descobrir
    // conteúdo NOVO (pós-snapshot) nas listagens do site filtrando pelo slug.
    const lookupName = (req.query.name as string) || undefined;
    
    if (!tmdbId) {
      return res.status(400).json({ error: "tmdb_id é obrigatório" });
    }
    
    let result: any = null;
    
    if (type === "tv" || type === "series") {
      // Lookup de episódio: Encontrei primário, Vizer descoberta (união local)
      const key = `${tmdbId}:${season}:${episode}`;
      
      const VIZER_ON_DEMAND_TTL = 24 * 60 * 60 * 1000;
      const now = Date.now();
      
      // Se refresh=1, pula o catálogo estático e vai direto ao resolver live
      let vizerEp = forceLive ? undefined : getVizerEpisodeIndex().get(key);
      if (vizerEp && vizerEp._fetchedAt && (now - vizerEp._fetchedAt > VIZER_ON_DEMAND_TTL)) {
        getVizerEpisodeIndex().delete(key);
        vizerEp = undefined;
      }
      
      let encontreiEp = forceLive ? undefined : getEncontreiEpisodeIndex().get(key);
      if (encontreiEp && encontreiEp._fetchedAt && (now - encontreiEp._fetchedAt > VIZER_ON_DEMAND_TTL)) {
        getEncontreiEpisodeIndex().delete(key);
        encontreiEp = undefined;
      }

      // Se encontreiEp não constava no catálogo estático, tenta resolver live no encontrei.me
      if (!encontreiEp && process.env.ENCONTREI_COOKIE) {
        try {
          const liveEnc = await resolveEncontreiEpisode(tmdbId, season, episode, lookupName);
          if (liveEnc && (liveEnc.mixdrop || liveEnc.streamtape || liveEnc.doodstream)) {
            encontreiEp = {
              season,
              episode,
              tmdb_id: tmdbId,
              audio: liveEnc.audio || "",
              server_audio: (liveEnc as any).server_audio || {},
              servers: { mixdrop: liveEnc.mixdrop || "", streamtape: liveEnc.streamtape || "", doodstream: liveEnc.doodstream || "", byse: (liveEnc as any).byse || "" },
              source: "encontrei-live",
              _fetchedAt: now,
            };
            getEncontreiEpisodeIndex().set(key, encontreiEp);
          }
        } catch (_) {}
      }

      // Qualquer fonte real entra (StreamTape/BYSE sozinhos tocam);
      // dublado provado vence, empate fica com o Encontrei (HD).
      const chosenEp = chooseCatalogLookupEntry(encontreiEp, vizerEp);
      const bestEp: any = chosenEp?.entry || null;
      const bestSource = chosenEp?.source || "";

      if (bestEp) {
        const mixdrop = cleanCatalogFileId(bestEp.servers?.mixdrop) || "";
        const mixdrop_encontrei = cleanCatalogFileId(encontreiEp?.servers?.mixdrop);
        const mixdrop_vizer = cleanCatalogFileId(vizerEp?.servers?.mixdrop);
        const streamtape = cleanCatalogFileId(bestEp.servers?.streamtape) || cleanCatalogFileId(encontreiEp?.servers?.streamtape) || cleanCatalogFileId(vizerEp?.servers?.streamtape) || "";
        const doodstream = cleanCatalogFileId(bestEp.servers?.doodstream) || cleanCatalogFileId(encontreiEp?.servers?.doodstream) || cleanCatalogFileId(vizerEp?.servers?.doodstream) || "";
        const byse = cleanCatalogFileId(bestEp.servers?.byse) || cleanCatalogFileId(encontreiEp?.servers?.byse) || cleanCatalogFileId(vizerEp?.servers?.byse) || "";

        result = {
          mixdrop,
          mixdrop_encontrei,
          mixdrop_vizer,
          streamtape,
          doodstream,
          byse,
          // Áudio desconhecido é "" (nunca "Dublado" inventado);
          // server_audio diz o áudio de cada provedor presente.
          audio: bestEp.audio || "",
          server_audio: { ...(vizerEp?.server_audio || {}), ...(encontreiEp?.server_audio || {}), ...(bestEp.server_audio || {}) },
          server_name: mixdrop ? "MixDrop" : streamtape ? "StreamTape" : byse ? "BYSE" : "DoodStream",
          download_sources: buildDownloadSources(encontreiEp, vizerEp, saimoDownloadEntry(tmdbId, "tv", season, episode), { tmdbId, type: "tv", season, episode }),
          season: bestEp.season,
          episode: bestEp.episode,
          source: bestSource,
        };
      } else {
        // Catálogo falhou OU refresh=1: tenta resolver live (encontrei primeiro, vizer depois)
        const live = (await resolveEncontreiEpisode(tmdbId, season, episode, lookupName))
                  || (await resolveVizerEpisode(tmdbId, season, episode, lookupName));
        if (live) {
          result = live;
        }
      }
    } else {
      // Lookup de filme: Encontrei primário, Vizer descoberta (união local)
      const VIZER_ON_DEMAND_TTL = 24 * 60 * 60 * 1000;
      const now = Date.now();
      
      let vizerMovie = forceLive ? undefined : getVizerMovieIndex().get(tmdbId);
      if (vizerMovie && vizerMovie._fetchedAt && (now - vizerMovie._fetchedAt > VIZER_ON_DEMAND_TTL)) {
        getVizerMovieIndex().delete(tmdbId);
        vizerMovie = undefined;
      }
      
      let encontreiMovie = forceLive ? undefined : getEncontreiMovieIndex().get(tmdbId);
      if (encontreiMovie && encontreiMovie._fetchedAt && (now - encontreiMovie._fetchedAt > VIZER_ON_DEMAND_TTL)) {
        getEncontreiMovieIndex().delete(tmdbId);
        encontreiMovie = undefined;
      }

      // Se encontreiMovie não constava no catálogo estático, tenta resolver live no encontrei.me
      if (!encontreiMovie && process.env.ENCONTREI_COOKIE) {
        try {
          const liveEnc = await resolveEncontreiMovie(tmdbId, lookupName);
          if (liveEnc && (liveEnc.mixdrop || liveEnc.streamtape || liveEnc.doodstream)) {
            encontreiMovie = {
              tmdb_id: tmdbId,
              audio: liveEnc.audio || "",
              server_audio: (liveEnc as any).server_audio || {},
              servers: { mixdrop: liveEnc.mixdrop || "", streamtape: liveEnc.streamtape || "", doodstream: liveEnc.doodstream || "", byse: (liveEnc as any).byse || "" },
              source: "encontrei-live",
              _fetchedAt: now,
            };
            getEncontreiMovieIndex().set(tmdbId, encontreiMovie);
          }
        } catch (_) {}
      }

      const chosenMovie = chooseCatalogLookupEntry(encontreiMovie, vizerMovie);
      const bestMovie: any = chosenMovie?.entry || null;
      const bestSource = chosenMovie?.source || "";

      if (bestMovie) {
        // Retornar ambos os IDs de fallback (encontrei e vizer) para que o player
        // possa tentar o Vizer se o Encontrei falhar e vice-versa
        const mixdrop = cleanCatalogFileId(bestMovie.servers?.mixdrop) || "";
        const mixdrop_encontrei = cleanCatalogFileId(encontreiMovie?.servers?.mixdrop);
        const mixdrop_vizer = cleanCatalogFileId(vizerMovie?.servers?.mixdrop);
        const streamtape = cleanCatalogFileId(bestMovie.servers?.streamtape) || cleanCatalogFileId(encontreiMovie?.servers?.streamtape) || cleanCatalogFileId(vizerMovie?.servers?.streamtape) || "";
        const doodstream = cleanCatalogFileId(bestMovie.servers?.doodstream) || cleanCatalogFileId(encontreiMovie?.servers?.doodstream) || cleanCatalogFileId(vizerMovie?.servers?.doodstream) || "";
        const byse = cleanCatalogFileId(bestMovie.servers?.byse) || cleanCatalogFileId(encontreiMovie?.servers?.byse) || cleanCatalogFileId(vizerMovie?.servers?.byse) || "";

        result = {
          mixdrop,
          mixdrop_encontrei,
          mixdrop_vizer,
          streamtape,
          doodstream,
          byse,
          audio: bestMovie.audio || "",
          server_audio: { ...(vizerMovie?.server_audio || {}), ...(encontreiMovie?.server_audio || {}), ...(bestMovie.server_audio || {}) },
          server_name: mixdrop ? "MixDrop" : streamtape ? "StreamTape" : byse ? "BYSE" : "DoodStream",
          download_sources: buildDownloadSources(encontreiMovie, vizerMovie, saimoDownloadEntry(tmdbId, "movie", season, episode), { tmdbId, type: "movie" }),
          source: bestSource,
        };
      } else {
        // Catálogo falhou OU refresh=1: tenta resolver live (encontrei primeiro, vizer depois)
        const live = (await resolveEncontreiMovie(tmdbId, lookupName))
                  || (await resolveVizerMovie(tmdbId, lookupName));
        if (live) {
          result = live;
        }
      }
    }
    
    const saimoSources = buildDownloadSources(null, null,
      saimoDownloadEntry(tmdbId, type === "tv" || type === "series" ? "tv" : "movie", season, episode),
      { tmdbId, type: type === "tv" || type === "series" ? "tv" : "movie", season, episode });
    if (result) {
      // Live/byse: resultado nasce só com campos soltos (mixdrop/
      // streamtape) e download_sources só com Saimo — cliente que
      // confia na lista descartava a cópia recém-achada. Funde tudo
      // (dedupe provider+fileId), áudio por provedor quando provado.
      const merged: any[] = [];
      const seenSource = new Set<string>();
      const pushSource = (provider: string, fileId: any, source: string, audio: any) => {
        // Saimo: fileId é o alvo namespaced (saimo:<tmdb>:...:<audio>) —
        // cleanCatalogFileId rejeita ':' e descartava a terceira fonte
        // de download sempre que MixDrop/StreamTape existiam (web 502
        // nas duas cópias sem Saimo pra rotacionar, 2026-12-27).
        const clean = provider === "saimo"
          ? (/^saimo:\d{1,10}:(?:movie:(?:dub|leg)|tv:\d{1,3}:\d{1,4}:(?:dub|leg))$/.test(String(fileId || "").trim())
              ? String(fileId).trim() : null)
          : cleanCatalogFileId(fileId);
        if (!clean || seenSource.has(`${provider}:${clean}`)) return;
        seenSource.add(`${provider}:${clean}`);
        merged.push({ provider, fileId: clean, source, audio: audio || "" });
      };
      for (const s of result.download_sources || []) pushSource(s.provider, s.fileId, s.source, s.audio);
      pushSource("mixdrop", result.mixdrop, result.source || "live", result.server_audio?.mixdrop || result.audio);
      pushSource("mixdrop", result.mixdrop_encontrei, "encontrei", result.server_audio?.mixdrop || result.audio);
      pushSource("mixdrop", result.mixdrop_vizer, "vizer", result.server_audio?.mixdrop || result.audio);
      pushSource("streamtape", result.streamtape, result.source || "live", result.server_audio?.streamtape || result.audio);
      for (const s of saimoSources) pushSource(s.provider, s.fileId, s.source, s.audio);
      if (merged.length) result.download_sources = merged;
    }
    if (!result) {
      const byse = (await getByseSources(tmdbId, type === 'tv' || type === 'series' ? season : undefined, type === 'tv' || type === 'series' ? episode : undefined, lookupName))[0];
      if(byse) result={byse:byse.fileId,audio:byse.audio,source:byse.source,download_sources:saimoSources};
    }
    // Título só no Saimo (sem MixDrop/StreamTape): download existe.
    if (!result && saimoSources.length) {
      result = { mixdrop: null, streamtape: null, audio: saimoSources[0].audio, server_name: "Saimo", download_sources: saimoSources, source: "saimo" };
    }
    if (!result) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ error: "Não encontrado nos catálogos (vizer + encontrei) nem nos resolvers live", tmdb_id: tmdbId });
    }
    
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.json(result);
  } catch (err: any) {
    console.error("[encontrei-lookup] Erro:", err);
    res.setHeader("Cache-Control", "no-store");
    return res.status(500).json({ error: "Erro interno" });
  }
});

/** Listagem: selo só com evidência explícita; desconhecido/genérico = "". */
export function explicitCatalogAudioLabel(entry: any): "Dublado" | "Legendado" | "" {
  const hint = audioHintFromEntry(entry);
  return hint === "dub" ? "Dublado" : hint === "sub" ? "Legendado" : "";
}

/** Agrega evidência sem rebaixar: Dublado provado vence; Legendado só sem dub. */
export function mergeCatalogAudioLabel(current: string, entry: any): "Dublado" | "Legendado" | "" {
  const next = explicitCatalogAudioLabel(entry);
  if (current === "Dublado" || next === "Dublado") return "Dublado";
  if (current === "Legendado" || next === "Legendado") return "Legendado";
  return "";
}

let _downloadsCatalogCache: {
  movieItems: Array<{ tmdbId: number; type: "movie"; mixdrop: string; audio: string }>;
  seriesItems: Array<{ tmdbId: number; type: "series"; totalEpisodes: number; seasons: number[]; audio: string }>;
  allItems: any[];
  expiresAt: number;
} | null = null;
const DOWNLOADS_CATALOG_TTL = 10 * 60 * 1000; // 10 minutos

router.get("/api/downloads-catalog", (req, res) => {
  try {
    loadCatalogs();

    const type = (req.query.type as string) || "all";
    const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 50, 1), 100);
    const offset = Math.max(parseInt(req.query.offset as string, 10) || 0, 0);

    const now = Date.now();
    if (!_downloadsCatalogCache || now >= _downloadsCatalogCache.expiresAt) {
      // Encontrei primário primeiro; Vizer só completa o que falta
      // (descoberta/estreia e episódio fundo), dedup por tmdbId.
      const movieMap = new Map<number, { tmdbId: number; type: "movie"; mixdrop: string; audio: string }>();
      const addMovie = (m: any) => {
        if (!m.tmdb_id || !m.servers?.mixdrop) return;
        const existing = movieMap.get(m.tmdb_id);
        if (existing) existing.audio = mergeCatalogAudioLabel(existing.audio, m);
        else movieMap.set(m.tmdb_id, {
          tmdbId: m.tmdb_id,
          type: "movie" as const,
          mixdrop: m.servers.mixdrop,
          audio: explicitCatalogAudioLabel(m)
        });
      };
      if (getEncontreiCatalog()) {
        for (const m of getEncontreiCatalog().movies || []) addMovie(m);
      }
      if (getVizerSqliteStore()) {
        getVizerSqliteStore().movieIndex.forEachBaseWithMixdrop(addMovie);
      } else if (getVizerCatalog()) {
        for (const m of getVizerCatalog().movies || []) addMovie(m);
      }

      // Séries: episódios do Encontrei contam primeiro; Vizer soma só
      // episódio que o primário não tem (profundidade de catálogo).
      const seriesMap = new Map<number, { tmdbId: number; type: "series"; totalEpisodes: number; seasons: number[]; audio: string }>();
      const addEpisode = (ep: any, countIt: boolean) => {
        if (!ep.tmdb_id || !ep.servers?.mixdrop) return;
        const current = seriesMap.get(ep.tmdb_id) || {
          tmdbId: ep.tmdb_id,
          type: "series" as const,
          totalEpisodes: 0,
          seasons: [] as number[],
          audio: explicitCatalogAudioLabel(ep)
        };
        current.audio = mergeCatalogAudioLabel(current.audio, ep);
        if (countIt) {
          current.totalEpisodes += 1;
          if (ep.season && !current.seasons.includes(ep.season)) current.seasons.push(ep.season);
        }
        seriesMap.set(ep.tmdb_id, current);
      };
      if (getEncontreiCatalog()) {
        for (const ep of getEncontreiCatalog().episodes || []) addEpisode(ep, true);
      }
      const addVizerEpisode = (ep: any) => {
        const inEncontrei = getEncontreiEpisodeIndex().has(`${ep.tmdb_id}:${ep.season}:${ep.episode}`);
        addEpisode(ep, !inEncontrei);
      };
      if (getVizerSqliteStore()) {
        getVizerSqliteStore().episodeIndex.forEachBaseWithMixdrop(addVizerEpisode);
      } else if (getVizerCatalog()) {
        for (const ep of getVizerCatalog().episodes || []) addVizerEpisode(ep);
      }

      const movieItems = Array.from(movieMap.values());
      const seriesItems = Array.from(seriesMap.values());
      _downloadsCatalogCache = {
        movieItems,
        seriesItems,
        allItems: [...movieItems, ...seriesItems],
        expiresAt: now + DOWNLOADS_CATALOG_TTL,
      };
    }

    const { movieItems, seriesItems, allItems } = _downloadsCatalogCache;
    const filteredItems =
      type === "movie"
        ? movieItems
        : type === "tv" || type === "series"
          ? seriesItems
          : allItems;

    const total = filteredItems.length;
    const paginated = filteredItems.slice(offset, offset + limit);

    res.setHeader("Cache-Control", "public, max-age=1800");
    return res.json({
      total,
      totalMovies: movieItems.length,
      totalSeries: seriesItems.length,
      limit,
      offset,
      items: paginated
    });
  } catch (err: any) {
    console.error("[downloads-catalog] Erro:", err);
    res.setHeader("Cache-Control", "no-store");
    return res.status(500).json({ error: "Erro interno ao carregar catálogo de downloads" });
  }
});

export default router;
