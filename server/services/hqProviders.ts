/**
 * hqProviders.ts — fontes reserva/alternativas de quadrinhos e mangás.
 *
 * Jon (jondomingues.com, WordPress): catálogo via WP REST
 * (categories + posts). Cada post do catálogo é uma edição
 * ("Absolute Batman #2 (2024) – Ler Online e Download"); a série é o
 * agrupamento por título+ano e o capítulo é o post do catálogo
 * (jon:<catalogPostId>), cuja leitura mora num post irmão
 * "ler-online-…"/categoria leitura-online com as imagens em sequência.
 * Serve de reserva dos quadrinhos (home/busca/editora Marvel/DC e
 * fallback de capítulo HQ Now indisponível) e a categoria Mangás dele
 * entra na seção de mangás. Dedupe de edição por título+ano+edição
 * (post do catálogo e post de leitura são a mesma edição).
 *
 * MangaLivre (mangalivre.to, tema Madara): HTML de home/busca
 * (/manga/?m_orderby=…, /?s=…&post_type=wp-manga), série
 * (/manga/<slug>/) e capítulo (/manga/<slug>/capitulo-N/, com
 * fallback /capitulo/<slug>-capitulo-N/ do leitor atual). Filtro
 * adulto por gênero/badge/título (hentai/adult/+18/…) em lista,
 * série e capítulo direto. Kids já não abre quadrinhos/mangás.
 *
 * Contrato de ids: série jon:<seriesSlug> / manga:<slug>; capítulo
 * jon:<catalogPostId> / manga:<slug>:<chapterSlug>; HQ Now segue
 * numérico. Item sempre traz provider ("jon"|"mangalivre") e kind
 * ("comics"|"manga"). Capa/página só pela nossa origem
 * (/api/hq/cover/…, /api/hq/page/… com ticket do hqNow generalizado
 * pra string) — URL upstream nunca aparece em resposta.
 *
 * Liga/desliga e domínios vêm de system_settings/hq_settings via env
 * (HQ_JON_ENABLED/HQ_MANGA_ENABLED/HQ_JON_SITE_URL/HQ_MANGA_SITE_URL,
 * aplicados por hqSettings.ts a cada leitura; fail-open = ligado no
 * domínio padrão). Metadados: cache SWR igual ao hqNow (vencido
 * responde stale:true na hora e atualiza ao fundo; sem cache espera
 * ou 502). Imagens: proxy no cache em disco COMPARTILHADO do hqNow
 * (mesmo diretório/teto/prune), host em allowlist anti-SSRF (domínio
 * configurado/subdomínios + aliases conhecidos do leitor +
 * HQ_PROVIDER_IMAGE_HOSTS), redirect validado salto a salto.
 */
import * as cheerio from "cheerio";
import {
  HqChapterInternal,
  HqChapterSummary,
  HqHealthResult,
  HqImage,
  HqItem,
  HqKind,
  HqSeries,
  HqUnavailableError,
  HqUpstreamError,
  computePrevNext,
  hqNowService,
} from "./hqNow";
import { readTextWithCap } from "../utils/httpSecurity";
import { canonicalHqTitleKey, isCanonicalAliasKey } from "./hqCollections";

export const DEFAULT_JON_SITE_URL = "https://jondomingues.com";
export const DEFAULT_MANGA_SITE_URL = "https://mangalivre.to";

type ProviderKey = "jon" | "mangalivre";
type FetchFn = (url: string, init?: any) => Promise<any>;

export interface ProviderHealth extends HqHealthResult {
  provider: ProviderKey;
  ok: boolean;
  enabled: boolean;
}

export interface HqProvidersDeps {
  fetchFn?: FetchFn;
  metadataTtlMs?: number;
  timeoutMs?: number;
  jonSiteUrl?: string | (() => string);
  mangaSiteUrl?: string | (() => string);
  jonEnabled?: boolean | (() => boolean);
  mangaEnabled?: boolean | (() => boolean);
  imageProxy?: (
    key: string,
    resolveUrl: () => Promise<string | null>,
    opts?: { validate?: (raw: unknown) => string | null; referer?: string; label?: string },
  ) => Promise<HqImage>;
}

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function validHttpUrl(raw: string | undefined, fallback: string): string {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return fallback;
    if (u.username || u.password) return fallback;
    return u.toString().replace(/\/$/, "");
  } catch {
    return fallback;
  }
}

export function jonSiteUrl(): string {
  return validHttpUrl(process.env.HQ_JON_SITE_URL, DEFAULT_JON_SITE_URL);
}

export function mangaSiteUrl(): string {
  return validHttpUrl(process.env.HQ_MANGA_SITE_URL, DEFAULT_MANGA_SITE_URL);
}

/** Fail-open: só "0"/"false" explícito no env desliga. */
export function jonEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_JON_ENABLED ?? "").trim());
}

export function mangaEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_MANGA_ENABLED ?? "").trim());
}

// ---------------------------------------------------------------------
// Texto / slugs / dedupe
// ---------------------------------------------------------------------

export function decodeEntities(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;|&#8217;/gi, "'")
    .replace(/&#8211;|&#8212;/gi, "–")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
    });
}

