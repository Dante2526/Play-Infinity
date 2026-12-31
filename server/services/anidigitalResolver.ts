/**
 * ============================================================================
 * PLAY INFINITY — RESOLVER DO CATALOGO ANIMESDIGITAL (anime FHD HLS)
 * ============================================================================
 *
 * Engenharia reversa de animesdigital.org (02/11/2026):
 *
 *   (1) BUSCA:      POST /func/listanime  (token data-secury raspado de
 *                   qualquer pagina de listagem; ~19k itens indexados)
 *   (2) EPISODIO:   GET  /video/a/<id>/   → iframe player1 com
 *                   api.anivideo.net/videohls.php?d=<m3u8-CDN>
 *   (3) SERIE:      GET  /anime/a/<slug>  → 301 → /anime/b/<slug-obf>
 *                   com paginacao /page/N/ (~50 eps/pagina, mais novos
 *                   primeiro) — usado como fallback quando a busca nao
 *                   devolve o episodio exato.
 *   (4) MANIFESTO:  GET  direto na CDN (sem Referer!) —
 *                   series: cdn-sXX.mywallpaper-4k-image.net
 *                   filmes: cdn-svXX.maximaimg.online
 *                   Segmentos disfarçados de .webp (na real MPEG-TS) com
 *                   CORS access-control-allow-origin:* — o hls.js baixa
 *                   direto da CDN, ZERO banda de video na VPS.
 *
 * DECISAO DE ARQUITETURA (ADR-0004): so o MANIFESTO passa pelo nosso
 * /api/anidigital-stream (com assinatura HMAC + allowlist de host), e o
 * rewrite apenas converte segmentos relativos em ABSOLUTOS na CDN. O proxy
 * de segmento do Saimo existe porque o CDN FirePlayer exige Referer — o
 * CDN do animesdigital nao exige nada.
 */
import { HLS_PLAYER_ASSET_URL } from "../utils/playerAssets";

import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { SCRUB_CAPTURE_SCRIPT } from "./scrubCaptureScript";
import {
  classifyHttpFailureStatus,
  negativeCacheTtlMs,
  readTextWithCap,
  wrapResponseBodyWithTimeout,
  type HttpFailureKind,
} from "../utils/httpSecurity";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { ABR_ESTIMATE_EXPRESSION } from "../utils/playerAbr";
import { getAnidigitalStore } from "./anidigitalSqliteStore";
import { createSharedFileCache } from "./sharedFileCache";
import { createProviderCircuitBreaker } from "./providerCircuitBreaker";

// Corpo upstream com teto: excedeu lança (transitório p/ os catch dos
// chamadores) em vez de baixar HTML gigante sem limite na VPS de 1GB.
async function readUpstreamTextWithCap(res: Response, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const { text, exceeded } = await readTextWithCap(res, maxBytes);
  if (exceeded) throw new Error("upstream_body_too_large");
  return text;
}


/** Contexto de deadline/abort propagado por todas as fases da resolução. */
interface ResolveCtx {
  signal?: AbortSignal;
  deadlineAt: number;
}
const remainingMs = (ctx: ResolveCtx, cap: number) =>
  Math.max(1, Math.min(cap, ctx.deadlineAt - Date.now()));

export const ANIDIGITAL_BASE = "https://animesdigital.org";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** CDNs homologadas do animesdigital (series cdn-sXX / filmes cdn-svXX). */
const ANIDIGITAL_CDN_HOST_PATTERNS: RegExp[] = [
  /^cdn-s\d+\.mywallpaper-4k-image\.net$/i,
  /^cdn-sv\d+\.maximaimg\.online$/i,
];

export function isAnidigitalCdnUrl(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return ANIDIGITAL_CDN_HOST_PATTERNS.some((p) => p.test(host));
  } catch {
    return false;
  }
}

