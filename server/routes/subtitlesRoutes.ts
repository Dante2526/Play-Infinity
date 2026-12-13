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
import {
  buildSubtitleSearchQueries,
  countVttCues,
  decodeSubtitleBuffer,
  pickOpenSubtitlesV3Urls,
  pickSubtitleCatDownloadLinks,
  rankSubtitleCatResults,
  srtToVtt,
  subtitleMissTtlMs,
} from "../utils/subtitleHelpers";

export const subtitlesRouter = Router();

const CACHE_DIR = path.join(process.cwd(), "data", "subtitles-cache");
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// Mínimo de cues para considerar uma legenda válida (evita intertítulos/abertura)
const MIN_VALID_CUES = 20;

/** Deadline TOTAL do lookup de legenda: cada etapa tinha timeout próprio
 * (5–10s), mas a soma sequencial (TMDB + até 5 tracks + buscas/resultados
 * do SubtitleCat) não tinha teto e segurava a requisição por minutos. */
export const SUBTITLE_LOOKUP_DEADLINE_MS = 30000;

/** Timeout de uma etapa dentro do deadline total (0 = deadline vencido). */
export function subtitleStageTimeoutMs(deadlineAt: number, capMs: number, nowMs: number = Date.now()): number {
  return Math.max(0, Math.min(capMs, deadlineAt - nowMs));
}
const subtitleMissCache = new Map<string, { expires: number; reason: string }>();