export function stripHtmlText(raw: unknown): string {
  return decodeEntities(String(raw ?? "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function slugify(raw: string): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 180);
}

/** Chave de dedupe de título: sem acento/caixa/ano/edição/pontuação. */
export function normalizeTitleKey(raw: unknown): string {
  return stripHtmlText(raw)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\(\d{4}\)/g, " ")
    .replace(/#\s*\d+(?:\.\d+)?/g, " ")
    .replace(/\b(volume|vol|capitulo|edicao)\s*\d+(?:\.\d+)?/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function yearOfName(name: string): number | null {
  const match = /\((\d{4})\)/.exec(name || "");
  return match ? Number(match[1]) : null;
}

/**
 * Funde lista primária (HQ Now/MangaLivre) com a reserva (Jon):
 * primária manda na ordem; item da reserva só entra se não duplicar
 * título (ano igual ou um dos lados sem ano — título+ano do contrato).
 * A própria primária também é deduplicada (busca expandida por alias
 * traz o mesmo item por duas variantes) e título com alias pt/EN
 * conhecido dedupe pela chave canônica, ignorando ano de edição:
 * "Querida Becky (2021)" e "Dear Becky (2020)" são o mesmo item.
 */
export function mergeProviderItems(
  primary: HqItem[],
  reserve: HqItem[],
  limit?: number,
): HqItem[] {
  const seen: { key: string; year: number | null; id: string }[] = [];
  const out: HqItem[] = [];
  for (const item of [...primary, ...reserve]) {
    const canonical = canonicalHqTitleKey(item.name);
    const key = isCanonicalAliasKey(canonical) ? canonical : normalizeTitleKey(item.name);
    const year = yearOfName(item.name);
    const duplicate = seen.some(
      (entry) =>
        entry.id === String(item.id) ||
        (entry.key === key &&
          (isCanonicalAliasKey(key) ||
            entry.year === null ||
            year === null ||
            entry.year === year)),
    );
    if (duplicate) continue;
    seen.push({ key, year, id: String(item.id) });
    out.push(item);
  }
  return typeof limit === "number" ? out.slice(0, limit) : out;
}

const ADULT_PATTERN =
  /\b(hentai|adult|adulto|erotico|erotica|smut|porn|pornografico|pornografica|mature|nsfw)\b|18\+|\+18/i;

/** Filtro adulto de mangá (gênero/badge/título/slug). */
export function isAdultMangaText(raw: unknown): boolean {
  const normalized = stripHtmlText(raw)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return ADULT_PATTERN.test(normalized);
}

// ---------------------------------------------------------------------
// Anti-SSRF de URL upstream (HTML e imagem)
// ---------------------------------------------------------------------

const KNOWN_ALIAS_HOSTS: Record<ProviderKey, string[]> = {
  jon: ["jondomingues.com"],
  // O leitor de capítulo do MangaLivre redireciona pro domínio irmão.
  mangalivre: ["mangalivre.to", "mangalivre.lat", "mangalivre.net", "mangalivre.blog", "mangaler.site"],
};

function hostRoot(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":");
}

/**
 * Valida URL upstream do provedor: http/https, sem credencial, sem
 * IP/localhost/rede interna/nosso domínio, porta 80/443 e host na
 * allowlist (site configurado + subdomínios, aliases conhecidos e
 * HQ_PROVIDER_IMAGE_HOSTS). Relativa resolve no site. Null = recusada.
 */
export function validateProviderUrl(
  raw: unknown,
  provider: ProviderKey,
  siteUrl: string,
): string | null {
  let text = String(raw ?? "").trim();
  if (!text) return null;
  if (text.startsWith("//")) text = `https:${text}`;
  let url: URL;
  try {
    url = new URL(text, `${siteUrl}/`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "80" && url.port !== "443") return null;
  const host = hostRoot(url.hostname);
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isIpLiteral(host) ||
    host === "play-infinity.stream" ||
    host.endsWith(".play-infinity.stream")
  ) {
    return null;
  }
  const roots = new Set<string>(KNOWN_ALIAS_HOSTS[provider]);
  try {
    roots.add(hostRoot(new URL(siteUrl).hostname));
  } catch {
    /* siteUrl já validada na origem */
  }
  for (const extra of String(process.env.HQ_PROVIDER_IMAGE_HOSTS || "").split(",")) {
    const trimmed = hostRoot(extra.trim());
    if (trimmed) roots.add(trimmed);
  }
  const allowed = [...roots].some((root) => host === root || host.endsWith(`.${root}`));
  return allowed ? url.toString() : null;
}

// ---------------------------------------------------------------------
// Jon: parse de título de edição
// ---------------------------------------------------------------------

export interface JonTitleParts {
  seriesName: string;
  year: number | null;
  edition: number | null;
  editionLabel: string | null;
  cleanTitle: string;
}

/** "Absolute Batman #2 (2024) – Ler Online e Download" -> série/ano/edição. */
export function parseJonTitle(raw: unknown): JonTitleParts {
  let clean = stripHtmlText(raw)
    .replace(/\s*[–—-]\s*(ler online.*|leitura online.*|download.*)$/i, "")
    .trim();
  let year: number | null = null;
  const yearMatch = /\((\d{4})\)\s*$/.exec(clean);
  if (yearMatch) {
    year = Number(yearMatch[1]);
    clean = clean.slice(0, yearMatch.index).trim();
  }
  let edition: number | null = null;
  let editionLabel: string | null = null;
  let seriesName = clean;
  const hashMatch = /#\s*(\d+(?:\.\d+)?)/.exec(clean);
  const volumeMatch = /\b(?:volume|vol\.?)\s*0*(\d+(?:\.\d+)?)/i.exec(clean);
  const chapterMatch = /\bcap[ií]tulo\s*0*(\d+(?:\.\d+)?)/i.exec(clean);
  const match = hashMatch || volumeMatch || chapterMatch;
  if (match) {
    edition = Number(match[1]);
    editionLabel = volumeMatch && match === volumeMatch ? `Volume ${match[1]}` : `Edição #${match[1]}`;
    seriesName = clean.slice(0, match.index).replace(/[:\-–—]\s*$/, "").trim();
  } else {
    // Post de leitura sem "#": "Flash Absoluto 2 (2025)".
    const trailing = /\s0*(\d+(?:\.\d+)?)\s*$/.exec(clean);
    if (trailing && clean.slice(0, trailing.index).trim().length >= 3) {
      edition = Number(trailing[1]);
      editionLabel = `Edição #${trailing[1]}`;
      seriesName = clean.slice(0, trailing.index).trim();
    }
  }
  if (!seriesName) seriesName = clean;
  return { seriesName, year, edition, editionLabel, cleanTitle: clean };
}

function jonSeriesSlug(parts: JonTitleParts): string {
  const base = slugify(parts.seriesName) || "serie";
  return parts.year ? `${base}-${parts.year}` : base;
}

// ---------------------------------------------------------------------
// MangaLivre (Madara): parsers de HTML
// ---------------------------------------------------------------------

export interface MangaListEntry {
  slug: string;
  name: string;
  coverUpstream: string | null;
  adult: boolean;
}

function imgUrlFromTag($img: any): string | null {
  const srcset = String($img.attr("data-srcset") || $img.attr("srcset") || "").trim();
  if (srcset) {
    const candidates = srcset
      .split(",")
      .map((part) => {
        const [url, descriptor] = part.trim().split(/\s+/);
        const width = descriptor?.endsWith("w") ? Number(descriptor.slice(0, -1)) : 0;
        return { url, width: Number.isFinite(width) ? width : 0 };
      })
      .filter((entry) => entry.url);
    candidates.sort((a, b) => b.width - a.width);
    if (candidates[0]?.url) return decodeEntities(candidates[0].url);
  }
  const src =
    $img.attr("data-src") || $img.attr("data-lazy-src") || $img.attr("data-original") || $img.attr("src");
  const text = decodeEntities(String(src || "")).trim();
  return text && !text.startsWith("data:") ? text : null;
}

function cleanMangaName(raw: string): string {
  return stripHtmlText(raw)
    .replace(/\s*(ler mang[aá] online.*|em portugu[eê]s.*|gr[aá]tis.*)$/i, "")
    .replace(/^jp\s+/i, "")
    .trim();
}

/** Itens de uma página Madara (home/archive/busca): link /manga/<slug>/. */
export function parseMangaListHtml(html: string, siteUrl: string): MangaListEntry[] {
  const $ = cheerio.load(html);
  const bySlug = new Map<string, MangaListEntry>();
  $("a[href]").each((_i, el) => {
    const href = String($(el).attr("href") || "");
    let pathname = "";
    try {
      pathname = new URL(href, `${siteUrl}/`).pathname;
    } catch {
      return;
    }
    const match = /^\/manga\/([a-z0-9][a-z0-9-]*)\/?$/i.exec(pathname);
    if (!match) return;
    const slug = match[1].toLowerCase();
    if (["page", "genre", "author", "artist"].includes(slug)) return;
    const $link = $(el);
    const $img = $link.find("img").first();
    const container = $link.closest(
      ".page-item-detail, .c-tabs-item, .item-thumb, .manga-item, .col-6, .col-md-3, li, .row",
    );
    const containerImg = container.length ? container.find("img").first() : $img;
    const nameCandidates = [
      $link.attr("title") || "",
      $img.attr("alt") || "",
      $(container.find(".post-title a, .post-title h3, h3 a, h5 a").first()).text(),
      $($link).text(),
    ];
    let name = "";
    for (const candidate of nameCandidates) {
      const cleaned = cleanMangaName(candidate);
      if (cleaned && !/^(ler|cap[ií]tulo|cap\.)\b/i.test(cleaned)) {
        name = cleaned;
        break;
      }
    }
    const genreText = $(container.find(".genres-content, .genre, .genres, .badge, .adult, .manga-genres")).text();
    const adult =
      isAdultMangaText(genreText) || isAdultMangaText(name) || isAdultMangaText(slug.replace(/-/g, " "));
    const coverUpstream = imgUrlFromTag(containerImg.length ? containerImg : $img);
    const existing = bySlug.get(slug);
    if (!existing) {
      bySlug.set(slug, { slug, name, coverUpstream, adult });
    } else {
      if (!existing.name && name) existing.name = name;
      if (!existing.coverUpstream && coverUpstream) existing.coverUpstream = coverUpstream;
      if (adult) existing.adult = true;
    }
  });
  return [...bySlug.values()].filter((entry) => entry.name || entry.coverUpstream);
}

export interface MangaSeriesParsed {
  name: string;
  coverUpstream: string | null;
  synopsis: string;
  genres: string[];
  status: string | null;
  adult: boolean;
  chapters: Array<{ chapterSlug: string; name: string; number: number | null }>;
}

function chapterNumberFromSlug(chapterSlug: string, label: string): number | null {
  const fromSlug = /capitulo-(\d+(?:[-.]\d+)?)/i.exec(chapterSlug);
  if (fromSlug) return Number(fromSlug[1].replace("-", "."));
  const fromLabel = /cap[ií]tulo\s*(\d+(?:\.\d+)?)/i.exec(label);
  return fromLabel ? Number(fromLabel[1]) : null;
}

/** Extrai o chapterSlug de um href Madara (dois formatos conhecidos). */
export function mangaChapterSlugFromHref(href: string, slug: string, siteUrl: string): string | null {
  let pathname = "";
  try {
    pathname = new URL(href, `${siteUrl}/`).pathname;
  } catch {
    return null;
  }
  const nested = new RegExp(`^/manga/${slug}/([^/]+)/?$`, "i").exec(pathname);
  if (nested) return decodeURIComponent(nested[1]).toLowerCase();
  const flat = /^\/capitulo\/([^/]+)\/?$/i.exec(pathname);
  if (flat) {
    const rest = decodeURIComponent(flat[1]).toLowerCase();
    return rest.startsWith(`${slug}-`) ? rest.slice(slug.length + 1) : rest;
  }
  return null;
}

export function parseMangaSeriesHtml(html: string, slug: string, siteUrl: string): MangaSeriesParsed {
  const $ = cheerio.load(html);
  const name =
    cleanMangaName($("h1.post-title, .post-title h1, h1").first().text()) ||
    cleanMangaName($('meta[property="og:title"]').attr("content") || "");
  const coverUpstream =
    imgUrlFromTag($(".summary_image img, .tab-summary .summary_image img").first()) ||
    decodeEntities(String($('meta[property="og:image"]').attr("content") || "")).trim() ||
    null;
  const synopsis = stripHtmlText(
    $($(".summary__content, .description-summary .summary__content, .manga-excerpt, .summary_content").first()).text(),
  ).slice(0, 4000);
  const genres = $(".genres-content a, .manga-genres a, .genre-content a")
    .map((_i, el) => stripHtmlText($(el).text()))
    .get()
    .filter(Boolean);
  let status: string | null = null;
  $(".post-status .summary-content, .post-content_item .summary-content").each((_i, el) => {
    const text = stripHtmlText($(el).text());
    if (!status && /completo|andamento|cancelado|hiato|ongoing|completed/i.test(text)) status = text;
  });
  const adult =
    genres.some((genre) => isAdultMangaText(genre)) ||
    isAdultMangaText(name) ||
    $(".adult-badge, .badge-adult, .manga-adult").length > 0;
  const chapters: MangaSeriesParsed["chapters"] = [];
  const seen = new Set<string>();
  $("li.wp-manga-chapter a, .listing-chapters_wrap a, .chapter-list a, a[href]").each((_i, el) => {
    const href = String($(el).attr("href") || "");
    const chapterSlug = mangaChapterSlugFromHref(href, slug, siteUrl);
    if (!chapterSlug || seen.has(chapterSlug)) return;
    const label = stripHtmlText($(el).text());
    if (label && /^ler$/i.test(label) && chapters.length) {
      // Link "Ler" duplicado do mesmo capítulo já listado.
      return;
    }
    seen.add(chapterSlug);
    const number = chapterNumberFromSlug(chapterSlug, label);
    chapters.push({
      chapterSlug,
      name:
        label && !/^ler$/i.test(label)
          ? label
          : number !== null
            ? `Capítulo ${number}`
            : chapterSlug,
      number,
    });
  });
  return { name, coverUpstream, synopsis, genres, status, adult, chapters };
}

export function parseMangaChapterHtml(html: string): { title: string; images: string[] } {
  const $ = cheerio.load(html);
  const title = stripHtmlText($("h1").first().text() || $("title").first().text());
  const selectors = [
    ".reading-content img",
    ".page-break img",
    "img.wp-manga-chapter-img",
    ".chapter-content img",
    ".entry-content img",
  ];
  let images: string[] = [];
  for (const selector of selectors) {
    const found: string[] = [];
    $(selector).each((_i, el) => {
      const url = imgUrlFromTag($(el));
      if (url && !found.includes(url)) found.push(url);
    });
    if (found.length > images.length) images = found;
    if (images.length >= 3) break;
  }
  return { title, images };
}

// ---------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------

interface JonEdition {
  postId: number;
  seriesSlug: string;
  seriesName: string;
  year: number | null;
  edition: number | null;
  editionLabel: string | null;
  cleanTitle: string;
  date: string;
  modified: string;
  publisherId: number | null;
  publisherName: string | null;
  kind: HqKind;
  coverUpstream: string | null;
  featuredMediaId: number | null;
  excerpt: string;
}

interface JonGroup {
  seriesSlug: string;
  seriesName: string;
  year: number | null;
  kind: HqKind;
  publisherId: number | null;
  publisherName: string | null;
  coverUpstream: string | null;
  featuredMediaId: number | null;
  latestDate: string;
  excerpt: string;
  editions: JonEdition[];
}

const JON_GENERIC_CATEGORIES =
  /^(quadrinhos|hq|hqs|mangas|mangás|leitura|ler online|leitura online|noticias|notícias|sem categoria|uncategorized|destaques|novidades)$/i;

export function createHqProvidersService(deps: HqProvidersDeps = {}) {
  const fetchFn: FetchFn = deps.fetchFn || ((url, init) => globalThis.fetch(url, init));
  const metadataTtlMs = deps.metadataTtlMs ?? envInt("HQ_METADATA_TTL_MS", 5 * 60 * 1000);
  const timeoutMs = deps.timeoutMs ?? envInt("HQ_PROVIDER_TIMEOUT_MS", 12000);
  const imageProxy = deps.imageProxy || ((key, resolveUrl, opts) => hqNowService.getProxiedImage(key, resolveUrl, opts));
  const resolveJonSite = (): string =>
    validHttpUrl(
      typeof deps.jonSiteUrl === "function" ? deps.jonSiteUrl() : deps.jonSiteUrl || jonSiteUrl(),
      DEFAULT_JON_SITE_URL,
    );
  const resolveMangaSite = (): string =>
    validHttpUrl(
      typeof deps.mangaSiteUrl === "function" ? deps.mangaSiteUrl() : deps.mangaSiteUrl || mangaSiteUrl(),
      DEFAULT_MANGA_SITE_URL,
    );
  const isJonEnabled = (): boolean =>
    typeof deps.jonEnabled === "function" ? deps.jonEnabled() : deps.jonEnabled ?? jonEnabled();
  const isMangaEnabled = (): boolean =>
    typeof deps.mangaEnabled === "function" ? deps.mangaEnabled() : deps.mangaEnabled ?? mangaEnabled();

  // ---- cache SWR (mesma semântica do hqNow) ----
  const metaCache = new Map<string, { at: number; value: unknown; retryAfter?: number }>();
  const inflight = new Map<string, Promise<{ value: any; stale: boolean }>>();
  const jonCoverBySlug = new Map<string, string>();
  const mangaCoverBySlug = new Map<string, string>();

  function refreshInBackground<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
  ): Promise<{ value: T; stale: boolean }> {
    const pending = inflight.get(key);
    if (pending) return pending as Promise<{ value: T; stale: boolean }>;
    const promise = (async () => {
      try {
        const value = await loader();
        if (!metaCache.has(key) && metaCache.size > 1000) {
          const oldest = metaCache.keys().next().value;
          if (oldest) metaCache.delete(oldest);
        }
        metaCache.set(key, { at: Date.now(), value });
        return { value, stale: false };
      } catch (err) {
        if (err instanceof HqUnavailableError) {
          metaCache.delete(key);
          throw err;
        }
        const staleHit = metaCache.get(key);
        if (staleHit) {
          staleHit.retryAfter = Date.now() + Math.min(Math.max(ttlMs, 1000), 30 * 1000);
          return { value: staleHit.value as T, stale: true };
        }
        throw err;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, promise);
    return promise;
  }

  async function cached<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
  ): Promise<{ value: T; stale: boolean }> {
    const hit = metaCache.get(key);
    if (hit) {
      if (Date.now() - hit.at < ttlMs) return { value: hit.value as T, stale: false };
      if (!inflight.has(key) && Date.now() >= (hit.retryAfter || 0)) {
        void refreshInBackground(key, ttlMs, loader).catch(() => {});
      }
      return { value: hit.value as T, stale: true };
    }
    return refreshInBackground(key, ttlMs, loader);
  }

  // ---- fetch com redirect validado + teto de corpo ----
  async function fetchText(
    provider: ProviderKey,
    siteUrl: string,
    pathAndQuery: string,
    opts: { accept?: string; maxBytes?: number; label: string },
  ): Promise<{ status: number; text: string; headers: any }> {
    let current = validateProviderUrl(new URL(pathAndQuery, `${siteUrl}/`).toString(), provider, siteUrl);
    if (!current) throw new HqUpstreamError(`${opts.label}: URL upstream inválida.`);
    for (let hop = 0; hop <= 4; hop++) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      let response: any;
      try {
        response = await fetchFn(current, {
          redirect: "manual",
          headers: {
            accept: opts.accept || "text/html,application/xhtml+xml",
            "accept-language": "pt-BR,pt;q=0.9",
            referer: `${siteUrl}/`,
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          signal: controller.signal,
        });
      } catch (err: any) {
        if (timedOut || err?.name === "TimeoutError" || err?.name === "AbortError") {
          throw new HqUpstreamError(`Timeout ao consultar ${opts.label} (${timeoutMs}ms).`, { timeout: true });
        }
        throw new HqUpstreamError(`Falha de rede ao consultar ${opts.label}: ${err?.message || err}`);
      } finally {
        clearTimeout(timer);
      }
      if (!response || typeof response.status !== "number") {
        throw new HqUpstreamError(`${opts.label} retornou resposta inválida.`);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.("location");
        const next = location
          ? validateProviderUrl(new URL(location, current).toString(), provider, siteUrl)
          : null;
        if (!next) throw new HqUpstreamError(`${opts.label} redirecionou pra host inválido.`);
        current = next;
        continue;
      }
      let text = "";
      try {
        const capped = await readTextWithCap(response, opts.maxBytes || 6 * 1024 * 1024, {
          timeoutMs,
        });
        if (capped.exceeded) throw new HqUpstreamError(`Resposta de ${opts.label} excedeu o tamanho máximo.`);
        text = capped.text;
      } catch (err: any) {
        if (err instanceof HqUpstreamError) throw err;
        throw new HqUpstreamError(`Falha ao ler resposta de ${opts.label}: ${err?.message || err}`);
      }
      return { status: response.status, text, headers: response.headers };
    }
    throw new HqUpstreamError(`${opts.label} redirecionou demais.`);
  }

  async function fetchJson(
    provider: ProviderKey,
    siteUrl: string,
    pathAndQuery: string,
    label: string,
  ): Promise<{ status: number; data: any; headers: any }> {
    const { status, text, headers } = await fetchText(provider, siteUrl, pathAndQuery, {
      accept: "application/json",
      maxBytes: 12 * 1024 * 1024,
      label,
    });
    if (status < 200 || status >= 300) return { status, data: null, headers };
    try {
      return { status, data: JSON.parse(text), headers };
    } catch {
      throw new HqUpstreamError(`${label} retornou JSON inválido.`);
    }
  }

  function rememberCover(map: Map<string, string>, slug: string, upstream: string | null): void {
    if (!upstream) return;
    if (map.size > 5000) map.clear();
    map.set(slug, upstream);
  }

  // =====================================================================
  // Jon
  // =====================================================================

  interface JonCategory {
    id: number;
    name: string;
    slug: string;
  }

  async function jonCategories(): Promise<{ categories: JonCategory[]; stale: boolean }> {
    const site = resolveJonSite();
    const { value, stale } = await cached(`jon:categories:${site}`, 30 * 60 * 1000, async () => {
      const { status, data } = await fetchJson(
        "jon",
        site,
        "/wp-json/wp/v2/categories?per_page=100&hide_empty=false&_fields=id,name,slug,count,parent",
        "Jon",
      );
      if (status < 200 || status >= 300 || !Array.isArray(data)) {
        throw new HqUpstreamError(`Jon respondeu HTTP ${status} nas categorias.`, { statusCode: status });
      }
      return data
        .map((raw: any) => ({
          id: Number(raw?.id),
          name: stripHtmlText(raw?.name),
          slug: String(raw?.slug || "").toLowerCase(),
        }))
        .filter((cat: JonCategory) => Number.isInteger(cat.id) && cat.id > 0 && cat.name) as JonCategory[];
    });
    return { categories: value, stale };
  }

  function jonCategoryRoles(categories: JonCategory[]) {
    const leituraIds = categories
      .filter((cat) => /leitura|ler-online|ler_quadrinhos/.test(cat.slug) || /leitura online/i.test(cat.name))
      .map((cat) => cat.id);
    const mangaIds = new Set(
      categories.filter((cat) => /^mangas?$/.test(cat.slug) || /^mang[aá]s?$/i.test(cat.name)).map((cat) => cat.id),
    );
    return { leituraIds, mangaIds, byId: new Map(categories.map((cat) => [cat.id, cat])) };
  }

  function jonEditionFromPost(raw: any, roles: ReturnType<typeof jonCategoryRoles>): JonEdition | null {
    const postId = Number(raw?.id);
    const title = stripHtmlText(raw?.title?.rendered ?? raw?.title);
    if (!Number.isInteger(postId) || postId <= 0 || !title) return null;
    const slug = String(raw?.slug || "");
    if (/^(ler-online|leitura-online)-/.test(slug)) return null; // post de leitura, não catálogo
    if (/[–—-]\s*leitura online\s*$/i.test(title)) return null;
    const categoryIds: number[] = Array.isArray(raw?.categories) ? raw.categories.map(Number) : [];
    if (categoryIds.some((id) => roles.leituraIds.includes(id))) return null;
    const parts = parseJonTitle(title);
    const kind: HqKind = categoryIds.some((id) => roles.mangaIds.has(id)) ? "manga" : "comics";
    let publisherId: number | null = null;
    let publisherName: string | null = null;
    for (const id of categoryIds) {
      const cat = roles.byId.get(id);
      if (!cat) continue;
      if (/marvel/i.test(cat.name) || cat.slug.includes("marvel")) {
        publisherId = 3;
        publisherName = "Marvel Comics";
        break;
      }
      if (/\bdc\b/i.test(cat.name) || cat.slug === "dc" || cat.slug.startsWith("dc-")) {
        publisherId = 1;
        publisherName = "DC Comics";
        break;
      }
      if (!publisherName && !JON_GENERIC_CATEGORIES.test(cat.name)) publisherName = cat.name;
    }
    const media = raw?._embedded?.["wp:featuredmedia"]?.[0];
    const coverRaw =
      media?.media_details?.sizes?.medium_large?.source_url ||
      media?.media_details?.sizes?.large?.source_url ||
      media?.source_url ||
      null;
    const coverUpstream = validateProviderUrl(coverRaw, "jon", resolveJonSite());
    const featuredMediaId = Number(raw?.featured_media) > 0 ? Number(raw.featured_media) : null;
    return {
      postId,
      seriesSlug: jonSeriesSlug(parts),
      seriesName: parts.seriesName,
      year: parts.year,
      edition: parts.edition,
      editionLabel: parts.editionLabel,
      cleanTitle: parts.cleanTitle,
      date: String(raw?.date || ""),
      modified: String(raw?.modified || raw?.date || ""),
      publisherId,
      publisherName,
      kind,
      coverUpstream,
      featuredMediaId,
      excerpt: stripHtmlText(raw?.excerpt?.rendered ?? raw?.excerpt).replace(/^abrir edi[cç][aã]o\s*/i, ""),
    };
  }

  function groupJonEditions(editions: JonEdition[]): JonGroup[] {
    const groups = new Map<string, JonGroup & { byEdition: Map<string, JonEdition> }>();
    for (const edition of editions) {
      let group = groups.get(edition.seriesSlug);
      if (!group) {
        group = {
          seriesSlug: edition.seriesSlug,
          seriesName: edition.seriesName,
          year: edition.year,
          kind: edition.kind,
          publisherId: edition.publisherId,
          publisherName: edition.publisherName,
          coverUpstream: edition.coverUpstream,
          featuredMediaId: edition.featuredMediaId,
          latestDate: edition.date,
          excerpt: edition.excerpt,
          editions: [],
          byEdition: new Map(),
        };
        groups.set(edition.seriesSlug, group);
      }
      // Dedupe título+ano+edição: mesma edição repetida fica com a
      // versão com capa / mais recente.
      const editionKey =
        edition.edition !== null ? `n:${edition.edition}` : `t:${normalizeTitleKey(edition.cleanTitle)}`;
      const existing = group.byEdition.get(editionKey);
      if (
        !existing ||
        (!existing.coverUpstream && edition.coverUpstream) ||
        edition.modified > existing.modified
      ) {
        group.byEdition.set(editionKey, edition);
      }
      if (edition.date > group.latestDate) {
        group.latestDate = edition.date;
        group.excerpt = edition.excerpt || group.excerpt;
        if (edition.publisherId) {
          group.publisherId = edition.publisherId;
          group.publisherName = edition.publisherName;
        }
      }
      if (!group.coverUpstream && edition.coverUpstream) group.coverUpstream = edition.coverUpstream;
      if (edition.kind === "manga") group.kind = "manga";
    }
    const out: JonGroup[] = [];
    for (const group of groups.values()) {
      group.editions = [...group.byEdition.values()].sort((a, b) => {
        if (a.edition !== null && b.edition !== null) return b.edition - a.edition;
        if (a.edition !== null) return -1;
        if (b.edition !== null) return 1;
        return b.date.localeCompare(a.date);
      });
      // Capa da série = capa da edição mais recente que tiver capa.
      const withCover = [...group.editions]
        .sort((a, b) => b.date.localeCompare(a.date))
        .find((edition) => edition.coverUpstream);
      if (withCover) group.coverUpstream = withCover.coverUpstream;
      if (!group.featuredMediaId) {
        group.featuredMediaId =
          group.editions.find((edition) => edition.featuredMediaId)?.featuredMediaId || null;
      }
      rememberCover(jonCoverBySlug, group.seriesSlug, group.coverUpstream);
      const { byEdition: _ignored, ...rest } = group;
      out.push(rest);
    }
    return out.sort((a, b) => b.latestDate.localeCompare(a.latestDate));
  }

  function jonGroupToItem(group: JonGroup): HqItem {
    const latestEdition = group.editions.find((edition) => edition.edition !== null)?.edition;
    return {
      id: `jon:${group.seriesSlug}`,
      provider: "jon",
      kind: group.kind,
      name: group.year ? `${group.seriesName} (${group.year})` : group.seriesName,
      publisherId: group.publisherId,
      publisherName: group.publisherName,
      status: null,
      available: true,
      coverUrl: `/api/hq/cover/jon:${group.seriesSlug}`,
      updatedAt: group.latestDate || undefined,
      ...(latestEdition !== undefined && latestEdition !== null
        ? { updatedChapters: latestEdition }
        : {}),
    };
  }

  const JON_POST_FIELDS =
    "id,date,modified,slug,title,excerpt,categories,featured_media,_embedded";

  async function jonCatalog(): Promise<{ groups: JonGroup[]; stale: boolean }> {
    const site = resolveJonSite();
    const { value, stale } = await cached(`jon:catalog:${site}`, Math.max(metadataTtlMs, 10 * 60 * 1000), async () => {
      const { categories } = await jonCategories().catch(() => ({ categories: [] as JonCategory[], stale: false }));
      const roles = jonCategoryRoles(categories);
      const exclude = roles.leituraIds.length ? `&categories_exclude=${roles.leituraIds.join(",")}` : "";
      const maxPages = Math.min(envInt("HQ_JON_MAX_PAGES", 10), 30);
      const editions: JonEdition[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const { status, data, headers } = await fetchJson(
          "jon",
          site,
          `/wp-json/wp/v2/posts?per_page=100&page=${page}&orderby=date&order=desc${exclude}&_embed=wp:featuredmedia&_fields=${JON_POST_FIELDS}`,
          "Jon",
        );
        if (status === 400 && page > 1) break; // página além do fim no WP REST
        if (status < 200 || status >= 300 || !Array.isArray(data)) {
          throw new HqUpstreamError(`Jon respondeu HTTP ${status} nos posts.`, { statusCode: status });
        }
        for (const raw of data) {
          const edition = jonEditionFromPost(raw, roles);
          if (edition) editions.push(edition);
        }
        const totalPages = Number(headers?.get?.("x-wp-totalpages") || 0);
        if (data.length < 100 || (totalPages > 0 && page >= totalPages)) break;
      }
      if (!editions.length) throw new HqUpstreamError("Jon retornou catálogo vazio.");
      return groupJonEditions(editions);
    });
    return { groups: value, stale };
  }

  async function jonRecent(kind?: HqKind, limit = 36): Promise<{ items: HqItem[]; stale: boolean }> {
    const { groups, stale } = await jonCatalog();
    const filtered = groups.filter(
      (group) => (!kind || group.kind === kind) && !(group.kind === "manga" && isAdultMangaText(group.seriesName)),
    );
    return { items: filtered.slice(0, limit).map(jonGroupToItem), stale };
  }

  async function jonPublisher(publisherId: number): Promise<{ items: HqItem[]; stale: boolean }> {
    const { groups, stale } = await jonCatalog();
    return {
      items: groups.filter((group) => group.publisherId === publisherId).map(jonGroupToItem),
      stale,
    };
  }

  async function jonSearch(
    query: string,
    kind?: HqKind,
  ): Promise<{ items: HqItem[]; stale: boolean }> {
    const site = resolveJonSite();
    const key = `jon:search:${site}:${kind || "all"}:${query.toLowerCase()}`;
    const { value, stale } = await cached(key, Math.min(metadataTtlMs, 2 * 60 * 1000), async () => {
      const { categories } = await jonCategories().catch(() => ({ categories: [] as JonCategory[], stale: false }));
      const roles = jonCategoryRoles(categories);
      const exclude = roles.leituraIds.length ? `&categories_exclude=${roles.leituraIds.join(",")}` : "";
      const { status, data } = await fetchJson(
        "jon",
        site,
        `/wp-json/wp/v2/posts?search=${encodeURIComponent(query)}&per_page=60&orderby=relevance${exclude}&_embed=wp:featuredmedia&_fields=${JON_POST_FIELDS}`,
        "Jon",
      );
      if (status < 200 || status >= 300 || !Array.isArray(data)) {
        throw new HqUpstreamError(`Jon respondeu HTTP ${status} na busca.`, { statusCode: status });
      }
      const editions = data
        .map((raw: any) => jonEditionFromPost(raw, roles))
        .filter(Boolean) as JonEdition[];
      const tokens = normalizeTitleKey(query).split(" ").filter(Boolean);
      return groupJonEditions(editions)
        .filter((group) => !kind || group.kind === kind)
        .filter((group) => !(group.kind === "manga" && isAdultMangaText(group.seriesName)))
        .filter((group) => {
          const titleKey = normalizeTitleKey(group.seriesName);
          return tokens.every((token) => titleKey.includes(token));
        })
        .map(jonGroupToItem);
    });
    return { items: value, stale };
  }

  async function jonGroupBySlug(seriesSlug: string): Promise<{ group: JonGroup; stale: boolean }> {
    const catalog = await jonCatalog();
    const found = catalog.groups.find((group) => group.seriesSlug === seriesSlug);
    if (found) return { group: found, stale: catalog.stale };
    // Fora das páginas do catálogo: busca pelo nome do slug e reagrupa.
    const query = seriesSlug.replace(/-\d{4}$/, "").replace(/-/g, " ");
    const site = resolveJonSite();
    const { categories } = await jonCategories().catch(() => ({ categories: [] as JonCategory[], stale: false }));
    const roles = jonCategoryRoles(categories);
    const exclude = roles.leituraIds.length ? `&categories_exclude=${roles.leituraIds.join(",")}` : "";
    const { status, data } = await fetchJson(
      "jon",
      site,
      `/wp-json/wp/v2/posts?search=${encodeURIComponent(query)}&per_page=100${exclude}&_embed=wp:featuredmedia&_fields=${JON_POST_FIELDS}`,
      "Jon",
    );
    if (status >= 200 && status < 300 && Array.isArray(data)) {
      const editions = data
        .map((raw: any) => jonEditionFromPost(raw, roles))
        .filter(Boolean) as JonEdition[];
      const group = groupJonEditions(editions).find((entry) => entry.seriesSlug === seriesSlug);
      if (group) return { group, stale: false };
    }
    throw new HqUnavailableError("HQ não encontrada.", "HQ_NOT_FOUND");
  }

  async function getJonSeries(seriesSlug: string): Promise<{ series: HqSeries; stale: boolean }> {
    const { group, stale } = await jonGroupBySlug(seriesSlug);
    if (group.kind === "manga" && isAdultMangaText(group.seriesName)) {
      throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
    }
    const chapters: HqChapterSummary[] = group.editions.map((edition) => ({
      id: `jon:${edition.postId}`,
      provider: "jon",
      kind: group.kind,
      name: edition.editionLabel || edition.cleanTitle,
      number: edition.edition,
      readable: true,
    }));
    const series: HqSeries = {
      ...jonGroupToItem(group),
      ...(group.excerpt ? { synopsis: group.excerpt } : {}),
      chapters,
    };
    return { series, stale };
  }

  function extractImagesFromHtml(html: string, provider: ProviderKey, siteUrl: string): string[] {
    const $ = cheerio.load(html);
    const urls: string[] = [];
    $("img").each((_i, el) => {
      const url = imgUrlFromTag($(el));
      if (!url) return;
      const validated = validateProviderUrl(url, provider, siteUrl);
      if (!validated) return;
      if (/\/(avatar|logo|favicon|placeholder|spinner|icon)[^/]*$/i.test(new URL(validated).pathname)) return;
      if (!urls.includes(validated)) urls.push(validated);
    });
    const uploads = urls.filter((url) => url.includes("/wp-content/uploads/"));
    return uploads.length >= 3 ? uploads : urls;
  }

  async function jonPostContent(postIdOrSlug: { id?: number; slug?: string }): Promise<any | null> {
    const site = resolveJonSite();
    const path = postIdOrSlug.id
      ? `/wp-json/wp/v2/posts/${postIdOrSlug.id}?_embed=wp:featuredmedia&_fields=id,date,modified,slug,title,excerpt,content,categories,_embedded`
      : `/wp-json/wp/v2/posts?slug=${encodeURIComponent(postIdOrSlug.slug || "")}&_fields=id,date,modified,slug,title,content,categories`;
    const { status, data } = await fetchJson("jon", site, path, "Jon");
    if (status === 404) return null;
    if (status < 200 || status >= 300) {
      throw new HqUpstreamError(`Jon respondeu HTTP ${status} no capítulo.`, { statusCode: status });
    }
    return Array.isArray(data) ? data[0] || null : data;
  }

  async function getJonChapter(postId: number): Promise<HqChapterInternal> {
    const site = resolveJonSite();
    const { value } = await cached(`jon:chapter:${site}:${postId}`, metadataTtlMs, async () => {
      const post = await jonPostContent({ id: postId });
      if (!post) throw new HqUnavailableError("Capítulo indisponível.");
      const { categories } = await jonCategories().catch(() => ({ categories: [] as JonCategory[], stale: false }));
      const roles = jonCategoryRoles(categories);
      const edition = jonEditionFromPost(post, roles);
      const title = stripHtmlText(post?.title?.rendered ?? post?.title);
      const parts = parseJonTitle(title);
      const seriesSlug = edition?.seriesSlug || jonSeriesSlug(parts);
      const kind: HqKind = edition?.kind || "comics";
      if (kind === "manga" && isAdultMangaText(parts.seriesName)) {
        throw new HqUnavailableError("Capítulo indisponível.", "HQ_ADULT_FILTERED");
      }
      const contentHtml = String(post?.content?.rendered || "");
      let pictures = extractImagesFromHtml(contentHtml, "jon", site);
      if (pictures.length < 3) {
        // Leitura mora no post irmão linkado ("Ler online").
        const $ = cheerio.load(contentHtml);
        let readerSlug: string | null = null;
        $("a[href]").each((_i, el) => {
          if (readerSlug) return;
          const href = String($(el).attr("href") || "");
          try {
            const pathname = new URL(href, `${site}/`).pathname.replace(/^\/|\/$/g, "");
            if (/^(ler-online|leitura-online)-[a-z0-9-]+$/.test(pathname)) readerSlug = pathname;
          } catch {
            /* href inválido */
          }
        });
        if (readerSlug) {
          const reader = await jonPostContent({ slug: readerSlug }).catch(() => null);
          const readerImages = reader
            ? extractImagesFromHtml(String(reader?.content?.rendered || ""), "jon", site)
            : [];
          if (readerImages.length > pictures.length) pictures = readerImages;
        }
      }
      if (pictures.length < 3 && roles.leituraIds.length) {
        // Sem link no post: procura o post de leitura da mesma
        // série+ano+edição na categoria leitura-online.
        const { status, data } = await fetchJson(
          "jon",
          site,
          `/wp-json/wp/v2/posts?search=${encodeURIComponent(parts.seriesName)}&categories=${roles.leituraIds.join(",")}&per_page=30&_fields=id,slug,title,content`,
          "Jon",
        ).catch(() => ({ status: 0, data: null, headers: null }));
        if (status >= 200 && status < 300 && Array.isArray(data)) {
          for (const candidate of data) {
            const candidateParts = parseJonTitle(candidate?.title?.rendered ?? candidate?.title);
            if (
              normalizeTitleKey(candidateParts.seriesName) === normalizeTitleKey(parts.seriesName) &&
              candidateParts.edition === parts.edition &&
              (candidateParts.year === null || parts.year === null || candidateParts.year === parts.year)
            ) {
              const images = extractImagesFromHtml(String(candidate?.content?.rendered || ""), "jon", site);
              if (images.length > pictures.length) pictures = images;
              break;
            }
          }
        }
      }
      if (!pictures.length) throw new HqUnavailableError("Capítulo indisponível.");
      let previousChapterId: string | null = null;
      let nextChapterId: string | null = null;
      try {
        const { group } = await jonGroupBySlug(seriesSlug);
        const siblings = group.editions.map((entry) => ({
          id: `jon:${entry.postId}`,
          number: entry.edition,
        }));
        // Post que perdeu o dedupe da edição continua legível e com
        // vizinhos: entra na lista na posição da edição dele.
        if (!siblings.some((entry) => entry.id === `jon:${postId}`) && parts.edition !== null) {
          const sameEdition = siblings.find((entry) => entry.number === parts.edition);
          if (sameEdition) sameEdition.id = `jon:${postId}`;
          else {
            siblings.push({ id: `jon:${postId}`, number: parts.edition });
            siblings.sort((x, y) => (y.number ?? -1) - (x.number ?? -1));
          }
        }
        const prevNext = computePrevNext(siblings, `jon:${postId}`);
        previousChapterId = prevNext.previousChapterId;
        nextChapterId = prevNext.nextChapterId;
      } catch {
        /* vizinhos são enfeite: capítulo legível não cai por eles */
      }
      return {
        id: `jon:${postId}`,
        provider: "jon",
        kind,
        name: parts.editionLabel || parts.cleanTitle,
        number: parts.edition,
        seriesId: `jon:${seriesSlug}`,
        seriesName: parts.year ? `${parts.seriesName} (${parts.year})` : parts.seriesName,
        pictures,
        previousChapterId,
        nextChapterId,
      } as HqChapterInternal;
    });
    return value;
  }

  /** Fallback do capítulo HQ Now: mesmo título + mesma edição no Jon. */
  async function findJonChapterByTitle(
    seriesName: string,
    edition: number | null,
  ): Promise<HqChapterInternal | null> {
    if (edition === null) return null;
    const titleKey = normalizeTitleKey(seriesName);
    const year = yearOfName(seriesName);
    let groups: JonGroup[] = [];
    try {
      groups = (await jonCatalog()).groups;
    } catch {
      groups = [];
    }
    let group = groups.find(
      (entry) =>
        entry.kind === "comics" &&
        normalizeTitleKey(entry.seriesName) === titleKey &&
        (year === null || entry.year === null || entry.year === year),
    );
    if (!group) {
      const search = await jonSearch(seriesName.replace(/\(\d{4}\)/g, "").trim(), "comics").catch(() => null);
      const candidate = search?.items.find((item) => normalizeTitleKey(item.name) === titleKey);
      if (candidate) {
        const slug = String(candidate.id).replace(/^jon:/, "");
        group = (await jonGroupBySlug(slug).catch(() => null))?.group;
      }
    }
    const match = group?.editions.find((entry) => entry.edition === edition);
    if (!match) return null;
    return getJonChapter(match.postId);
  }

  // =====================================================================
  // MangaLivre
  // =====================================================================

  function mangaEntryToItem(entry: MangaListEntry): HqItem {
    const cover = validateProviderUrl(entry.coverUpstream, "mangalivre", resolveMangaSite());
    rememberCover(mangaCoverBySlug, entry.slug, cover);
    return {
      id: `manga:${entry.slug}`,
      provider: "mangalivre",
      kind: "manga",
      name: entry.name || entry.slug.replace(/-/g, " "),
      publisherId: null,
      publisherName: null,
      status: null,
      available: true,
      coverUrl: `/api/hq/cover/manga:${entry.slug}`,
    };
  }

  async function mangaListPage(
    pathAndQuery: string,
    cacheKey: string,
    ttlMs: number,
  ): Promise<{ items: HqItem[]; stale: boolean }> {
    const site = resolveMangaSite();
    const { value, stale } = await cached(`manga:${cacheKey}:${site}`, ttlMs, async () => {
      const { status, text } = await fetchText("mangalivre", site, pathAndQuery, { label: "MangaLivre" });
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`MangaLivre respondeu HTTP ${status}.`, { statusCode: status });
      }
      return parseMangaListHtml(text, site)
        .filter((entry) => !entry.adult)
        .map(mangaEntryToItem);
    });
    return { items: value, stale };
  }

  async function mangaHome(): Promise<{
    recent: HqItem[];
    popular: HqItem[];
    stale: boolean;
    degraded: boolean;
  }> {
    const [recentResult, popularResult] = await Promise.allSettled([
      mangaListPage("/manga/?m_orderby=latest", "home:recent", metadataTtlMs),
      mangaListPage("/manga/?m_orderby=views", "home:popular", metadataTtlMs),
    ]);
    let recent = recentResult.status === "fulfilled" ? recentResult.value.items : [];
    let popular = popularResult.status === "fulfilled" ? popularResult.value.items : [];
    let stale =
      (recentResult.status === "fulfilled" && recentResult.value.stale) ||
      (popularResult.status === "fulfilled" && popularResult.value.stale);
    let degraded = recentResult.status === "rejected" || popularResult.status === "rejected";
    if (!recent.length && !popular.length) {
      // Archive Madara fora/mudou: home crua ainda lista mangás.
      const home = await mangaListPage("/", "home:fallback", metadataTtlMs);
      recent = home.items;
      stale = stale || home.stale;
      degraded = true;
    }
    return {
      recent: recent.slice(0, 36),
      popular: popular.slice(0, 36),
      stale,
      degraded,
    };
  }

  async function mangaSearch(query: string): Promise<{ items: HqItem[]; stale: boolean }> {
    const path = `/?s=${encodeURIComponent(query)}&post_type=wp-manga`;
    const result = await mangaListPage(path, `search:${query.toLowerCase()}`, Math.min(metadataTtlMs, 2 * 60 * 1000));
    if (result.items.length) return { items: result.items.slice(0, 60), stale: result.stale };
    const fallback = await mangaListPage(
      `/manga/?s=${encodeURIComponent(query)}`,
      `search-archive:${query.toLowerCase()}`,
      Math.min(metadataTtlMs, 2 * 60 * 1000),
    ).catch(() => ({ items: [] as HqItem[], stale: result.stale }));
    return { items: fallback.items.slice(0, 60), stale: result.stale || fallback.stale };
  }

  async function getMangaSeries(slug: string): Promise<{ series: HqSeries; stale: boolean }> {
    const site = resolveMangaSite();
    const { value, stale } = await cached(`manga:series:${site}:${slug}`, metadataTtlMs, async () => {
      const { status, text } = await fetchText("mangalivre", site, `/manga/${slug}/`, { label: "MangaLivre" });
      if (status === 404) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`MangaLivre respondeu HTTP ${status} na série.`, { statusCode: status });
      }
      const parsed = parseMangaSeriesHtml(text, slug, site);
      if (!parsed.name && !parsed.chapters.length) {
        throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      }
      if (parsed.adult) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
      const cover = validateProviderUrl(parsed.coverUpstream, "mangalivre", site);
      rememberCover(mangaCoverBySlug, slug, cover);
      const chapters: HqChapterSummary[] = parsed.chapters.map((chapter) => ({
        id: `manga:${slug}:${chapter.chapterSlug}`,
        provider: "mangalivre",
        kind: "manga",
        name: chapter.name,
        number: chapter.number,
        readable: true,
      }));
      const series: HqSeries = {
        id: `manga:${slug}`,
        provider: "mangalivre",
        kind: "manga",
        name: parsed.name || slug.replace(/-/g, " "),
        publisherId: null,
        publisherName: parsed.genres.length ? parsed.genres.slice(0, 3).join(" · ") : null,
        status: parsed.status,
        available: true,
        coverUrl: `/api/hq/cover/manga:${slug}`,
        ...(parsed.synopsis ? { synopsis: parsed.synopsis } : {}),
        chapters,
      };
      return series;
    });
    return { series: value, stale };
  }

  async function getMangaChapter(slug: string, chapterSlug: string): Promise<HqChapterInternal> {
    const site = resolveMangaSite();
    const { value } = await cached(
      `manga:chapter:${site}:${slug}:${chapterSlug}`,
      metadataTtlMs,
      async () => {
        // Série (cacheada) confirma filtro adulto + vizinhos; falha
        // dela não bloqueia capítulo, adulto confirmado bloqueia.
        let series: HqSeries | null = null;
        try {
          series = (await getMangaSeries(slug)).series;
        } catch (err: any) {
          if (err instanceof HqUnavailableError && err.code === "HQ_ADULT_FILTERED") throw err;
        }
        const paths = [
          `/manga/${slug}/${chapterSlug}/`,
          `/capitulo/${slug}-${chapterSlug}/`,
          `/capitulo/${chapterSlug}/`,
        ].filter((path, index, all) => all.indexOf(path) === index);
        let pictures: string[] = [];
        let title = "";
        let lastStatus = 0;
        for (const path of paths) {
          const { status, text } = await fetchText("mangalivre", site, path, { label: "MangaLivre" });
          lastStatus = status;
          if (status === 404) continue;
          if (status < 200 || status >= 300) {
            throw new HqUpstreamError(`MangaLivre respondeu HTTP ${status} no capítulo.`, {
              statusCode: status,
            });
          }
          const parsed = parseMangaChapterHtml(text);
          const validated = parsed.images
            .map((url) => validateProviderUrl(url, "mangalivre", site))
            .filter(Boolean) as string[];
          if (validated.length > pictures.length) {
            pictures = validated;
            title = parsed.title;
          }
          if (pictures.length) break;
        }
        if (!pictures.length) {
          if (lastStatus === 404) throw new HqUnavailableError("Capítulo indisponível.");
          throw new HqUnavailableError("Capítulo indisponível.");
        }
        const number = chapterNumberFromSlug(chapterSlug, title);
        let previousChapterId: string | null = null;
        let nextChapterId: string | null = null;
        if (series) {
          const siblings = series.chapters.map((chapter) => ({
            id: String(chapter.id),
            number: typeof chapter.number === "number" ? chapter.number : null,
          }));
          const prevNext = computePrevNext(siblings, `manga:${slug}:${chapterSlug}`);
          previousChapterId = prevNext.previousChapterId;
          nextChapterId = prevNext.nextChapterId;
        }
        const chapterName =
          series?.chapters.find((chapter) => String(chapter.id) === `manga:${slug}:${chapterSlug}`)?.name ||
          (number !== null ? `Capítulo ${number}` : chapterSlug);
        return {
          id: `manga:${slug}:${chapterSlug}`,
          provider: "mangalivre",
          kind: "manga",
          name: chapterName,
          number,
          seriesId: `manga:${slug}`,
          seriesName: series?.name || null,
          pictures,
          previousChapterId,
          nextChapterId,
        } as HqChapterInternal;
      },
    );
    return value;
  }

  // =====================================================================
  // Imagens (capa/página) no cache em disco compartilhado
  // =====================================================================

  async function getCoverImage(seriesId: string): Promise<HqImage> {
    if (seriesId.startsWith("jon:")) {
      const slug = seriesId.slice(4);
      const site = resolveJonSite();
      return imageProxy(
        `jon:cover:${slug}`,
        async () => {
          const known = jonCoverBySlug.get(slug);
          if (known) return known;
          const { group } = await jonGroupBySlug(slug);
          if (group.coverUpstream) return group.coverUpstream;
          // _embedded pode não vir com _fields: resolve a mídia pelo id.
          if (group.featuredMediaId) {
            const { status, data } = await fetchJson(
              "jon",
              site,
              `/wp-json/wp/v2/media/${group.featuredMediaId}?_fields=source_url,media_details`,
              "Jon",
            );
            if (status >= 200 && status < 300 && data) {
              const url = validateProviderUrl(
                data?.media_details?.sizes?.medium_large?.source_url ||
                  data?.media_details?.sizes?.large?.source_url ||
                  data?.source_url,
                "jon",
                site,
              );
              rememberCover(jonCoverBySlug, slug, url);
              return url;
            }
          }
          return null;
        },
        { validate: (raw) => validateProviderUrl(raw, "jon", site), referer: `${site}/`, label: "Jon" },
      );
    }
    const slug = seriesId.replace(/^manga:/, "");
    const site = resolveMangaSite();
    return imageProxy(
      `manga:cover:${slug}`,
      async () => {
        const known = mangaCoverBySlug.get(slug);
        if (known) return known;
        await getMangaSeries(slug);
        return mangaCoverBySlug.get(slug) || null;
      },
      {
        validate: (raw) => validateProviderUrl(raw, "mangalivre", site),
        referer: `${site}/`,
        label: "MangaLivre",
      },
    );
  }

  async function getPageImage(chapterId: string, page: number): Promise<HqImage> {
    const isJon = chapterId.startsWith("jon:");
    const site = isJon ? resolveJonSite() : resolveMangaSite();
    const provider: ProviderKey = isJon ? "jon" : "mangalivre";
    return imageProxy(
      `${provider === "jon" ? "jon" : "manga"}:page:${chapterId}:${page}`,
      async () => {
        const chapter = isJon
          ? await getJonChapter(Number(chapterId.slice(4)))
          : await getMangaChapter(...(chapterId.split(":").slice(1) as [string, string]));
        const url = chapter.pictures[page - 1];
        if (!url) throw new HqUnavailableError("Página indisponível.", "HQ_PAGE_UNAVAILABLE");
        return url;
      },
      {
        validate: (raw) => validateProviderUrl(raw, provider, site),
        referer: `${site}/`,
        label: isJon ? "Jon" : "MangaLivre",
      },
    );
  }

  // =====================================================================
  // Health / cache admin
  // =====================================================================

  const probeCache = new Map<ProviderKey, { at: number; result: ProviderHealth }>();

  async function probeOne(provider: ProviderKey, fresh: boolean): Promise<ProviderHealth> {
    const enabled = provider === "jon" ? isJonEnabled() : isMangaEnabled();
    const site = provider === "jon" ? resolveJonSite() : resolveMangaSite();
    const name = provider === "jon" ? "Fonte Jon" : "Fonte MangaLivre";
    if (!enabled) {
      return {
        provider,
        ok: false,
        enabled: false,
        name,
        url: site,
        category: "catalog",
        status: "OFFLINE",
        latencyMs: null,
        statusCode: 503,
        note: "Desligada pelo painel (Controle HQ) — títulos desta fonte somem da vitrine.",
      };
    }
    const cachedProbe = probeCache.get(provider);
    const ttl = cachedProbe?.result.status === "ONLINE" ? 60 * 1000 : 30 * 1000;
    if (!fresh && cachedProbe && Date.now() - cachedProbe.at < ttl) return cachedProbe.result;
    const start = Date.now();
    let result: ProviderHealth;
    try {
      let detail: string;
      if (provider === "jon") {
        const { status, data } = await fetchJson(
          "jon",
          site,
          "/wp-json/wp/v2/categories?per_page=1&_fields=id,name,slug",
          "Jon",
        );
        if (status < 200 || status >= 300 || !Array.isArray(data) || !data.length) {
          throw new HqUpstreamError(`Jon respondeu HTTP ${status} no probe.`, { statusCode: status });
        }
        detail = "WP REST respondeu (categories) — catálogo Jon no ar.";
      } else {
        const { status, text } = await fetchText("mangalivre", site, "/manga/?m_orderby=latest", {
          label: "MangaLivre",
        });
        if (status < 200 || status >= 300) {
          throw new HqUpstreamError(`MangaLivre respondeu HTTP ${status} no probe.`, { statusCode: status });
        }
        const items = parseMangaListHtml(text, site);
        if (!items.length) throw new HqUpstreamError("MangaLivre respondeu sem mangás no probe.");
        detail = `Madara respondeu com ${items.length} mangá(s) na lista — catálogo no ar.`;
      }
      result = {
        provider,
        ok: true,
        enabled: true,
        name,
        url: site,
        category: "catalog",
        status: "ONLINE",
        latencyMs: Date.now() - start,
        statusCode: 200,
        note: detail,
      };
    } catch (err: any) {
      const timeout = err instanceof HqUpstreamError && err.timeout;
      result = {
        provider,
        ok: false,
        enabled: true,
        name,
        url: site,
        category: "catalog",
        status: timeout ? "NAO_CONFIRMADO" : "OFFLINE",
        latencyMs: null,
        statusCode: err instanceof HqUpstreamError ? err.statusCode : 0,
        ...(timeout
          ? { note: "Timeout no probe — resultado inconclusivo; re-sonda automática." }
          : { error: String(err?.message || err) }),
      };
    }
    probeCache.set(provider, { at: Date.now(), result });
    return result;
  }

  async function probeHealthProviders(
    fresh = false,
  ): Promise<Record<ProviderKey, ProviderHealth>> {
    const [jon, mangalivre] = await Promise.all([probeOne("jon", fresh), probeOne("mangalivre", fresh)]);
    return { jon, mangalivre };
  }

  function getCacheStats(): { metadataEntries: number; coverEntries: number; inflight: number } {
    return {
      metadataEntries: metaCache.size,
      coverEntries: jonCoverBySlug.size + mangaCoverBySlug.size,
      inflight: inflight.size,
    };
  }

  function clearMetadataCaches(): { metadataEntries: number; coverEntries: number } {
    const cleared = getCacheStats();
    metaCache.clear();
    jonCoverBySlug.clear();
    mangaCoverBySlug.clear();
    probeCache.clear();
    return { metadataEntries: cleared.metadataEntries, coverEntries: cleared.coverEntries };
  }

  return {
    jonRecent,
    jonPublisher,
    jonSearch,
    getJonSeries,
    getJonChapter,
    findJonChapterByTitle,
    mangaHome,
    mangaSearch,
    getMangaSeries,
    getMangaChapter,
    getCoverImage,
    getPageImage,
    probeHealthProviders,
    getCacheStats,
    clearMetadataCaches,
    isJonEnabled,
    isMangaEnabled,
  };
}

export type HqProvidersService = ReturnType<typeof createHqProvidersService>;
export type HqProviderHealth = Awaited<ReturnType<HqProvidersService["probeHealthProviders"]>>[ProviderKey];

export const hqProvidersService = createHqProvidersService();
