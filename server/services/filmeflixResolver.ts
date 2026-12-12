/**
 * ============================================================================
 * PLAY INFINITY — RESOLVER FILMEFLIX / VIDMOLY HD (HLS DIRETO ZERO-BANDA)
 * ============================================================================
 *
 * Fluxo validado direto da VPS Oracle (05/12/2026):
 *   1. Página do conteúdo em filmeflix.boats (fast-path por slug ou busca /?s=):
 *      - Filme:   /filmes/<slug>/
 *      - Série:   /episodios/<slug>-<season>x<episode>/
 *   2. Opções DooPlay (<li class='dooplay_player_option' data-type data-post data-nume>)
 *      priorizando estritamente áudio Dublado PT-BR / Nacional (AGENTS.md §1.4).
 *   3. POST /wp-admin/admin-ajax.php (action=doo_player_ajax) → embed_url vidmoly.org
 *   4. GET vidmoly.org/embed-*.html → master.m3u8 em *.vmpx.online (1600x900 HD,
 *      CORS *, não é IP-bound, token válido por 12h, aceita sem Referer).
 *
 * O navegador do cliente carrega manifesto e segmentos .ts direto da CDN
 * vmpx.online com <meta name="referrer" content="no-referrer"> — ZERO banda
 * de vídeo na VPS Oracle, 100% na NetflixPlayerSkin e sem anúncios.
 */

import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { isPrivateOrLocalHost } from "../utils/helpers";
import {
  classifyHttpFailureStatus,
  negativeCacheTtlMs,
  wrapResponseBodyWithTimeout,
  type HttpFailureKind,
} from "../utils/httpSecurity";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { createSharedFileCache } from "./sharedFileCache";
import { createProviderCircuitBreaker } from "./providerCircuitBreaker";

export const FILMEFLIX_BASE = "https://filmeflix.boats";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const VIDMOLY_EMBED_HOST_RE = /^(?:[a-z0-9-]+\.)*vidmoly\.(?:org|to|me|net|com)$/i;
const VIDMOLY_CDN_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:vmpx\.online|vmget\.online|vidmoly\.(?:org|to|me|net|com))$/i;

export interface FilmeFlixOption {
  type: string;
  post: string;
  nume: string;
  label: string;
  /** "unknown" = sem evidência de áudio; nunca rotulado como dublado. */
  audio: "dub" | "leg" | "unknown";
  vidmolyHint?: boolean;
}

export type FilmeFlixFailureKind = HttpFailureKind;

export interface FilmeFlixResolution {
  available: boolean;
  m3u8?: string;
  title?: string;
  /** Áudio desconhecido é reportado como "leg" (conservador), com `audioUnknown`. */
  audio: "dub" | "leg";
  audioUnknown?: boolean;
  pageUrl?: string;
  resolvedAt: number;
  /** Só em falha: transitória (≤60s de cache) vs definitiva. */
  failureKind?: FilmeFlixFailureKind;
}

const RESOLVE_TTL_OK = 6 * 60 * 60 * 1000; // 6h (token VidMoly dura 12h)
const RESOLVE_TTL_FAIL = 15 * 60 * 1000; // 15min só p/ falha definitiva
const RESOLVE_TTL_FAIL_TRANSIENT = 60 * 1000; // transitória: no máx. 60s

/** TTL do cache negativo conforme o tipo de falha (pura, testável). */
export function filmeFlixNegativeCacheTtlMs(kind: FilmeFlixFailureKind | undefined): number {
  return negativeCacheTtlMs(kind, RESOLVE_TTL_FAIL, RESOLVE_TTL_FAIL_TRANSIENT);
}

export { classifyHttpFailureStatus as classifyFilmeFlixFailureStatus };
const MAX_CACHE_ENTRIES = 600;

// Resolução compartilhada entre workers PM2 (arquivo atômico): health num
// worker e iframe no outro reusam; invalidação propaga via tombstone.
const resolutionShared = createSharedFileCache<FilmeFlixResolution>({
  name: "filmeflix-resolve-cache.json",
  maxEntries: MAX_CACHE_ENTRIES,
  validate: (value): value is FilmeFlixResolution => {
    const v = value as FilmeFlixResolution | null;
    return !!v && typeof v === "object" && typeof v.available === "boolean" &&
      typeof v.resolvedAt === "number";
  },
});
const resolutionCache = {
  get: (key: string) => resolutionShared.get(key),
  set: (key: string, value: FilmeFlixResolution) =>
    resolutionShared.set(key, value, value.resolvedAt + RESOLVE_TTL_OK),
  delete: (key: string) => resolutionShared.delete(key),
  clear: () => resolutionShared.clear(),
  get size() { return resolutionShared.size; },
  keys: () => resolutionShared.keys(),
};
const inFlight = new Map<string, Promise<FilmeFlixResolution>>();
const filmeFlixBreaker = createProviderCircuitBreaker();

export function clearFilmeFlixCache(): void {
  resolutionCache.clear();
  inFlight.clear();
  filmeFlixBreaker.reset();
}

/**
 * Token VidMoly provado morto (HLS NETWORK_ERROR fatal no wrapper, ou
 * manifesto 401/403/404/410): derruba SÓ as resoluções cacheadas com esse
 * m3u8 exato — a próxima abertura re-resolve em vez de reusar o token
 * morto até o TTL de 6h. Retorna quantas entradas caíram.
 */
export function invalidateFilmeFlixByM3u8(m3u8: string): number {
  const target = String(m3u8 || "").trim();
  if (!target) return 0;
  let removed = 0;
  for (const key of [...resolutionCache.keys()]) {
    if (resolutionCache.get(key)?.m3u8 === target) {
      resolutionCache.delete(key);
      removed++;
    }
  }
  return removed;
}

export function normalizeFilmeFlixTitle(t?: string): string {
  if (!t || typeof t !== "string") return "";
  return t
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|Season\s*\d+|\d+ª\s*Temp(?:orada)?|Epis[óo]dio\s*\d+).*$/i, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " e ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function slugifyFilmeFlixTitle(title: string): string {
  return normalizeFilmeFlixTitle(title)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
}

function decodeBasicHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/** Título da página (og:title → title → heading principal), ou "" se ausente. */
export function extractFilmeFlixPageTitle(html?: string): string {
  if (!html) return "";
  const raw =
    html.match(/<meta[^>]+property=['"]og:title['"][^>]+content=['"]([^'"]+)['"]/i)?.[1] ||
    html.match(/<meta[^>]+content=['"]([^'"]+)['"][^>]+property=['"]og:title['"]/i)?.[1] ||
    html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ||
    html.match(/<(?:h1)[^>]*>([\s\S]*?)<\/(?:h1)>/i)?.[1]?.replace(/<[^>]+>/g, " ") ||
    "";
  return decodeBasicHtmlEntities(raw).replace(/\s+/g, " ").trim();
}

/** Remove ruído do título da página antes de comparar (site, áudio, NxM, ano). */
export function cleanFilmeFlixPageTitle(rawTitle: string): string {
  return rawTitle
    .replace(/\bassistir\b/gi, " ")
    .replace(/\bonline\b/gi, " ")
    .replace(/\bfilmeflix\b/gi, " ")
    .replace(/\b(?:dublado|legendado|nacional)\b/gi, " ")
    .replace(/\b\d{1,3}x\d{1,4}\b/g, " ")
    .replace(/\b(?:temporada|season)\s*\d+\b/gi, " ")
    .replace(/\bepis[óo]dio\s*\d+\b/gi, " ")
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, " ")
    .replace(/\s*[-|–—]\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Compatibilidade de títulos normalizados: igualdade, contenção ou
 * sobreposição forte de tokens. Falta de metadado (vazio) NÃO diverge.
 */
export function filmeFlixTitlesCompatible(requested: string, candidate: string): boolean {
  const a = normalizeFilmeFlixTitle(requested);
  const b = normalizeFilmeFlixTitle(candidate);
  if (!a || !b) return true;
  if (a === b) return true;
  if (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `)) return true;
  const aTokens = new Set(a.split(" ").filter(Boolean));
  const bTokens = new Set(b.split(" ").filter(Boolean));
  const shared = [...aTokens].filter((t) => bTokens.has(t)).length;
  const union = new Set([...aTokens, ...bTokens]).size;
  return union > 0 && shared / union >= 0.5;
}

export interface FilmeFlixDestinationInput {
  title: string;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  year?: string | number;
  /** URL final (pós-redirect) da página candidata. */
  pageUrl: string;
  html?: string;
  /** Slug esperado (derivado do título ou vindo da busca), se houver. */
  expectedSlug?: string;
}

export interface FilmeFlixDestinationCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Valida o destino antes de aceitar/cachear: só rejeita divergência CLARA
 * de temporada/episódio (URL final ou título da página), ano (slug/título,
 * tolerância de 1 ano) ou título (quando título da página E slug final
 * divergem do pedido — um sinal só não basta, pois o site pode usar o
 * título original). Metadado ausente nunca rejeita.
 */
export function validateFilmeFlixDestination(input: FilmeFlixDestinationInput): FilmeFlixDestinationCheck {
  let pathname = "";
  try {
    pathname = new URL(input.pageUrl).pathname.toLowerCase();
  } catch {
    return { ok: true };
  }
  const segments = pathname.split("/").filter(Boolean);
  const section = segments[0] || "";
  const slug = segments[segments.length - 1] || "";

  if (input.type === "movie" && section === "episodios") {
    return { ok: false, reason: "tipo-divergente" };
  }
  if (input.type === "tv" && section === "filmes") {
    return { ok: false, reason: "tipo-divergente" };
  }

  const pageTitle = extractFilmeFlixPageTitle(input.html);

  if (input.type === "tv") {
    const s = Math.max(1, Number(input.season) || 1);
    const e = Math.max(1, Number(input.episode) || 1);
    const urlEp = slug.match(/-(\d{1,3})x(\d{1,4})$/);
    if (urlEp && (Number(urlEp[1]) !== s || Number(urlEp[2]) !== e)) {
      return { ok: false, reason: "episodio-divergente-url" };
    }
    const titleEp = pageTitle.match(/\b(\d{1,3})x(\d{1,4})\b/);
    if (titleEp && (Number(titleEp[1]) !== s || Number(titleEp[2]) !== e)) {
      return { ok: false, reason: "episodio-divergente-titulo" };
    }
    const titleSeason = pageTitle.match(/\b(?:temporada|season)\s*(\d{1,3})\b/i);
    const titleEpisode = pageTitle.match(/\bepis[óo]dio\s*(\d{1,4})\b/i);
    if (titleSeason && Number(titleSeason[1]) !== s) {
      return { ok: false, reason: "temporada-divergente-titulo" };
    }
    if (titleEpisode && Number(titleEpisode[1]) !== e) {
      return { ok: false, reason: "episodio-divergente-titulo" };
    }
  }

  const requestedYear = Number(String(input.year || "").replace(/[^0-9]/g, "").slice(0, 4)) || 0;
  if (requestedYear) {
    const slugYear = slug.match(/-((?:19|20)\d{2})$/)?.[1];
    const titleYear = pageTitle.match(/\(((?:19|20)\d{2})\)/)?.[1];
    const foundYear = Number(slugYear || titleYear || 0);
    if (foundYear && Math.abs(foundYear - requestedYear) > 1) {
      return { ok: false, reason: "ano-divergente" };
    }
  }

  const slugBase = slug
    .replace(/-\d{1,3}x\d{1,4}$/, "")
    .replace(/-(?:19|20)\d{2}$/, "")
    .replace(/-(?:dublado|legendado)$/, "");
  const expectedSlug = (input.expectedSlug || slugifyFilmeFlixTitle(input.title))
    .replace(/-(?:19|20)\d{2}$/, "");
  const slugCorroborates =
    Boolean(slugBase) &&
    Boolean(expectedSlug) &&
    (slugBase === expectedSlug ||
      filmeFlixTitlesCompatible(input.title, slugBase.replace(/-/g, " ")));
  const cleanedTitle = cleanFilmeFlixPageTitle(pageTitle);
  if (cleanedTitle && !slugCorroborates && !filmeFlixTitlesCompatible(input.title, cleanedTitle)) {
    return { ok: false, reason: "titulo-divergente" };
  }

  return { ok: true };
}

export function isVidmolyEmbedUrl(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    return VIDMOLY_EMBED_HOST_RE.test(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isVidmolyCdnUrl(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    return VIDMOLY_CDN_HOST_RE.test(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Extrai opções DooPlay do HTML da página e ordena com prioridade estrita
 * para Dublado PT-BR / Nacional (AGENTS.md §1.4).
 */
export function parseDooplayOptions(html: string): FilmeFlixOption[] {
  if (!html) return [];
  const options: FilmeFlixOption[] = [];
  const liRegex = /<li[^>]*class=['"][^'"]*dooplay_player_option[^'"]*['"][^>]*>[\s\S]*?<\/li>/gi;
  for (const m of html.matchAll(liRegex)) {
    const block = m[0];
    const type = block.match(/data-type=['"]([^'"]+)['"]/i)?.[1];
    const post = block.match(/data-post=['"](\d+)['"]/i)?.[1];
    const nume = block.match(/data-nume=['"]([^'"]+)['"]/i)?.[1];
    if (!type || !post || !nume || nume.toLowerCase() === "trailer") continue;
    const titleText = (block.match(/class=['"][^'"]*title[^'"]*['"][^>]*>([^<]+)</i)?.[1] || "").trim();
    const serverText = (block.match(/class=['"][^'"]*server[^'"]*['"][^>]*>([^<]+)</i)?.[1] || "").trim();
    const plainBlock = block.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const combinedMeta = `${titleText} ${serverText} ${plainBlock}`.trim();
    const hasForeignFlag = /flags\/(?:us|en|uk|jp|es|fr)\.[a-z]+/i.test(block);
    const hasBrFlag = /flags\/(?:br|pt)\.[a-z]+/i.test(block);
    const hasDubWord = /\bdublado\b|\bdub\b|\bnacional\b|\bpt-?br\b|\bportugu[eê]s\b/i.test(combinedMeta) || hasBrFlag;
    const hasLegWord = /\blegendado\b|\bleg\b|\bsub(?:titled|s)?\b/i.test(combinedMeta) || (hasForeignFlag && !hasBrFlag);
    // Sem evidência de áudio = "unknown" (nunca rotular como dublado).
    const audio: FilmeFlixOption["audio"] = hasDubWord ? "dub" : hasLegWord ? "leg" : "unknown";
    const vidmolyHint = /\bvidmoly\b/i.test(combinedMeta);
    options.push({
      type,
      post,
      nume,
      label: titleText || serverText || plainBlock,
      audio,
      vidmolyHint,
    });
  }
  // Prioridade estrita PT-BR: Dublado → desconhecido → Legendado; dentro do mesmo áudio, prioriza dica explícita de VidMoly
  const audioRank = (a: FilmeFlixOption["audio"]) => (a === "dub" ? 0 : a === "unknown" ? 1 : 2);
  options.sort((a, b) => {
    if (a.audio !== b.audio) return audioRank(a.audio) - audioRank(b.audio);
    if (Boolean(a.vidmolyHint) !== Boolean(b.vidmolyHint)) return a.vidmolyHint ? -1 : 1;
    return Number(a.nume) - Number(b.nume);
  });
  return options;
}

/** Extrai o link master.m3u8 em texto claro (incluindo barras escapadas JSON) do HTML de embed do VidMoly. */
export function extractVidmolyM3u8(html: string): string | null {
  if (!html) return null;
  const unescaped = html.replace(/\\\//g, "/");
  const matches = [...unescaped.matchAll(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/gi)].map((m) =>
    m[0].replace(/&amp;/g, "&").trim()
  );
  for (const candidate of matches) {
    if (isVidmolyCdnUrl(candidate) && !isServerBlacklisted(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Fetch com deadline TOTAL (headers + leitura do corpo): o timer só é
 * limpo quando o corpo termina/é cancelado (wrapResponseBodyWithTimeout).
 * Todos os usos aqui leem HTML/JSON pequeno logo em seguida.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<Response> {
  const { timeoutMs = 5000, signal, ...rest } = init;
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Se já há signal externo, aborta quando ele abortar
  const abortHandler = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", abortHandler, { once: true });
  const release = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortHandler);
  };
  try {
    const res = await fetch(url, {
      ...rest,
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        "Accept-Language": "pt-BR,pt;q=0.9",
        ...(rest.headers as Record<string, string> | undefined),
      },
    });
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      try {
        await res.body?.cancel?.();
      } catch {}
      controller.abort();
      release();
      const err = new Error("FilmeFlix: tempo limite excedido.");
      err.name = "TimeoutError";
      throw err;
    }
    return wrapResponseBodyWithTimeout(res, {
      totalTimeoutMs: remaining,
      onTimeout: () => controller.abort(),
      onSettled: release,
    });
  } catch (err) {
    release();
    throw err;
  }
}

interface FilmeFlixPageHit {
  url: string;
  html: string;
  options: FilmeFlixOption[];
}

async function fetchPageIfOptions(
  pageUrl: string,
  signal?: AbortSignal,
  timeoutMs = 4500
): Promise<{ page: FilmeFlixPageHit | null; failureKind: FilmeFlixFailureKind }> {
  try {
    const res = await fetchWithTimeout(pageUrl, {
      headers: { Referer: `${FILMEFLIX_BASE}/` },
      timeoutMs: Math.max(1, Math.min(4500, timeoutMs)),
      redirect: "follow",
      signal,
    });
    if (!res.ok) {
      try {
        await res.body?.cancel?.();
      } catch {}
      return { page: null, failureKind: classifyHttpFailureStatus(res.status) };
    }
    const html = await res.text();
    const options = parseDooplayOptions(html);
    // Página existe mas sem opções de player: destino definitivo sem fonte.
    if (!options.length) return { page: null, failureKind: "definitive" };
    return { page: { url: res.url || pageUrl, html, options }, failureKind: "definitive" };
  } catch {
    return { page: null, failureKind: "transient" };
  }
}

async function searchFilmeFlixSlug(
  query: string,
  type: "movie" | "tv",
  year?: string | number,
  signal?: AbortSignal,
  timeoutMs = 4500
): Promise<{ slug: string | null; failureKind: FilmeFlixFailureKind }> {
  const normQuery = normalizeFilmeFlixTitle(query);
  if (!normQuery) return { slug: null, failureKind: "definitive" };
  const cleanYear = year ? String(year).replace(/[^0-9]/g, "").slice(0, 4) : "";
  try {
    const res = await fetchWithTimeout(`${FILMEFLIX_BASE}/?s=${encodeURIComponent(query.trim())}`, {
      headers: { Referer: `${FILMEFLIX_BASE}/` },
      timeoutMs: Math.max(1, Math.min(4500, timeoutMs)),
      signal,
    });
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      return { slug: null, failureKind: classifyHttpFailureStatus(res.status) };
    }
    const html = await res.text();
    const sectionPrefix = type === "movie" ? "filmes" : "series";
    // Extrai cada bloco result-item / article da busca (evita links da barra lateral de recomendados)
    const itemRegex = /<(?:div|article)[^>]*class=['"][^'"]*result-item[^'"]*['"][^>]*>[\s\S]{0,2200}?(?=<(?:div|article)[^>]*class=['"][^'"]*result-item|$)/gi;
    const hrefRegex = new RegExp(`href=['"]https:\\/\\/filmeflix\\.boats\\/${sectionPrefix}\\/([a-z0-9-]+)\\/?['"]`, "i");
    const candidates: Array<{ slug: string; normTitle: string; yearMatch: boolean }> = [];
    const seen = new Set<string>();
    for (const m of html.matchAll(itemRegex)) {
      const chunk = m[0];
      const hrefMatch = chunk.match(hrefRegex);
      if (!hrefMatch) continue;
      const slug = hrefMatch[1];
      if (seen.has(slug)) continue;
      seen.add(slug);
      const detailsTitle =
        chunk.match(/class=['"][^'"]*title[^'"]*['"][\s\S]{0,200}?<a[^>]*>([^<]+)<\/a>/i)?.[1] ||
        chunk.match(/(?:alt|title)=['"]([^'"]+)['"]/i)?.[1] ||
        slug.replace(/-/g, " ");
      const yearMatch = cleanYear ? chunk.includes(cleanYear) : false;
      candidates.push({ slug, normTitle: normalizeFilmeFlixTitle(detailsTitle), yearMatch });
    }
    // Fallback se o tema renderizar links sem wrapper result-item
    if (!candidates.length) {
      const linkRegex = new RegExp(
        `href=['"]https:\\/\\/filmeflix\\.boats\\/${sectionPrefix}\\/([a-z0-9-]+)\\/?['"]`,
        "gi"
      );
      for (const m of html.matchAll(linkRegex)) {
        const slug = m[1];
        if (seen.has(slug)) continue;
        seen.add(slug);
        candidates.push({ slug, normTitle: slug.replace(/-/g, " "), yearMatch: false });
      }
    }
    const exactWithYear = cleanYear && candidates.find((c) => c.normTitle === normQuery && c.yearMatch);
    if (exactWithYear) return { slug: exactWithYear.slug, failureKind: "definitive" };
    const exact = candidates.find((c) => c.normTitle === normQuery);
    if (exact) return { slug: exact.slug, failureKind: "definitive" };
    const prefixMatch = candidates.find(
      (c) => c.normTitle.startsWith(normQuery) || normQuery.startsWith(c.normTitle)
    );
    // Busca respondeu e não achou título compatível: definitivo.
    return { slug: prefixMatch ? prefixMatch.slug : null, failureKind: "definitive" };
  } catch {
    return { slug: null, failureKind: "transient" };
  }
}

async function fetchVidmolyHtmlSafe(
  initialUrl: string,
  signal?: AbortSignal,
  deadlineAt = Date.now() + 5000
): Promise<string | null> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop < 3; hop++) {
    if (signal?.aborted) return null;
    if (!isVidmolyEmbedUrl(currentUrl) || isServerBlacklisted(currentUrl)) return null;
    const host = new URL(currentUrl).hostname;
    if (await isPrivateOrLocalHost(host)) return null;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return null;
    const res = await fetchWithTimeout(currentUrl, {
      headers: { Referer: `${FILMEFLIX_BASE}/` },
      // Hops dividem o mesmo orçamento: nada de 5s por hop.
      timeoutMs: Math.max(1, Math.min(5000, remaining)),
      redirect: "manual",
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      try { await res.body?.cancel?.(); } catch {}
      if (!loc) return null;
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      return null;
    }
    return await res.text();
  }
  return null;
}

async function resolveOptionToVidmolyM3u8(
  option: FilmeFlixOption,
  pageUrl: string,
  signal?: AbortSignal,
  deadlineAt = Date.now() + 9500
): Promise<string | null> {
  try {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0 || signal?.aborted) return null;
    const ajaxRes = await fetchWithTimeout(`${FILMEFLIX_BASE}/wp-admin/admin-ajax.php`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        Referer: pageUrl,
        Origin: FILMEFLIX_BASE,
      },
      body: new URLSearchParams({
        action: "doo_player_ajax",
        post: option.post,
        nume: option.nume,
        type: option.type,
      }).toString(),
      timeoutMs: Math.max(1, Math.min(4500, remaining)),
      signal,
    });
    if (!ajaxRes.ok) {
      try { await ajaxRes.body?.cancel?.(); } catch {}
      return null;
    }
    const data = (await ajaxRes.json().catch(() => null)) as { embed_url?: string } | null;
    const embedUrl = String(data?.embed_url || "").trim();
    if (!embedUrl || isServerBlacklisted(embedUrl) || !isVidmolyEmbedUrl(embedUrl)) {
      return null;
    }

    const vmHtml = await fetchVidmolyHtmlSafe(embedUrl, signal, deadlineAt);
    if (!vmHtml) return null;
    const m3u8 = extractVidmolyM3u8(vmHtml);
    if (!m3u8) return null;

    const cdnHost = new URL(m3u8).hostname;
    if (await isPrivateOrLocalHost(cdnHost)) return null;
    return m3u8;
  } catch {
    return null;
  }
}

interface FilmeFlixKeyOpts {
  id?: string | number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name: string;
  year?: string | number;
}

/** Chave do cache de resolução (única fonte: resolver e peek não divergem). */
function filmeFlixCacheKey(opts: FilmeFlixKeyOpts, audio: "dub" | "leg"): string {
  const cleanName = String(opts.name || "")
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|\d+ª\s*Temp).*$/i, "")
    .trim();
  const s = Math.max(1, Number(opts.season) || 1);
  const e = Math.max(1, Number(opts.episode) || 1);
  const cleanYear = String(opts.year || "").replace(/[^0-9]/g, "").slice(0, 4);
  // Chave inclui tmdbId (quando houver), título normalizado e ano: remakes
  // homônimos de anos diferentes nunca compartilham resolução.
  const identity = `${opts.id || ""}:${normalizeFilmeFlixTitle(cleanName)}:${cleanYear}`;
  return opts.type === "tv" ? `tv:${identity}:${s}:${e}:${audio}` : `movie:${identity}:${audio}`;
}

/**
 * Peek somente-leitura do cache de resolução (compartilhado entre workers):
 * devolve a melhor resolução FRESCA e disponível já cacheada (dublado
 * PT-BR primeiro), ou null. Nunca faz fetch, nunca grava/invalida e
 * negativo cacheado não vira evidência — quem chama (hints de 1ª
 * abertura) só lista o servidor quando há stream já resolvido.
 */
export function peekFilmeFlixResolution(opts: FilmeFlixKeyOpts): FilmeFlixResolution | null {
  if (!String(opts.name || "").trim()) return null;
  let best: FilmeFlixResolution | null = null;
  for (const audio of ["dub", "leg"] as const) {
    const cached = resolutionCache.get(filmeFlixCacheKey(opts, audio));
    if (!cached?.available || !cached.m3u8) continue;
    if (Date.now() - cached.resolvedAt >= RESOLVE_TTL_OK) continue;
    if (!best || (best.audio !== "dub" && cached.audio === "dub")) best = cached;
  }
  return best;
}

function setBoundedCache(key: string, value: FilmeFlixResolution) {
  if (resolutionCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = resolutionCache.keys().next().value;
    if (firstKey !== undefined) resolutionCache.delete(firstKey);
  }
  resolutionCache.set(key, value);
}

export async function resolveFilmeFlixStream(opts: {
  id?: string | number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name: string;
  year?: string | number;
  force?: boolean;
  audio?: "dub" | "leg";
  /** Deadline TOTAL da resolução fria (página+busca+opções). Padrão 10s. */
  deadlineMs?: number;
}): Promise<FilmeFlixResolution> {
  const cleanName = String(opts.name || "")
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|\d+ª\s*Temp).*$/i, "")
    .trim();
  const s = Math.max(1, Number(opts.season) || 1);
  const e = Math.max(1, Number(opts.episode) || 1);
  const audio = opts.audio || "dub"; // "dub" | "leg"
  const cleanYear = String(opts.year || "").replace(/[^0-9]/g, "").slice(0, 4);
  const key = filmeFlixCacheKey(opts, audio);

  if (!opts.force) {
    const cached = resolutionCache.get(key);
    if (cached) {
      const ttl = cached.available ? RESOLVE_TTL_OK : filmeFlixNegativeCacheTtlMs(cached.failureKind);
      if (Date.now() - cached.resolvedAt < ttl) return cached;
    }
  }

  const existing = inFlight.get(key);
  if (existing) {
    if (!opts.force) return existing;
    // force/refresh NÃO retorna o job em voo: aguarda ele terminar e
    // re-resolve do zero (sem loop — no máximo uma nova resolução).
    await existing.catch(() => undefined);
    const newer = inFlight.get(key);
    // Outro force já iniciou a re-resolução depois do nosso pedido:
    // o resultado dele já é fresco, basta acompanhar.
    if (newer && newer !== existing) return newer;
  }

  const abortController = new AbortController();
  const signal = abortController.signal;
  // Deadline TOTAL: todas as fases (candidatos, busca, opções) dividem o
  // mesmo orçamento e o abort propaga pra cada fetch — nada de somar
  // timeouts de fase em série até dezenas de segundos.
  const deadlineAt = Date.now() + Math.max(1, opts.deadlineMs ?? 10000);
  const deadlineTimer = setTimeout(() => abortController.abort(), Math.max(1, deadlineAt - Date.now()));
  const remainingMs = () => Math.max(0, deadlineAt - Date.now());
  // Placeholder imediato no inFlight para evitar race condition entre chamadas concorrentes
  // (ex: Promise.all com mesmos parâmetros). O placeholder é substituído pela promise real.
  let resolveJob!: (value: FilmeFlixResolution) => void;
  let rejectJob!: (reason: Error) => void;
  const jobPromise = new Promise<FilmeFlixResolution>((resolve, reject) => {
    resolveJob = resolve;
    rejectJob = reject;
  });
  inFlight.set(key, jobPromise);

  const failWith = (failureKind: FilmeFlixFailureKind): FilmeFlixResolution => ({
    available: false,
    // Falha nunca afirma dublagem: áudio desconhecido reportado como "leg".
    audio: "leg",
    audioUnknown: true,
    resolvedAt: Date.now(),
    failureKind,
  });

  // Inicia trabalho assíncrono APÓS registrar no inFlight
  (async () => {
    try {
      if (!cleanName) {
        const fail = failWith("definitive");
        setBoundedCache(key, fail);
        resolveJob(fail);
        return;
      }
      // Freio por provedor: falhas transitórias repetidas abrem o breaker
      // e a resolução falha rápido (force do usuário fura).
      if (!filmeFlixBreaker.allow("filmeflix", { force: opts.force })) {
        const fail = failWith("transient");
        setBoundedCache(key, fail);
        resolveJob(fail);
        return;
      }

      // Qualquer sinal transitório (rede/5xx/401/403/429) encurta o cache
      // negativo para ≤60s; só falha 100% definitiva usa o TTL longo.
      let sawTransient = false;
      const noteFailure = (kind: FilmeFlixFailureKind) => {
        if (kind === "transient") sawTransient = true;
      };

      const slug = slugifyFilmeFlixTitle(cleanName);
      const slugWithoutAmp = /&/.test(cleanName)
        ? slugifyFilmeFlixTitle(cleanName.replace(/&/g, " "))
        : "";
      const slugVariants = [...new Set([slugWithoutAmp, slug].filter(Boolean))];
      const directCandidates: Array<{ url: string; expectedSlug: string }> = [];
      for (const sv of slugVariants) {
        if (opts.type === "movie") {
          directCandidates.push({ url: `${FILMEFLIX_BASE}/filmes/${sv}/`, expectedSlug: sv });
          if (cleanYear) {
            directCandidates.push({ url: `${FILMEFLIX_BASE}/filmes/${sv}-${cleanYear}/`, expectedSlug: sv });
          }
        } else {
          directCandidates.push({ url: `${FILMEFLIX_BASE}/episodios/${sv}-${s}x${e}/`, expectedSlug: sv });
        }
      }

      let pageHit: FilmeFlixPageHit | null = null;
      const acceptPage = (page: FilmeFlixPageHit | null, expectedSlug: string): FilmeFlixPageHit | null => {
        if (!page) return null;
        const check = validateFilmeFlixDestination({
          title: cleanName,
          type: opts.type,
          season: s,
          episode: e,
          year: cleanYear || undefined,
          pageUrl: page.url,
          html: page.html,
          expectedSlug,
        });
        // Conteúdo errado (divergência clara): descarta sem cachear como hit.
        return check.ok ? page : null;
      };

      // Candidatos diretos em paralelo (cap 4): a primeira página aceita
      // vence e aborta as demais — sem somar 4,5s por candidato em série.
      const cappedCandidates = directCandidates.slice(0, 4);
      pageHit = await new Promise<FilmeFlixPageHit | null>((resolve) => {
        if (!cappedCandidates.length) return resolve(null);
        let settled = 0;
        let done = false;
        const controllers = cappedCandidates.map(() => new AbortController());
        const onJobAbort = () => controllers.forEach((c) => c.abort());
        if (signal.aborted) onJobAbort();
        else signal.addEventListener("abort", onJobAbort, { once: true });
        const finish = (hit: FilmeFlixPageHit | null) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onJobAbort);
          controllers.forEach((c) => c.abort());
          resolve(hit);
        };
        cappedCandidates.forEach((candidate, index) => {
          fetchPageIfOptions(candidate.url, controllers[index].signal, remainingMs())
            .then((attempt) => {
              noteFailure(attempt.failureKind);
              const accepted = acceptPage(attempt.page, candidate.expectedSlug);
              if (accepted) return finish(accepted);
              if (++settled >= cappedCandidates.length) finish(null);
            })
            .catch(() => {
              noteFailure("transient");
              if (++settled >= cappedCandidates.length) finish(null);
            });
        });
      });

      // Fallback via busca textual quando o slug difere do título TMDB
      if (!pageHit && remainingMs() > 0) {
        const found = await searchFilmeFlixSlug(cleanName, opts.type, opts.year, signal, remainingMs());
        noteFailure(found.failureKind);
        if (found.slug && !slugVariants.includes(found.slug) && remainingMs() > 0) {
          const foundUrl =
            opts.type === "movie"
              ? `${FILMEFLIX_BASE}/filmes/${found.slug}/`
              : `${FILMEFLIX_BASE}/episodios/${found.slug}-${s}x${e}/`;
          const attempt = await fetchPageIfOptions(foundUrl, signal, remainingMs());
          noteFailure(attempt.failureKind);
          pageHit = acceptPage(attempt.page, found.slug);
        }
      }

      if (!pageHit) {
        const kind = sawTransient || remainingMs() <= 0 ? "transient" : "definitive";
        if (kind === "transient") filmeFlixBreaker.recordTransientFailure("filmeflix");
        else filmeFlixBreaker.recordDefinitive("filmeflix");
        const fail = failWith(kind);
        // Invalida qualquer hit positivo anterior (ex.: token morto 401/403).
        resolutionCache.delete(key);
        setBoundedCache(key, fail);
        resolveJob(fail);
        return;
      }

      // Sonda em paralelo por camada de áudio: Dublado PT-BR, depois
      // desconhecido, só então Legendado (AGENTS.md §1.4), mantendo a
      // latência fria ~1.1s (< deadline de 4.5s do playbackHealth).
      const batches = [
        pageHit.options.filter((o) => o.audio === "dub").slice(0, 4),
        pageHit.options.filter((o) => o.audio === "unknown").slice(0, 3),
        pageHit.options.filter((o) => o.audio === "leg").slice(0, 3),
      ];
      for (const batch of batches) {
        if (!batch.length || remainingMs() <= 0) continue;
        // Promise.any por camada: a primeira opção que resolve vence e
        // aborta as irmãs (antes Promise.all esperava a mais lenta da
        // camada). Dentro da mesma camada de áudio, ordem não importa.
        const controllers = batch.map(() => new AbortController());
        const onJobAbort = () => controllers.forEach((c) => c.abort());
        if (signal.aborted) onJobAbort();
        else signal.addEventListener("abort", onJobAbort, { once: true });
        const winner = await Promise.any(
          batch.map(async (option, index) => {
            const m3u8 = await resolveOptionToVidmolyM3u8(
              option, pageHit!.url, controllers[index].signal, deadlineAt
            );
            if (!m3u8) throw new Error("opção sem m3u8");
            return { option, m3u8 };
          })
        ).catch(() => null);
        signal.removeEventListener("abort", onJobAbort);
        controllers.forEach((c) => c.abort());
        if (winner && winner.m3u8) {
          filmeFlixBreaker.recordSuccess("filmeflix");
          const result: FilmeFlixResolution = {
            available: true,
            m3u8: winner.m3u8,
            title: cleanName,
            audio: winner.option.audio === "dub" ? "dub" : "leg",
            ...(winner.option.audio === "unknown" ? { audioUnknown: true } : {}),
            pageUrl: pageHit.url,
            resolvedAt: Date.now(),
          };
          setBoundedCache(key, result);
          resolveJob(result);
          return;
        }
      }

      // Página certa, mas nenhuma opção resolveu (embed/token rotativo,
      // 401/403/404 no ajax/embed): transitório, retry em ≤60s.
      filmeFlixBreaker.recordTransientFailure("filmeflix");
      const fail = failWith("transient");
      resolutionCache.delete(key);
      setBoundedCache(key, fail);
      resolveJob(fail);
    } catch (err) {
      // Aborta requisições pendentes se o job falhar
      abortController.abort();
      rejectJob(err instanceof Error ? err : new Error(String(err)));
    } finally {
      clearTimeout(deadlineTimer);
      if (inFlight.get(key) === jobPromise) inFlight.delete(key);
    }
  })();

  return jobPromise;
}

