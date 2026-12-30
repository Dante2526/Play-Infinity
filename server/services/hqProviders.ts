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
 * Kami Sama (leitor.kamisama.com.br, tema Madara): reserva de
 * mangá especializada em Dragon Ball (Super completo; clássico
 * parcial) — mesmo parser Madara, capítulos via ajax/chapters
 * quando a página da série não lista. Ids kami:<slug> /
 * kami:<slug>:<chapterSlug>.
 *
 * OxeAnimes/Taiyo (oxeanimes.com.br, SSR): catálogo Taiyo em
 * português atrás do agregador (o taiyo.moe direto pede login).
 * Busca/home/série/leitor em HTML SSR, páginas no cdn.taiyo.moe.
 * Preenche clássicos que faltavam (Naruto, Fullmetal, Fairy Tail,
 * Tokyo Ghoul, Haikyuu, Slam Dunk, Tower of God). Ids
 * oxe:<uuid> / oxe:<uuid>:<chapterUuid>.
 *
 * KitSuneYako (kitsuneyako.com, WordPress custom): catálogo
 * pt-BR com Death Note e Yu Yu Hakusho (quase: falta o 59),
 * páginas em cdn.kitsuneyako.com. Ids kitsune:<slug> /
 * kitsune:<slug>:<numero>.
 *
 * MangaFlix (mangaflix.net, API JSON própria): fecha os buracos —
 * Yu Yu Hakusho 1–175 completo (inclui o 59) e Dragon Ball
 * clássico 1–520 sem buraco. Busca/série/capítulo via
 * api.<host>/v1, páginas em cdn/static.mangaflix.net. Ids
 * flix:<mongoId> / flix:<mongoId>:<numero>.
 *
 * OrangeManga (orangemanga.com): catálogo geral de mangá/manhwa/
 * manhua via API JSON pública do próprio frontend
 * (api.<host>/api/catalog/…). Preenche faltantes do MangaLivre
 * (Vagabond, Vinland Saga, Frieren…) e reforça populares. Novel
 * (capítulo em texto) e adulto (gênero hentai/…) ficam fora em
 * lista, série e capítulo direto. Ids orange:<slug> /
 * orange:<slug>:<chapterNumber>.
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
import { isPrivateOrLocalHost } from "../utils/helpers";
import { canonicalHqTitleKey, isCanonicalAliasKey } from "./hqCollections";
import { BYTE_BLOCKED_TITLE, isSameFamilySuccessor, runByteRepairLadder } from "./byteAutoRepair";
import { createSharedFileCache } from "./sharedFileCache";

export const DEFAULT_JON_SITE_URL = "https://jondomingues.com";
export const DEFAULT_MANGA_SITE_URL = "https://mangalivre.to";
export const DEFAULT_KAMI_SITE_URL = "https://leitor.kamisama.com.br";
export const DEFAULT_ORANGE_SITE_URL = "https://orangemanga.com";
export const DEFAULT_OXE_SITE_URL = "https://oxeanimes.com.br";
export const DEFAULT_KITSUNE_SITE_URL = "https://kitsuneyako.com";
export const DEFAULT_FLIX_SITE_URL = "https://mangaflix.net";

type ProviderKey = "jon" | "mangalivre" | "kamisama" | "orangemanga" | "oxe" | "kitsune" | "mangaflix";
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
  kamiSiteUrl?: string | (() => string);
  orangeSiteUrl?: string | (() => string);
  oxeSiteUrl?: string | (() => string);
  kitsuneSiteUrl?: string | (() => string);
  flixSiteUrl?: string | (() => string);
  jonEnabled?: boolean | (() => boolean);
  mangaEnabled?: boolean | (() => boolean);
  kamiEnabled?: boolean | (() => boolean);
  orangeEnabled?: boolean | (() => boolean);
  oxeEnabled?: boolean | (() => boolean);
  kitsuneEnabled?: boolean | (() => boolean);
  flixEnabled?: boolean | (() => boolean);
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

/** Escapa metacaracteres p/ interpolar slug em RegExp sem virar padrão. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function jonSiteUrl(): string {
  return validHttpUrl(process.env.HQ_JON_SITE_URL, DEFAULT_JON_SITE_URL);
}

export function mangaSiteUrl(): string {
  return validHttpUrl(process.env.HQ_MANGA_SITE_URL, DEFAULT_MANGA_SITE_URL);
}

export function kamiSiteUrl(): string {
  return validHttpUrl(process.env.HQ_KAMI_SITE_URL, DEFAULT_KAMI_SITE_URL);
}

export function orangeSiteUrl(): string {
  return validHttpUrl(process.env.HQ_ORANGE_SITE_URL, DEFAULT_ORANGE_SITE_URL);
}

export function oxeSiteUrl(): string {
  return validHttpUrl(process.env.HQ_OXE_SITE_URL, DEFAULT_OXE_SITE_URL);
}

export function kitsuneSiteUrl(): string {
  return validHttpUrl(process.env.HQ_KITSUNE_SITE_URL, DEFAULT_KITSUNE_SITE_URL);
}

export function flixSiteUrl(): string {
  return validHttpUrl(process.env.HQ_FLIX_SITE_URL, DEFAULT_FLIX_SITE_URL);
}

/** Fail-open: só "0"/"false" explícito no env desliga. */
export function jonEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_JON_ENABLED ?? "").trim());
}

export function mangaEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_MANGA_ENABLED ?? "").trim());
}

export function kamiEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_KAMI_ENABLED ?? "").trim());
}

export function orangeEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_ORANGE_ENABLED ?? "").trim());
}

export function oxeEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_OXE_ENABLED ?? "").trim());
}

export function kitsuneEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_KITSUNE_ENABLED ?? "").trim());
}

export function flixEnabled(): boolean {
  return !/^(0|false|off)$/i.test(String(process.env.HQ_FLIX_ENABLED ?? "").trim());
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
  /\b(hentai|adult|adulto|erotico|erotica|smut|porn|pornografico|pornografica|mature|nsfw)\b|18\+|\+18|sem censura/i;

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
  kamisama: ["kamisama.com.br"],
  // Capas/páginas do OrangeManga moram neste host exato de storage;
  // a API é api.<site>. Host exato, nunca o domínio pai inteiro.
  orangemanga: ["orangemanga.com", "orangemanga-storage.rocketstudio.tech"],
  // Páginas/capas do catálogo Taiyo moram neste host exato de CDN.
  oxe: ["oxeanimes.com.br", "cdn.taiyo.moe"],
  kitsune: ["kitsuneyako.com", "cdn.kitsuneyako.com"],
  mangaflix: ["mangaflix.net", "cdn.mangaflix.net", "static.mangaflix.net"],
};

