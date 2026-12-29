import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth";
import {
  createVoiceSttGuard,
  voiceSttAudioRejection,
  VoiceSttRequest,
} from "../utils/voiceSttGuard";
import fs from "fs";
import path from "path";
import * as cheerio from "cheerio";
import { normalizeSupportedSubtitleLang, validateSubtitleParams } from "../utils/subtitleValidation";
import { fetchWithValidatedRedirects, readBytesWithCap, readTextWithCap } from "../utils/httpSecurity";
import { isPrivateOrLocalHost, redactUrlForLog } from "../utils/helpers";
import { setBoundedMapEntry } from "../utils/boundedCache";
import {
  buildSubtitleAlternativeLabel,
  buildSubtitleSearchQueries,
  countVttCues,
  decodeSubtitleBuffer,
  isSubtitlePartialCoverage,
  parseSubtitleFpsMilli,
  parseSubtitleRelease,
  rankOpenSubtitlesV3Entries,
  rankSubtitleCatDownloadLinks,
  rankSubtitleCatResults,
  srtToVtt,
  staleSubtitleAlternativeFileNames,
  subtitleAlternativeFileName,
  subtitleCacheContentVersion,
  subtitleFileEtag,
  subtitleKeyUrl,
  subtitleWorkIdentity,
  subtitleMissTtlMs,
  subtitleTimingSignature,
  subtitleTimingStats,
} from "../utils/subtitleHelpers";

export const subtitlesRouter = Router();

const CACHE_DIR = path.join(process.cwd(), "data", "subtitles-cache");
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// Mínimo de cues para considerar uma legenda válida (evita intertítulos/abertura)
const MIN_VALID_CUES = 20;

/**
 * Deadline TOTAL do lookup de legenda. Contrato com o cliente
 * (playbackRecovery.ts: CLIENT_LOOKUP_DEADLINE_MS.subtitles = 18s): o
 * servidor responde em até 12s — sobra margem p/ rede/JSON antes do
 * abort do cliente — e, se o prazo estourar com alguma faixa já
 * coletada, responde PARCIAL honesto (`partial: true` + alternativas
 * reais) em vez de segurar até o cliente desistir e perder tudo.
 * Sem faixa nenhuma no prazo: miss transitório (TTL 1 min), nunca
 * "não encontrada" definitivo por lentidão de upstream.
 */
export const SUBTITLE_LOOKUP_DEADLINE_MS = 12000;

/** Timeout de uma etapa dentro do deadline total (0 = deadline vencido). */
export function subtitleStageTimeoutMs(deadlineAt: number, capMs: number, nowMs: number = Date.now()): number {
  return Math.max(0, Math.min(capMs, deadlineAt - nowMs));
}
const subtitleMissCache = new Map<string, { expires: number; reason: string }>();

// Este router é montado ANTES dos limiters globais no server.ts (o
// voice-stt precisa do corpo cru), então /api/subtitles não tinha
// rate-limit nenhum: cada chamada sem cache dispara até 30s de
// scraping sequencial em 3 upstreams. Limite próprio aqui.
const subtitleLookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, found: false, url: null, error: "Muitas buscas de legenda. Aguarde um instante." },
});
const subtitleFileLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Muitas requisições de legenda. Aguarde um instante.",
});
// Dedup inflight por chave: viewers simultâneos do mesmo episódio
// compartilham UMA coleta (antes: N coletas idênticas em paralelo).
const subtitleLookupInflight = new Map<string, Promise<any>>();
// Cooldown de refresh forçado por chave: refresh=1 repetido não pode
// re-scrapear a cada chamada ignorando cache e miss-cache.
const subtitleRefreshAt = new Map<string, number>();
const SUBTITLE_REFRESH_COOLDOWN_MS = 60 * 1000;
const SUBTITLE_MAX_BYTES = 2 * 1024 * 1024;

/** URL versionada pelo conteúdo gravado: refresh gera URL nova, então
 *  cache HTTP de 24h não serve a legenda velha após "buscar novamente". */
function buildSubtitleKeyUrl(cacheKey: string, cachePath?: string): string {
  try {
    if (cachePath) {
      const st = fs.statSync(cachePath);
      return subtitleKeyUrl(cacheKey, subtitleCacheContentVersion(st.mtimeMs, st.size));
    }
  } catch {}
  return subtitleKeyUrl(cacheKey);
}

/**
 * Escrita atômica do cache: grava em tmp no MESMO diretório e renomeia.
 * Leitor concorrente (outro viewer / subtitle-file) vê o arquivo antigo
 * inteiro ou o novo inteiro — nunca truncado no meio do writeFileSync.
 */