/** Normaliza titulo para comparacao (sem acentos, sem pontuacao, lowercase). */
export function normalizeAnidigitalTitle(t?: string): string {
  if (!t || typeof t !== "string") return "";
  return t
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Remove sufixo de audio/episodio do titulo de resultado ("One Piece Dublado Episódio 12" → "One Piece"). */
export function stripEpisodeSuffix(title: string): string {
  return title
    .replace(/\s*(?:dublado|legendado)\s*(?:epis[oó]dio\s*\d+)?\s*$/i, "")
    .replace(/\s*epis[oó]dio\s*\d+\s*$/i, "")
    .replace(/\s*ova\s+filme.*$/i, "")
    .trim();
}

/**
 * Deriva o slug de série/filme do site a partir do título TMDB.
 * "Tank Chair" → "tank-chair"; "One Piece (Dublado)" → "one-piece".
 * O site atende /anime/a/<slug> (leg) e /anime/a/<slug>-dublado (dub).
 */
export function slugifyAnidigitalTitle(title: string): string {
  return normalizeAnidigitalTitle(title)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
}

/** Compatibilidade de títulos normalizados; metadado ausente nunca diverge. */
export function anidigitalTitlesCompatible(requested: string, candidate: string): boolean {
  const a = normalizeAnidigitalTitle(stripEpisodeSuffix(requested || ""));
  const b = normalizeAnidigitalTitle(stripEpisodeSuffix(candidate || ""));
  if (!a || !b) return true;
  if (a === b) return true;
  if (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `)) return true;
  const aTokens = new Set(a.split(" ").filter(Boolean));
  const bTokens = new Set(b.split(" ").filter(Boolean));
  const shared = [...aTokens].filter((t) => bTokens.has(t)).length;
  const union = new Set([...aTokens, ...bTokens]).size;
  return union > 0 && shared / union >= 0.5;
}

/** Título da página (og:title → title → heading principal), ou "" se ausente. */
export function extractAnidigitalPageTitle(html?: string): string {
  if (!html) return "";
  const raw =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ||
    html.match(/<(?:h1)[^>]*>([\s\S]*?)<\/(?:h1)>/i)?.[1]?.replace(/<[^>]+>/g, " ") ||
    "";
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/\banimesdigital\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface AnidigitalDestinationInput {
  title: string;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  year?: string | number;
  /** URL final (pós-redirect) da página candidata. */
  pageUrl?: string;
  html?: string;
  /** Slug esperado da série/filme (sem sufixo -dublado), se houver. */
  expectedSlug?: string;
  /** Título do item de episódio encontrado (ex.: "One Piece Episódio 12"). */
  itemTitle?: string;
}

export interface AnidigitalDestinationCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Valida o destino antes de aceitar/cachear: só rejeita divergência CLARA
 * de episódio (título do item), ano (título da página, tolerância de 1
 * ano) ou título (quando título da página/item E slug final divergem —
 * slug obfuscado /anime/b/<hash> não corrobora nem condena). Metadado
 * ausente nunca rejeita.
 */
export function validateAnidigitalDestination(
  input: AnidigitalDestinationInput
): AnidigitalDestinationCheck {
  if (input.type === "tv" && input.itemTitle) {
    const ep = input.itemTitle.match(/epis[oó]dio\s*(\d+)/i);
    const wanted = Math.max(1, Number(input.episode) || 1);
    if (ep && Number(ep[1]) !== wanted) {
      return { ok: false, reason: "episodio-divergente-item" };
    }
  }

  const pageTitle = extractAnidigitalPageTitle(input.html);
  const wantedYear = Number(String(input.year || "").replace(/[^0-9]/g, "").slice(0, 4)) || 0;
  if (wantedYear && pageTitle) {
    const titleYear = Number(pageTitle.match(/\(((?:19|20)\d{2})\)/)?.[1] || 0);
    if (titleYear && Math.abs(titleYear - wantedYear) > 1) {
      return { ok: false, reason: "ano-divergente" };
    }
  }

  let slugCorroborates = false;
  if (input.pageUrl && input.expectedSlug) {
    try {
      const segments = new URL(input.pageUrl).pathname.toLowerCase().split("/").filter(Boolean);
      const last = segments[segments.length - 1] || "";
      const isObfuscated = segments.includes("b") && segments.includes("anime");
      const slugBase = last.replace(/-dublado$/, "").replace(/-legendado$/, "");
      slugCorroborates =
        !isObfuscated &&
        (slugBase === input.expectedSlug ||
          anidigitalTitlesCompatible(input.title, slugBase.replace(/-/g, " ")));
      // Slug final legível e claramente de outra obra + título da página
      // também divergente = conteúdo errado. Um sinal só não rejeita.
      if (
        !isObfuscated &&
        slugBase &&
        !slugCorroborates &&
        pageTitle &&
        !anidigitalTitlesCompatible(input.title, pageTitle)
      ) {
        return { ok: false, reason: "titulo-divergente" };
      }
    } catch {
      /* URL inválida: sem metadado, não rejeita */
    }
  }

  if (
    input.itemTitle &&
    !slugCorroborates &&
    !anidigitalTitlesCompatible(input.title, input.itemTitle)
  ) {
    return { ok: false, reason: "titulo-divergente-item" };
  }

  return { ok: true };
}

/**
 * URL de stream do catálogo SQLite só é servida se for HTTPS, de CDN
 * homologada, manifesto .m3u8 e fora da blacklist. (Não há timestamp por
 * item no DB — só scraped_at/built_at globais em `meta`; ver abaixo.)
 */
export function isValidAnidigitalCatalogStreamUrl(url?: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      isAnidigitalCdnUrl(url) &&
      !isServerBlacklisted(url) &&
      /\.m3u8$/i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Idade do catálogo a partir de meta.scraped_at/built_at
 * ("YYYY-MM-DD HH:mm:ss" ou ISO). null = sem timestamp confiável.
 */
export function anidigitalCatalogAgeMs(
  scrapedAt: string | null | undefined,
  now: number = Date.now()
): number | null {
  if (!scrapedAt || typeof scrapedAt !== "string") return null;
  const normalized = scrapedAt.trim().replace(" ", "T");
  const ts = Date.parse(normalized);
  if (!Number.isFinite(ts)) return null;
  const age = now - ts;
  return age >= 0 ? age : null;
}

/** Catálogo velho demais p/ servir hit sem revalidar no site (pura). */
export function isAnidigitalCatalogStale(
  scrapedAt: string | null | undefined,
  now: number = Date.now(),
  maxAgeMs: number = ANIDIGITAL_CATALOG_MAX_AGE_MS
): boolean {
  const age = anidigitalCatalogAgeMs(scrapedAt, now);
  return age !== null && age > maxAgeMs;
}

export interface AnidigitalSearchResult {
  url: string;
  title: string;
  episode?: number;
  audio: "dub" | "leg";
}

export type AnidigitalFailureKind = HttpFailureKind;

export interface AnidigitalIdentity {
  name: string;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  audio: "dub" | "leg";
  tmdbId?: number;
}

export interface AnidigitalResolution {
  m3u8?: string;
  title?: string;
  audio: "dub" | "leg";
  dub: boolean;
  leg: boolean;
  resolvedAt: number;
  /** Só em falha: transitória (≤60s de cache) vs definitiva. */
  failureKind?: AnidigitalFailureKind;
}

// ── Cache (mesma filosofia do byse: dedupe de resolucoes em voo) ──
const RESOLVE_TTL_OK = 6 * 60 * 60 * 1000; // 6h para resolucoes positivas
const RESOLVE_TTL_FAIL = 20 * 60 * 1000; // 20min só p/ negativa definitiva
const RESOLVE_TTL_FAIL_TRANSIENT = 60 * 1000; // transitória: no máx. 60s
const TOKEN_TTL = 45 * 60 * 1000;
/** Catálogo SQLite mais velho que isso é revalidado via live search antes de servir. */
export const ANIDIGITAL_CATALOG_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

/** TTL do cache negativo conforme o tipo de falha (pura, testável). */
export function anidigitalNegativeCacheTtlMs(kind: AnidigitalFailureKind | undefined): number {
  return negativeCacheTtlMs(kind, RESOLVE_TTL_FAIL, RESOLVE_TTL_FAIL_TRANSIENT);
}

export { classifyHttpFailureStatus as classifyAnidigitalFailureStatus };

// Resolução compartilhada entre workers PM2 (arquivo atômico).
const resolutionShared = createSharedFileCache<AnidigitalResolution>({
  name: "anidigital-resolve-cache.json",
  maxEntries: 1000,
  validate: (value): value is AnidigitalResolution => {
    const v = value as AnidigitalResolution | null;
    return !!v && typeof v === "object" && typeof v.resolvedAt === "number";
  },
});
const resolutionCache = {
  get: (key: string) => resolutionShared.get(key),
  set: (key: string, value: AnidigitalResolution) =>
    resolutionShared.set(key, value, value.resolvedAt + RESOLVE_TTL_OK),
  delete: (key: string) => resolutionShared.delete(key),
  clear: () => resolutionShared.clear(),
  keys: () => resolutionShared.keys(),
};
// URLs provadas mortas (manifesto/segmento 401/403/404/410): bloqueiam o
// hit do catálogo SQLite e a resolução cacheada por 10min, nos dois
// workers. Re-resolução live que devolve a mesma URL limpa a marca (o
// site acabou de entregá-la de novo).
const deadUrlShared = createSharedFileCache<number>({
  name: "anidigital-dead-urls.json",
  maxEntries: 1000,
  validate: (value): value is number => typeof value === "number",
});
const ANIDIGITAL_DEAD_TTL_MS = 10 * 60 * 1000;
export function isAnidigitalUrlDead(url: string): boolean {
  const until = deadUrlShared.get(url);
  return typeof until === "number" && until > Date.now();
}
// Identidade por m3u8 (p/ proxy re-resolver manifesto morto): o hit do
// catálogo SQLite não passa pelo cache de resolução, então o mapa é a
// única ponte URL -> título/episódio/áudio.
const identityByUrlShared = createSharedFileCache<AnidigitalIdentity>({
  name: "anidigital-identity-by-url.json",
  maxEntries: 1000,
  validate: (value): value is AnidigitalIdentity =>
    !!value && typeof value === "object" && typeof (value as AnidigitalIdentity).name === "string",
});
const anidigitalBreaker = createProviderCircuitBreaker();
const inFlight = new Map<string, Promise<AnidigitalResolution>>();

let tokenCache: { token: string; at: number } | null = null;
let tokenInFlight: Promise<string> | null = null;

/** Limpa caches (resoluções + token de busca + marcas de URL morta). */
export function clearAnidigitalCache(): void {
  resolutionCache.clear();
  deadUrlShared.clear();
  inFlight.clear();
  tokenCache = null;
  anidigitalBreaker.reset();
}

/**
 * Token/URL provado morto no proxy (manifesto/segmento 401/403/404/410):
 * derruba as resoluções cacheadas com esse m3u8 (ou mesma pasta) e marca
 * a URL como morta pra o hit do catálogo SQLite não ressuscitá-la.
 * Retorna quantas resoluções caíram.
 */
export function invalidateAnidigitalByMediaUrl(mediaUrl: string, status?: number): number {
  return invalidateAnidigitalIdentitiesByMediaUrl(mediaUrl, status).removed;
}

/** Como acima + identidade p/ o proxy re-resolver e servir o novo. */
export function invalidateAnidigitalIdentitiesByMediaUrl(
  mediaUrl: string,
  status?: number,
): { removed: number; identity: AnidigitalIdentity | null } {
  if (status !== undefined && ![401, 403, 404, 410].includes(status)) return { removed: 0, identity: null };
  const target = String(mediaUrl || "").trim();
  if (!target) return { removed: 0, identity: null };
  let targetUrl: URL | null = null;
  try { targetUrl = new URL(target); } catch { return { removed: 0, identity: null }; }
  const identity = identityByUrlShared.get(target) || null;
  deadUrlShared.set(target, Date.now() + ANIDIGITAL_DEAD_TTL_MS, Date.now() + ANIDIGITAL_DEAD_TTL_MS);
  let removed = 0;
  for (const key of [...resolutionCache.keys()]) {
    const cached = resolutionCache.get(key);
    if (!cached?.m3u8) continue;
    let match = cached.m3u8 === target;
    if (!match) {
      try {
        const cachedUrl = new URL(cached.m3u8);
        const dir = cachedUrl.pathname.slice(0, cachedUrl.pathname.lastIndexOf("/") + 1);
        match = cachedUrl.origin === targetUrl.origin && dir.length > 1 &&
          targetUrl.pathname.startsWith(dir);
      } catch { match = false; }
    }
    if (match) {
      // A pasta morta também marca o m3u8 cacheado (segmento ≠ manifesto).
      deadUrlShared.set(cached.m3u8, Date.now() + ANIDIGITAL_DEAD_TTL_MS, Date.now() + ANIDIGITAL_DEAD_TTL_MS);
      resolutionCache.delete(key);
      removed++;
    }
  }
  return { removed, identity };
}

/** Invalida o token de busca cacheado (ex.: 401/403 = token morto). */
export function invalidateAnidigitalSearchToken(): void {
  tokenCache = null;
}

/**
 * Fetch com deadline TOTAL (headers + leitura do corpo): o timer só é
 * limpo quando o corpo termina/é cancelado. O signal externo é COMBINADO
 * com o do timeout (antes, signal externo anulava o timeout).
 */
function fetchWithTimeout(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { timeoutMs = 12000, signal: outerSignal, ...rest } = init;
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (outerSignal?.aborted) controller.abort();
  else outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  const release = () => {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  };
  return (async (): Promise<Response> => {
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
        try { await res.body?.cancel?.(); } catch {}
        controller.abort();
        release();
        const err = new Error("Anidigital: tempo limite excedido.");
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
  })();
}

/** Raspagem do token de busca (data-secury) de uma pagina de listagem. */
export async function getAnidigitalSearchToken(force = false, deadlineAt?: number): Promise<string> {
  if (!force && tokenCache && Date.now() - tokenCache.at < TOKEN_TTL) {
    return tokenCache.token;
  }
  if (tokenInFlight) {
    if (!force) return tokenInFlight;
    // force não retorna o token em voo: aguarda e raspa um novo (sem loop).
    await tokenInFlight.catch(() => undefined);
    if (tokenInFlight) return tokenInFlight;
  }
  const job = (async (): Promise<string> => {
    const budget = deadlineAt ? Math.max(2000, Math.min(10000, deadlineAt - Date.now())) : 10000;
    const res = await fetchWithTimeout(`${ANIDIGITAL_BASE}/animes-legendados-online001`, { timeoutMs: budget });
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      throw new Error(`Anidigital: listagem HTTP ${res.status}`);
    }
    const html = await readUpstreamTextWithCap(res);
    const m = html.match(/data-secury="([a-f0-9]{6,32})"/);
    if (!m) throw new Error("Anidigital: token data-secury não encontrado");
    tokenCache = { token: m[1], at: Date.now() };
    return m[1];
  })().finally(() => {
    if (tokenInFlight === job) tokenInFlight = null;
  });
  tokenInFlight = job;
  return job;
}

/**
 * Busca de episodios/titulos no endpoint /func/listanime.
 * Cada resultado é um HTML de card; extraimos href + titulo.
 */
export async function searchAnidigital(query: string, limit = 30, ctx?: ResolveCtx): Promise<AnidigitalSearchResult[]> {
  // Token morto (401/403): invalida, raspa token novo e tenta UMA vez.
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getAnidigitalSearchToken(attempt > 0, ctx?.deadlineAt);
    const body = new URLSearchParams({
      token,
      pagina: "1",
      search: query,
      limit: String(limit),
      type: "lista",
      filters: "",
    });
    const res = await fetchWithTimeout(`${ANIDIGITAL_BASE}/func/listanime`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        Referer: `${ANIDIGITAL_BASE}/animes-legendados-online001`,
        Origin: ANIDIGITAL_BASE,
      },
      body: body.toString(),
      timeoutMs: ctx ? remainingMs(ctx, 12000) : 12000,
      signal: ctx?.signal,
    });
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        invalidateAnidigitalSearchToken();
        continue;
      }
      throw new Error(`Anidigital: busca HTTP ${res.status}`);
    }
    const data = (await res.json()) as { results?: string[] };
    const out: AnidigitalSearchResult[] = [];
    for (const cardHtml of data.results || []) {
      const href = cardHtml.match(/href="(https:\\?\/\\?\/animesdigital\.org\\?\/video\\?\/a\\?\/[0-9a-z]+\\?\/?)"/);
      const title = cardHtml.match(/title_anime">([^<]+)</);
      if (!href || !title) continue;
      const url = href[1].replace(/\\/g, "");
      const rawTitle = title[1].replace(/\\/g, "");
      const epMatch = rawTitle.match(/epis[oó]dio\s*(\d+)/i);
      out.push({
        url,
        title: rawTitle,
        episode: epMatch ? Number(epMatch[1]) : undefined,
        // Sem "dublado" explícito nunca rotula dub (desconhecido → leg).
        audio: /dublado/i.test(rawTitle) ? "dub" : "leg",
      });
    }
    return out;
  }
  throw new Error("Anidigital: busca falhou após renovar o token");
}

/**
 * Extrai o m3u8 do CDN a partir do HTML da pagina /video/a/<id>/.
 * Player1 (FHD) = iframe api.anivideo.net/videohls.php?d=<m3u8>.
 * O player2 (backup blogspot) é ignorado — nao é HLS.
 */
export function extractM3u8FromEpisodeHtml(html: string): string | null {
  const m = html.match(/videohls\.php\?d=([^&"]+)/);
  if (m) {
    let raw = m[1];
    try {
      raw = decodeURIComponent(raw);
    } catch {
      /* URL ja decodificada */
    }
    raw = raw.replace(/&amp;/g, "&").trim();
    if (/^https?:\/\//i.test(raw)) return raw;
  }
  // Formato JWPlayer direto / JSON escapado (ex.: api.anivideo.net/cdn/v1.*)
  const unescaped = html.replace(/\\\//g, "/");
  for (const cand of unescaped.matchAll(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/gi)) {
    const u = cand[0].replace(/&amp;/g, "&").trim();
    if (isAnidigitalCdnUrl(u) && !isServerBlacklisted(u)) return u;
  }
  return null;
}

/** Extrai URL do novo player iframe `api.anivideo.net/cdn/v1.<token>` de lançamentos recentes. */
export function extractAnivideoV1IframeUrl(html: string): string | null {
  const m = html.match(/<iframe[^>]+src=["'](https:\/\/api\.anivideo\.net\/cdn\/v1\.[^"']+)["']/i);
  return m ? m[1].replace(/&amp;/g, "&").trim() : null;
}

/** Busca o link da serie (/anime/a/<slug> ou /anime/b/<slug-obf>) dentro da pagina do episodio. */
export function extractSeriesLinkFromEpisodeHtml(html: string): string | null {
  const m = html.match(/href="(https?:\/\/animesdigital\.org\/anime\/[ab]\/[a-z0-9-]+)"/i);
  return m ? m[1] : null;
}

async function fetchEpisodeStreamUrl(
  episodeUrl: string,
  ctx?: ResolveCtx
): Promise<{ m3u8: string | null; failureKind: AnidigitalFailureKind }> {
  let res: Response;
  try {
    res = await fetchWithTimeout(episodeUrl, {
      timeoutMs: ctx ? remainingMs(ctx, 8000) : 8000,
      signal: ctx?.signal,
    });
  } catch {
    return { m3u8: null, failureKind: "transient" };
  }
  if (!res.ok) {
    try { await res.body?.cancel?.(); } catch {}
    return { m3u8: null, failureKind: classifyHttpFailureStatus(res.status) };
  }
  let html: string;
  try {
    html = await readUpstreamTextWithCap(res);
  } catch {
    return { m3u8: null, failureKind: "transient" };
  }
  let m3u8 = extractM3u8FromEpisodeHtml(html);
  if (!m3u8) {
    const v1Iframe = extractAnivideoV1IframeUrl(html);
    if (v1Iframe) {
      const v1Res = await fetchWithTimeout(v1Iframe, {
        timeoutMs: ctx ? remainingMs(ctx, 6000) : 6000,
        signal: ctx?.signal,
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "pt-BR,pt;q=0.9",
          Referer: `${ANIDIGITAL_BASE}/`,
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }).catch(() => null);
      if (v1Res && v1Res.ok) {
        const v1Html = await readUpstreamTextWithCap(v1Res).catch(() => "");
        m3u8 = extractM3u8FromEpisodeHtml(v1Html);
      } else if (v1Res) {
        try { await v1Res.body?.cancel?.(); } catch {}
      }
    }
  }
  // Página do episódio existe mas sem m3u8 válido: pode ser player
  // trocado/token rotativo — transitório (retry em ≤60s).
  if (!m3u8 || !isAnidigitalCdnUrl(m3u8) || isServerBlacklisted(m3u8)) {
    return { m3u8: null, failureKind: "transient" };
  }
  return { m3u8, failureKind: "definitive" };
}

/**
 * Procura o episodio alvo na pagina (ou paginacao) de uma serie.
 * `page1Html` opcional evita refazer o GET quando o chamador ja tem o HTML
 * (probe de slug). Eps mais recentes primeiro; a pagina do alvo é estimada
 * pela ULTIMA pagina da paginacao.
 */
async function resolveViaSeriesPage(
  seriesLink: string,
  targetEpisode: number,
  page1Html?: string,
  expectedTitle?: string,
  ctx?: ResolveCtx
): Promise<{ hit: { m3u8: string; title: string } | null; failureKind: AnidigitalFailureKind }> {
  let sawTransient = false;
  const html =
    page1Html !== undefined
      ? page1Html
      : await (async () => {
          try {
            const res = await fetchWithTimeout(seriesLink, {
              headers: { Referer: ANIDIGITAL_BASE },
              timeoutMs: ctx ? remainingMs(ctx, 12000) : 12000,
              redirect: "follow",
              signal: ctx?.signal,
            });
            if (!res.ok) {
              sawTransient = classifyHttpFailureStatus(res.status) === "transient";
              try { await res.body?.cancel?.(); } catch {}
              return "";
            }
            return await readUpstreamTextWithCap(res);
          } catch {
            sawTransient = true;
            return "";
          }
        })();
  if (!html) return { hit: null, failureKind: sawTransient ? "transient" : "definitive" };

  // Paginacao: <li><a href=".../page/25/">25</a></li> — ultimo numero = total
  const pageNumbers = [...html.matchAll(/\/page\/(\d+)\/"/g)].map((m) => Number(m[1]));
  const lastPage = pageNumbers.length ? Math.max(...pageNumbers) : 1;

  // Abas de episodios na pagina (itens_ep): href + "Episódio N"
  const parseItems = (pageHtml: string) =>
    [...pageHtml.matchAll(
      /href="(https:\/\/animesdigital\.org\/video\/a\/[0-9a-z]+\/?)"(?:(?!<\/a>)[\s\S]){0,1400}?title_anime">([^<]+)</g
    )].map((m) => ({ url: m[1], title: m[2] }));

  const episodesOnPage = parseItems(html);

  const base = seriesLink.replace(/\/$/, "");
  const pagesToTry = new Set<number>([1, lastPage]);

  // Estimativa: ~45 eps/pagina, mais novos primeiro. Ep baixo → pagina alta.
  if (lastPage > 1) {
    const epsPerPage = Math.max(20, Math.ceil((episodesOnPage.length > 3 ? episodesOnPage.length * lastPage : 45 * lastPage) / lastPage));
    const estimated = Math.max(1, Math.min(lastPage, lastPage - Math.floor((targetEpisode - 1) / epsPerPage)));
    pagesToTry.add(estimated);
    pagesToTry.add(Math.max(1, estimated - 1));
    pagesToTry.add(Math.min(lastPage, estimated + 1));
  }

  const findHit = (pageHtml: string) =>
    parseItems(pageHtml).find((m) => {
      const ep = m.title.match(/epis[oó]dio\s*(\d+)/i);
      if (!ep || Number(ep[1]) !== targetEpisode) return false;
      // Item de outra série na página (conteúdo errado): ignora.
      if (expectedTitle && !anidigitalTitlesCompatible(expectedTitle, m.title)) return false;
      return true;
    });
  const tryPage = async (pageHtml: string) => {
    if (!pageHtml) return null;
    const hit = findHit(pageHtml);
    if (!hit) return null;
    const ep = await fetchEpisodeStreamUrl(hit.url, ctx);
    if (ep.m3u8) return { m3u8: ep.m3u8, title: hit.title };
    if (ep.failureKind === "transient") sawTransient = true;
    return null;
  };

  // Página 1 primeiro (episódio recente não paga as outras páginas); as
  // demais candidatas vão em paralelo (cap 5) dividindo o deadline, com
  // avaliação na ordem de prioridade original.
  const page1Hit = await tryPage(html);
  if (page1Hit) return { hit: page1Hit, failureKind: "definitive" };
  const pageList = [...pagesToTry].filter((page) => page !== 1).slice(0, 4);
  const pageHtmls = await Promise.all(
    pageList.map(async (page) => {
      try {
        const r = await fetchWithTimeout(`${base}/page/${page}/`, {
          headers: { Referer: base },
          timeoutMs: ctx ? remainingMs(ctx, 12000) : 12000,
          signal: ctx?.signal,
        });
        if (!r.ok) {
          if (classifyHttpFailureStatus(r.status) === "transient") sawTransient = true;
          try { await r.body?.cancel?.(); } catch {}
          return "";
        }
        return await readUpstreamTextWithCap(r);
      } catch {
        sawTransient = true;
        return "";
      }
    })
  );
  for (const pageHtml of pageHtmls) {
    const hit = await tryPage(pageHtml);
    if (hit) return { hit, failureKind: "definitive" };
  }
  // Episódio ausente nas páginas sondadas = definitivo; erro de rede/5xx
  // em qualquer sonda = transitório.
  return { hit: null, failureKind: sawTransient ? "transient" : "definitive" };
}

/**
 * Mapa de arcos contínuos para animes cuja numeração no TMDB fica toda dentro
 * da Temporada 1 (ex.: Tokyo Revengers S1E1..E60), mas o AnimesDigital divide
 * em páginas separadas por arco (cada arco reiniciando no Episódio 01).
 * Sempre tenta `<slug>-dublado` primeiro e cai para `<slug>` (legendado).
 */
const CONTINUOUS_ANIME_ARCS: Record<string, Array<{ start: number; end: number; slug: string }>> = {
  "tokyo-revengers": [
    { start: 1, end: 24, slug: "tokyo-revengers" },
    { start: 25, end: 37, slug: "tokyo-revengers-seiya-kessen-hen" },
    { start: 38, end: 50, slug: "tokyo-revengers-tenjiku-hen" },
    { start: 51, end: 74, slug: "tokyo-revengers-santen-sensou-hen" },
  ],
};

/**
 * Probe direto por slug — contorna o indice de busca DEFAStado do site
 * (titulos recentes nao retornam resultado no /func/listanime; o endpoint
 * responde o JSON de erro no_verify_nonce em vez de lista vazia).
 * Series: /anime/a/<slug> (leg) e /anime/a/<slug>-dublado (dub).
 * Filmes: /filme/<slug>.
 */
async function resolveViaSlugProbe(
  slug: string,
  opts: {
    type: "movie" | "tv";
    season?: number;
    episode: number;
    audio: "dub" | "leg";
    name?: string;
    year?: string | number;
  },
  ctx?: ResolveCtx
): Promise<{
  hit: { m3u8: string; title: string; audio: "dub" | "leg" } | null;
  failureKind: AnidigitalFailureKind;
}> {
  if (!slug) return { hit: null, failureKind: "definitive" };

  const tryPaths: Array<{ url: string; audio: "dub" | "leg" }> = [];
  const s = Math.max(1, opts.season || 1);
  let targetEpisode = opts.episode;
  let effectiveSlug = slug;

  if (opts.type === "tv" && s === 1 && CONTINUOUS_ANIME_ARCS[slug]) {
    const arc = CONTINUOUS_ANIME_ARCS[slug].find((a) => opts.episode >= a.start && opts.episode <= a.end);
    if (arc) {
      effectiveSlug = arc.slug;
      targetEpisode = opts.episode - arc.start + 1;
    }
  }

  if (opts.type === "movie") {
    tryPaths.push({ url: `${ANIDIGITAL_BASE}/filme/${effectiveSlug}`, audio: opts.audio });
  } else if (s >= 2) {
    // Temporadas 2+: sonda apenas slugs dedicados da temporada (nunca o slug base da T1,
    // para evitar retornar T1:E1 quando o usuário pediu T2:E1).
    const seasonSlugs = [`${effectiveSlug}-${s}`, `${effectiveSlug}-${s}a-temporada`];
    for (const sSlug of seasonSlugs) {
      if (opts.audio === "dub") {
        tryPaths.push({ url: `${ANIDIGITAL_BASE}/anime/a/${sSlug}-dublado`, audio: "dub" });
        tryPaths.push({ url: `${ANIDIGITAL_BASE}/anime/a/${sSlug}`, audio: "leg" });
      } else {
        tryPaths.push({ url: `${ANIDIGITAL_BASE}/anime/a/${sSlug}`, audio: "leg" });
      }
    }
  } else {
    if (opts.audio === "dub") {
      tryPaths.push({ url: `${ANIDIGITAL_BASE}/anime/a/${effectiveSlug}-dublado`, audio: "dub" });
      tryPaths.push({ url: `${ANIDIGITAL_BASE}/anime/a/${effectiveSlug}`, audio: "leg" });
    } else {
      tryPaths.push({ url: `${ANIDIGITAL_BASE}/anime/a/${effectiveSlug}`, audio: "leg" });
    }
  }

  // Sonda os candidatos em paralelo (timeout curto de 4s), mantendo a ordem de prioridade dub → leg
  const fetched = await Promise.all(
    tryPaths.map(async (entry) => {
      try {
        const res = await fetchWithTimeout(entry.url, {
          headers: { Referer: ANIDIGITAL_BASE },
          timeoutMs: ctx ? remainingMs(ctx, 4000) : 4000,
          redirect: "follow",
          signal: ctx?.signal,
        });
        if (!res.ok) {
          try { await res.body?.cancel?.(); } catch {}
          return { page: null, failureKind: classifyHttpFailureStatus(res.status) };
        }
        const html = await readUpstreamTextWithCap(res);
        return {
          page: html ? { path: res.url || entry.url, html, audio: entry.audio } : null,
          failureKind: "definitive" as AnidigitalFailureKind,
        };
      } catch {
        return { page: null, failureKind: "transient" as AnidigitalFailureKind };
      }
    })
  );

  let sawTransient = fetched.some((f) => f.failureKind === "transient");

  for (const attempt of fetched.slice(0, 4)) {
    const hit = attempt.page;
    if (!hit) continue;
    const { path, html, audio } = hit;

    // Destino errado (redirect p/ outra obra, ano divergente): descarta.
    if (opts.name) {
      const check = validateAnidigitalDestination({
        title: opts.name,
        type: opts.type,
        season: s,
        episode: targetEpisode,
        year: opts.year,
        pageUrl: path,
        html,
        expectedSlug: effectiveSlug,
      });
      if (!check.ok) continue;
    }

    if (opts.type === "movie") {
      const m3u8 = extractM3u8FromEpisodeHtml(html);
      if (m3u8 && isAnidigitalCdnUrl(m3u8) && !isServerBlacklisted(m3u8)) {
        return { hit: { m3u8, title: effectiveSlug, audio }, failureKind: "definitive" };
      }
      // Página do filme sem m3u8: player pode ter mudado — transitório.
      sawTransient = true;
      continue;
    }

    // Serie: precisa ter lista de episodios na pagina
    if (!html.includes("title_anime") && !html.includes("itens_ep")) continue;

    // Episodio alvo na propria pagina (series curtas) ou via paginacao
    const viaSeries = await resolveViaSeriesPage(path, targetEpisode, html, opts.name, ctx);
    if (viaSeries.hit) return { hit: { ...viaSeries.hit, audio }, failureKind: "definitive" };
    if (viaSeries.failureKind === "transient") sawTransient = true;
  }
  return { hit: null, failureKind: sawTransient ? "transient" : "definitive" };
}

export interface AnidigitalResolveOptions {
  name: string;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  audio?: "dub" | "leg";
  year?: string | number;
  force?: boolean;
  /** tmdb_id do TMDB — quando presente, o resolver consulta o catálogo SQLite
   *  (data/anidigital-catalog.db) PRIMEIRO (lookup instantâneo por tmdb_id).
   *  Se não achar, cai pro live search em /func/listanime. */
  tmdbId?: number;
  /** Deadline TOTAL da resolução live. Padrão 12s. */
  deadlineMs?: number;
}

/**
 * Resolve um titulo TMDB → m3u8 do CDN animesdigital.
 *
 * Fluxo: busca por nome → filtro de audio → match de episodio (ou
 * fallback pela pagina da serie) → scraping do iframe → m3u8 validado.
 *
 * Para temporadas > 1 tentamos tambem numeracao absoluta com 12/13 eps
 * por temporada (convencao de anime) — o animesdigital numera episodos
 * de forma absoluta por serie.
 */
function resolveByTmdbId(
  tmdbId: number,
  type: "movie" | "tv",
  season: number | undefined,
  episode: number | undefined,
  wantAudio: "dub" | "leg",
  expectedTitle?: string,
): { hit: AnidigitalResolution; catalogStale: boolean } | null {
  const store = getAnidigitalStore();
  if (!store) return null;
  try {
    // episodeIndex.get / movieIndex.get JÁ parseiam o payload (vizerSqliteStore)
    // e retornam o objeto diretamente (null se ausente).
    if (type === "tv") {
      const s = Math.max(1, season || 1);
      const ep = Math.max(1, episode || 1);
      let p = store.episodeIndex.get(`${tmdbId}:${s}:${ep}`) || (s <= 1 ? store.episodeIndex.get(`${tmdbId}:1:${ep}`) : undefined);
      // Mapeamento contínuo TMDB (ex.: Tokyo Revengers S1E25..E50 -> T2 E1..13, T3 E1..13):
      // quando o TMDB numera todas as temporadas dentro da S1, mas o catálogo SQLite do
      // AnimesDigital divide por temporada/arco, soma os tamanhos reais de cada temporada.
      if (!p && s === 1 && ep > 1) {
        const seasons = [...(store.seriesSeasonsIndex.get(tmdbId) || [])]
          .filter((n) => Number.isInteger(n) && n >= 1)
          .sort((a, b) => a - b);
        if (seasons.length > 1) {
          let offset = 0;
          for (const sNum of seasons) {
            const epsInSeason = store.episodeIndex.seasonEpisodes(tmdbId, sNum);
            const count = epsInSeason.length;
            if (count > 0 && ep <= offset + count) {
              const relEp = epsInSeason[ep - offset - 1] ?? (ep - offset);
              p = store.episodeIndex.get(`${tmdbId}:${sNum}:${relEp}`);
              break;
            }
            offset += count;
          }
        }
      }
      if (!p) return null;
      const choice = p[wantAudio] || p.dub || p.leg;
      // Hit do catálogo só é servido com URL válida (https/CDN/.m3u8/
      // blacklist) e título compatível com o pedido (quando há nome).
      if (!choice || !isValidAnidigitalCatalogStreamUrl(choice.streamUrl) || isAnidigitalUrlDead(choice.streamUrl)) return null;
      if (expectedTitle && p.title && !anidigitalTitlesCompatible(expectedTitle, p.title)) return null;
      return {
        hit: {
          m3u8: choice.streamUrl,
          title: p.title,
          audio: p.dub && choice === p.dub ? "dub" : "leg",
          dub: !!p.dub,
          leg: !!p.leg,
          resolvedAt: Date.now(),
        },
        // Sem timestamp por item no DB: a idade é a do catálogo inteiro
        // (meta.scraped_at/built_at). Velho demais → revalida no site.
        catalogStale: isAnidigitalCatalogStale(store.meta("scraped_at") || store.meta("built_at")),
      };
    } else {
      const p = store.movieIndex.get(tmdbId);
      if (!p) return null;
      const choice = p[wantAudio] || p.dub || p.leg;
      // Hit do catálogo só é servido com URL válida (https/CDN/.m3u8/
      // blacklist) e título compatível com o pedido (quando há nome).
      if (!choice || !isValidAnidigitalCatalogStreamUrl(choice.streamUrl) || isAnidigitalUrlDead(choice.streamUrl)) return null;
      if (expectedTitle && p.title && !anidigitalTitlesCompatible(expectedTitle, p.title)) return null;
      return {
        hit: {
          m3u8: choice.streamUrl,
          title: p.title,
          audio: p.dub && choice === p.dub ? "dub" : "leg",
          dub: !!p.dub,
          leg: !!p.leg,
          resolvedAt: Date.now(),
        },
        // Sem timestamp por item no DB: a idade é a do catálogo inteiro
        // (meta.scraped_at/built_at). Velho demais → revalida no site.
        catalogStale: isAnidigitalCatalogStale(store.meta("scraped_at") || store.meta("built_at")),
      };
    }
  } catch {
    return null;
  }
}

function recordAnidigitalIdentity(m3u8: string | undefined, opts: AnidigitalResolveOptions): void {
  if (!m3u8 || !opts.name) return;
  try {
    identityByUrlShared.set(m3u8, {
      name: opts.name,
      type: opts.type,
      season: opts.season,
      episode: opts.episode,
      audio: opts.audio === "leg" ? "leg" : "dub",
      tmdbId: opts.tmdbId,
    }, Date.now() + RESOLVE_TTL_OK);
  } catch { /* mapa é best-effort */ }
}

export async function resolveAnidigitalStream(opts: AnidigitalResolveOptions): Promise<AnidigitalResolution> {
  // ---- SQLite-first: se tmdb_id disponível, consulta o catálogo antes do live search ----
  // force/refresh fura o hit do catálogo e re-resolve no site; catálogo
  // velho demais (>180d) também revalida no site, mas volta pro hit se o
  // live falhar (não quebra o catálogo por idade).
  let staleCatalogHit: AnidigitalResolution | null = null;
  if (opts.tmdbId && Number.isFinite(opts.tmdbId)) {
    const sqliteWantAudio: "dub" | "leg" = opts.audio === "leg" ? "leg" : "dub";
    const catalog = resolveByTmdbId(
      opts.tmdbId,
      opts.type,
      opts.season,
      opts.episode,
      sqliteWantAudio,
      (opts.name || "").trim() || undefined
    );
    if (catalog && !opts.force && !catalog.catalogStale) {
      recordAnidigitalIdentity(catalog.hit.m3u8, opts);
      return catalog.hit;
    }
    if (catalog && !opts.force && catalog.catalogStale) staleCatalogHit = catalog.hit;
    // senão: cai pro live search abaixo (fallback)
  }

  const live = await resolveAnidigitalLive(opts);
  if (live.m3u8) {
    recordAnidigitalIdentity(live.m3u8, opts);
    // Live acabou de entregar esta URL: limpa marca de morta anterior.
    if (isAnidigitalUrlDead(live.m3u8)) deadUrlShared.delete(live.m3u8);
    return live;
  }
  if (staleCatalogHit?.m3u8 && !isAnidigitalUrlDead(staleCatalogHit.m3u8)) return staleCatalogHit;
  return live;
}

async function resolveAnidigitalLive(opts: AnidigitalResolveOptions): Promise<AnidigitalResolution> {
  const cleanYear = String(opts.year || "").replace(/[^0-9]/g, "").slice(0, 4);
  // Chave inclui tmdbId (quando houver), título e ano (remakes homônimos).
  const key = [
    opts.tmdbId && Number.isFinite(opts.tmdbId) ? String(opts.tmdbId) : "",
    normalizeAnidigitalTitle(opts.name),
    cleanYear,
    opts.type,
    opts.type === "tv" ? `s${opts.season || 1}e${opts.episode || 1}` : "",
    // Sem áudio = dublado (prioridade PT-BR, igual SQLite/rotas):
    // a chave normaliza p/ não cachear o mesmo pedido em duas entradas.
    opts.audio === "leg" ? "leg" : "dub",
  ].join("|");

  const cached = resolutionCache.get(key);
  if (!opts.force && cached) {
    const ttl = cached.m3u8 ? RESOLVE_TTL_OK : anidigitalNegativeCacheTtlMs(cached.failureKind);
    if (Date.now() - cached.resolvedAt < ttl) return cached;
  }

  const existing = inFlight.get(key);
  if (existing) {
    if (!opts.force) return existing;
    // force/refresh NÃO retorna o job em voo: aguarda e re-resolve (sem loop).
    await existing.catch(() => undefined);
    const newer = inFlight.get(key);
    if (newer && newer !== existing) return newer;
  }

  const job = (async (): Promise<AnidigitalResolution> => {
    // Stale-if-error: refresh forçado transitório não destrói positivo válido.
    const previous = resolutionCache.get(key);
    const stale = previous?.m3u8 && !isAnidigitalUrlDead(previous.m3u8) &&
      Date.now() - previous.resolvedAt < RESOLVE_TTL_OK ? previous : null;
    const wantAudio: "dub" | "leg" = opts.audio === "leg" ? "leg" : "dub";
    // Deadline TOTAL: slug probe + busca + páginas + episódio dividem o
    // mesmo orçamento, com abort propagado pra cada fetch.
    const controller = new AbortController();
    const deadlineAt = Date.now() + Math.max(1, opts.deadlineMs ?? 12000);
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
    const ctx: ResolveCtx = { signal: controller.signal, deadlineAt };

    const query = (opts.name || "").trim();
    if (!query) {
      clearTimeout(timer);
      return {
        audio: wantAudio,
        dub: false,
        leg: false,
        resolvedAt: Date.now(),
        failureKind: "definitive",
      };
    }

    let dub = false;
    let leg = false;
    let sawTransient = false;

    try {
      // Freio por provedor: falha transitória repetida falha rápido.
      if (!anidigitalBreaker.allow("anidigital", { force: opts.force })) {
        if (stale) return stale;
        const resolution: AnidigitalResolution = {
          audio: wantAudio, dub: false, leg: false,
          resolvedAt: Date.now(), failureKind: "transient",
        };
        resolutionCache.set(key, resolution);
        return resolution;
      }
      // ── (1) Probe direto por slug (1 request, sem token) ──
      // O indice de busca do site é defasado (titulos recentes nao retornam
      // resultado — o endpoint responde no_verify_nonce em vez de vazio), e
      // o slug do site é derivável do título: /anime/a/<slug> (leg),
      // /anime/a/<slug>-dublado (dub), /filme/<slug> (filme).
      const slug = slugifyAnidigitalTitle(query);
      const viaSlug = await resolveViaSlugProbe(slug, {
        type: opts.type,
        season: opts.season,
        episode: Math.max(1, opts.episode || 1),
        audio: wantAudio,
        name: query,
        year: opts.year,
      }, ctx);
      if (viaSlug.failureKind === "transient") sawTransient = true;
      if (viaSlug.hit) {
        anidigitalBreaker.recordSuccess("anidigital");
        const resolution: AnidigitalResolution = {
          m3u8: viaSlug.hit.m3u8,
          title: viaSlug.hit.title,
          audio: viaSlug.hit.audio,
          dub: viaSlug.hit.audio === "dub" ? true : dub,
          leg: viaSlug.hit.audio === "leg" ? true : leg,
          resolvedAt: Date.now(),
        };
        resolutionCache.set(key, resolution);
        return resolution;
      }

      // ── (2) Busca no /func/listanime (fallback do slug) ──
      // Para temporadas 2+, tenta primeiro "<nome> <temporada>" se algum resultado realmente mencionar a temporada s.
      const s = Math.max(1, opts.season || 1);
      const seasonQuery = opts.type === "tv" && s >= 2 ? `${query} ${s}` : "";
      const seasonTagRe = new RegExp(`(?:^|\\s)${s}(?:ª|a)?(?:\\s|$)`, "i");
      const rawSeasonResults = seasonQuery ? await searchAnidigital(seasonQuery, 30, ctx) : [];
      const seasonResults = rawSeasonResults.filter((r) => seasonTagRe.test(stripEpisodeSuffix(r.title)));
      const results = seasonResults.length ? seasonResults : await searchAnidigital(query, 30, ctx);
      dub = results.some((r) => r.audio === "dub");
      leg = results.some((r) => r.audio === "leg");

      let target: AnidigitalSearchResult | undefined;
      let sameSeries: AnidigitalSearchResult[] = [];
      if (results.length) {
        const normQuery = normalizeAnidigitalTitle(seasonResults.length ? seasonQuery : query);
        // Mantém só resultados da MESMA serie (titulo base igual ao buscado).
        // Sem match da mesma série, NÃO cai pra lista inteira (conteúdo errado).
        sameSeries = results.filter((r) => {
          const base = normalizeAnidigitalTitle(stripEpisodeSuffix(r.title));
          return base === normQuery || (base.length > 3 && (base.startsWith(normQuery) || normQuery.startsWith(base)));
        });
        const pool = sameSeries;

        const byAudio = pool.filter((r) => r.audio === wantAudio);
        const audioPool = byAudio.length ? byAudio : pool;

        if (opts.type === "tv") {
          const e = Math.max(1, opts.episode || 1);
          // Se encontrou resultados etiquetados com a temporada `s`, usa episódio relativo `e`;
          // senão prioriza numeração absoluta (evita tocar T1:E1 quando pediu T2:E1).
          // Sem resultado etiquetado da temporada s: NÃO chutar absoluto
          // (s-1)*12/13/24 — tamanho de temporada varia e o chute toca
          // episódio errado. Slug da temporada/página da série decidem.
          const candidates = (s === 1 || seasonResults.length > 0) ? [e] : [];
          for (const epNum of candidates) {
            target = audioPool.find((r) => r.episode === epNum);
            if (target) break;
          }
        } else {
          // Filme: resultado sem "Episódio" (ou "filme"/"ova" no titulo)
          target =
            audioPool.find((r) => r.episode === undefined && /filme|ova|movie/i.test(r.title)) ||
            audioPool.find((r) => r.episode === undefined) ||
            audioPool[0];
        }
      }

      let m3u8: string | null = null;
      let title: string | undefined;

      if (target) {
        const ep = await fetchEpisodeStreamUrl(target.url, ctx);
        m3u8 = ep.m3u8;
        if (ep.failureKind === "transient") sawTransient = true;
        title = target.title;
      }

      // ── (3) Fallback: pagina da serie a partir de um resultado da busca ──
      // Só executa para T1 ou quando a busca realmente trouxe resultados da temporada `s`
      // (evita abrir a página da T1 e tocar T1:E1 quando o usuário pediu T2:E1),
      // e só a partir de resultado da MESMA série (nunca results[0] qualquer).
      if (!m3u8 && opts.type === "tv" && sameSeries.length && (s === 1 || seasonResults.length > 0)) {
        const first = sameSeries[0];
        try {
          const res = await fetchWithTimeout(first.url, {
            timeoutMs: remainingMs(ctx, 12000),
            signal: ctx.signal,
          });
          if (!res.ok) {
            if (classifyHttpFailureStatus(res.status) === "transient") sawTransient = true;
            try { await res.body?.cancel?.(); } catch {}
          } else {
            const epHtml = await readUpstreamTextWithCap(res);
            const seriesLink = extractSeriesLinkFromEpisodeHtml(epHtml);
            if (seriesLink) {
              const viaSeries = await resolveViaSeriesPage(
                seriesLink,
                Math.max(1, opts.episode || 1),
                undefined,
                query,
                ctx
              );
              if (viaSeries.hit) {
                m3u8 = viaSeries.hit.m3u8;
                title = viaSeries.hit.title;
              } else if (viaSeries.failureKind === "transient") {
                sawTransient = true;
              }
            }
          }
        } catch {
          sawTransient = true;
        }
      }

      const resolution: AnidigitalResolution = {
        m3u8: m3u8 || undefined,
        title,
        audio: target?.audio ?? wantAudio, // áudio do alvo escolhido, nunca o pedido
        dub: target ? target.audio === "dub" : dub,
        leg,
        resolvedAt: Date.now(),
        // Busca respondeu e não achou a obra/episódio = definitivo (20min);
        // qualquer erro de rede/5xx/401/403 no caminho = transitório (≤60s).
        ...(m3u8 ? {} : { failureKind: sawTransient ? ("transient" as const) : ("definitive" as const) }),
      };
      if (m3u8) anidigitalBreaker.recordSuccess("anidigital");
      else if (sawTransient || controller.signal.aborted) anidigitalBreaker.recordTransientFailure("anidigital");
      else anidigitalBreaker.recordDefinitive("anidigital");
      if (!m3u8 && (sawTransient || controller.signal.aborted) && stale) return stale;
      if (!m3u8) resolutionCache.delete(key);
      resolutionCache.set(key, resolution);
      return resolution;
    } catch {
      anidigitalBreaker.recordTransientFailure("anidigital");
      if (stale) return stale;
      // Falha de rede/site/token: cache negativo transitório (≤60s),
      // invalidando qualquer hit positivo anterior.
      const resolution: AnidigitalResolution = {
        audio: wantAudio,
        dub: false,
        leg: false,
        resolvedAt: Date.now(),
        failureKind: "transient",
      };
      resolutionCache.delete(key);
      resolutionCache.set(key, resolution);
      return resolution;
    } finally {
      clearTimeout(timer);
    }
  })();

  inFlight.set(key, job);
  try {
    return await job;
  } finally {
    if (inFlight.get(key) === job) inFlight.delete(key);
  }
}

/**
 * Rewrite do manifesto: converte URIs de segmento/playlist RELATIVAS em
 * ABSOLUTAS (ou em URLs same-origin assinadas via `rewriteUri` quando a CDN
 * exige Origin/Referer da api.anivideo.net, evitando 403 CORS no navegador).
 */
export function rewriteAnidigitalPlaylist(
  text: string,
  playlistUrl: string,
  rewriteUri?: (absUrl: string) => string
): string {
  // Base é a URL efetiva da playlist inteira: lastIndexOf("/") caía
  // dentro da query quando ela tinha "/" e resolvia segmento relativo
  // contra lixo. new URL(uri, playlistUrl) cobre absoluto,
  // protocol-relative e query-only.
  const resolveTarget = (u: string): string => {
    const abs = new URL(u, playlistUrl).toString();
    return rewriteUri ? rewriteUri(abs) : abs;
  };
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.includes('URI="')) {
        return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${resolveTarget(uri)}"`);
      }
      if (trimmed.startsWith("#")) return trimmed;
      return resolveTarget(trimmed);
    })
    .join("\n");
}