/**
 * Wrapper HTML same-origin para VidMoly HLS (100% compatível com NetflixPlayerSkin).
 * O <meta name="referrer" content="no-referrer"> garante carregamento direto dos
 * segmentos .ts na CDN vmpx.online com CORS *, consumindo ZERO banda da VPS Oracle.
 */
export function buildFilmeFlixWrapperHtml(
  m3u8Url: string,
  initialTime: number,
  audio: "dub" | "leg"
): string {
  const safeStreamUrl = JSON.stringify(m3u8Url).replace(/</g, "\\u003c");
  const safeSeek = Math.max(0, Math.floor(Number(initialTime) || 0));
  const safeAudio = JSON.stringify(audio);

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>VidMoly HD Player</title>
<style>
  html, body { margin: 0; padding: 0; background: #000; overflow: hidden; width: 100%; height: 100%; }
  #container { width: 100%; height: 100%; position: relative; }
  video { width: 100%; height: 100%; object-fit: contain; }
</style>
</head>
<body>
<div id="container">
  <video id="video" playsinline webkit-playsinline crossorigin="anonymous"></video>
</div>
<script src="/api/byse-hls.js"><\/script>
<script>
(function() {
  var v = document.getElementById("video");
  ${buildPlayerAudioNormalizerScript("v")}
  var streamUrl = ${safeStreamUrl};
  var initialSeek = ${safeSeek};
  var audioMode = ${safeAudio};
  var fatalReported = false;
  var appliedInitial = false;
  var autoPlayInFlight = false;
  var userPaused = false;
  var statusInterval = null;
  var hls = null;

  // Token morto (rede fatal no manifesto/segmentos): avisa o servidor pra
  // derrubar SÓ esta resolução do cache — a próxima abertura re-resolve em
  // vez de reusar o m3u8 morto até o TTL. Beacon best-effort, sem bloquear.
  function invalidateDeadToken() {
    try {
      var url = "/api/filmeflix-invalidate?u=" + encodeURIComponent(streamUrl);
      if (navigator.sendBeacon) navigator.sendBeacon(url);
      else fetch(url, { keepalive: true }).catch(function() {});
    } catch(e) {}
  }

  function reportFatal(reason) {
    if (fatalReported) return;
    fatalReported = true;
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
    try { if (hls) hls.destroy(); } catch(e) {}
    try {
      window.parent.postMessage({
        type: "WATCHPLAY_ERROR",
        reason: reason || "VidMoly: erro fatal na reprodução",
        playerFrameUrl: window.location.href
      }, "*");
    } catch(e) {}
  }

  function autoPlay() {
    if (autoPlayInFlight || userPaused || !v) return;
    autoPlayInFlight = true;
    var p = v.play();
    if (p !== undefined) {
      p.then(function() {
        autoPlayInFlight = false;
      }).catch(function(err) {
        autoPlayInFlight = false;
        if (err && err.name === "AbortError") return;
        v.muted = true;
        v.play().then(function() {
          try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
        }).catch(function() {});
      });
    } else {
      autoPlayInFlight = false;
    }
  }

  function applySeek() {
    if (!appliedInitial && v && v.readyState >= 1 && initialSeek > 0) {
      appliedInitial = true;
      var dur = Number(v.duration) || 0;
      var safeTarget = (dur > 10 && initialSeek >= dur - 5) ? 0 : initialSeek;
      if (hls && Math.abs((v.currentTime || 0) - safeTarget) < 3) return;
      try { v.currentTime = safeTarget; } catch(e) {}
    }
    // Timeout de segurança: se readyState não chegar a 1 em 8s, força seek
    if (!appliedInitial && initialSeek > 0 && !v._seekTimeoutSet) {
      v._seekTimeoutSet = true;
      setTimeout(function() {
        if (!appliedInitial && v && v.readyState >= 1) {
          appliedInitial = true;
          try { v.currentTime = initialSeek; } catch(e) {}
        }
      }, 8000);
    }
  }

  function sendStatus() {
    if (!v || fatalReported) return;
    var dur = v.duration || 0;
    var cur = v.currentTime || 0;
    var bufferedEnd = 0;
    if (v.buffered && v.buffered.length > 0) {
      bufferedEnd = v.buffered.end(v.buffered.length - 1);
    }
    try {
      window.parent.postMessage({
        type: "WATCHPLAY_STATUS",
        currentTime: cur,
        duration: dur,
        paused: !!v.paused,
        buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
        muted: !!v.muted,
        volume: typeof v.volume === "number" ? v.volume : 1,
        buffered: bufferedEnd,
        playbackRate: v.playbackRate || 1,
        readyState: v.readyState || 0,
        audioMode: audioMode
      }, "*");
    } catch(e) {}
  }

  statusInterval = setInterval(sendStatus, 300);

  v.addEventListener("loadedmetadata", applySeek);
  v.addEventListener("canplay", function() {
    applySeek();
    if (!userPaused && v.paused) {
      autoPlay();
    }
  });
  v.addEventListener("play", function() {
    applySeek();
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PLAYING" }, "*"); } catch(e) {}
  });
  v.addEventListener("pause", function() {
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PAUSED" }, "*"); } catch(e) {}
  });
  v.addEventListener("ended", function() {
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*"); } catch(e) {}
  });
  v.addEventListener("error", function() {
    if (hls) return;
    reportFatal("VidMoly: erro de mídia no elemento de vídeo");
  });

  window.addEventListener("message", function(event) {
    if (event.source !== window.parent || !event.data) return;
    var d = event.data;
    if (d.type === "PAUSE" && v) { userPaused = true; v.pause(); sendStatus(); }
    if (d.type === "PLAY" && v) {
      userPaused = false;
      v.play().then(sendStatus).catch(function(err) {
        if (err && err.name === "NotAllowedError") {
          v.muted = true;
          v.play().then(function() {
            try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
            sendStatus();
          }).catch(function() {});
        }
      });
    }
    if (d.type === "TOGGLE_PLAY" && v) {
      if (v.paused) {
        userPaused = false;
        v.play().then(sendStatus).catch(function(err) {
          if (err && err.name === "NotAllowedError") {
            v.muted = true;
            v.play().then(function() {
              try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
              sendStatus();
            }).catch(function() {});
          }
        });
      } else {
        userPaused = true;
        v.pause();
        sendStatus();
      }
    }
    if (d.type === "SEEK" && v && typeof d.targetTime === "number") {
      if (v.readyState >= 1) { v.currentTime = d.targetTime; sendStatus(); }
      else { initialSeek = d.targetTime; appliedInitial = false; }
    }
    if (d.type === "SEEK_ABSOLUTE" && v && typeof d.time === "number") {
      if (v.readyState >= 1) {
        v.currentTime = d.time;
        if (d.resumePlay && v.paused && !userPaused) { v.play().catch(function() {}); }
        sendStatus();
      } else {
        initialSeek = d.time;
        appliedInitial = false;
      }
    }
    if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number") {
      v.currentTime = Math.max(0, v.currentTime + d.seconds);
      if (d.resumePlay && v.paused && !userPaused) { v.play().catch(function() {}); }
      sendStatus();
    }
    if (d.type === "SKIP_INTRO" && v) {
      var secIntro = typeof d.seconds === "number" ? d.seconds : 40;
      v.currentTime = Math.max(0, Math.min(v.currentTime + secIntro, (v.duration || 99999) - 5));
      sendStatus();
    }
    if (d.type === "MUTE" && v) { v.muted = true; sendStatus(); }
    if (d.type === "UNMUTE" && v) { v.muted = false; sendStatus(); }
    if (d.type === "SET_VOLUME" && v && typeof d.volume === "number") {
      v.volume = Math.max(0, Math.min(1, d.volume));
      if (d.volume > 0) v.muted = false;
      sendStatus();
    }
    if (d.type === "SET_MUTED" && v) { v.muted = !!d.muted; sendStatus(); }
    if (d.type === "SET_PLAYBACK_RATE" && v) {
      var rate = typeof d.rate === "number" ? d.rate : d.playbackRate;
      if (typeof rate === "number") { v.playbackRate = rate; sendStatus(); }
    }
    if (d.type === "REQUEST_STATUS") { sendStatus(); }
  });

  if (window.Hls && window.Hls.isSupported()) {
    hls = new window.Hls({
      enableWorker: true,
      startPosition: initialSeek > 0 ? initialSeek : -1,
      manifestLoadingTimeOut: 10000,
      levelLoadingTimeOut: 10000,
      fragLoadingTimeOut: 20000
    });
    hls.loadSource(streamUrl);
    hls.attachMedia(v);
    hls.on(window.Hls.Events.MANIFEST_PARSED, function() {
      if (!userPaused) { autoPlay(); }
    });
    hls.on(window.Hls.Events.ERROR, function(event, data) {
      if (!data || !data.fatal) return;
      var details = data.details || "";
      switch (data.type) {
        case window.Hls.ErrorTypes.NETWORK_ERROR:
          // Exponential backoff: max 3 retries, 1s, 2s, 4s
          var netRetry = hls._netRetryCount || 0;
          if (v.currentTime > 0 && netRetry < 3) {
            hls._netRetryCount = netRetry + 1;
            var delay = Math.min(1000 * Math.pow(2, netRetry), 8000);
            setTimeout(function() {
              try { hls.startLoad(Math.floor(v.currentTime)); } catch(e) {}
            }, delay);
            break;
          }
          invalidateDeadToken();
          reportFatal("VidMoly HLS rede: " + details);
          break;
        case window.Hls.ErrorTypes.MEDIA_ERROR:
          // Media error recovery with max 2 retries
          var mediaRetry = hls._mediaRetryCount || 0;
          if (mediaRetry < 2) {
            hls._mediaRetryCount = mediaRetry + 1;
            try { hls.recoverMediaError(); } catch(e) {}
            break;
          }
          reportFatal("VidMoly HLS mídia fatal: " + details);
          break;
        default:
          reportFatal("VidMoly HLS fatal: " + details);
          break;
      }
    });
    hls.on(window.Hls.Events.FRAG_LOADED, function() {
      if (hls) { hls._netRetryCount = 0; hls._mediaRetryCount = 0; }
    });
  } else if (v.canPlayType && v.canPlayType("application/vnd.apple.mpegurl")) {
    v.src = streamUrl;
    v.load();
    autoPlay();
  } else {
    reportFatal("VidMoly: HLS não suportado neste navegador");
  }
})();
<\/script>
</body>
</html>`;
}