let atomicWriteSeq = 0;
function writeFileAtomicSync(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${atomicWriteSeq++}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf-8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/** Track coletada de uma fonte, com metadados p/ rótulo/seleção. */
interface CollectedSubtitleTrack {
  vtt: string;
  label: string;
  source: string;
  /** Língua real da faixa ("pt-BR" | "pt-PT" | "pt"), nunca presumida. */
  lang?: string | null;
  release?: string | null;
  fpsMilli?: number | null;
  forced?: boolean;
  partial?: boolean;
}

/** Alternativa devolvida ao cliente (cache ou coleta nova). */
interface SubtitleAlternativeResponse {
  url: string;
  label: string;
  source?: string;
  /** Língua real ("pt-BR" | "pt-PT" | "pt"); ausente = não provada. */
  lang?: string;
  release?: string;
  fpsMilli?: number;
  /** Forçada/parcial: sinalizada, nunca principal em silêncio. */
  forced?: boolean;
  partial?: boolean;
  lastCueEndSec?: number;
  cueCount?: number;
}

/** Sidecar de metadados ao lado do .vtt em cache (`<chave>.meta.json`). */
function subtitleMetaPath(cachePath: string): string {
  return cachePath.replace(/\.vtt$/i, ".meta.json");
}

function readSubtitleMeta(cachePath: string): Partial<CollectedSubtitleTrack> {
  try {
    const parsed = JSON.parse(fs.readFileSync(subtitleMetaPath(cachePath), "utf-8"));
    if (!parsed || typeof parsed !== "object") return {};
    return {
      label: typeof parsed.label === "string" ? parsed.label : undefined,
      source: typeof parsed.source === "string" ? parsed.source : undefined,
      lang: typeof parsed.lang === "string" ? parsed.lang : undefined,
      release: typeof parsed.release === "string" ? parsed.release : undefined,
      fpsMilli: typeof parsed.fpsMilli === "number" ? parsed.fpsMilli : undefined,
      forced: parsed.forced === true ? true : undefined,
      partial: parsed.partial === true ? true : undefined,
    };
  } catch {
    return {};
  }
}

/** Rótulos duplicados ganham sufixo estável por posição (identidade da
 *  versão p/ offset/preferência não pode colidir entre alternativas). */
function uniquifyAlternativeLabels(alts: SubtitleAlternativeResponse[]): SubtitleAlternativeResponse[] {
  const seen = new Map<string, number>();
  return alts.map((alt) => {
    const count = (seen.get(alt.label) || 0) + 1;
    seen.set(alt.label, count);
    return count > 1 ? { ...alt, label: `${alt.label} #${count}` } : alt;
  });
}

// Cache negativo curto e transitório (ver subtitleMissTtlMs): falha de
// upstream expira em 1 min, "não encontrada" em 5 min.
function recordSubtitleMiss(cacheKey: string, reason: string, kind: "transient" | "not_found" = "not_found"): void {
  if (subtitleMissCache.size >= 500 && !subtitleMissCache.has(cacheKey)) {
    subtitleMissCache.delete(subtitleMissCache.keys().next().value!);
  }
  subtitleMissCache.set(cacheKey, { expires: Date.now() + subtitleMissTtlMs(kind), reason });
}

// Padrões de crédito/watermark de tradutores que devem ser removidos
const CREDIT_PATTERNS = [
  /opensubtitles/i,
  /legendas?\s+por\s+/i,
  /traduz?[aã][oã]o?\s*:/i,
  /traduz?ido\s+por\s+/i,
  /synced\s+by\s+/i,
  /sync[e]?\s*:\s*/i,
  /corrected\s+by\s+/i,
  /subtitles?\s+by\s+/i,
  /encoded\s+by\s+/i,
  /rip\s+by\s+/i,
  /www\.[a-z0-9-]+\.(com|org|net|tv|io)/i,
  /https?:\/\//i,
  /\bsubscene\b/i,
  /\baddic7ed\b/i,
  /\bsubdb\b/i,
  /\btvsubtitles\b/i,
  /\[legendas?\]/i,
  /suporte\s+em\s+/i,
  /produced\s+by\s+/i,
  /copyright\s*©?/i,
];

// Remove cues que contêm apenas texto de crédito/watermark
function stripCreditCues(vtt: string): string {
  const blocks = vtt.split(/\n\n+/);
  const filtered = blocks.filter(block => {
    // Mantém o cabeçalho WEBVTT sempre
    if (block.trim().startsWith("WEBVTT")) return true;
    // Só avalia blocos com timecode
    if (!block.includes("-->")) return true;
    const lines = block.trim().split("\n");
    const arrowIdx = lines.findIndex(l => l.includes("-->"));
    if (arrowIdx === -1) return true;
    const textLines = lines.slice(arrowIdx + 1).filter(l => l.trim() !== "");
    if (textLines.length === 0) return false;
    // Remove o bloco se TODAS as linhas de texto forem créditos
    const allCredits = textLines.every(line =>
      CREDIT_PATTERNS.some(pattern => pattern.test(line.trim()))
    );
    return !allCredits;
  });
  return filtered.join("\n\n");
}

// Baixa até `maxTracks` legendas PT-BR/PT do OpenSubtitles v3 (já ordenadas por WEB-DL 23.976fps)
async function tryFetchTracksFromOpenSubtitlesV3(
  imdbId: string,
  mediaType: "movie" | "tv",
  season: string,
  episode: string,
  maxTracks = 3,
  state?: { transientFailure: boolean },
  deadlineAt: number = Date.now() + SUBTITLE_LOOKUP_DEADLINE_MS
): Promise<CollectedSubtitleTrack[]> {
  if (!/^tt\d{5,12}$/.test(imdbId)) return [];
  const tracks: CollectedSubtitleTrack[] = [];
  const seenTimingSig = new Set<string>();
  try {
    const endpoint =
      mediaType === "movie"
        ? `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`
        : `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${Number(season)}:${Number(episode)}.json`;
    const listTimeout = subtitleStageTimeoutMs(deadlineAt, 3000);
    if (!listTimeout) { if (state) state.transientFailure = true; return []; }
    const listRes = await fetch(endpoint, {
      signal: AbortSignal.timeout(listTimeout),
      headers: { "User-Agent": "Mozilla/5.0 (compatible; PlayInfinity/1.0)" },
    });
    if (!listRes.ok) {
      try { await listRes.body?.cancel(); } catch {}
      if (state) state.transientFailure = true;
      return [];
    }
    const { text: listText, exceeded: listExceeded } = await readTextWithCap(listRes, 1024 * 1024);
    let data: any = null;
    if (!listExceeded) { try { data = JSON.parse(listText); } catch { data = null; } }
    const ranked = rankOpenSubtitlesV3Entries(Array.isArray(data?.subtitles) ? data.subtitles : []).slice(0, 8);
    for (const entry of ranked) {
      const subUrl = entry.url;
      // Para ao ter maxTracks COMPLETAS; forced não ocupa vaga de completa
      // (teto total maxTracks+2 p/ não baixar a lista inteira).
      if (tracks.filter((t) => !t.forced).length >= maxTracks) break;
      if (tracks.length >= maxTracks + 2) break;
      const subTimeout = subtitleStageTimeoutMs(deadlineAt, 4000);
      if (!subTimeout) { if (state) state.transientFailure = true; break; }
      try {
        // subUrl vem da resposta upstream: https sem credencial/porta
        // fora do padrão, host não-privado e redirect validado salto a
        // salto (fetch comum seguia 302 p/ rede interna — SSRF).
        const parsedSubUrl = new URL(subUrl);
        if (parsedSubUrl.protocol !== "https:" || parsedSubUrl.username || parsedSubUrl.password ||
            (parsedSubUrl.port && parsedSubUrl.port !== "443") ||
            await isPrivateOrLocalHost(parsedSubUrl.hostname)) {
          continue;
        }
        const subRes = await fetchWithValidatedRedirects(subUrl, {
          timeoutMs: subTimeout,
          headers: { "User-Agent": "Mozilla/5.0 (compatible; PlayInfinity/1.0)" },
          validateUrl: (u) => u.protocol === "https:" && !u.username && !u.password &&
            (!u.port || u.port === "443"),
        });
        if (!subRes.ok) {
          try { await subRes.body?.cancel(); } catch {}
          if (state) state.transientFailure = true;
          continue;
        }
        const { bytes: subBytes, exceeded: subExceeded } = await readBytesWithCap(subRes, SUBTITLE_MAX_BYTES);
        if (subExceeded) { if (state) state.transientFailure = true; continue; }
        const text = decodeSubtitleBuffer(subBytes);
        const vtt = stripCreditCues(srtToVtt(text));
        if (countVttCues(vtt) < MIN_VALID_CUES) continue;
        // Dedupe por assinatura de timing: mesma sincronia repostada
        // não vira "versão alternativa" falsa.
        const sig = subtitleTimingSignature(vtt);
        if (seenTimingSig.has(sig)) continue;
        seenTimingSig.add(sig);
        tracks.push({
          vtt,
          label: buildSubtitleAlternativeLabel({
            source: "opensubtitles-v3", lang: entry.lang,
            release: entry.release, fpsMilli: entry.fpsMilli, forced: entry.forced,
          }),
          source: "opensubtitles-v3",
          lang: entry.lang,
          release: entry.release,
          fpsMilli: entry.fpsMilli,
          forced: entry.forced,
        });
      } catch {
        if (state) state.transientFailure = true;
        continue;
      }
    }
  } catch {
    if (state) state.transientFailure = true;
    // fallback para SubtitleCat
  }
  return tracks;
}

// Tenta baixar a legenda PT-BR de um resultado específico do SubtitleCat.
// `resultText` é o nome do release na busca (fonte de fps/release quando
// o link de download não os declara).
async function tryFetchSubtitleFromResult(
  resultHref: string,
  resultText: string,
  state?: { transientFailure: boolean },
  deadlineAt: number = Date.now() + SUBTITLE_LOOKUP_DEADLINE_MS
): Promise<CollectedSubtitleTrack | null> {
  try {
    const cleanHref = resultHref.replace(/^\/+/, "");
    const detailUrl = `https://www.subtitlecat.com/${cleanHref}`;
    const detailTimeout = subtitleStageTimeoutMs(deadlineAt, 4000);
    if (!detailTimeout) { if (state) state.transientFailure = true; return null; }
    const detailRes = await fetchWithValidatedRedirects(detailUrl, {
      timeoutMs: detailTimeout,
      validateUrl: (u) => u.protocol === "https:" && /(^|\.)subtitlecat\.com$/i.test(u.hostname),
    });
    if (!detailRes.ok) {
      try { await detailRes.body?.cancel(); } catch {}
      if (state) state.transientFailure = true;
      return null;
    }
    const { text: detailHtml, exceeded: detailExceeded } = await readTextWithCap(detailRes, SUBTITLE_MAX_BYTES);
    if (detailExceeded) { if (state) state.transientFailure = true; return null; }
    const $detail = cheerio.load(detailHtml);

    const anchors: Array<{ href: string; id?: string }> = [];
    $detail("a").each((_, el) => {
      const href = $detail(el).attr("href");
      if (href) anchors.push({ href, id: $detail(el).attr("id") });
    });

    const candidateLinks = rankSubtitleCatDownloadLinks(anchors);
    for (const link of candidateLinks) {
      const downloadUrl = `https://www.subtitlecat.com/${link.href}`;
      const downloadTimeout = subtitleStageTimeoutMs(deadlineAt, 5000);
      if (!downloadTimeout) { if (state) state.transientFailure = true; break; }
      // Download pode redirecionar p/ CDN: https público vale, host
      // privado é barrado pelo fetchWithValidatedRedirects (anti-SSRF).
      const srtRes = await fetchWithValidatedRedirects(downloadUrl, {
        timeoutMs: downloadTimeout,
        validateUrl: (u) => u.protocol === "https:" && !u.username && !u.password,
      });
      if (!srtRes.ok) {
        try { await srtRes.body?.cancel(); } catch {}
        if (state) state.transientFailure = true;
        continue;
      }
      const { bytes: srtBytes, exceeded: srtExceeded } = await readBytesWithCap(srtRes, SUBTITLE_MAX_BYTES);
      if (srtExceeded) { if (state) state.transientFailure = true; continue; }
      const srtText = decodeSubtitleBuffer(srtBytes);
      const vttText = stripCreditCues(srtToVtt(srtText));
      if (countVttCues(vttText) >= MIN_VALID_CUES) {
        const release = link.release || parseSubtitleRelease(resultText);
        const fpsMilli = link.fpsMilli ?? parseSubtitleFpsMilli(resultText);
        return {
          vtt: vttText,
          label: buildSubtitleAlternativeLabel({
            source: "subtitlecat", lang: link.lang, release, fpsMilli, forced: link.forced,
          }),
          source: "subtitlecat",
          lang: link.lang,
          release,
          fpsMilli,
          forced: link.forced,
        };
      }
    }
    return null;
  } catch {
    if (state) state.transientFailure = true;
    return null;
  }
}

subtitlesRouter.get("/api/subtitles", subtitleLookupLimiter, async (req, res) => {
  // JSON do lookup nunca em cache HTTP: refresh precisa de URLs novas.
  res.setHeader("Cache-Control", "no-store");
  try {
    const { tmdb, type, season, episode, lang, refresh } = req.query;
    // Validação estrita de formato (relatório #12): previne path traversal em
    // cacheKey (que vira filename via path.join — path.join normaliza '..') e
    // injeção em URLs externas (TMDB, SubtitleCat). Antes, lang="../../etc/passwd"
    // escapava CACHE_DIR e fs.writeFileSync(cachePath, vttText) permitia escrita
    // arbitrária após SubtitleCat retornar legenda válida.
    const validation = validateSubtitleParams({ tmdb, type, season, episode, lang });
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    const { tmdbId, mediaType, season: s, episode: e, lang: requestedLang } = validation.params!;
    // As fontes só entregam legenda PT (prioridade PT-BR). lang fora de pt
    // é rejeitado — nunca servir/cachear legenda PT como outro idioma — e
    // "pt"/"pt-BR" compartilham a chave canônica "pt-BR".
    const langStr = normalizeSupportedSubtitleLang(requestedLang);
    if (!langStr) {
      return res.status(400).json({ error: "lang não suportado: apenas legendas em português (pt ou pt-BR) estão disponíveis." });
    }
    const cacheBase = { mediaType, tmdbId, season: s, episode: e, lang: langStr };
    // Chave versionada (subtitleAlternativeFileName): cache de obra errada
    // gravado pelo critério antigo não é mais lido nem servido.
    const cacheKey = subtitleAlternativeFileName(cacheBase, 0);
    const cachePath = path.join(CACHE_DIR, cacheKey);

    // Defense in depth: garante que mesmo após path.join normalizar '..', o
    // caminho resolvido continua dentro de CACHE_DIR. Com a validação regex
    // acima, isso nunca deveria falhar — mas pega bugs de regressão silenciosa.
    const resolvedCache = path.resolve(cachePath);
    const resolvedCacheDir = path.resolve(CACHE_DIR);
    if (resolvedCache !== resolvedCacheDir && !resolvedCache.startsWith(resolvedCacheDir + path.sep)) {
      console.warn(`[Subtitles] BUG: cachePath escapou CACHE_DIR após validação: ${resolvedCache}`);
      return res.status(400).json({ error: "Parâmetros inválidos." });
    }

    const altCacheKey = (idx: number) => subtitleAlternativeFileName(cacheBase, idx);

    const readCachedAlternatives = (): SubtitleAlternativeResponse[] => {
      const list: SubtitleAlternativeResponse[] = [];
      for (let i = 0; i < 3; i++) {
        const k = altCacheKey(i);
        const p = path.join(CACHE_DIR, k);
        if (!fs.existsSync(p)) continue;
        const st = fs.statSync(p);
        if (Date.now() - st.mtimeMs > 30 * 24 * 60 * 60 * 1000) continue;
        const txt = fs.readFileSync(p, "utf-8");
        if (countVttCues(txt) >= MIN_VALID_CUES) {
          // Metadados do sidecar (rótulo real/fps/release); cache legado
          // sem sidecar ganha stats de timing do próprio arquivo.
          const meta = readSubtitleMeta(p);
          const stats = subtitleTimingStats(txt);
          list.push({
            url: buildSubtitleKeyUrl(k, p),
            label: meta.label || buildSubtitleAlternativeLabel({
              source: meta.source || "", lang: meta.lang,
              release: meta.release, fpsMilli: meta.fpsMilli,
              forced: meta.forced, partial: meta.partial,
            }),
            ...(meta.source ? { source: meta.source } : {}),
            ...(meta.lang ? { lang: meta.lang } : {}),
            ...(meta.release ? { release: meta.release } : {}),
            ...(meta.fpsMilli ? { fpsMilli: meta.fpsMilli } : {}),
            ...(meta.forced ? { forced: true } : {}),
            ...(meta.partial ? { partial: true } : {}),
            ...(stats.lastCueEndSec !== null ? { lastCueEndSec: stats.lastCueEndSec } : {}),
            cueCount: stats.cueCount,
          });
        } else if (i === 0) {
          console.warn(`[Subtitles] Cache inválido para ${cacheKey} (${countVttCues(txt)} cues < ${MIN_VALID_CUES}), rebuscando...`);
          fs.unlinkSync(p);
          try { fs.unlinkSync(subtitleMetaPath(p)); } catch {}
          return [];
        }
      }
      return uniquifyAlternativeLabels(list);
    };

    // Refresh forçado tem cooldown por chave: sem ele, refresh=1 em
    // loop ignorava cache/miss e re-scrapeava os 3 upstreams sempre.
    let forceRefresh = refresh === "1";
    if (forceRefresh) {
      const lastRefresh = subtitleRefreshAt.get(cacheKey) || 0;
      if (Date.now() - lastRefresh < SUBTITLE_REFRESH_COOLDOWN_MS) {
        forceRefresh = false;
      } else {
        setBoundedMapEntry(subtitleRefreshAt, cacheKey, Date.now(), 1000);
      }
    }
    // 1. Verifica cache local — mas valida cues mínimas (evita reutilizar cache corrompido)
    if (!forceRefresh) {
      const cachedAlts = readCachedAlternatives();
      if (cachedAlts.length > 0) {
        return res.json({
          success: true,
          found: true,
          ...(cachedAlts[0].lang ? { lang: cachedAlts[0].lang } : {}),
          url: cachedAlts[0].url,
          alternatives: cachedAlts,
        });
      }
    }
    if (!forceRefresh) {
      const miss = subtitleMissCache.get(cacheKey);
      if (miss && miss.expires > Date.now()) {
        return res.json({ success: false, found: false, url: null, reason: miss.reason });
      }
      if (miss) subtitleMissCache.delete(cacheKey);
    } else {
      subtitleMissCache.delete(cacheKey);
    }

    // Coleta cara (TMDB + fontes) deduplicada por chave: viewers
    // simultâneos do mesmo episódio compartilham uma única coleta.
    const collectSubtitles = async (): Promise<any> => {
      // 2. Busca TMDB em inglês para montar queries ordenadas (ASCII/inglês para obras não-latinas)
      const TMDB_KEY = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY;
      if (!TMDB_KEY) {
        return { success: false, found: false, url: null, reason: "Chave TMDB não configurada." };
      }
      const lookupDeadlineAt = Date.now() + SUBTITLE_LOOKUP_DEADLINE_MS;
      const tmdbUrl = `https://api.themoviedb.org/3/${mediaType === "movie" ? "movie" : "tv"}/${tmdbId}?api_key=${TMDB_KEY}&language=en-US&append_to_response=external_ids`;
      let tmdbData: any;
      try {
        const tmdbTimeout = subtitleStageTimeoutMs(lookupDeadlineAt, 4000);
        if (!tmdbTimeout) throw new Error("deadline");
        const tmdbRes = await fetch(tmdbUrl, { signal: AbortSignal.timeout(tmdbTimeout) });
        if (!tmdbRes.ok) { try { await tmdbRes.body?.cancel(); } catch {} throw new Error(`TMDB failed: ${tmdbRes.status}`); }
        const { text: tmdbText, exceeded: tmdbExceeded } = await readTextWithCap(tmdbRes, 1024 * 1024);
        if (tmdbExceeded) throw new Error("TMDB response too large");
        tmdbData = JSON.parse(tmdbText);
      } catch {
        // TMDB lento/fora não vira 500 nem "não encontrada": miss
        // transitório curto, cliente pode tentar de novo.
        const reason = "Busca de legendas temporariamente indisponível.";
        recordSubtitleMiss(cacheKey, reason, "transient");
        return { success: false, found: false, url: null, reason };
      }
      const identity = subtitleWorkIdentity(tmdbData, mediaType);

      const imdbId = String(tmdbData?.external_ids?.imdb_id || tmdbData?.imdb_id || "").trim();
      const searchQueries = buildSubtitleSearchQueries(tmdbData, mediaType, s, e);
      if (!imdbId && searchQueries.length === 0) {
        const reason = "Título indisponível para busca de legendas.";
        recordSubtitleMiss(cacheKey, reason);
        return { success: false, found: false, url: null, reason };
      }

      // 3. Fonte 1: OpenSubtitles v3 por IMDb ID (busca exata ~250ms, priorizando WEB-DL 23.976fps PT-BR)
      const collectedTracks: CollectedSubtitleTrack[] = [];
      const upstreamState = { transientFailure: false };
      if (imdbId) {
        const osTracks = await tryFetchTracksFromOpenSubtitlesV3(imdbId, mediaType, s, e, 3, upstreamState, lookupDeadlineAt);
        for (const tr of osTracks) {
          collectedTracks.push(tr);
        }
        if (osTracks.length > 0) {
          console.log(`[Subtitles] OpenSubtitles v3 OK (${osTracks.length} versões, principal ${countVttCues(osTracks[0].vtt)} cues) para ${imdbId} (TMDB ${tmdbId})`);
        }
      }

      // 4. Fonte 2 (fallback): SubtitleCat com filtragem estrita de título
      // + episódio exato + ano/região. Roda também quando o OpenSubtitles
      // só trouxe forced: faixa completa de outra fonte vence a forçada.
      if (!collectedTracks.some((t) => !t.forced)) {
        for (const searchTitle of searchQueries) {
          const searchTimeout = subtitleStageTimeoutMs(lookupDeadlineAt, 4000);
          if (!searchTimeout) { upstreamState.transientFailure = true; break; }
          console.log(`[Subtitles] Buscando: "${searchTitle}" (TMDB ${tmdbId})`);
          const searchUrl = `https://www.subtitlecat.com/index.php?search=${encodeURIComponent(searchTitle)}`;
          const searchRes = await fetchWithValidatedRedirects(searchUrl, {
            timeoutMs: searchTimeout,
            validateUrl: (u) => u.protocol === "https:" && /(^|\.)subtitlecat\.com$/i.test(u.hostname),
          }).catch(() => null);
          if (!searchRes || !searchRes.ok) {
            try { await searchRes?.body?.cancel(); } catch {}
            upstreamState.transientFailure = true;
            continue;
          }
          const { text: searchHtml, exceeded: searchExceeded } = await readTextWithCap(searchRes, SUBTITLE_MAX_BYTES);
          if (searchExceeded) { upstreamState.transientFailure = true; continue; }
          const $ = cheerio.load(searchHtml);

          const rawResults: Array<{ href: string; text: string }> = [];
          $("tbody tr td a").each((_, el) => {
            const href = $(el).attr("href");
            const text = $(el).text().trim();
            if (href && rawResults.length < 15) rawResults.push({ href, text });
          });

          const targetShowTitle = mediaType === "tv"
            ? searchTitle.replace(/\s+S\d{2}E\d{2}$/i, "")
            : (identity.year
              ? searchTitle.replace(new RegExp(`\\s+${identity.year}$`), "")
              : searchTitle);
          const rankedLinks = rankSubtitleCatResults(rawResults, targetShowTitle, mediaType, s, e, identity).slice(0, 5);

          const seenTimingSig = new Set<string>();
          for (const item of rankedLinks) {
            if (collectedTracks.filter((t) => !t.forced).length >= 3) break;
            if (collectedTracks.length >= 5) break;
            const track = await tryFetchSubtitleFromResult(item.href, item.text, upstreamState, lookupDeadlineAt);
            if (track) {
              const sig = subtitleTimingSignature(track.vtt);
              if (seenTimingSig.has(sig)) continue;
              seenTimingSig.add(sig);
              collectedTracks.push(track);
              console.log(`[Subtitles] Legenda válida (${countVttCues(track.vtt)} cues): ${redactUrlForLog(item.href)}`);
            }
          }
          if (collectedTracks.some((t) => !t.forced)) break;
        }
      }

      if (collectedTracks.length === 0) {
        const reason = "Legenda em português com conteúdo suficiente não encontrada.";
        recordSubtitleMiss(cacheKey, reason, upstreamState.transientFailure ? "transient" : "not_found");
        return { success: false, found: false, url: null, reason };
      }

      // Parcial por cobertura (último cue antes da metade do runtime) e
      // ordenação final: completa > parcial > forced, estável dentro do
      // grupo — forced/parcial nunca é a principal havendo completa.
      for (const track of collectedTracks) {
        if (!track.forced && isSubtitlePartialCoverage(
          subtitleTimingStats(track.vtt).lastCueEndSec, identity.runtimeMin)) {
          track.partial = true;
        }
        track.label = buildSubtitleAlternativeLabel({
          source: track.source, lang: track.lang, release: track.release,
          fpsMilli: track.fpsMilli, forced: track.forced, partial: track.partial,
        });
      }
      const completenessRank = (t: CollectedSubtitleTrack) => (t.forced ? 2 : t.partial ? 1 : 0);
      const orderedTracks = collectedTracks
        .map((track, idx) => ({ track, idx }))
        .sort((a, b) => completenessRank(a.track) - completenessRank(b.track) || a.idx - b.idx)
        .map((entry) => entry.track);

      // 5. Salvar até 3 versões em cache (+ sidecar de metadados) e
      // retornar URL principal + alternativas com rótulo real e timing.
      // Alternativas obsoletas (_v2/_v3 de coleta anterior) são apagadas:
      // refresh com menos versões não ressuscita versão velha na leitura.
      // Escrita atômica (tmp+rename): leitura concorrente nunca truncada.
      const keepCount = Math.min(3, orderedTracks.length);
      const alternatives: SubtitleAlternativeResponse[] = [];
      for (let i = 0; i < keepCount; i++) {
        const k = altCacheKey(i);
        const p = path.join(CACHE_DIR, k);
        const track = orderedTracks[i];
        writeFileAtomicSync(p, track.vtt);
        writeFileAtomicSync(subtitleMetaPath(p), JSON.stringify({
          label: track.label,
          source: track.source,
          lang: track.lang ?? null,
          release: track.release ?? null,
          fpsMilli: track.fpsMilli ?? null,
          forced: track.forced === true,
          partial: track.partial === true,
        }));
        const stats = subtitleTimingStats(track.vtt);
        alternatives.push({
          url: buildSubtitleKeyUrl(k, p),
          label: track.label,
          source: track.source,
          ...(track.lang ? { lang: track.lang } : {}),
          ...(track.release ? { release: track.release } : {}),
          ...(track.fpsMilli ? { fpsMilli: track.fpsMilli } : {}),
          ...(track.forced ? { forced: true } : {}),
          ...(track.partial ? { partial: true } : {}),
          ...(stats.lastCueEndSec !== null ? { lastCueEndSec: stats.lastCueEndSec } : {}),
          cueCount: stats.cueCount,
        });
      }
      for (const staleName of staleSubtitleAlternativeFileNames(cacheBase, keepCount)) {
        const stalePath = path.join(CACHE_DIR, staleName);
        try { fs.unlinkSync(stalePath); } catch {}
        try { fs.unlinkSync(subtitleMetaPath(stalePath)); } catch {}
      }
      const labeledAlternatives = uniquifyAlternativeLabels(alternatives);
      subtitleMissCache.delete(cacheKey);
      return {
        success: true,
        found: true,
        source: orderedTracks[0].source,
        ...(orderedTracks[0].lang ? { lang: orderedTracks[0].lang } : {}),
        // Parcial honesto: prazo/upstream cortou a coleta, mas o que
        // veio é real e utilizável (cliente pode buscar de novo depois).
        ...(upstreamState.transientFailure ? { partial: true } : {}),
        url: labeledAlternatives[0].url,
        alternatives: labeledAlternatives,
      };
    };
    let inflight = subtitleLookupInflight.get(cacheKey);
    if (!inflight) {
      inflight = collectSubtitles().finally(() => {
        if (subtitleLookupInflight.get(cacheKey) === inflight) {
          subtitleLookupInflight.delete(cacheKey);
        }
      });
      subtitleLookupInflight.set(cacheKey, inflight);
    }
    return res.json(await inflight);
  } catch (err: any) {
    console.error("[Subtitles] Error:", err.message);
    return res.status(500).json({ error: "Erro interno ao buscar legendas." });
  }
});

subtitlesRouter.get("/api/subtitle-file", subtitleFileLimiter, (req, res) => {
  const safeKey = typeof req.query.key === "string" ? req.query.key.trim() : "";
  const b64Path = typeof req.query.path === "string" ? req.query.path : "";
  if (!safeKey && !b64Path) return res.status(400).send("Key or path missing");

  try {
    let targetPath = "";
    if (safeKey) {
      if (!/^[a-zA-Z0-9_-]{1,120}\.vtt$/.test(safeKey)) {
        return res.status(400).send("Invalid subtitle key");
      }
      targetPath = path.join(CACHE_DIR, safeKey);
    } else {
      targetPath = Buffer.from(b64Path, "base64").toString("utf-8");
    }

    const resolvedPath = path.resolve(targetPath);
    const resolvedCacheDir = path.resolve(CACHE_DIR);

    // Proteção rigorosa contra Path Traversal / LFI (CWE-22): só .vtt
    // DIRETO no CACHE_DIR. O ?path= legado aceitava qualquer arquivo
    // dentro do cache — inclusive o sidecar .meta.json (metadados da
    // coleta) e subpastas. realpath fecha symlink apontando p/ fora.
    const isDirectVtt = path.dirname(resolvedPath) === resolvedCacheDir &&
      /^[a-zA-Z0-9_-]{1,120}\.vtt$/.test(path.basename(resolvedPath));
    if (!isDirectVtt) {
      console.warn("[Subtitles] Tentativa de leitura fora do padrão .vtt bloqueada.");
      return res.status(403).send("Acesso negado.");
    }

    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
      return res.status(404).send("File not found");
    }
    const realPath = fs.realpathSync(resolvedPath);
    if (path.dirname(realPath) !== fs.realpathSync(resolvedCacheDir)) {
      console.warn("[Subtitles] Symlink de legenda p/ fora do cache bloqueado.");
      return res.status(403).send("Acesso negado.");
    }

    const fileStat = fs.statSync(realPath);
    const etag = subtitleFileEtag(fileStat.mtimeMs, fileStat.size);
    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    // no-cache + ETag: após refresh, a próxima leitura revalida e pega o
    // conteúdo novo (antes: max-age=86400 servia o velho por 24h). URL
    // versionada (?v=) também muda a cada regvação. 304 quando igual.
    res.setHeader("Cache-Control", "public, no-cache");
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", fileStat.mtime.toUTCString());
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.headers["if-none-match"] === etag) {
      return res.status(304).end();
    }
    const fileStream = fs.createReadStream(realPath);
    fileStream.on("error", () => { if (!res.headersSent) { res.setHeader("Cache-Control", "no-store"); res.status(500).send("Error reading file"); } else res.destroy(); });
    res.once("close", () => fileStream.destroy());
    fileStream.pipe(res);
  } catch (e) {
    res.status(500).send("Error reading file");
  }
});