function buildSubtitleKeyUrl(cacheKey: string): string {
  return `/api/subtitle-file?key=${encodeURIComponent(cacheKey)}`;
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
): Promise<Array<{ vtt: string; label: string; source: string }>> {
  if (!/^tt\d{5,12}$/.test(imdbId)) return [];
  const tracks: Array<{ vtt: string; label: string; source: string }> = [];
  const seenTextSig = new Set<string>();
  try {
    const endpoint =
      mediaType === "movie"
        ? `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`
        : `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${Number(season)}:${Number(episode)}.json`;
    const listTimeout = subtitleStageTimeoutMs(deadlineAt, 5000);
    if (!listTimeout) { if (state) state.transientFailure = true; return []; }
    const listRes = await fetch(endpoint, {
      signal: AbortSignal.timeout(listTimeout),
      headers: { "User-Agent": "Mozilla/5.0 (compatible; PlayInfinity/1.0)" },
    });
    if (!listRes.ok) {
      if (state) state.transientFailure = true;
      return [];
    }
    const data: any = await listRes.json().catch(() => null);
    const urls = pickOpenSubtitlesV3Urls(Array.isArray(data?.subtitles) ? data.subtitles : []).slice(0, 5);
    for (const subUrl of urls) {
      if (tracks.length >= maxTracks) break;
      const subTimeout = subtitleStageTimeoutMs(deadlineAt, 8000);
      if (!subTimeout) { if (state) state.transientFailure = true; break; }
      try {
        const subRes = await fetch(subUrl, {
          signal: AbortSignal.timeout(subTimeout),
          headers: { "User-Agent": "Mozilla/5.0 (compatible; PlayInfinity/1.0)" },
        });
        if (!subRes.ok) {
          if (state) state.transientFailure = true;
          continue;
        }
        const buf = await subRes.arrayBuffer();
        const text = decodeSubtitleBuffer(buf);
        const vtt = stripCreditCues(srtToVtt(text));
        if (countVttCues(vtt) < MIN_VALID_CUES) continue;
        const sig = `${vtt.length}:${vtt.slice(0, 220)}`;
        if (seenTextSig.has(sig)) continue;
        seenTextSig.add(sig);
        tracks.push({ vtt, label: `OpenSubtitles #${tracks.length + 1}`, source: "opensubtitles-v3" });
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

// Tenta baixar a legenda PT-BR de um resultado específico do SubtitleCat
async function tryFetchSubtitleFromResult(
  resultHref: string,
  state?: { transientFailure: boolean },
  deadlineAt: number = Date.now() + SUBTITLE_LOOKUP_DEADLINE_MS
): Promise<string | null> {
  try {
    const cleanHref = resultHref.replace(/^\/+/, "");
    const detailUrl = `https://www.subtitlecat.com/${cleanHref}`;
    const detailTimeout = subtitleStageTimeoutMs(deadlineAt, 8000);
    if (!detailTimeout) { if (state) state.transientFailure = true; return null; }
    const detailRes = await fetch(detailUrl, { signal: AbortSignal.timeout(detailTimeout) });
    if (!detailRes.ok) {
      if (state) state.transientFailure = true;
      return null;
    }
    const detailHtml = await detailRes.text();
    const $detail = cheerio.load(detailHtml);

    const anchors: Array<{ href: string; id?: string }> = [];
    $detail("a").each((_, el) => {
      const href = $detail(el).attr("href");
      if (href) anchors.push({ href, id: $detail(el).attr("id") });
    });

    const candidateLinks = pickSubtitleCatDownloadLinks(anchors);
    for (const downloadHref of candidateLinks) {
      const downloadUrl = `https://www.subtitlecat.com/${downloadHref}`;
      const downloadTimeout = subtitleStageTimeoutMs(deadlineAt, 10000);
      if (!downloadTimeout) { if (state) state.transientFailure = true; break; }
      const srtRes = await fetch(downloadUrl, { signal: AbortSignal.timeout(downloadTimeout) });
      if (!srtRes.ok) {
        if (state) state.transientFailure = true;
        continue;
      }
      const srtBuffer = await srtRes.arrayBuffer();
      const srtText = decodeSubtitleBuffer(srtBuffer);
      const vttText = stripCreditCues(srtToVtt(srtText));
      if (countVttCues(vttText) >= MIN_VALID_CUES) return vttText;
    }
    return null;
  } catch {
    if (state) state.transientFailure = true;
    return null;
  }
}

subtitlesRouter.get("/api/subtitles", async (req, res) => {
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
    const cacheKey = `${mediaType}_${tmdbId}_s${s}_e${e}_${langStr}.vtt`;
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

    const altCacheKey = (idx: number) =>
      idx === 0 ? cacheKey : `${mediaType}_${tmdbId}_s${s}_e${e}_${langStr}_v${idx + 1}.vtt`;

    const readCachedAlternatives = (): Array<{ url: string; label: string }> => {
      const list: Array<{ url: string; label: string }> = [];
      for (let i = 0; i < 3; i++) {
        const k = altCacheKey(i);
        const p = path.join(CACHE_DIR, k);
        if (!fs.existsSync(p)) continue;
        const st = fs.statSync(p);
        if (Date.now() - st.mtimeMs > 30 * 24 * 60 * 60 * 1000) continue;
        const txt = fs.readFileSync(p, "utf-8");
        if (countVttCues(txt) >= MIN_VALID_CUES) {
          list.push({ url: buildSubtitleKeyUrl(k), label: `Versão ${i + 1}` });
        } else if (i === 0) {
          console.warn(`[Subtitles] Cache inválido para ${cacheKey} (${countVttCues(txt)} cues < ${MIN_VALID_CUES}), rebuscando...`);
          fs.unlinkSync(p);
          return [];
        }
      }
      return list;
    };

    const forceRefresh = refresh === "1";
    // 1. Verifica cache local — mas valida cues mínimas (evita reutilizar cache corrompido)
    if (!forceRefresh) {
      const cachedAlts = readCachedAlternatives();
      if (cachedAlts.length > 0) {
        return res.json({
          success: true,
          found: true,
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

    // 2. Busca TMDB em inglês para montar queries ordenadas (ASCII/inglês para obras não-latinas)
    const TMDB_KEY = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY;
    if (!TMDB_KEY) {
      return res.json({ success: false, found: false, url: null, reason: "Chave TMDB não configurada." });
    }
    const lookupDeadlineAt = Date.now() + SUBTITLE_LOOKUP_DEADLINE_MS;
    const tmdbUrl = `https://api.themoviedb.org/3/${mediaType === "movie" ? "movie" : "tv"}/${tmdbId}?api_key=${TMDB_KEY}&language=en-US&append_to_response=external_ids`;
    const tmdbRes = await fetch(tmdbUrl, { signal: AbortSignal.timeout(subtitleStageTimeoutMs(lookupDeadlineAt, 8000) || 1) });
    if (!tmdbRes.ok) throw new Error(`TMDB failed: ${tmdbRes.status}`);
    const tmdbData = await tmdbRes.json();

    const imdbId = String(tmdbData?.external_ids?.imdb_id || tmdbData?.imdb_id || "").trim();
    const searchQueries = buildSubtitleSearchQueries(tmdbData, mediaType, s, e);
    if (!imdbId && searchQueries.length === 0) {
      const reason = "Título indisponível para busca de legendas.";
      recordSubtitleMiss(cacheKey, reason);
      return res.json({ success: false, found: false, url: null, reason });
    }

    // 3. Fonte 1: OpenSubtitles v3 por IMDb ID (busca exata ~250ms, priorizando WEB-DL 23.976fps PT-BR)
    const collectedTracks: Array<{ vtt: string; label: string; source: string }> = [];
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

    // 4. Fonte 2 (fallback): SubtitleCat com filtragem estrita de título + episódio exato
    if (collectedTracks.length === 0) {
      for (const searchTitle of searchQueries) {
        const searchTimeout = subtitleStageTimeoutMs(lookupDeadlineAt, 10000);
        if (!searchTimeout) { upstreamState.transientFailure = true; break; }
        console.log(`[Subtitles] Buscando: "${searchTitle}" (TMDB ${tmdbId})`);
        const searchUrl = `https://www.subtitlecat.com/index.php?search=${encodeURIComponent(searchTitle)}`;
        const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(searchTimeout) }).catch(() => null);
        if (!searchRes || !searchRes.ok) {
          upstreamState.transientFailure = true;
          continue;
        }
        const searchHtml = await searchRes.text();
        const $ = cheerio.load(searchHtml);

        const rawResults: Array<{ href: string; text: string }> = [];
        $("tbody tr td a").each((_, el) => {
          const href = $(el).attr("href");
          const text = $(el).text().trim();
          if (href && rawResults.length < 15) rawResults.push({ href, text });
        });

        const targetShowTitle = mediaType === "tv"
          ? searchTitle.replace(/\s+S\d{2}E\d{2}$/i, "")
          : searchTitle;
        const rankedLinks = rankSubtitleCatResults(rawResults, targetShowTitle, mediaType, s, e).slice(0, 5);

        for (const item of rankedLinks) {
          if (collectedTracks.length >= 3) break;
          const vtt = await tryFetchSubtitleFromResult(item.href, upstreamState, lookupDeadlineAt);
          if (vtt) {
            collectedTracks.push({ vtt, label: `SubtitleCat #${collectedTracks.length + 1}`, source: "subtitlecat" });
            console.log(`[Subtitles] Legenda válida (${countVttCues(vtt)} cues): ${item.href}`);
          }
        }
        if (collectedTracks.length > 0) break;
      }
    }

    if (collectedTracks.length === 0) {
      const reason = "Legenda PT-BR com conteúdo suficiente não encontrada.";
      recordSubtitleMiss(cacheKey, reason, upstreamState.transientFailure ? "transient" : "not_found");
      return res.json({ success: false, found: false, url: null, reason });
    }

    // 5. Salvar até 3 versões em cache e retornar URL principal + alternativas
    const alternatives: Array<{ url: string; label: string }> = [];
    for (let i = 0; i < Math.min(3, collectedTracks.length); i++) {
      const k = altCacheKey(i);
      const p = path.join(CACHE_DIR, k);
      fs.writeFileSync(p, collectedTracks[i].vtt, "utf-8");
      alternatives.push({ url: buildSubtitleKeyUrl(k), label: `Versão ${i + 1}` });
    }
    subtitleMissCache.delete(cacheKey);
    return res.json({
      success: true,
      found: true,
      source: collectedTracks[0].source,
      url: alternatives[0].url,
      alternatives,
    });

  } catch (err: any) {
    console.error("[Subtitles] Error:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

subtitlesRouter.get("/api/subtitle-file", (req, res) => {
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

    // Proteção rigorosa contra Path Traversal / LFI (CWE-22)
    // Garante que o arquivo solicitado resida estritamente dentro de CACHE_DIR
    const isWithinCache = resolvedPath.startsWith(resolvedCacheDir + path.sep);
    if (!isWithinCache) {
      console.warn(`[Subtitles] Tentativa de Path Traversal bloqueada: ${targetPath}`);
      return res.status(403).send("Acesso negado.");
    }

    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
      return res.status(404).send("File not found");
    }

    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    fs.createReadStream(resolvedPath).pipe(res);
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
    const timer = setTimeout(() => controller.abort(), 5000);

    try {
      const url = `https://www.google.com/speech-api/v2/recognize?client=chromium&lang=${encodeURIComponent(lang)}&key=${encodeURIComponent(key)}&maxresults=5&pFilter=0`;
      const upstream = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": `audio/l16; rate=${rate}` },
        body: new Uint8Array(body),
        signal: controller.signal,
      });

      if (!upstream.ok) {
        return res.status(502).json({ success: false, alternatives: [], error: `Upstream ${upstream.status}` });
      }

      const text = await upstream.text();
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
      return res.status(502).json({ success: false, alternatives: [], error: err?.message || "STT fetch error" });
    } finally {
      clearTimeout(timer);
    }
  }
);