/**
 * Wrapper HTML do player (protocolo WATCHPLAY da NetflixPlayerSkin).
 * HLS-only: manifesto pelo /api/anidigital-stream (assinado), segmentos
 * direto na CDN. Sem escada de protocolo — a unica fonte é HLS; erros
 * fatais escalam para a skin trocar de servidor.
 */
export function buildAnidigitalWrapperHtml(streamUrl: string, initialTime: number, audio: "dub" | "leg"): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>AnimesDigital Player</title>
<style>
  html, body { margin: 0; padding: 0; background: #000; overflow: hidden; width: 100%; height: 100%; }
  #container { width: 100%; height: 100%; position: relative; }
  video { width: 100%; height: 100%; object-fit: contain; }
</style>
</head>
<body>
<div id="container">
  <video id="video" playsinline webkit-playsinline></video>
</div>
<script src="${HLS_PLAYER_ASSET_URL}"><\/script>
<script>
(function() {
  var v = document.getElementById("video");
  ${buildPlayerAudioNormalizerScript("v")}
  var streamUrl = ${JSON.stringify(streamUrl)};
  window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "hls" };
  ${SCRUB_CAPTURE_SCRIPT}
  var initialSeek = ${Number(initialTime) || 0};
  var audioMode = ${JSON.stringify(audio)};
  var fatalReported = false;
  var appliedInitial = false;
  var autoPlayInFlight = false;
  var userPaused = false;
  var statusInterval = null;
  var hls = null;
  var pausedAtMs = null;
  var netRenewedOnce = false;
  /* HLS nativo (Safari/iOS sem MSE): sem hls.js não há recreate —
     renovação = reload do mesmo streamUrl (proxy re-assina) na
     posição, 1 retry por episódio de falha. */
  var nativeActive = false;
  var nativeRenewedOnce = false;
  var nativeReloadPos = 0;
  var pendingNetRenewal = false;
  function isOffline() { return typeof navigator !== "undefined" && navigator.onLine === false; }
  /* Recriar o HLS (destroy+attach) reseta rate/posição: captura
     antes, restaura no MANIFEST_PARSED. muted só reaplica se estava
     mudo (não atropelar fallback mudo do autoplay). */
  var pendingRate = null, pendingVolume = null, pendingMuted = null;
  function capturePlaybackPrefs() {
    pendingRate = v.playbackRate || 1;
    pendingVolume = typeof v.volume === "number" ? v.volume : 1;
    pendingMuted = !!v.muted;
  }
  function restorePlaybackPrefs() {
    if (pendingRate === null) return;
    try {
      v.playbackRate = pendingRate;
      v.volume = pendingVolume;
      if (pendingMuted !== null) v.muted = pendingMuted;
    } catch(e) {}
    pendingRate = null; pendingVolume = null; pendingMuted = null;
  }
  /* Renovação HLS de verdade (mesmo padrão do Saimo/Streamberry):
     manifesto VOD (ENDLIST) já parseado não é rebuscado por startLoad —
     ele só retoma fragmentos com URLs de segmento velhas/expiradas.
     Recriar a instância na posição força manifesto/URLs frescos. */
  function recreateHlsAtPosition() {
    if (fatalReported || !window.Hls || !window.Hls.isSupported()) return;
    capturePlaybackPrefs();
    var pos = v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
    var dur = Number(v.duration) || 0;
    if (dur > 10 && pos >= dur - 5) pos = Math.min(pos, dur - 1);
    initialSeek = pos > 0 ? pos : 0;
    appliedInitial = false;
    try { if (hls) hls.destroy(); } catch(e) {}
    hls = null;
    startHls();
  }
  /* Renovação nativa: reload na posição com prefs capturadas —
     loadedmetadata/applySeek restaura posição+rate/volume/muted. */
  function reloadNativeAtPosition() {
    capturePlaybackPrefs();
    var pos = v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
    var dur = Number(v.duration) || 0;
    if (dur > 10 && pos >= dur - 5) pos = Math.min(pos, dur - 1);
    initialSeek = pos > 0 ? pos : 0;
    appliedInitial = false;
    nativeReloadPos = initialSeek;
    try { v.src = streamUrl; v.load(); } catch(e) {}
    autoPlay();
  }
  /* true = renovou: chamador não dá play síncrono. Offline não renova
     nem destrói a fonte: mantém pausedAtMs p/ renovar no online ou no
     próximo PLAY já online — o buffer ainda pode tocar. */
  function resumeAfterLongPause() {
    var longPause = pausedAtMs && Date.now() - pausedAtMs > 120000;
    if (longPause && isOffline()) return false;
    pausedAtMs = null;
    if (longPause && hls) {
      netRenewedOnce = false;
      recreateHlsAtPosition();
      return true;
    }
    if (longPause && nativeActive) {
      nativeRenewedOnce = false;
      reloadNativeAtPosition();
      return true;
    }
    return false;
  }
  function clampSeekTarget(target) {
    var t = Number(target);
    if (!isFinite(t)) return 0;
    var d = Number(v.duration);
    var upper = isFinite(d) && d > 0 ? d : Infinity;
    return Math.max(0, Math.min(t, upper));
  }
  window.addEventListener("pagehide", function() {
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
    try { if (hls) hls.destroy(); } catch(e) {}
    hls = null;
  });

  function reportFatal(reason) {
    if (fatalReported) return;
    fatalReported = true;
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
    try { if (hls) hls.destroy(); } catch(e) {}
    try {
      window.parent.postMessage({
        type: "WATCHPLAY_ERROR",
        reason: reason || "AnimesDigital: erro fatal na reprodução",
        playerFrameUrl: (window.location && window.location.href) || ""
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
        /* Só NotAllowedError é autoplay bloqueado (AbortError/
           NotSupportedError não forçam mute). */
        if (!err || err.name !== "NotAllowedError") return;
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
    /* Prefs no loadedmetadata (nativo não tem MANIFEST_PARSED). */
    if (v && v.readyState >= 1) restorePlaybackPrefs();
    if (!appliedInitial && v && v.readyState >= 1 && initialSeek > 0) {
      appliedInitial = true;
      var dur = Number(v.duration) || 0;
      var safeTarget = (dur > 10 && initialSeek >= dur - 5) ? Math.min(initialSeek, dur - 1) : initialSeek;
      if (hls && Math.abs((v.currentTime || 0) - safeTarget) < 3) return;
      try { v.currentTime = safeTarget; } catch(e) {}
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
        videoWidth: v.videoWidth || 0,
        videoHeight: v.videoHeight || 0,
      }, "*");
    } catch(e) {}
  }

  statusInterval = setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 7 !== 0) return; sendStatus(); }, 300);

  v.addEventListener("loadedmetadata", applySeek);
  v.addEventListener("canplay", function() {
    applySeek();
    if (!userPaused && v.paused) autoPlay();
  });
  v.addEventListener("play", function() {
    applySeek();
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PLAYING" }, "*"); } catch(e) {}
  });
  v.addEventListener("pause", function() {
    if (!pausedAtMs) pausedAtMs = Date.now();
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PAUSED" }, "*"); } catch(e) {}
  });
  v.addEventListener("ended", function() {
    userPaused = true;
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*"); } catch(e) {}
  });
  v.addEventListener("timeupdate", function() {
    if (nativeRenewedOnce && v.currentTime > nativeReloadPos + 2) nativeRenewedOnce = false;
  });
  v.addEventListener("error", function() {
    /* hls.js acoplado ao MSE trata os proprios erros de midia */
    if (hls) return;
    if (isOffline()) { v._piErrorWhileOffline = true; return; }
    /* 1 retry nativo na posição; 2º erro seguido é fatal. */
    if (nativeActive && !nativeRenewedOnce && (v.currentTime > 0 || initialSeek > 0)) {
      nativeRenewedOnce = true;
      reloadNativeAtPosition();
      return;
    }
    reportFatal("AnimesDigital: erro de mídia no elemento de vídeo");
  });
  window.addEventListener("online", function() {
    if (pendingNetRenewal && hls && !userPaused) {
      pendingNetRenewal = false;
      netRenewedOnce = false;
      recreateHlsAtPosition();
      return;
    }
    if (v._piErrorWhileOffline && v.error && !hls) {
      v._piErrorWhileOffline = false;
      if (nativeActive && !nativeRenewedOnce && (v.currentTime > 0 || initialSeek > 0)) {
        nativeRenewedOnce = true;
        reloadNativeAtPosition();
        return;
      }
      try { v.dispatchEvent(new Event("error")); } catch(e) {}
      return;
    }
    if (!userPaused && v.paused && pausedAtMs) resumeAfterLongPause();
  });

  window.addEventListener("message", function(event) {
    if (event.source !== window.parent || !event.data) return;
    var d = event.data;
    if (d.type === "PAUSE" && v) { userPaused = true; pausedAtMs = Date.now(); v.pause(); sendStatus(); }
    if (d.type === "PLAY" && v) {
      userPaused = false;
      if (resumeAfterLongPause()) { sendStatus(); return; }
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
        if (resumeAfterLongPause()) { sendStatus(); return; }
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
        pausedAtMs = Date.now();
        v.pause();
        sendStatus();
      }
    }
    if (d.type === "SEEK" && v && typeof d.targetTime === "number") {
      if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
      var seekTarget = clampSeekTarget(d.targetTime);
      if (v.readyState >= 1) { v.currentTime = seekTarget; if (d.resumePlay && v.paused) autoPlay(); sendStatus(); }
      else { initialSeek = seekTarget; appliedInitial = false; }
    }
    if (d.type === "SEEK_ABSOLUTE" && v && typeof d.time === "number") {
      if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
      var absTarget = clampSeekTarget(d.time);
      if (v.readyState >= 1) { v.currentTime = absTarget; if (d.resumePlay && v.paused) autoPlay(); sendStatus(); }
      else { initialSeek = absTarget; appliedInitial = false; }
    }
    if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number") {
      if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
      var relBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
      var relTarget = typeof d.time === "number" && isFinite(d.time)
          ? clampSeekTarget(d.time)
          : clampSeekTarget(relBase + d.seconds);
      if (v.readyState >= 1) { v.currentTime = relTarget; if (d.resumePlay && v.paused) autoPlay(); }
      else { initialSeek = relTarget; appliedInitial = false; }
      sendStatus();
    }
    if (d.type === "SKIP_INTRO" && v) {
      var secIntro = typeof d.seconds === "number" ? d.seconds : 40;
      /* readyState<1: deferir como SEEK_RELATIVE — setar currentTime
         direto era sobrescrito pelo applySeek do initialSeek. */
      var introBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
      var introTarget = clampSeekTarget(introBase + secIntro);
      if (isFinite(v.duration) && v.duration > 0) introTarget = Math.min(introTarget, Math.max(0, v.duration - 5));
      if (v.readyState >= 1) { v.currentTime = introTarget; }
      else { initialSeek = introTarget; appliedInitial = false; }
      sendStatus();
    }
    if (d.type === "MUTE" && v) { v.muted = true; if (pendingMuted !== null) pendingMuted = true; sendStatus(); }
    if (d.type === "UNMUTE" && v) { v.muted = false; if (pendingMuted !== null) pendingMuted = false; sendStatus(); }
    if (d.type === "SET_VOLUME" && v && typeof d.volume === "number") {
      v.volume = Math.max(0, Math.min(1, d.volume));
      if (!d.preserveMuted) v.muted = (Math.max(0, Math.min(1, d.volume)) === 0);
      sendStatus();
    }
    if (d.type === "SET_MUTED" && v) { v.muted = !!d.muted; if (pendingMuted !== null) pendingMuted = !!d.muted; sendStatus(); }
    if (d.type === "SET_PLAYBACK_RATE" && v) {
      var rate = typeof d.rate === "number" ? d.rate : d.playbackRate;
      if (typeof rate === "number") { v.playbackRate = rate; sendStatus(); }
    }
    if (d.type === "REQUEST_STATUS") { sendStatus(); }
  });

  function startHls() {
    if (hls || fatalReported) return;
    nativeActive = false;
    hls = new window.Hls({
      enableWorker: true,
      maxBufferLength: 30, maxMaxBufferLength: 60, backBufferLength: 30, maxBufferSize: 40 * 1000 * 1000,
      abrEwmaDefaultEstimate: ${ABR_ESTIMATE_EXPRESSION},
      startPosition: initialSeek > 0 ? initialSeek : -1,
      manifestLoadingTimeOut: 10000,
      levelLoadingTimeOut: 10000,
      fragLoadingTimeOut: 20000
    });
    hls.loadSource(streamUrl);
    hls.attachMedia(v);
    hls.on(window.Hls.Events.MANIFEST_PARSED, function() { restorePlaybackPrefs(); autoPlay(); });
    hls.on(window.Hls.Events.ERROR, function(event, data) {
      if (!data || !data.fatal) return;
      var details = data.details || "";
      /* Offline: erro de rede não recria nem mata — renova no online. */
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && isOffline()) {
        pendingNetRenewal = true;
        return;
      }
      switch (data.type) {
        case window.Hls.ErrorTypes.NETWORK_ERROR:
          /* Segmento expirado no meio do VOD: startLoad reusaria as
             URLs velhas do manifesto ENDLIST. Recria uma vez na
             posição; flag fora da instância evita loop. */
          if (v.currentTime > 0 && !netRenewedOnce) {
            netRenewedOnce = true;
            recreateHlsAtPosition();
            break;
          }
          reportFatal("AnimesDigital HLS rede: " + details);
          break;
        case window.Hls.ErrorTypes.MEDIA_ERROR:
          /* Sem contador, recoverMediaError (que não lança síncrono)
             loopava p/ sempre em segmento corrompido/codec ruim, sem
             fallback. 1ª recupera, 2ª troca codec, 3ª+ fatal. */
          hls._mediaFails = (hls._mediaFails || 0) + 1;
          if (hls._mediaFails > 3) { reportFatal("AnimesDigital HLS mídia fatal: " + details); }
          else { try { if (hls._mediaFails === 2) hls.swapAudioCodec(); hls.recoverMediaError(); } catch(e) { reportFatal("AnimesDigital HLS mídia fatal: " + details); } }
          break;
        default:
          reportFatal("AnimesDigital HLS fatal: " + details);
          break;
      }
    });
    hls.on(window.Hls.Events.FRAG_LOADED, function() {
      netRenewedOnce = false;
    });
    hls.on(window.Hls.Events.FRAG_BUFFERED, function() {
      if (hls) hls._mediaFails = 0;
    });
  }

  // Inicializacao: hls.js (MSE) — o manifesto vem do nosso dominio com
  // segmentos absolutos na CDN (CORS *), sem proxy de segmento.
  if (window.Hls && window.Hls.isSupported()) {
    startHls();
  } else if (v.canPlayType && v.canPlayType("application/vnd.apple.mpegurl")) {
    // Safari/iOS: HLS nativo
    nativeActive = true;
    v.src = streamUrl;
    v.load();
    autoPlay();
  } else {
    reportFatal("AnimesDigital: HLS não suportado neste navegador");
  }
})();
</script>
</body>
</html>`;
}