/**
 * POST /api/voice-stt?lang=pt-BR&rate=16000
 * Fallback de Speech-to-Text para navegadores onde a Web Speech API nativa
 * retorna erro 'network' (ex: Microsoft Edge no Windows, Brave, Firefox).
 * Recebe áudio PCM 16-bit mono (audio/l16) e retorna hipóteses de transcrição.
 *
 * Blindagem (server/utils/voiceSttGuard.ts): Firebase ID token obrigatório
 * (Authorization: Bearer, mesmo padrão de /api/start-trial), rate-limit por
 * usuário/IP, teto de tamanho/duração do áudio (413) e chave do provedor
 * via env GOOGLE_SPEECH_API_KEY com prioridade; sem env, usa a chave
 * fallback histórica do Chromium (decisão do dono: manter como estava).
 * 503 limpo só se nem env nem fallback existirem.
 */
const voiceSttIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 180,
  message: { success: false, alternatives: [], error: "Muitas requisições de voz. Aguarde um momento." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Preflight do app Capacitor (cross-origin com Authorization/Content-Type).
subtitlesRouter.options("/api/voice-stt", (_req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  return res.status(204).end();
});

subtitlesRouter.post(
  "/api/voice-stt",
  voiceSttIpLimiter,
  ...createVoiceSttGuard({ verifyToken: verifyFirebaseUserToken }),
  async (req: VoiceSttRequest, res) => {
    const rawLang = String(req.query.lang || "pt-BR").trim();
    const lang = /^[a-z]{2}(?:-[a-zA-Z]{2,4})?$/.test(rawLang) ? rawLang : "pt-BR";
    const rawRate = Number(req.query.rate || 16000);
    const rate = Number.isInteger(rawRate) && rawRate >= 8000 && rawRate <= 48000 ? rawRate : 16000;

    const body = req.body;
    const rejection = Buffer.isBuffer(body) ? voiceSttAudioRejection(body.length, rate) : 400;
    if (rejection) {
      return res.status(rejection).json({
        success: false,
        alternatives: [],
        error: rejection === 413 ? "Áudio muito grande." : "Invalid audio buffer",
      });
    }

    const key = req.voiceSttApiKey || "";
    const controller = new AbortController();
    // 8s (era 5s): VPS saturada + rede móvel estouravam o upstream e o
    // cliente recebia 502; o prazo do cliente é 15s e ele retenta 5xx.
    const timer = setTimeout(() => controller.abort(), 8000);

    try {
      const url = `https://www.google.com/speech-api/v2/recognize?client=chromium&lang=${encodeURIComponent(lang)}&key=${encodeURIComponent(key)}&maxresults=5&pFilter=0`;
      const upstream = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": `audio/l16; rate=${rate}` },
        body: new Uint8Array(body),
        signal: controller.signal,
      });

      if (!upstream.ok) {
        try { await upstream.body?.cancel(); } catch {}
        return res.status(502).json({ success: false, alternatives: [], error: `Upstream ${upstream.status}` });
      }

      const { text, exceeded: sttExceeded } = await readTextWithCap(upstream, 256 * 1024);
      if (sttExceeded) return res.status(502).json({ success: false, alternatives: [], error: "STT response too large" });
      const alternatives: string[] = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const results = Array.isArray(parsed?.result) ? parsed.result : [];
          for (const r of results) {
            const alts = Array.isArray(r?.alternative) ? r.alternative : [];
            for (const alt of alts) {
              const t = typeof alt?.transcript === "string" ? alt.transcript.trim() : "";
              if (t && !alternatives.includes(t)) {
                alternatives.push(t);
              }
            }
          }
        } catch {}
      }

      return res.json({ success: true, alternatives: alternatives.slice(0, 5) });
    } catch (err: any) {
      return res.status(502).json({ success: false, alternatives: [], error: "STT fetch error" });
    } finally {
      clearTimeout(timer);
    }
  }
);