// Byte auto-reparo: domínio sucessor da mesma família adotado em
// runtime depois de prova forte (ver fetchText), persistido entre
// workers — fonte HQ que migra de domínio não espera deploy nem
// troca manual no painel. Só origem validada entra aqui.
const adoptedHqOrigins = createSharedFileCache<{ origins: Partial<Record<ProviderKey, string>> }>({
  name: "hq-adopted-origins-cache.json",
  defaultTtlMs: 30 * 24 * 60 * 60 * 1000,
  validate: (value): value is { origins: Partial<Record<ProviderKey, string>> } =>
    !!value && typeof value === "object"
    && typeof (value as any).origins === "object" && (value as any).origins !== null,
});
export function getAdoptedHqOrigin(provider: ProviderKey): string | null {
  return adoptedHqOrigins.get("adopted")?.origins?.[provider] || null;
}
function adoptHqOrigin(provider: ProviderKey, origin: string, label: string): void {
  const current = adoptedHqOrigins.get("adopted")?.origins || {};
  if (current[provider] === origin) return;
  adoptedHqOrigins.set("adopted", { origins: { ...current, [provider]: origin } });
  console.log(`[byte-auto-repair] ${label} dominio-sucessor adotado: ${origin} (prova: redirect+catalogo)`);
}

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
  const adopted = getAdoptedHqOrigin(provider);
  if (adopted) {
    try { roots.add(hostRoot(new URL(adopted).hostname)); } catch { /* origem adotada já validada */ }
  }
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
function coverSizeScore(url: string | null | undefined): number {
  if (!url) return 0;
  const sized = /-(\d+)x(\d+)\.(?:webp|jpe?g|png|avif)(?:\?|$)/i.exec(url);
  if (sized) return Number(sized[1]) * Number(sized[2]);
  return Number.MAX_SAFE_INTEGER / 2; // sem sufixo = original, maior que thumb
}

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
    // Container só do item: .row/li/coluna abraçam a fileira/widget
    // inteiro e a 1ª imagem vira capa do vizinho (Colorist em TBATE/
    // Boruto/Madrasta, print do Near em 2026-12-24).
    const container = $link.closest(
      ".page-item-detail, .c-tabs-item, .popular-item-wrap, .manga-item",
    );
    // Capa só do próprio link; sem img no link, só imagem do container
    // cujo link pai é este mesmo slug.
    let coverImg = $img;
    if (!coverImg.length && container.length) {
      container.find("img").each((_j, imgEl) => {
        if (coverImg.length) return;
        const parentHref = String($(imgEl).closest("a[href]").attr("href") || "");
        try {
          const parentPath = new URL(parentHref, `${siteUrl}/`).pathname;
          if (parentPath.toLowerCase() === `/manga/${slug}/` || parentPath.toLowerCase() === `/manga/${slug}`) {
            coverImg = $(imgEl);
          }
        } catch { /* href inválido: sem capa deste container */ }
      });
    }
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
    const coverUpstream = imgUrlFromTag(coverImg);
    const existing = bySlug.get(slug);
    if (!existing) {
      bySlug.set(slug, { slug, name, coverUpstream, adult });
    } else {
      if (!existing.name && name) existing.name = name;
      // Widget 75x106 não rebaixa capa 350x476 já vista; maior vence.
      if (coverSizeScore(coverUpstream) > coverSizeScore(existing.coverUpstream)) {
        existing.coverUpstream = coverUpstream;
      }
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
  const nested = new RegExp(`^/manga/${escapeRegExp(slug)}/([^/]+)/?$`, "i").exec(pathname);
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
// OxeAnimes/Taiyo (SSR Next): parsers de HTML
// ---------------------------------------------------------------------

const OXE_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export interface OxeListEntry {
  uuid: string;
  name: string;
  coverUpstream: string | null;
  adult: boolean;
  status: string | null;
}

/** Capa do card vem via /api/manga-img?u=<cdn taiyo codificado>. */
function oxeCoverFromImg($img: any): string | null {
  const raw = imgUrlFromTag($img);
  if (!raw) return null;
  try {
    const parsed = new URL(decodeEntities(raw), "https://oxeanimes.com.br/");
    const upstream = parsed.searchParams.get("u");
    if (upstream) return upstream;
  } catch { /* cai pro raw */ }
  return raw;
}

/** Cards da lista Oxe: link /manga/taiyo_<uuid>, título no alt. */
export function parseOxeListHtml(html: string): OxeListEntry[] {
  const $ = cheerio.load(html);
  const byUuid = new Map<string, OxeListEntry>();
  const re = new RegExp(`^/manga/taiyo_(${OXE_UUID})/?$`, "i");
  $("a[href]").each((_i, el) => {
    const href = String($(el).attr("href") || "");
    let pathname = "";
    try { pathname = new URL(href, "https://oxeanimes.com.br/").pathname; } catch { return; }
    const match = re.exec(pathname);
    if (!match) return;
    const uuid = match[1].toLowerCase();
    const $link = $(el);
    const $img = $link.find("img").first();
    const name = cleanMangaName($img.attr("alt") || $link.attr("title") || "");
    if (!name) return;
    const text = stripHtmlText($(el).text());
    // Card sem capítulo (Yu Yu Hakusho no Taiyo: ficha vazia) não é
    // vitrine legível — fora da lista em vez de card morto.
    if (!/cap\.\s*\d/i.test(text)) return;
    const adult = isAdultMangaText(text) || isAdultMangaText(name);
    const status = /finalizado/i.test(text) ? "Finalizado" : /em publica/i.test(text) ? "Em publicação" : null;
    const coverUpstream = oxeCoverFromImg($img);
    const existing = byUuid.get(uuid);
    if (!existing) byUuid.set(uuid, { uuid, name, coverUpstream, adult, status });
    else {
      if (!existing.coverUpstream && coverUpstream) existing.coverUpstream = coverUpstream;
      if (adult) existing.adult = true;
    }
  });
  return [...byUuid.values()];
}

export interface OxeSeriesParsed {
  name: string;
  coverUpstream: string | null;
  synopsis: string;
  adult: boolean;
  chapters: Array<{ chapterUuid: string; name: string; number: number | null }>;
}

export function parseOxeSeriesHtml(html: string): OxeSeriesParsed {
  const $ = cheerio.load(html);
  const name =
    cleanMangaName($("h1").first().text()) ||
    cleanMangaName($('meta[property="og:title"]').attr("content") || "");
  const synopsis = stripHtmlText(
    $('meta[property="og:description"]').attr("content") || "",
  ).slice(0, 4000);
  let coverUpstream: string | null = null;
  $("img").each((_i, el) => {
    if (coverUpstream) return;
    const url = oxeCoverFromImg($(el));
    if (url && /\/covers\//.test(url)) coverUpstream = url;
  });
  // Adulto na série: capa ganha classe adult-cover (badge +18 só no card).
  const adult = isAdultMangaText(name) || $("img.adult-cover").length > 0;
  const chapters: OxeSeriesParsed["chapters"] = [];
  const seen = new Set<string>();
  const re = new RegExp(`^/read/taiyo_(${OXE_UUID})/?$`, "i");
  $("a[href]").each((_i, el) => {
    const href = String($(el).attr("href") || "");
    let pathname = "";
    try { pathname = new URL(href, "https://oxeanimes.com.br/").pathname; } catch { return; }
    const match = re.exec(pathname);
    if (!match) return;
    const chapterUuid = match[1].toLowerCase();
    if (seen.has(chapterUuid)) return;
    const label = stripHtmlText($(el).text());
    if (/começar a ler/i.test(label)) return;
    seen.add(chapterUuid);
    const numberMatch = /cap[ií]tulo\s*(\d+(?:\.\d+)?)/i.exec(label);
    const number = numberMatch ? Number(numberMatch[1]) : null;
    chapters.push({
      chapterUuid,
      name: label || (number !== null ? `Capítulo ${number}` : chapterUuid),
      number,
    });
  });
  chapters.sort((a, b) => Number(b.number ?? -1) - Number(a.number ?? -1));
  return { name, coverUpstream, synopsis, adult, chapters };
}

export function parseOxeChapterHtml(html: string): string[] {
  const $ = cheerio.load(html);
  const images: string[] = [];
  $("img").each((_i, el) => {
    const url = imgUrlFromTag($(el));
    if (url && /\/chapters\//.test(url) && !images.includes(url)) images.push(url);
  });
  return images;
}


// ---------------------------------------------------------------------
// KitSuneYako (WordPress custom): parsers de HTML
// ---------------------------------------------------------------------

export interface KitsuneListEntry {
  slug: string;
  name: string;
  coverUpstream: string | null;
  adult: boolean;
  status: string | null;
}

/** Cards inkra: link /manga/<slug>/ com capa+alt e título no h3. */
export function parseKitsuneListHtml(html: string): KitsuneListEntry[] {
  const $ = cheerio.load(html);
  const bySlug = new Map<string, KitsuneListEntry>();
  $("a[href]").each((_i, el) => {
    const href = String($(el).attr("href") || "");
    let pathname = "";
    try { pathname = new URL(href, "https://kitsuneyako.com/").pathname; } catch { return; }
    const match = /^\/manga\/([a-z0-9][a-z0-9-]*)\/?$/i.exec(pathname);
    if (!match) return;
    const slug = match[1].toLowerCase();
    if (["feed"].includes(slug)) return;
    const $link = $(el);
    const $img = $link.find("img").first();
    const container = $link.closest("article, .inkra-catalog-card");
    const name = cleanMangaName(
      $img.attr("alt") || container.find("h3 a").first().text() || $(el).text(),
    );
    if (!name || name.length > 200) return;
    const text = stripHtmlText(container.length ? container.text() : $(el).text());
    const adult = isAdultMangaText(text) || isAdultMangaText(name) || /adulto|maduro/i.test(text);
    const status = /completa/i.test(text) ? "Completa" : null;
    const coverUpstream = imgUrlFromTag($img);
    const existing = bySlug.get(slug);
    if (!existing) bySlug.set(slug, { slug, name, coverUpstream, adult, status });
    else {
      if (!existing.coverUpstream && coverUpstream) existing.coverUpstream = coverUpstream;
      if (adult) existing.adult = true;
    }
  });
  return [...bySlug.values()];
}

export interface KitsuneSeriesParsed {
  name: string;
  coverUpstream: string | null;
  synopsis: string;
  genres: string[];
  adult: boolean;
  chapters: Array<{ number: number; name: string }>;
}

export function parseKitsuneSeriesHtml(html: string, slug: string): KitsuneSeriesParsed {
  const $ = cheerio.load(html);
  const name =
    cleanMangaName($("h1").first().text()) ||
    cleanMangaName(($('meta[property="og:title"]').attr("content") || "").replace(/\s*[–-]\s*KitSuneYako.*$/i, ""));
  const synopsis = stripHtmlText(
    $('meta[property="og:description"]').attr("content") || "",
  ).slice(0, 4000);
  const coverUpstream =
    decodeEntities(String($('meta[property="og:image"]').attr("content") || "")).trim() || null;
  const genres = $('a[href*="/genres/"]')
    .map((_i, el) => stripHtmlText($(el).text()))
    .get()
    .filter(Boolean);
  const adult =
    genres.some((genre) => isAdultMangaText(genre) || /adulto|maduro/i.test(genre)) ||
    isAdultMangaText(name);
  const byNumber = new Map<number, string>();
  const re = new RegExp("^/" + escapeRegExp(slug) + "-capitulo-([0-9]+(?:\\.[0-9]+)?)/?$", "i");
  $("a[href]").each((_i, el) => {
    const href = String($(el).attr("href") || "");
    let pathname = "";
    try { pathname = new URL(href, "https://kitsuneyako.com/").pathname; } catch { return; }
    const match = re.exec(pathname);
    if (!match) return;
    const number = Number(match[1]);
    if (!Number.isFinite(number) || byNumber.has(number)) return;
    const label = stripHtmlText($(el).text());
    byNumber.set(number, label && label.length <= 160 ? label : `Capítulo ${number}`);
  });
  const chapters = [...byNumber.entries()]
    .map(([number, name]) => ({ number, name }))
    .sort((a, b) => b.number - a.number);
  return { name, coverUpstream, synopsis, genres, adult, chapters };
}

export function parseKitsuneChapterHtml(html: string): string[] {
  const $ = cheerio.load(html);
  const images: string[] = [];
  $("img").each((_i, el) => {
    const url = imgUrlFromTag($(el));
    if (url && /\/manga\/[^/]+\/chapter-/i.test(url) && !images.includes(url)) images.push(url);
  });
  return images;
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
  const resolveKamiSite = (): string =>
    validHttpUrl(
      typeof deps.kamiSiteUrl === "function" ? deps.kamiSiteUrl() : deps.kamiSiteUrl || kamiSiteUrl(),
      DEFAULT_KAMI_SITE_URL,
    );
  const isKamiEnabled = (): boolean =>
    typeof deps.kamiEnabled === "function" ? deps.kamiEnabled() : deps.kamiEnabled ?? kamiEnabled();
  const resolveOrangeSite = (): string =>
    validHttpUrl(
      typeof deps.orangeSiteUrl === "function" ? deps.orangeSiteUrl() : deps.orangeSiteUrl || orangeSiteUrl(),
      DEFAULT_ORANGE_SITE_URL,
    );
  const isOrangeEnabled = (): boolean =>
    typeof deps.orangeEnabled === "function" ? deps.orangeEnabled() : deps.orangeEnabled ?? orangeEnabled();
  const resolveOxeSite = (): string =>
    validHttpUrl(
      typeof deps.oxeSiteUrl === "function" ? deps.oxeSiteUrl() : deps.oxeSiteUrl || oxeSiteUrl(),
      DEFAULT_OXE_SITE_URL,
    );
  const isOxeEnabled = (): boolean =>
    typeof deps.oxeEnabled === "function" ? deps.oxeEnabled() : deps.oxeEnabled ?? oxeEnabled();
  const resolveKitsuneSite = (): string =>
    validHttpUrl(
      typeof deps.kitsuneSiteUrl === "function" ? deps.kitsuneSiteUrl() : deps.kitsuneSiteUrl || kitsuneSiteUrl(),
      DEFAULT_KITSUNE_SITE_URL,
    );
  const isKitsuneEnabled = (): boolean =>
    typeof deps.kitsuneEnabled === "function" ? deps.kitsuneEnabled() : deps.kitsuneEnabled ?? kitsuneEnabled();
  const resolveFlixSite = (): string =>
    validHttpUrl(
      typeof deps.flixSiteUrl === "function" ? deps.flixSiteUrl() : deps.flixSiteUrl || flixSiteUrl(),
      DEFAULT_FLIX_SITE_URL,
    );
  const isFlixEnabled = (): boolean =>
    typeof deps.flixEnabled === "function" ? deps.flixEnabled() : deps.flixEnabled ?? flixEnabled();

  // ---- cache SWR (mesma semântica do hqNow) ----
  const metaCache = new Map<string, { at: number; value: unknown; retryAfter?: number }>();
  const inflight = new Map<string, Promise<{ value: any; stale: boolean }>>();
  const jonCoverBySlug = new Map<string, string>();
  const mangaCoverBySlug = new Map<string, string>();
  const kamiCoverBySlug = new Map<string, string>();
  const orangeCoverBySlug = new Map<string, string>();
  const oxeCoverByUuid = new Map<string, string>();
  const kitsuneCoverBySlug = new Map<string, string>();
  const flixCoverById = new Map<string, string>();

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

  // Prova forte de domínio sucessor HQ: o mesmo caminho no candidato
  // responde 200 com corpo substancial da fonte (rótulo/família no
  // texto e links), sem parked/challenge/login. Só então adota.
  async function proveHqSuccessor(
    provider: ProviderKey,
    candidate: URL,
    label: string,
  ): Promise<string | null> {
    try {
      // Anti-SSRF por DNS: família estrita não basta se o host resolve
      // pra IP privado/local (wildcard DNS tipo nip.io).
      if (await isPrivateOrLocalHost(candidate.hostname)) return null;
      const response = await fetchFn(candidate.toString(), {
        redirect: "manual",
        headers: {
          accept: "text/html,application/xhtml+xml",
          "accept-language": "pt-BR,pt;q=0.9",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response || response.status !== 200) {
        await response?.body?.cancel?.().catch(() => {});
        return null;
      }
      const capped = await readTextWithCap(response, 256 * 1024, { timeoutMs });
      const text = capped.text || "";
      const family = candidate.hostname.replace(/^www\./, "").split(".")[0];
      const looksLikeSource =
        text.length > 2000 &&
        !BYTE_BLOCKED_TITLE.test(text) &&
        (text.toLowerCase().includes(family) || text.toLowerCase().includes(label.toLowerCase().split(" ")[0])) &&
        /href=["'][^"']*(manga|capitulo|chapter|series|quadrinhos)/i.test(text);
      if (!looksLikeSource) return null;
      adoptHqOrigin(provider, candidate.origin, label);
      return candidate.toString();
    } catch {
      return null;
    }
  }

  // ---- fetch com redirect validado + teto de corpo ----
  async function fetchText(
    provider: ProviderKey,
    siteUrl: string,
    pathAndQuery: string,
    opts: { accept?: string; maxBytes?: number; label: string; method?: string; body?: string },
  ): Promise<{ status: number; text: string; headers: any }> {
    let current = validateProviderUrl(new URL(pathAndQuery, `${siteUrl}/`).toString(), provider, siteUrl);
    if (!current) throw new HqUpstreamError(`${opts.label}: URL upstream inválida.`);
    // OxeAnimes 2026-12-29: domínio vivo fora da VPS, mas fetch da VPS
    // morreu em rede (fetch failed) — origem pode recusar o IP no host
    // pelado. Reserva: mesmo host com/sem www (mesma raiz validada),
    // uma vez, só em erro de rede. Timeout não repete (já esperou tudo).
    let triedAltHost = false;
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
          method: opts.method || "GET",
          ...(opts.body !== undefined ? { body: opts.body } : {}),
          redirect: "manual",
          headers: {
            accept: opts.accept || "text/html,application/xhtml+xml",
            "accept-language": "pt-BR,pt;q=0.9",
            referer: `${siteUrl}/`,
            ...(opts.method === "POST" ? { "x-requested-with": "XMLHttpRequest" } : {}),
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          signal: controller.signal,
        });
      } catch (err: any) {
        if (timedOut || err?.name === "TimeoutError" || err?.name === "AbortError") {
          throw new HqUpstreamError(`Timeout ao consultar ${opts.label} (${timeoutMs}ms).`, { timeout: true });
        }
        if (!triedAltHost) {
          try {
            const alt = new URL(current);
            alt.hostname = alt.hostname.startsWith("www.") ? alt.hostname.slice(4) : `www.${alt.hostname}`;
            const validated = validateProviderUrl(alt.toString(), provider, siteUrl);
            if (validated && validated !== current) {
              triedAltHost = true;
              console.log(`[byte-auto-repair] ${opts.label} host-alternado: ${new URL(current).hostname} -> ${alt.hostname}`);
              current = validated;
              continue;
            }
          } catch { /* cai pro erro honesto abaixo */ }
        }
        const cause = err?.cause?.code || err?.code || err?.cause?.message || "";
        throw new HqUpstreamError(
          `Falha de rede ao consultar ${opts.label}: ${err?.message || err}${cause ? ` (${cause})` : ""}`,
        );
      } finally {
        clearTimeout(timer);
      }
      if (!response || typeof response.status !== "number") {
        throw new HqUpstreamError(`${opts.label} retornou resposta inválida.`);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.("location");
        await response.body?.cancel?.().catch(() => {});
        let locationUrl: URL | null = null;
        try {
          locationUrl = location ? new URL(location, current) : null;
        } catch {
          throw new HqUpstreamError(`${opts.label} redirecionou com Location inválido.`);
        }
        const next = locationUrl
          ? validateProviderUrl(locationUrl.toString(), provider, siteUrl)
          : null;
        if (next) {
          current = next;
          continue;
        }
        // Byte auto-reparo: redirect pra sucessor da mesma família
        // (oxeanimes.com.br -> oxeanimes.net) só segue depois de prova
        // forte no candidato — mesmo caminho responde 200 com corpo
        // de catálogo da fonte, sem título parked/challenge/login.
        // Provou: adota a origem (persiste entre workers) e segue.
        // Não provou/fora da família: nunca contactado além da prova,
        // erro honesto com causa.
        const candidate = locationUrl;
        if (candidate && isSameFamilySuccessor(current, candidate.toString())) {
          const proven = await proveHqSuccessor(provider, candidate, opts.label);
          if (proven) {
            current = proven;
            continue;
          }
          throw new HqUpstreamError(`${opts.label} redirecionou pra domínio sucessor não validado.`);
        }
        throw new HqUpstreamError(`${opts.label} redirecionou pra host inválido.`);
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
    // Lista/widget com thumb não sobrescreve capa maior já conhecida.
    if (coverSizeScore(upstream) < coverSizeScore(map.get(slug))) return;
    if (!map.has(slug) && map.size > 5000) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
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
      ...(group.coverUpstream || group.featuredMediaId ? { coverUrl: `/api/hq/cover/jon:${group.seriesSlug}` } : {}),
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
  // Mangá Madara (MangaLivre principal + Kami Sama reserva)
  // =====================================================================

  interface MadaraSource {
    key: "mangalivre" | "kamisama";
    label: string;
    idPrefix: "manga" | "kami";
    site: () => string;
    coverMap: Map<string, string>;
  }
  const mangaSource: MadaraSource = {
    key: "mangalivre", label: "MangaLivre", idPrefix: "manga",
    site: resolveMangaSite, coverMap: mangaCoverBySlug,
  };
  const kamiSource: MadaraSource = {
    key: "kamisama", label: "Kami Sama", idPrefix: "kami",
    site: resolveKamiSite, coverMap: kamiCoverBySlug,
  };

  function mangaEntryToItem(src: MadaraSource, entry: MangaListEntry): HqItem {
    const cover = validateProviderUrl(entry.coverUpstream, src.key, src.site());
    rememberCover(src.coverMap, entry.slug, cover);
    return {
      id: `${src.idPrefix}:${entry.slug}`,
      provider: src.key,
      kind: "manga",
      name: entry.name || entry.slug.replace(/-/g, " "),
      publisherId: null,
      publisherName: null,
      status: null,
      available: true,
      ...(cover || src.coverMap.has(entry.slug) ? { coverUrl: `/api/hq/cover/${src.idPrefix}:${entry.slug}` } : {}),
    };
  }

  async function mangaListPage(
    src: MadaraSource,
    pathAndQuery: string,
    cacheKey: string,
    ttlMs: number,
  ): Promise<{ items: HqItem[]; stale: boolean }> {
    const site = src.site();
    const { value, stale } = await cached(`${src.idPrefix}:${cacheKey}:${site}`, ttlMs, async () => {
      const { status, text } = await fetchText(src.key, site, pathAndQuery, { label: src.label });
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`${src.label} respondeu HTTP ${status}.`, { statusCode: status });
      }
      return parseMangaListHtml(text, site)
        .filter((entry) => !entry.adult)
        .map((entry) => mangaEntryToItem(src, entry));
    });
    return { items: value, stale };
  }

  async function mangaHome(src: MadaraSource = mangaSource): Promise<{
    recent: HqItem[];
    popular: HqItem[];
    stale: boolean;
    degraded: boolean;
  }> {
    const [recentResult, popularResult] = await Promise.allSettled([
      mangaListPage(src, "/manga/?m_orderby=latest", "home:recent", metadataTtlMs),
      mangaListPage(src, "/manga/?m_orderby=views", "home:popular", metadataTtlMs),
    ]);
    let recent = recentResult.status === "fulfilled" ? recentResult.value.items : [];
    let popular = popularResult.status === "fulfilled" ? popularResult.value.items : [];
    let stale =
      (recentResult.status === "fulfilled" && recentResult.value.stale) ||
      (popularResult.status === "fulfilled" && popularResult.value.stale);
    let degraded = recentResult.status === "rejected" || popularResult.status === "rejected";
    if (!recent.length && !popular.length) {
      // Archive Madara fora/mudou: home crua ainda lista mangás.
      const home = await mangaListPage(src, "/", "home:fallback", metadataTtlMs);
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

  async function mangaSearch(query: string, src: MadaraSource = mangaSource): Promise<{ items: HqItem[]; stale: boolean }> {
    const ttl = Math.min(metadataTtlMs, 2 * 60 * 1000);
    const path = `/?s=${encodeURIComponent(query)}&post_type=wp-manga`;
    const result = await mangaListPage(src, path, `search:${query.toLowerCase()}`, ttl);
    if (result.items.length) return { items: result.items.slice(0, 60), stale: result.stale };
    const fallback = await mangaListPage(
      src,
      `/manga/?s=${encodeURIComponent(query)}`,
      `search-archive:${query.toLowerCase()}`,
      ttl,
    ).catch(() => ({ items: [] as HqItem[], stale: result.stale }));
    if (fallback.items.length) {
      return { items: fallback.items.slice(0, 60), stale: result.stale || fallback.stale };
    }
    // Variantes: "Dragon Ball Super/Z/GT" pode estar catalogado só
    // como "Dragon Ball" (e vice-versa junto/separado). Busca a base
    // e filtra pelos termos — título que a fonte não tem segue zero
    // honesto, sem trazer vizinho parecido.
    const base = query.replace(/\s+(super|z|gt|kai|daima)\s*$/i, "").trim();
    const variants = [...new Set([base, query.replace(/\s+/g, ""), base.replace(/\s+/g, "")])]
      .filter((variant) => variant && variant.toLowerCase() !== query.toLowerCase());
    const terms = normalizeTitleKey(base).split(" ").filter(Boolean);
    let stale = result.stale || fallback.stale;
    for (const variant of variants) {
      const found = await mangaListPage(
        src,
        `/?s=${encodeURIComponent(variant)}&post_type=wp-manga`,
        `search:${variant.toLowerCase()}`,
        ttl,
      ).catch(() => ({ items: [] as HqItem[], stale }));
      stale = stale || found.stale;
      const filtered = found.items.filter((item) => {
        const key = normalizeTitleKey(item.name);
        return terms.every((term) => key.split(" ").includes(term));
      });
      if (filtered.length) return { items: filtered.slice(0, 60), stale };
    }
    return { items: [], stale };
  }

  async function getMangaSeries(slug: string, src: MadaraSource = mangaSource): Promise<{ series: HqSeries; stale: boolean }> {
    const site = src.site();
    const { value, stale } = await cached(`${src.idPrefix}:series:${site}:${slug}`, metadataTtlMs, async () => {
      const { status, text } = await fetchText(src.key, site, `/manga/${slug}/`, { label: src.label });
      if (status === 404) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`${src.label} respondeu HTTP ${status} na série.`, { statusCode: status });
      }
      const parsed = parseMangaSeriesHtml(text, slug, site);
      if (!parsed.name && !parsed.chapters.length) {
        throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      }
      if (parsed.adult) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
      // Madara novo (Kami Sama) lista capítulos só via ajax/chapters:
      // página da série traz 0-1 link. Sem lista completa, busca lá.
      if (parsed.chapters.length < 2) {
        try {
          const ajax = await fetchText(src.key, site, `/manga/${slug}/ajax/chapters/`, {
            label: src.label, method: "POST", body: "",
          });
          if (ajax.status >= 200 && ajax.status < 300) {
            const extra = parseMangaSeriesHtml(ajax.text, slug, site).chapters;
            if (extra.length > parsed.chapters.length) parsed.chapters = extra;
          }
        } catch { /* ajax fora: fica a lista da página, honesta */ }
      }
      const cover = validateProviderUrl(parsed.coverUpstream, src.key, site);
      rememberCover(src.coverMap, slug, cover);
      const chapters: HqChapterSummary[] = parsed.chapters.map((chapter) => ({
        id: `${src.idPrefix}:${slug}:${chapter.chapterSlug}`,
        provider: src.key,
        kind: "manga",
        name: chapter.name,
        number: chapter.number,
        readable: true,
      }));
      const series: HqSeries = {
        id: `${src.idPrefix}:${slug}`,
        provider: src.key,
        kind: "manga",
        name: parsed.name || slug.replace(/-/g, " "),
        publisherId: null,
        publisherName: parsed.genres.length ? parsed.genres.slice(0, 3).join(" · ") : null,
        status: parsed.status,
        available: true,
        ...(cover || src.coverMap.has(slug) ? { coverUrl: `/api/hq/cover/${src.idPrefix}:${slug}` } : {}),
        ...(parsed.synopsis ? { synopsis: parsed.synopsis } : {}),
        chapters,
      };
      return series;
    });
    return { series: value, stale };
  }

  async function getMangaChapter(slug: string, chapterSlug: string, src: MadaraSource = mangaSource): Promise<HqChapterInternal> {
    const site = src.site();
    const { value } = await cached(
      `${src.idPrefix}:chapter:${site}:${slug}:${chapterSlug}`,
      metadataTtlMs,
      async () => {
        // Série (cacheada) confirma filtro adulto + vizinhos; falha
        // dela não bloqueia capítulo, adulto confirmado bloqueia.
        let series: HqSeries | null = null;
        try {
          series = (await getMangaSeries(slug, src)).series;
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
          const { status, text } = await fetchText(src.key, site, path, { label: src.label });
          lastStatus = status;
          if (status === 404) continue;
          if (status < 200 || status >= 300) {
            throw new HqUpstreamError(`${src.label} respondeu HTTP ${status} no capítulo.`, {
              statusCode: status,
            });
          }
          const parsed = parseMangaChapterHtml(text);
          const validated = parsed.images
            .map((url) => validateProviderUrl(url, src.key, site))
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
          const prevNext = computePrevNext(siblings, `${src.idPrefix}:${slug}:${chapterSlug}`);
          previousChapterId = prevNext.previousChapterId;
          nextChapterId = prevNext.nextChapterId;
        }
        const chapterName =
          series?.chapters.find((chapter) => String(chapter.id) === `${src.idPrefix}:${slug}:${chapterSlug}`)?.name ||
          (number !== null ? `Capítulo ${number}` : chapterSlug);
        return {
          id: `${src.idPrefix}:${slug}:${chapterSlug}`,
          provider: src.key,
          kind: "manga",
          name: chapterName,
          number,
          seriesId: `${src.idPrefix}:${slug}`,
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
  // OrangeManga (API JSON do próprio frontend)
  // =====================================================================

  /** api.<host>/api a partir do site configurado (troca de domínio). */
  function orangeApiBase(site: string): string {
    const u = new URL(site);
    const host = u.hostname.replace(/^www\./, "");
    return `${u.protocol}//api.${host}/api`;
  }

  async function orangeFetchJson(pathAndQuery: string): Promise<{ status: number; data: any }> {
    const site = resolveOrangeSite();
    const absolute = `${orangeApiBase(site)}${pathAndQuery}`;
    // fetchJson resolve relativo ao site; URL absoluta passa pelo
    // mesmo validateProviderUrl (api.<host> é subdomínio do site).
    return fetchJson("orangemanga", site, absolute, "OrangeManga");
  }

  function orangeIsBlocked(raw: any): boolean {
    if (!raw || typeof raw !== "object") return true;
    if (String(raw.origin || "").toLowerCase() === "novel") return true;
    const genres = Array.isArray(raw.genres) ? raw.genres.map((g: any) => String(g?.name ?? g ?? "")) : [];
    if (genres.some((genre: string) => isAdultMangaText(genre))) return true;
    if (isAdultMangaText(raw.title) || isAdultMangaText(String(raw.slug || "").replace(/-/g, " "))) return true;
    return false;
  }

  function orangeItem(raw: any): HqItem | null {
    const slug = String(raw?.slug || "").toLowerCase();
    const name = stripHtmlText(raw?.title);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || !name || orangeIsBlocked(raw)) return null;
    const site = resolveOrangeSite();
    const cover = validateProviderUrl(raw?.coverUrl, "orangemanga", site);
    rememberCover(orangeCoverBySlug, slug, cover);
    return {
      id: `orange:${slug}`,
      provider: "orangemanga",
      kind: "manga",
      name,
      publisherId: null,
      publisherName: null,
      status: raw?.status ? stripHtmlText(raw.status) : null,
      available: true,
      ...(cover || orangeCoverBySlug.has(slug) ? { coverUrl: `/api/hq/cover/orange:${slug}` } : {}),
    };
  }

  function orangeItems(rawList: unknown): HqItem[] {
    const seen = new Set<string>();
    const out: HqItem[] = [];
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      const item = orangeItem(raw?.manga ?? raw);
      if (!item || seen.has(String(item.id))) continue;
      seen.add(String(item.id));
      out.push(item);
    }
    return out;
  }

  async function orangeHome(): Promise<{ recent: HqItem[]; popular: HqItem[]; stale: boolean; degraded: boolean }> {
    const site = resolveOrangeSite();
    const { value, stale } = await cached(`orange:home:${site}`, metadataTtlMs, async () => {
      const { status, data } = await orangeFetchJson("/catalog/home");
      if (status < 200 || status >= 300 || !data) {
        throw new HqUpstreamError(`OrangeManga respondeu HTTP ${status} na home.`, { statusCode: status });
      }
      const feedItems = orangeItems((Array.isArray(data.feed) ? data.feed : []).map((entry: any) => entry?.manga ?? entry));
      const recent = feedItems.length ? feedItems : orangeItems(data.trending);
      const popular = orangeItems(data.ranking?.length ? data.ranking : data.trending);
      if (!recent.length && !popular.length) throw new HqUpstreamError("OrangeManga respondeu sem mangás na home.");
      return { recent: recent.slice(0, 36), popular: popular.slice(0, 36) };
    });
    return { ...value, stale, degraded: false };
  }

  async function orangeSearch(query: string): Promise<{ items: HqItem[]; stale: boolean }> {
    const site = resolveOrangeSite();
    const ttl = Math.min(metadataTtlMs, 2 * 60 * 1000);
    const { value, stale } = await cached(`orange:search:${site}:${query.toLowerCase()}`, ttl, async () => {
      const { status, data } = await orangeFetchJson(
        `/catalog/mangas?search=${encodeURIComponent(query)}&page=1&pageSize=60`,
      );
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`OrangeManga respondeu HTTP ${status} na busca.`, { statusCode: status });
      }
      return orangeItems(data?.items).slice(0, 60);
    });
    return { items: value, stale };
  }

  async function getOrangeSeries(slug: string): Promise<{ series: HqSeries; stale: boolean }> {
    const site = resolveOrangeSite();
    const { value, stale } = await cached(`orange:series:${site}:${slug}`, metadataTtlMs, async () => {
      const { status, data } = await orangeFetchJson(`/catalog/mangas/${encodeURIComponent(slug)}`);
      if (status === 404) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (status < 200 || status >= 300 || !data?.manga) {
        throw new HqUpstreamError(`OrangeManga respondeu HTTP ${status} na série.`, { statusCode: status });
      }
      const raw = data.manga;
      if (orangeIsBlocked(raw)) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
      const cover = validateProviderUrl(raw.coverUrl, "orangemanga", site);
      rememberCover(orangeCoverBySlug, slug, cover);
      const genres = (Array.isArray(raw.genres) ? raw.genres : [])
        .map((genre: any) => stripHtmlText(genre?.name ?? genre))
        .filter(Boolean);
      const chapters: HqChapterSummary[] = (Array.isArray(data.chapters) ? data.chapters : [])
        .filter((chapter: any) => Number(chapter?.pageCount) > 0 && Number.isFinite(Number(chapter?.number)))
        .map((chapter: any) => {
          const number = Number(chapter.number);
          return {
            id: `orange:${slug}:${number}`,
            provider: "orangemanga" as const,
            kind: "manga" as const,
            name: stripHtmlText(chapter.title) || `Capítulo ${number}`,
            number,
            readable: true,
          };
        })
        .sort((a: HqChapterSummary, b: HqChapterSummary) => Number(b.number) - Number(a.number));
      const series: HqSeries = {
        id: `orange:${slug}`,
        provider: "orangemanga",
        kind: "manga",
        name: stripHtmlText(raw.title) || slug.replace(/-/g, " "),
        publisherId: null,
        publisherName: genres.length ? genres.slice(0, 3).join(" · ") : null,
        status: raw.status ? stripHtmlText(raw.status) : null,
        available: true,
        ...(cover || orangeCoverBySlug.has(slug) ? { coverUrl: `/api/hq/cover/orange:${slug}` } : {}),
        ...(raw.synopsis ? { synopsis: stripHtmlText(raw.synopsis).slice(0, 4000) } : {}),
        chapters,
      };
      return series;
    });
    return { series: value, stale };
  }

  async function getOrangeChapter(slug: string, chapterNumber: string): Promise<HqChapterInternal> {
    const site = resolveOrangeSite();
    const { value } = await cached(
      `orange:chapter:${site}:${slug}:${chapterNumber}`,
      metadataTtlMs,
      async () => {
        const { status, data } = await orangeFetchJson(
          `/catalog/mangas/${encodeURIComponent(slug)}/chapters/${encodeURIComponent(chapterNumber)}`,
        );
        if (status === 404) throw new HqUnavailableError("Capítulo indisponível.");
        if (status < 200 || status >= 300 || !data?.chapter) {
          throw new HqUpstreamError(`OrangeManga respondeu HTTP ${status} no capítulo.`, { statusCode: status });
        }
        if (orangeIsBlocked(data.manga)) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
        const pictures = (Array.isArray(data.chapter.pages) ? data.chapter.pages : [])
          .map((page: any) => validateProviderUrl(page?.imageUrl ?? page?.url ?? page, "orangemanga", site))
          .filter(Boolean) as string[];
        if (!pictures.length) throw new HqUnavailableError("Capítulo indisponível.");
        const number = Number(data.chapter.number ?? chapterNumber);
        const prevNumber = data.prevChapterNumber ?? data.previousChapter?.number;
        const nextNumber = data.nextChapterNumber ?? data.nextChapter?.number;
        return {
          id: `orange:${slug}:${Number.isFinite(number) ? number : chapterNumber}`,
          provider: "orangemanga",
          kind: "manga",
          name: stripHtmlText(data.chapter.title) || `Capítulo ${chapterNumber}`,
          number: Number.isFinite(number) ? number : null,
          seriesId: `orange:${slug}`,
          seriesName: data.manga?.title ? stripHtmlText(data.manga.title) : null,
          pictures,
          previousChapterId:
            prevNumber !== undefined && prevNumber !== null && Number.isFinite(Number(prevNumber))
              ? `orange:${slug}:${Number(prevNumber)}`
              : null,
          nextChapterId:
            nextNumber !== undefined && nextNumber !== null && Number.isFinite(Number(nextNumber))
              ? `orange:${slug}:${Number(nextNumber)}`
              : null,
        } as HqChapterInternal;
      },
    );
    return value;
  }


  // =====================================================================
  // OxeAnimes/Taiyo (SSR HTML)
  // =====================================================================

  function oxeItem(entry: OxeListEntry): HqItem | null {
    if (entry.adult || !entry.name) return null;
    const site = resolveOxeSite();
    const cover = validateProviderUrl(entry.coverUpstream, "oxe", site);
    rememberCover(oxeCoverByUuid, entry.uuid, cover);
    return {
      id: `oxe:${entry.uuid}`,
      provider: "oxe",
      kind: "manga",
      name: entry.name,
      publisherId: null,
      publisherName: null,
      status: entry.status,
      available: true,
      ...(cover || oxeCoverByUuid.has(entry.uuid) ? { coverUrl: `/api/hq/cover/oxe:${entry.uuid}` } : {}),
    };
  }

  function oxeItems(html: string): HqItem[] {
    const out: HqItem[] = [];
    for (const entry of parseOxeListHtml(html)) {
      const item = oxeItem(entry);
      if (item) out.push(item);
    }
    return out;
  }

  async function oxeListPage(params: Record<string, string>): Promise<HqItem[]> {
    const site = resolveOxeSite();
    const qs = new URLSearchParams({ fonte: "taiyo", idioma: "pt", catalogo: "1", ...params });
    const { status, text } = await fetchText("oxe", site, `/mangas?${qs.toString()}`, {
      label: "OxeAnimes",
    });
    if (status < 200 || status >= 300) {
      throw new HqUpstreamError(`OxeAnimes respondeu HTTP ${status} na lista.`, { statusCode: status });
    }
    return oxeItems(text);
  }

  async function oxeHome(): Promise<{ recent: HqItem[]; popular: HqItem[]; stale: boolean; degraded: boolean }> {
    const site = resolveOxeSite();
    const { value, stale } = await cached(`oxe:home:${site}`, metadataTtlMs, async () => {
      const [recent, popular] = await Promise.all([
        oxeListPage({ order: "latest" }),
        oxeListPage({ order: "popular" }),
      ]);
      if (!recent.length && !popular.length) throw new HqUpstreamError("OxeAnimes respondeu sem mangás na home.");
      return { recent: recent.slice(0, 36), popular: popular.slice(0, 36) };
    });
    return { ...value, stale, degraded: false };
  }

  async function oxeSearch(query: string): Promise<{ items: HqItem[]; stale: boolean }> {
    const site = resolveOxeSite();
    const ttl = Math.min(metadataTtlMs, 2 * 60 * 1000);
    const { value, stale } = await cached(`oxe:search:${site}:${query.toLowerCase()}`, ttl, async () => {
      return (await oxeListPage({ q: query })).slice(0, 60);
    });
    return { items: value, stale };
  }

  async function getOxeSeries(uuid: string): Promise<{ series: HqSeries; stale: boolean }> {
    const site = resolveOxeSite();
    const { value, stale } = await cached(`oxe:series:${site}:${uuid}`, metadataTtlMs, async () => {
      const { status, text } = await fetchText("oxe", site, `/manga/taiyo_${uuid}`, {
        label: "OxeAnimes",
        maxBytes: 4 * 1024 * 1024,
      });
      if (status === 404) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`OxeAnimes respondeu HTTP ${status} na série.`, { statusCode: status });
      }
      const parsed = parseOxeSeriesHtml(text);
      if (!parsed.name) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (parsed.adult) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
      const cover = validateProviderUrl(parsed.coverUpstream, "oxe", site);
      rememberCover(oxeCoverByUuid, uuid, cover);
      const series: HqSeries = {
        id: `oxe:${uuid}`,
        provider: "oxe",
        kind: "manga",
        name: parsed.name,
        publisherId: null,
        publisherName: null,
        status: null,
        available: parsed.chapters.length > 0,
        ...(cover || oxeCoverByUuid.has(uuid) ? { coverUrl: `/api/hq/cover/oxe:${uuid}` } : {}),
        ...(parsed.synopsis ? { synopsis: parsed.synopsis } : {}),
        chapters: parsed.chapters.map((chapter) => ({
          id: `oxe:${uuid}:${chapter.chapterUuid}`,
          provider: "oxe" as const,
          kind: "manga" as const,
          name: chapter.name,
          number: chapter.number,
          readable: true,
        })),
      };
      return series;
    });
    return { series: value, stale };
  }

  async function getOxeChapter(uuid: string, chapterUuid: string): Promise<HqChapterInternal> {
    const site = resolveOxeSite();
    const { value } = await cached(`oxe:chapter:${site}:${uuid}:${chapterUuid}`, metadataTtlMs, async () => {
      // Série primeiro: filtro adulto e nome/número/prev-next reais.
      const { series } = await getOxeSeries(uuid);
      const summary = series.chapters.find((chapter) => String(chapter.id) === `oxe:${uuid}:${chapterUuid}`);
      if (!summary) throw new HqUnavailableError("Capítulo indisponível.");
      const { status, text } = await fetchText("oxe", site, `/read/taiyo_${chapterUuid}`, {
        label: "OxeAnimes",
        maxBytes: 4 * 1024 * 1024,
      });
      if (status === 404) throw new HqUnavailableError("Capítulo indisponível.");
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`OxeAnimes respondeu HTTP ${status} no capítulo.`, { statusCode: status });
      }
      const pictures = parseOxeChapterHtml(text)
        .map((url) => validateProviderUrl(url, "oxe", site))
        .filter(Boolean) as string[];
      if (!pictures.length) throw new HqUnavailableError("Capítulo indisponível.");
      const siblings = series.chapters.map((chapter) => ({
        id: String(chapter.id),
        number: typeof chapter.number === "number" ? chapter.number : null,
      }));
      const prevNext = computePrevNext(siblings, `oxe:${uuid}:${chapterUuid}`);
      return {
        id: `oxe:${uuid}:${chapterUuid}`,
        provider: "oxe",
        kind: "manga",
        name: summary.name,
        number: summary.number ?? null,
        seriesId: `oxe:${uuid}`,
        seriesName: series.name,
        pictures,
        previousChapterId: prevNext.previousChapterId,
        nextChapterId: prevNext.nextChapterId,
      } as HqChapterInternal;
    });
    return value;
  }


  // =====================================================================
  // KitSuneYako (WordPress custom)
  // =====================================================================

  function kitsuneItem(entry: KitsuneListEntry): HqItem | null {
    if (entry.adult || !entry.name) return null;
    const site = resolveKitsuneSite();
    const cover = validateProviderUrl(entry.coverUpstream, "kitsune", site);
    rememberCover(kitsuneCoverBySlug, entry.slug, cover);
    return {
      id: `kitsune:${entry.slug}`,
      provider: "kitsune",
      kind: "manga",
      name: entry.name,
      publisherId: null,
      publisherName: null,
      status: entry.status,
      available: true,
      ...(cover || kitsuneCoverBySlug.has(entry.slug) ? { coverUrl: `/api/hq/cover/kitsune:${entry.slug}` } : {}),
    };
  }

  function kitsuneItems(html: string): HqItem[] {
    const out: HqItem[] = [];
    for (const entry of parseKitsuneListHtml(html)) {
      const item = kitsuneItem(entry);
      if (item) out.push(item);
    }
    return out;
  }

  async function kitsuneListPage(path: string): Promise<HqItem[]> {
    const site = resolveKitsuneSite();
    const { status, text } = await fetchText("kitsune", site, path, { label: "KitSuneYako" });
    if (status < 200 || status >= 300) {
      throw new HqUpstreamError(`KitSuneYako respondeu HTTP ${status} na lista.`, { statusCode: status });
    }
    return kitsuneItems(text);
  }

  async function kitsuneHome(): Promise<{ recent: HqItem[]; popular: HqItem[]; stale: boolean; degraded: boolean }> {
    const site = resolveKitsuneSite();
    const { value, stale } = await cached(`kitsune:home:${site}`, metadataTtlMs, async () => {
      const [recent, popular] = await Promise.all([
        kitsuneListPage("/manga/?order=updated"),
        kitsuneListPage("/manga/?order=popular"),
      ]);
      if (!recent.length && !popular.length) throw new HqUpstreamError("KitSuneYako respondeu sem mangás na home.");
      return { recent: recent.slice(0, 36), popular: popular.slice(0, 36) };
    });
    return { ...value, stale, degraded: false };
  }

  async function kitsuneSearch(query: string): Promise<{ items: HqItem[]; stale: boolean }> {
    const site = resolveKitsuneSite();
    const ttl = Math.min(metadataTtlMs, 2 * 60 * 1000);
    const { value, stale } = await cached(`kitsune:search:${site}:${query.toLowerCase()}`, ttl, async () => {
      return (await kitsuneListPage(`/?s=${encodeURIComponent(query)}`)).slice(0, 60);
    });
    return { items: value, stale };
  }

  async function getKitsuneSeries(slug: string): Promise<{ series: HqSeries; stale: boolean }> {
    const site = resolveKitsuneSite();
    const { value, stale } = await cached(`kitsune:series:${site}:${slug}`, metadataTtlMs, async () => {
      const { status, text } = await fetchText("kitsune", site, `/manga/${slug}/`, {
        label: "KitSuneYako",
        maxBytes: 4 * 1024 * 1024,
      });
      if (status === 404) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`KitSuneYako respondeu HTTP ${status} na série.`, { statusCode: status });
      }
      const parsed = parseKitsuneSeriesHtml(text, slug);
      if (!parsed.name || !parsed.chapters.length) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (parsed.adult) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
      const cover = validateProviderUrl(parsed.coverUpstream, "kitsune", site);
      rememberCover(kitsuneCoverBySlug, slug, cover);
      const series: HqSeries = {
        id: `kitsune:${slug}`,
        provider: "kitsune",
        kind: "manga",
        name: parsed.name,
        publisherId: null,
        publisherName: null,
        status: null,
        available: true,
        ...(cover || kitsuneCoverBySlug.has(slug) ? { coverUrl: `/api/hq/cover/kitsune:${slug}` } : {}),
        ...(parsed.synopsis ? { synopsis: parsed.synopsis } : {}),
        chapters: parsed.chapters.map((chapter) => ({
          id: `kitsune:${slug}:${chapter.number}`,
          provider: "kitsune" as const,
          kind: "manga" as const,
          name: chapter.name,
          number: chapter.number,
          readable: true,
        })),
      };
      return series;
    });
    return { series: value, stale };
  }

  async function getKitsuneChapter(slug: string, numberRaw: string): Promise<HqChapterInternal> {
    const site = resolveKitsuneSite();
    const { value } = await cached(`kitsune:chapter:${site}:${slug}:${numberRaw}`, metadataTtlMs, async () => {
      const { series } = await getKitsuneSeries(slug);
      const summary = series.chapters.find((chapter) => String(chapter.id) === `kitsune:${slug}:${numberRaw}`);
      if (!summary) throw new HqUnavailableError("Capítulo indisponível.");
      const number = Number(numberRaw);
      const padded = Number.isInteger(number) ? String(number).padStart(2, "0") : String(number);
      const { status, text } = await fetchText("kitsune", site, `/${slug}-capitulo-${padded}/`, {
        label: "KitSuneYako",
        maxBytes: 4 * 1024 * 1024,
      });
      if (status === 404) throw new HqUnavailableError("Capítulo indisponível.");
      if (status < 200 || status >= 300) {
        throw new HqUpstreamError(`KitSuneYako respondeu HTTP ${status} no capítulo.`, { statusCode: status });
      }
      const pictures = parseKitsuneChapterHtml(text)
        .map((url) => validateProviderUrl(url, "kitsune", site))
        .filter(Boolean) as string[];
      if (!pictures.length) throw new HqUnavailableError("Capítulo indisponível.");
      const siblings = series.chapters.map((chapter) => ({
        id: String(chapter.id),
        number: typeof chapter.number === "number" ? chapter.number : null,
      }));
      const prevNext = computePrevNext(siblings, `kitsune:${slug}:${numberRaw}`);
      return {
        id: `kitsune:${slug}:${numberRaw}`,
        provider: "kitsune",
        kind: "manga",
        name: summary.name,
        number: summary.number ?? null,
        seriesId: `kitsune:${slug}`,
        seriesName: series.name,
        pictures,
        previousChapterId: prevNext.previousChapterId,
        nextChapterId: prevNext.nextChapterId,
      } as HqChapterInternal;
    });
    return value;
  }

  const kamiHome = () => mangaHome(kamiSource);
  const kamiSearch = (query: string) => mangaSearch(query, kamiSource);
  const getKamiSeries = (slug: string) => getMangaSeries(slug, kamiSource);
  const getKamiChapter = (slug: string, chapterSlug: string) =>
    getMangaChapter(slug, chapterSlug, kamiSource);


  // =====================================================================
  // MangaFlix (API JSON própria)
  // =====================================================================

  function flixApiBase(site: string): string {
    const u = new URL(site);
    const host = u.hostname.replace(/^www\./, "");
    return `${u.protocol}//api.${host}/v1`;
  }

  async function flixFetchJson(pathAndQuery: string): Promise<{ status: number; data: any }> {
    const site = resolveFlixSite();
    return fetchJson("mangaflix", site, `${flixApiBase(site)}${pathAndQuery}`, "MangaFlix");
  }

  // Gêneros vêm como ids; resolve nome/adulto uma vez por TTL.
  async function flixGenreMap(): Promise<Map<string, { name: string; adult: boolean }>> {
    const site = resolveFlixSite();
    const { value } = await cached(`flix:genres:${site}`, Math.max(metadataTtlMs, 60 * 60 * 1000), async () => {
      const { status, data } = await flixFetchJson("/genres");
      const map = new Map<string, { name: string; adult: boolean }>();
      if (status >= 200 && status < 300 && Array.isArray(data?.data)) {
        for (const genre of data.data) {
          if (genre?._id) map.set(String(genre._id), { name: stripHtmlText(genre.name), adult: genre.adult === true });
        }
      }
      return map;
    });
    return value;
  }

  function flixIsBlocked(raw: any, genres: Map<string, { name: string; adult: boolean }>): boolean {
    if (!raw || typeof raw !== "object") return true;
    if (isAdultMangaText(raw.name)) return true;
    const ids = Array.isArray(raw.genres) ? raw.genres.map((g: any) => String(g?._id ?? g ?? "")) : [];
    return ids.some((id: string) => {
      const genre = genres.get(id);
      return !!genre && (genre.adult || isAdultMangaText(genre.name));
    });
  }

  function flixItem(raw: any, genres: Map<string, { name: string; adult: boolean }>): HqItem | null {
    const id = String(raw?._id || "").toLowerCase();
    const name = stripHtmlText(raw?.name);
    if (!/^[a-f0-9]{24}$/.test(id) || !name || flixIsBlocked(raw, genres)) return null;
    const site = resolveFlixSite();
    const cover = validateProviderUrl(raw?.poster?.default_url, "mangaflix", site);
    rememberCover(flixCoverById, id, cover);
    return {
      id: `flix:${id}`,
      provider: "mangaflix",
      kind: "manga",
      name,
      publisherId: null,
      publisherName: null,
      status: null,
      available: true,
      ...(cover || flixCoverById.has(id) ? { coverUrl: `/api/hq/cover/flix:${id}` } : {}),
    };
  }

  function flixItems(rawList: unknown, genres: Map<string, { name: string; adult: boolean }>): HqItem[] {
    const seen = new Set<string>();
    const out: HqItem[] = [];
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      const item = flixItem(raw, genres);
      if (!item || seen.has(String(item.id))) continue;
      seen.add(String(item.id));
      out.push(item);
    }
    return out;
  }

  async function flixSearchWorks(query: string): Promise<any[]> {
    const { status, data } = await flixFetchJson(`/search/mangas?query=${encodeURIComponent(query)}`);
    if (status < 200 || status >= 300) {
      throw new HqUpstreamError(`MangaFlix respondeu HTTP ${status} na busca.`, { statusCode: status });
    }
    return Array.isArray(data?.data?.works) ? data.data.works : [];
  }

  async function flixHome(): Promise<{ recent: HqItem[]; popular: HqItem[]; stale: boolean; degraded: boolean }> {
    const site = resolveFlixSite();
    const { value, stale } = await cached(`flix:home:${site}`, metadataTtlMs, async () => {
      // Sem endpoint de home: a fonte entra pelos clássicos que ela
      // fecha (Dragon Ball/Yu Yu) — busca geral segue no flixSearch.
      const [genres, dragon, yuyu] = await Promise.all([
        flixGenreMap(),
        flixSearchWorks("Dragon Ball"),
        flixSearchWorks("Yu Yu Hakusho"),
      ]);
      const items = flixItems([...dragon, ...yuyu], genres).slice(0, 36);
      if (!items.length) throw new HqUpstreamError("MangaFlix respondeu sem mangás na home.");
      return { recent: items, popular: items };
    });
    return { ...value, stale, degraded: false };
  }

  async function flixSearch(query: string): Promise<{ items: HqItem[]; stale: boolean }> {
    const site = resolveFlixSite();
    const ttl = Math.min(metadataTtlMs, 2 * 60 * 1000);
    const { value, stale } = await cached(`flix:search:${site}:${query.toLowerCase()}`, ttl, async () => {
      const [genres, works] = await Promise.all([flixGenreMap(), flixSearchWorks(query)]);
      return flixItems(works, genres).slice(0, 60);
    });
    return { items: value, stale };
  }

  // Capítulos crus da série (id upstream por número) — capítulo
  // nosso é flix:<serieId>:<numero>, o _id do capítulo fica interno.
  async function flixRawSeries(id: string): Promise<any> {
    const site = resolveFlixSite();
    const { value } = await cached(`flix:raw:${site}:${id}`, metadataTtlMs, async () => {
      const { status, data } = await flixFetchJson(`/mangas/${encodeURIComponent(id)}`);
      if (status === 404) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
      if (status < 200 || status >= 300 || !data?.data) {
        throw new HqUpstreamError(`MangaFlix respondeu HTTP ${status} na série.`, { statusCode: status });
      }
      return data.data;
    });
    return value;
  }

  async function getFlixSeries(id: string): Promise<{ series: HqSeries; stale: boolean }> {
    const [genres, raw] = await Promise.all([flixGenreMap(), flixRawSeries(id)]);
    if (flixIsBlocked(raw, genres)) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
    const site = resolveFlixSite();
    const cover = validateProviderUrl(raw?.poster?.default_url, "mangaflix", site);
    rememberCover(flixCoverById, id, cover);
    const genreNames = (Array.isArray(raw.genres) ? raw.genres : [])
      .map((g: any) => genres.get(String(g?._id ?? g ?? ""))?.name || "")
      .filter(Boolean);
    const chapters: HqChapterSummary[] = (Array.isArray(raw.chapters) ? raw.chapters : [])
      .filter((chapter: any) => Number(chapter?.number_of_pages) > 0 && Number.isFinite(Number(chapter?.number)))
      .map((chapter: any) => {
        const number = Number(chapter.number);
        return {
          id: `flix:${id}:${number}`,
          provider: "mangaflix" as const,
          kind: "manga" as const,
          name: stripHtmlText(chapter.name) || `Capítulo ${number}`,
          number,
          readable: true,
        };
      })
      .sort((a: HqChapterSummary, b: HqChapterSummary) => Number(b.number) - Number(a.number));
    if (!chapters.length) throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
    return {
      series: {
        id: `flix:${id}`,
        provider: "mangaflix",
        kind: "manga",
        name: stripHtmlText(raw.name) || id,
        publisherId: null,
        publisherName: genreNames.length ? genreNames.slice(0, 3).join(" · ") : null,
        status: null,
        available: true,
        ...(cover || flixCoverById.has(id) ? { coverUrl: `/api/hq/cover/flix:${id}` } : {}),
        ...(raw.description ? { synopsis: stripHtmlText(raw.description).slice(0, 4000) } : {}),
        chapters,
      },
      stale: false,
    };
  }

  async function getFlixChapter(id: string, numberRaw: string): Promise<HqChapterInternal> {
    const site = resolveFlixSite();
    const { value } = await cached(`flix:chapter:${site}:${id}:${numberRaw}`, metadataTtlMs, async () => {
      const [genres, raw] = await Promise.all([flixGenreMap(), flixRawSeries(id)]);
      if (flixIsBlocked(raw, genres)) throw new HqUnavailableError("Mangá indisponível.", "HQ_ADULT_FILTERED");
      const chapters = (Array.isArray(raw.chapters) ? raw.chapters : [])
        .filter((chapter: any) => Number(chapter?.number_of_pages) > 0 && Number.isFinite(Number(chapter?.number)));
      const target = chapters.find((chapter: any) => Number(chapter.number) === Number(numberRaw));
      if (!target?._id) throw new HqUnavailableError("Capítulo indisponível.");
      const { status, data } = await flixFetchJson(`/chapters/${encodeURIComponent(String(target._id))}`);
      if (status === 404) throw new HqUnavailableError("Capítulo indisponível.");
      if (status < 200 || status >= 300 || !data?.data) {
        throw new HqUpstreamError(`MangaFlix respondeu HTTP ${status} no capítulo.`, { statusCode: status });
      }
      const pictures = (Array.isArray(data.data.images) ? data.data.images : [])
        .slice()
        .sort((a: any, b: any) => Number(a?.order ?? 0) - Number(b?.order ?? 0))
        .map((image: any) => validateProviderUrl(image?.default_url ?? image?.url ?? image, "mangaflix", site))
        .filter(Boolean) as string[];
      if (!pictures.length) throw new HqUnavailableError("Capítulo indisponível.");
      const siblings = chapters.map((chapter: any) => ({
        id: `flix:${id}:${Number(chapter.number)}`,
        number: Number(chapter.number),
      }));
      const prevNext = computePrevNext(siblings, `flix:${id}:${Number(numberRaw)}`);
      return {
        id: `flix:${id}:${Number(numberRaw)}`,
        provider: "mangaflix",
        kind: "manga",
        name: stripHtmlText(target.name) || `Capítulo ${numberRaw}`,
        number: Number(numberRaw),
        seriesId: `flix:${id}`,
        seriesName: stripHtmlText(raw.name) || null,
        pictures,
        previousChapterId: prevNext.previousChapterId,
        nextChapterId: prevNext.nextChapterId,
      } as HqChapterInternal;
    });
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
    if (seriesId.startsWith("orange:")) {
      const slug = seriesId.slice("orange:".length);
      const site = resolveOrangeSite();
      return imageProxy(
        `orange:cover:${slug}`,
        async () => {
          const known = orangeCoverBySlug.get(slug);
          if (known) return known;
          await getOrangeSeries(slug);
          return orangeCoverBySlug.get(slug) || null;
        },
        { validate: (raw) => validateProviderUrl(raw, "orangemanga", site), referer: `${site}/`, label: "OrangeManga" },
      );
    }
    if (seriesId.startsWith("kitsune:")) {
      const slug = seriesId.slice("kitsune:".length);
      const site = resolveKitsuneSite();
      return imageProxy(
        `kitsune:cover:${slug}`,
        async () => {
          const known = kitsuneCoverBySlug.get(slug);
          if (known) return known;
          await getKitsuneSeries(slug);
          return kitsuneCoverBySlug.get(slug) || null;
        },
        { validate: (raw) => validateProviderUrl(raw, "kitsune", site), referer: `${site}/`, label: "KitSuneYako" },
      );
    }
    if (seriesId.startsWith("flix:")) {
      const id = seriesId.slice("flix:".length);
      const site = resolveFlixSite();
      return imageProxy(
        `flix:cover:${id}`,
        async () => {
          const known = flixCoverById.get(id);
          if (known) return known;
          await getFlixSeries(id);
          return flixCoverById.get(id) || null;
        },
        { validate: (raw) => validateProviderUrl(raw, "mangaflix", site), referer: `${site}/`, label: "MangaFlix" },
      );
    }
    if (seriesId.startsWith("oxe:")) {
      const uuid = seriesId.slice("oxe:".length);
      const site = resolveOxeSite();
      return imageProxy(
        `oxe:cover:${uuid}`,
        async () => {
          const known = oxeCoverByUuid.get(uuid);
          if (known) return known;
          await getOxeSeries(uuid);
          return oxeCoverByUuid.get(uuid) || null;
        },
        { validate: (raw) => validateProviderUrl(raw, "oxe", site), referer: `${site}/`, label: "OxeAnimes" },
      );
    }
    const isKami = seriesId.startsWith("kami:");
    const slug = seriesId.replace(/^(manga|kami):/, "");
    const src = isKami ? kamiSource : mangaSource;
    const site = src.site();
    return imageProxy(
      `${src.idPrefix}:cover:${slug}`,
      async () => {
        const known = src.coverMap.get(slug);
        if (known) return known;
        await getMangaSeries(slug, src);
        return src.coverMap.get(slug) || null;
      },
      {
        validate: (raw) => validateProviderUrl(raw, src.key, site),
        referer: `${site}/`,
        label: src.label,
      },
    );
  }

  async function getPageImage(chapterId: string, page: number): Promise<HqImage> {
    const isJon = chapterId.startsWith("jon:");
    const isKami = chapterId.startsWith("kami:");
    const isOrange = chapterId.startsWith("orange:");
    const isOxe = chapterId.startsWith("oxe:");
    const isKitsune = chapterId.startsWith("kitsune:");
    const isFlix = chapterId.startsWith("flix:");
    const src = isKami ? kamiSource : mangaSource;
    const site = isJon ? resolveJonSite() : isOrange ? resolveOrangeSite() : isOxe ? resolveOxeSite() : isKitsune ? resolveKitsuneSite() : isFlix ? resolveFlixSite() : src.site();
    const provider: ProviderKey = isJon ? "jon" : isOrange ? "orangemanga" : isOxe ? "oxe" : isKitsune ? "kitsune" : isFlix ? "mangaflix" : src.key;
    return imageProxy(
      `${provider === "jon" ? "jon" : isOrange ? "orange" : isOxe ? "oxe" : isKitsune ? "kitsune" : isFlix ? "flix" : src.idPrefix}:page:${chapterId}:${page}`,
      async () => {
        const chapter = isJon
          ? await getJonChapter(Number(chapterId.slice(4)))
          : isOrange
            ? await getOrangeChapter(...(chapterId.split(":").slice(1) as [string, string]))
            : isOxe
              ? await getOxeChapter(...(chapterId.split(":").slice(1) as [string, string]))
              : isKitsune
                ? await getKitsuneChapter(...(chapterId.split(":").slice(1) as [string, string]))
                : isFlix
                  ? await getFlixChapter(...(chapterId.split(":").slice(1) as [string, string]))
              : await getMangaChapter(
                  ...(chapterId.split(":").slice(1) as [string, string]),
                  src,
                );
        const url = chapter.pictures[page - 1];
        if (!url) throw new HqUnavailableError("Página indisponível.", "HQ_PAGE_UNAVAILABLE");
        return url;
      },
      {
        validate: (raw) => validateProviderUrl(raw, provider, site),
        referer: `${site}/`,
        label: isJon ? "Jon" : isOrange ? "OrangeManga" : isOxe ? "OxeAnimes" : isKitsune ? "KitSuneYako" : isFlix ? "MangaFlix" : src.label,
      },
    );
  }

  // =====================================================================
  // Health / cache admin
  // =====================================================================

  const probeCache = new Map<ProviderKey, { at: number; result: ProviderHealth }>();

  async function probeOne(provider: ProviderKey, fresh: boolean, isRepairRetry = false): Promise<ProviderHealth> {
    const enabled =
      provider === "jon" ? isJonEnabled()
      : provider === "kamisama" ? isKamiEnabled()
      : provider === "orangemanga" ? isOrangeEnabled()
      : provider === "oxe" ? isOxeEnabled()
      : provider === "kitsune" ? isKitsuneEnabled()
      : provider === "mangaflix" ? isFlixEnabled()
      : isMangaEnabled();
    const site =
      provider === "jon" ? resolveJonSite()
      : provider === "kamisama" ? resolveKamiSite()
      : provider === "orangemanga" ? resolveOrangeSite()
      : provider === "oxe" ? resolveOxeSite()
      : provider === "kitsune" ? resolveKitsuneSite()
      : provider === "mangaflix" ? resolveFlixSite()
      : resolveMangaSite();
    const name =
      provider === "jon" ? "Fonte Jon"
      : provider === "kamisama" ? "Fonte Kami Sama"
      : provider === "orangemanga" ? "Fonte OrangeManga"
      : provider === "oxe" ? "Fonte OxeAnimes"
      : provider === "kitsune" ? "Fonte KitSuneYako"
      : provider === "mangaflix" ? "Fonte MangaFlix"
      : "Fonte MangaLivre";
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
      } else if (provider === "orangemanga") {
        const { status, data } = await orangeFetchJson("/catalog/mangas?page=1&pageSize=1");
        const total = Number(data?.total);
        if (status < 200 || status >= 300 || !Array.isArray(data?.items) || !data.items.length) {
          throw new HqUpstreamError(`OrangeManga respondeu HTTP ${status} no probe.`, { statusCode: status });
        }
        detail = `API respondeu${Number.isFinite(total) && total > 0 ? ` com ${total} título(s)` : ""} — catálogo OrangeManga no ar.`;
      } else if (provider === "oxe") {
        const items = await oxeListPage({ order: "latest" });
        if (!items.length) throw new HqUpstreamError("OxeAnimes respondeu sem mangás no probe.");
        detail = `Catálogo Taiyo respondeu com ${items.length} mangá(s) — fonte no ar.`;
      } else if (provider === "kitsune") {
        const items = await kitsuneListPage("/manga/?order=updated");
        if (!items.length) throw new HqUpstreamError("KitSuneYako respondeu sem mangás no probe.");
        detail = `Catálogo respondeu com ${items.length} mangá(s) — fonte no ar.`;
      } else if (provider === "mangaflix") {
        const works = await flixSearchWorks("Dragon Ball");
        if (!works.length) throw new HqUpstreamError("MangaFlix respondeu sem mangás no probe.");
        detail = `API respondeu com ${works.length} resultado(s) — catálogo MangaFlix no ar.`;
      } else {
        const label = provider === "kamisama" ? "Kami Sama" : "MangaLivre";
        const { status, text } = await fetchText(provider, site, "/manga/?m_orderby=latest", {
          label,
        });
        if (status < 200 || status >= 300) {
          throw new HqUpstreamError(`${label} respondeu HTTP ${status} no probe.`, { statusCode: status });
        }
        const items = parseMangaListHtml(text, site);
        if (!items.length) throw new HqUpstreamError(`${label} respondeu sem mangás no probe.`);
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
      // Byte auto-reparo: uma re-sonda com backoff antes de pintar
      // OFFLINE/âmbar — soluço único de rede não é fonte morta. A
      // escada limita tentativas e loga; sem prova fresca, o estado
      // honesto abaixo continua valendo com a causa.
      if (!isRepairRetry) {
        let retryResult: ProviderHealth | null = null;
        const outcome = await runByteRepairLadder(`hq:${provider}`, [{
          kind: "re-sonda",
          run: async () => {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            retryResult = await probeOne(provider, true, true);
            return retryResult.status === "ONLINE";
          },
        }]);
        if (outcome.cured && retryResult) return retryResult;
      }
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
    const [jon, mangalivre, kamisama, orangemanga, oxe, kitsune, mangaflix] = await Promise.all([
      probeOne("jon", fresh),
      probeOne("mangalivre", fresh),
      probeOne("kamisama", fresh),
      probeOne("orangemanga", fresh),
      probeOne("oxe", fresh),
      probeOne("kitsune", fresh),
      probeOne("mangaflix", fresh),
    ]);
    return { jon, mangalivre, kamisama, orangemanga, oxe, kitsune, mangaflix };
  }

  function getCacheStats(): { metadataEntries: number; coverEntries: number; inflight: number } {
    return {
      metadataEntries: metaCache.size,
      coverEntries: jonCoverBySlug.size + mangaCoverBySlug.size + kamiCoverBySlug.size + orangeCoverBySlug.size + oxeCoverByUuid.size + kitsuneCoverBySlug.size + flixCoverById.size,
      inflight: inflight.size,
    };
  }

  function clearMetadataCaches(): { metadataEntries: number; coverEntries: number } {
    const cleared = getCacheStats();
    metaCache.clear();
    jonCoverBySlug.clear();
    mangaCoverBySlug.clear();
    kamiCoverBySlug.clear();
    orangeCoverBySlug.clear();
    oxeCoverByUuid.clear();
    kitsuneCoverBySlug.clear();
    flixCoverById.clear();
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
    kamiHome,
    kamiSearch,
    getKamiSeries,
    getKamiChapter,
    orangeHome,
    orangeSearch,
    getOrangeSeries,
    getOrangeChapter,
    oxeHome,
    oxeSearch,
    getOxeSeries,
    getOxeChapter,
    kitsuneHome,
    kitsuneSearch,
    getKitsuneSeries,
    getKitsuneChapter,
    flixHome,
    flixSearch,
    getFlixSeries,
    getFlixChapter,
    getCoverImage,
    getPageImage,
    probeHealthProviders,
    getCacheStats,
    clearMetadataCaches,
    isJonEnabled,
    isMangaEnabled,
    isKamiEnabled,
    isOrangeEnabled,
    isOxeEnabled,
    isKitsuneEnabled,
    isFlixEnabled,
  };
}

export type HqProvidersService = ReturnType<typeof createHqProvidersService>;
export type HqProviderHealth = Awaited<ReturnType<HqProvidersService["probeHealthProviders"]>>[ProviderKey];

export const hqProvidersService = createHqProvidersService();
