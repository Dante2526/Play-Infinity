import { validateExternalChannelName } from "../utils/externalValidation";
/**
 * Catálogo externo de canais ao vivo (modelo "Saimo-style").
 *
 * Fontes de dados (arquivos texto, populados pelo scraper
 * server/services/saimoCatalogScraper.ts a partir do catálogo público da
 * Saimo TV em canais-saimo.pages.dev/catalogo.txt e filmes-saimo.pages.dev/indice.txt):
 *
 *   data/external-channels.txt  (formato "chave: valor", uma linha por campo)
 *     canal: <nome>                 — inicia um canal novo
 *     categoria: <categoria>        — opcional
 *     logo: <url>                   — opcional
 *     fonte: <url | baseIdx:streamId> — adiciona fonte; a primeira é a preferida
 *     qualidade: <texto>            — opcional, pertence à fonte imediatamente acima
 *     referer: <url>                — opcional, pertence à fonte acima
 *     agente: <user-agent>          — opcional, pertence à fonte acima
 *     chave: <KID:KEY ClearKey>     — fonte DASH; ignorada pelo resolver (player é HLS)
 *     (linhas em branco e iniciadas por # são ignoradas)
 *
 *   data/external-bases.txt  (gitignored — contém credenciais Xtream no path)
 *     base: <idx> <url-prefix>
 *     Usado quando uma fonte é referência "baseIdx:streamId" (futuro). Fontes
 *     de canal do catálogo Saimo atualmente são URLs diretas.
 *
 * Resolução: resolveExternalChannel(name) → busca canal por nome normalizado
 * (case/acento insensível), percorre fontes EM ORDEM, faz probe HLS com cache
 * e retorna a primeira fonte viva.
 *
 * Segurança (protocolo dos relatórios #8/#12):
 *  - Anti-SSRF: TODA fonte é validada com isPrivateOrLocalHost() (resolução
 *    DNS ativa) antes de qualquer fetch do servidor (probe).
 *  - Hosts com TLD .invalid (ex: desativado.invalid usado pela Saimo para
 *    marcar painéis mortos) são pulados sem fetch.
 *  - Somente protocolo http(s) é aceito.
 */
import fs from "fs";
import path from "path";
import { isPrivateOrLocalHost } from "../utils/helpers";
import { INITIAL_LIVE_CHANNELS, dedupeLiveServers, type LiveChannel } from '../../src/data/liveChannels';
import { BLOCKED_EXTERNAL_CHANNELS } from './blockedLiveChannels';

// ---------------------------------------------------------------------------
// Caminhos — EXTERNAL_CATALOG_DIR na VPS aponta para o deploy real; em dev o
// default é o data/ do working directory.
// ---------------------------------------------------------------------------
export function externalCatalogDir(): string {
  return process.env.EXTERNAL_CATALOG_DIR || path.join(process.cwd(), "data");
}
function channelsFilePath(): string {
  return path.join(externalCatalogDir(), "external-channels.txt");
}
function basesFilePath(): string {
  return path.join(externalCatalogDir(), "external-bases.txt");
}

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------
export interface ExternalFonte {
  /** URL direta (http/https) OU referência de base "idx:streamId" (bruta). */
  raw: string;
  /** URL absoluta resolvida (fontes diretas já nascem resolvidas). */
  url: string | null;
  qualidade?: string;
  referer?: string;
  agente?: string;
  /** ClearKey DASH — fonte incompatível com player HLS. */
  chave?: string;
}

export interface ExternalChannel {
  name: string;
  category?: string;
  logo?: string;
  fontes: ExternalFonte[];
}

export interface ResolvedExternalChannel {
  channelName: string;
  fonteIndex: number;
  url: string;
  qualidade?: string;
  referer?: string;
  agente?: string;
}

// ---------------------------------------------------------------------------
// Parser (puro, testável em node sem disco/rede)
// ---------------------------------------------------------------------------
export function parseExternalChannels(text: string): ExternalChannel[] {
  const channels: ExternalChannel[] = [];
  let current: ExternalChannel | null = null;
  let currentFonte: ExternalFonte | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const sep = line.indexOf(":");
    if (sep < 0) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (!value) continue;

    switch (key) {
      case "canal":
        current = { name: value, fontes: [] };
        channels.push(current);
        currentFonte = null;
        break;
      case "categoria":
        if (current) current.category = value;
        break;
      case "logo":
        if (current) current.logo = value;
        break;
      case "fonte":
        if (current) {
          currentFonte = { raw: value, url: resolveFonteUrlValue(value) };
          current.fontes.push(currentFonte);
        }
        break;
      case "qualidade":
        if (currentFonte) currentFonte.qualidade = value;
        break;
      case "referer":
        if (currentFonte) currentFonte.referer = value;
        break;
      case "agente":
        if (currentFonte) currentFonte.agente = value;
        break;
      case "chave":
        if (currentFonte) currentFonte.chave = value;
        break;
      // "nome:" (rótulo da fonte) e chaves desconhecidas: ignoradas
      default:
        break;
    }
  }

  return channels.filter((c) => c.fontes.length > 0);
}

/**
 * Converte o valor bruto de uma fonte em URL absoluta:
 *  - "idx:streamId" → null (resolvido depois contra external-bases.txt)
 *  - "http(s)://..." → a própria URL
 *  - qualquer outra coisa → null (fonte inválida, pulada na resolução)
 */
function resolveFonteUrlValue(raw: string): string | null {
  if (/^https?:\/\//i.test(raw)) return raw;
  return null;
}

export function parseExternalBases(text: string): Map<number, string> {
  const bases = new Map<number, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // formato: "base: <idx> <url>"
    const match = line.match(/^base:\s*(\d+)\s+(https?:\/\/\S+)$/i);
    if (!match) continue;
    const idx = Number(match[1]);
    const url = match[2];
    if (!url.endsWith("/")) bases.set(idx, url + "/");
    else bases.set(idx, url);
  }
  return bases;
}

/**
 * URL final de uma fonte, considerando referência de base "idx:streamId".
 * Retorna null se a base não existir ou o formato for inválido.
 */
export function buildFonteUrl(fonte: ExternalFonte, bases: Map<number, string>): string | null {
  if (fonte.url) return fonte.url;
  const m = fonte.raw.match(/^(\d+):(\d+)$/);
  if (!m) return null;
  const base = bases.get(Number(m[1]));
  if (!base) return null;
  return `${base}${m[2]}.m3u8`;
}

// ---------------------------------------------------------------------------
// Normalização e lookup de canal
// ---------------------------------------------------------------------------
export function normalizeChannelName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const CHANNEL_QUALITY_TOKENS = new Set(["hd", "fhd", "sd", "4k", "uhd", "ao", "vivo"]);

export function channelNameTokens(name: string): string[] {
  return normalizeChannelName(name)
    .replace(/[^a-z0-9+]+/g, " ")
    .split(" ")
    .filter((t) => t && !CHANNEL_QUALITY_TOKENS.has(t));
}

function numericTokens(tokens: string[]): string[] {
  return tokens.flatMap((t) => t.match(/\d+/g) || []);
}

/**
 * Contenção segura entre nomes de canal: uma sequência de tokens inteiros
 * contida na outra (fronteira de palavra), sem divergência numérica.
 * "premiere 2 hd" casa "premiere 2"; "premiere" NÃO casa "premiere 2";
 * "sportv" NÃO casa "sportv 2"; "globo" NÃO casa "globo sp" (token extra
 * não-qualidade); "canal 1" NÃO casa "canal 10".
 */
export function isChannelNameContainmentMatch(query: string, candidate: string): boolean {
  const q = channelNameTokens(query);
  const c = channelNameTokens(candidate);
  if (!q.length || !c.length) return false;
  if (q.join(" ") === c.join(" ")) return true;
  const qNums = numericTokens(q).join(",");
  const cNums = numericTokens(c).join(",");
  if (qNums !== cNums) return false;
  if (q.join("").length < 4) return false;
  // Tokens extras do nome maior só podem ser qualidades já removidas acima;
  // qualquer token substantivo extra (sp, money, action...) é outro canal.
  // Logo, após remover qualidades, os tokens precisam ser IDÊNTICOS —
  // mesmo número de tokens com palavras diferentes é outro canal
  // ("not listed" NÃO casa "n sports").
  return q.join(" ") === c.join(" ");
}

export function findExternalChannel(name: string, channels: ExternalChannel[]): ExternalChannel | null {
  const target = normalizeChannelName(name);
  if (!target) return null;
  for (const ch of channels) {
    if (normalizeChannelName(ch.name) === target) return ch;
  }
  for (const ch of channels) {
    if (isChannelNameContainmentMatch(name, ch.name)) return ch;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cache em memória (mesmo padrão do bolodechocolate.ts: TTL curto + clear)
// ---------------------------------------------------------------------------
const FILE_CACHE_TTL_MS = 5 * 60 * 1000;
let channelsCache: { channels: ExternalChannel[]; at: number } | null = null;
let basesCache: { bases: Map<number, string>; at: number } | null = null;

export function clearExternalCatalogCache(): void {
  channelsCache = null;
  basesCache = null;
  probeCache.clear();
}

export function loadExternalChannels(): ExternalChannel[] {
  if (channelsCache && Date.now() - channelsCache.at < FILE_CACHE_TTL_MS) {
    return channelsCache.channels;
  }
  let channels: ExternalChannel[] = [];
  try {
    const file = channelsFilePath();
    if (fs.existsSync(file)) {
      channels = parseExternalChannels(fs.readFileSync(file, "utf-8"));
    }
  } catch (err) {
    console.warn("[externalCatalog] Falha ao ler external-channels.txt:", err);
  }
  channelsCache = { channels, at: Date.now() };
  return channels;
}

export function loadExternalBases(): Map<number, string> {
  if (basesCache && Date.now() - basesCache.at < FILE_CACHE_TTL_MS) {
    return basesCache.bases;
  }
  let bases = new Map<number, string>();
  try {
    const file = basesFilePath();
    if (fs.existsSync(file)) {
      bases = parseExternalBases(fs.readFileSync(file, "utf-8"));
    }
  } catch (err) {
    console.warn("[externalCatalog] Falha ao ler external-bases.txt:", err);
  }
  basesCache = { bases, at: Date.now() };
  return bases;
}

// ---------------------------------------------------------------------------
// Probe HLS profundo (com cache: positivo 3 min, negativo 45 s)
// ---------------------------------------------------------------------------
//
// Histórico (motivação): o probe original aceitava qualquer resposta 2xx cujo
// corpo contivesse "#EXTM3U" ou "#EXT-X". Isso permitia que playlists-isca
// passassem como "vivas": catálogos adversários servem m3u8 sintaticamente
// válido mas com segmentos apontando para .png/.woff (404), ou páginas HTML de
// bloqueio do Cloudflare. O resolver escolhia essas fontes como #1 e o player
// não reproduzia nada. Bug confirmado em produção com SporTV/Premiere.
//
// Validação agora é estratificada e barata:
//   1. Texto deve conter "#EXTM3U".
//   2. Deve haver ≥1 "#EXTINF" (playlist de mídia) OU "#EXT-X-STREAM-INF"
//      (playlist master — variante a ser sondada recursivamente, depth=1).
//   3. A primeira URL de segmento/variante não pode ter extensão em
//      NON_MEDIA_EXTENSIONS (.png/.woff/.txt/.html/.js/...).
//   4. Buscar os primeiros 188 bytes do primeiro segmento e validar magic
//      bytes: TS sync 0x47 / fMP4 ftyp|styp / AAC ADTS 0xFF F0. Rejeita .png
//      de verdade, woff de verdade, HTML, e segmentos 404.
//
// Custo: 1 fetch extra por fonte sondada (~1.5s). Deadline do resolver
// mantido em 7s (Sentinela usa timeout 7s); batch paralelo de 4 fontes
// completa dentro do deadline.
const PROBE_POSITIVE_TTL_MS = 3 * 60 * 1000;
const PROBE_NEGATIVE_TTL_MS = 45 * 1000;
const probeCache = new Map<string, { ok: boolean; expires: number }>();

// Circuit-breaker por fonte HLS: após 2 falhas consecutivas (502/timeout),
// a fonte é bloqueada por 30 min e pulada na próxima resolução.
const FONTES_BLOCKED_UNTIL = new Map<string, number>(); // url -> timestamp de desbloqueio
const FONTES_FAIL_STREAK = new Map<string, number>(); // url -> falhas consecutivas
const FONTES_BLOCK_COOLDOWN_MS = 30 * 60 * 1000; // 30 min
const FONTES_BLOCK_THRESHOLD = 2;

function isFonteBlocked(url: string): boolean {
  const until = FONTES_BLOCKED_UNTIL.get(url);
  if (!until) return false;
  if (Date.now() > until) {
    FONTES_BLOCKED_UNTIL.delete(url);
    FONTES_FAIL_STREAK.delete(url);
    return false;
  }
  return true;
}

function registraFonteFalha(url: string): void {
  const streak = (FONTES_FAIL_STREAK.get(url) || 0) + 1;
  FONTES_FAIL_STREAK.set(url, streak);
  if (streak >= FONTES_BLOCK_THRESHOLD) {
    FONTES_BLOCKED_UNTIL.set(url, Date.now() + FONTES_BLOCK_COOLDOWN_MS);
  }
}

function registraFonteSucesso(url: string): void {
  FONTES_FAIL_STREAK.delete(url);
  FONTES_BLOCKED_UNTIL.delete(url);
}

export const RELIABLE_CDN_PATTERNS = [
  "corruptx.org",
  "64.31.23.207",
  "45.185.11.126",
  "45.162.64.114",
  "138.204.86.4",
  "frostview.squareweb.app",
  "amagi.tv",
  "logicahost.com.br",
  "jmp2.uk",
  "pluto.tv",
  "plutotv.net"
];

const PROBE_DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// Extensões de caminho que NÃO são segmentos de vídeo HLS legítimos.
// Playlists-isca frequentemente listam URLs .png/.woff que 404 ou retornam
// lixo. Sem extensão (Xtream com query, paths estilo /live/u/p/123.m3u8)
// passa direto — denylist, não allowlist.
export const NON_MEDIA_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico", "tif", "tiff",
  "woff", "woff2", "ttf", "otf", "eot",
  "txt", "html", "htm", "js", "css", "json", "xml", "md",
]);

export interface PlaylistProbeInfo {
  ok: boolean;
  kind?: "media" | "master";
  firstUrl?: string | null;
  /** URLs de segmento (media) ou variante (master), em ordem da playlist. */
  urls?: string[];
  /** Segmentos mais recentes (últimos até 3) — o live edge, não o início. */
  recentUrls?: string[];
  keyUrl?: string | null;
  mapUrl?: string | null;
  mediaSequence?: number | null;
  /** Epoch ms estimado do fim da janela live via EXT-X-PROGRAM-DATE-TIME. */
  liveEdgeAt?: number | null;
  ended?: boolean;
  reason?: string;
}

function resolvePlaylistUri(raw: string, baseUrl?: string): string | null {
  if (/^https?:\/\//i.test(raw)) return raw;
  if (!baseUrl) return raw;
  try { return new URL(raw, baseUrl).toString(); } catch { return null; }
}

function uriAttr(line: string): string | null {
  const m = line.match(/URI="([^"]+)"/i);
  return m ? m[1] : null;
}

/**
 * Valida conteúdo de playlist HLS de forma estrita e barata (puro, síncrono,
 * testável em node sem rede). Além do primeiro segmento, expõe os segmentos
 * recentes, variantes, chave AES/init fMP4 e o live edge estimado — sondar
 * só o primeiro segmento gerava falso vivo (janela velha em cache) e falso
 * morto (primeiro segmento expirado, resto bom).
 */
export function validatePlaylistContent(text: string, baseUrl?: string): PlaylistProbeInfo {
  if (!text || !text.includes("#EXTM3U")) return { ok: false, reason: "sem #EXTM3U" };
  const hasInf = /^#EXTINF:/m.test(text);
  const hasStreamInf = /^#EXT-X-STREAM-INF:/m.test(text);
  if (!hasInf && !hasStreamInf) return { ok: false, reason: "sem #EXTINF ou #EXT-X-STREAM-INF" };
  const kind: "media" | "master" = hasInf ? "media" : "master";

  const rawUrls: string[] = [];
  let keyUrl: string | null = null;
  let mapUrl: string | null = null;
  let mediaSequence: number | null = null;
  let ended = false;
  let lastPdt: number | null = null;
  let durationAfterPdt = 0;
  let pendingDuration = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:")) {
      const uri = uriAttr(line);
      if (uri && !/METHOD=NONE/i.test(line)) {
        const resolvedKey = resolvePlaylistUri(uri, baseUrl);
        if (resolvedKey && resolvedKey.length <= 8192) keyUrl = resolvedKey;
      }
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const uri = uriAttr(line);
      if (uri) {
        const resolvedMap = resolvePlaylistUri(uri, baseUrl);
        if (resolvedMap && resolvedMap.length <= 8192) mapUrl = resolvedMap;
      }
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const n = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length));
      if (Number.isFinite(n)) mediaSequence = n;
      continue;
    }
    if (line.startsWith("#EXT-X-ENDLIST")) { ended = true; continue; }
    if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      const t = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length).trim());
      if (Number.isFinite(t)) { lastPdt = t; durationAfterPdt = 0; }
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const d = Number(line.slice("#EXTINF:".length).split(",")[0]);
      pendingDuration = Number.isFinite(d) && d > 0 ? d : 0;
      continue;
    }
    if (line.startsWith("#")) continue;
    rawUrls.push(line);
    if (lastPdt !== null) durationAfterPdt += pendingDuration;
    pendingDuration = 0;
  }
  if (!rawUrls.length) return { ok: false, reason: "playlist sem URL de segmento/variante" };

  const urls: string[] = [];
  for (const raw of rawUrls) {
    const resolved = resolvePlaylistUri(raw, baseUrl);
    if (!resolved) return { ok: false, reason: "URL de segmento inválida/irresolvível" };
    // URL absurda (dezenas de KB) é isca/lixo: rejeita sem sondar.
    if (resolved.length > 8192) return { ok: false, reason: "URL de segmento longa demais" };
    try {
      const u = new URL(resolved);
      if (!["http:", "https:"].includes(u.protocol)) return { ok: false, reason: "protocolo de mídia inválido" };
      const dot = u.pathname.toLowerCase().lastIndexOf(".");
      const ext = dot >= 0 ? u.pathname.toLowerCase().slice(dot + 1) : "";
      if (ext && NON_MEDIA_EXTENSIONS.has(ext)) {
        return { ok: false, reason: `extensão .${ext} não é mídia (segmento isca)` };
      }
    } catch {
      if (/^https?:\/\//i.test(resolved)) return { ok: false, reason: "URL de segmento inválida" };
    }
    urls.push(resolved);
  }
  return {
    ok: true,
    kind,
    firstUrl: urls[0],
    urls,
    recentUrls: urls.slice(-3),
    keyUrl,
    mapUrl,
    mediaSequence,
    liveEdgeAt: lastPdt !== null ? lastPdt + durationAfterPdt * 1000 : null,
    ended,
  };
}

/**
 * Playlist live velha servida de cache: live edge muito no passado e sem
 * ENDLIST. Conservador (15 min) para não matar canal com PDT torto; sem PDT
 * não dá para afirmar nada.
 */
export function isPlaylistStale(info: PlaylistProbeInfo, now = Date.now()): boolean {
  if (!info.ok || info.kind !== "media" || info.ended || !info.liveEdgeAt) return false;
  return now - info.liveEdgeAt > 15 * 60 * 1000;
}

/**
 * Busca os primeiros 188 bytes de um segmento e valida magic bytes.
 * Aceita:
 *   - MPEG-TS: byte 0 == 0x47 (sync byte, presente a cada 188 bytes)
 *   - fMP4 init/media: bytes 4..8 == "ftyp" ou "styp"
 *   - AAC ADTS: byte 0 == 0xFF e byte 1 & 0xF0 == 0xF0 (áudio, raro em TV)
 * Rejeita: PNG (0x89 'PNG'), wOFF ('wOFF'), HTML ('<'), etc.
 * Também rejeita se o fetch falhar (404, timeout, rede).
 */
async function fetchAllowedFonte(url: string, init: RequestInit): Promise<Response> {
  for (let hop = 0; hop <= 5; hop++) {
    if (!await isFonteAllowed(url)) throw new Error("Fonte bloqueada");
    const res = await fetch(url, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const location = res.headers.get("location");
    try { await res.body?.cancel(); } catch {}
    if (!location || hop === 5) throw new Error("Redirect inválido");
    url = new URL(location, url).toString();
  }
  throw new Error("Redirect inválido");
}

async function readProbePrefix(res: Response, limit: number): Promise<{ bytes: Uint8Array; complete: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), complete: true };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { value, done } = await reader.read();
      if (done) return { bytes: Buffer.concat(chunks), complete: true };
      const part = value.subarray(0, limit - size);
      chunks.push(part);
      size += part.length;
    }
    return { bytes: Buffer.concat(chunks), complete: false };
  } finally {
    try { await reader.cancel(); } catch {}
  }
}

export async function probeSegmentMagicBytes(
  url: string,
  opts: { referer?: string; agente?: string; timeoutMs?: number } = {}
): Promise<boolean> {
  try {
    const res = await fetchAllowedFonte(url, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2500),
      headers: {
        "User-Agent": opts.agente || PROBE_DEFAULT_UA,
        Accept: "*/*",
        Range: "bytes=0-188",
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
    });
    if (res.status < 200 || res.status >= 400) { try { await res.body?.cancel(); } catch {} return false; }
    const { bytes: buf } = await readProbePrefix(res, 189);
    if (buf.length === 0) return false;
    // TS sync byte
    if (buf[0] === 0x47) return true;
    // fMP4 ftyp/styp box (size 4 bytes + tag 4 bytes)
    if (buf.length >= 8) {
      const tag = String.fromCharCode(buf[4], buf[5], buf[6], buf[7]);
      if (tag === "ftyp" || tag === "styp" || tag === "moof" || tag === "sidx") return true;
    }
    // AAC ADTS sync (áudio)
    if (buf[0] === 0xff && (buf[1] & 0xf0) === 0xf0) return true;
    return false;
  } catch {
    return false;
  }
}

async function probeKeyOrInit(url: string, opts: { referer?: string; agente?: string }, kind: "key" | "map"): Promise<boolean> {
  try {
    if (!await isFonteAllowed(url)) return false;
    const res = await fetchAllowedFonte(url, {
      signal: AbortSignal.timeout(2500),
      headers: {
        "User-Agent": opts.agente || PROBE_DEFAULT_UA,
        Accept: "*/*",
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
    });
    if (res.status < 200 || res.status >= 400) { await res.body?.cancel(); return false; }
    const { bytes } = await readProbePrefix(res, 64);
    if (kind === "key") return bytes.length >= 16;
    if (bytes.length < 8) return false;
    const tag = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    return tag === "ftyp" || tag === "styp" || tag === "moof";
  } catch {
    return false;
  }
}

export interface ProbeFonteResult { ok: boolean; cached: boolean }

export async function probeExternalFonteWithMeta(
  url: string,
  opts: { referer?: string; agente?: string; timeoutMs?: number; _depth?: number } = {}
): Promise<ProbeFonteResult> {
  const depth = opts._depth ?? 0;
  const cacheKey = `${url}|${opts.referer || ""}|${opts.agente || ""}|d=${depth}`;
  const cached = probeCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return { ok: cached.ok, cached: true };

  let ok = false;
  try {
    const res = await fetchAllowedFonte(url, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? 3000),
      headers: {
        "User-Agent": opts.agente || PROBE_DEFAULT_UA,
        Accept: "*/*",
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
    });
    if (res.status >= 200 && res.status < 400) {
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      const contentLength = Number(res.headers.get("content-length") || "0");
      if (
        !contentType.includes("mpegurl") &&
        !contentType.includes("vnd.apple") &&
        !contentType.includes("text/") &&
        contentLength > 2 * 1024 * 1024
      ) {
        await res.body?.cancel();
        ok = true;
      } else {
        const prefix = await readProbePrefix(res, 256 * 1024);
        let text = new TextDecoder().decode(prefix.bytes);
        if (!prefix.complete) text = text.slice(0, text.lastIndexOf("\n") + 1);
        const valid = validatePlaylistContent(text, res.url || url);
        if (!valid.ok || !valid.urls?.length || isPlaylistStale(valid)) {
          ok = false;
        } else if (valid.kind === "master") {
          // Tenta variantes em ordem (até 3): a primeira pode estar morta
          // com as demais boas — sondar só ela era falso morto.
          if (depth < 1) {
            for (const variantUrl of valid.urls.slice(0, 3)) {
              if (!await isFonteAllowed(variantUrl)) continue;
              const sub = await probeExternalFonteWithMeta(variantUrl, { ...opts, _depth: depth + 1 });
              if (sub.ok) { ok = true; break; }
            }
          }
        } else if (valid.kind === "media") {
          // Chave AES/init fMP4 presentes precisam responder: playlist viva
          // com chave 403 é falso vivo (player não descriptografa/inicializa).
          const keyOk = !valid.keyUrl || await probeKeyOrInit(valid.keyUrl, opts, "key");
          const mapOk = !valid.mapUrl || await probeKeyOrInit(valid.mapUrl, opts, "map");
          if (keyOk && mapOk) {
            // Segmentos RECENTES (live edge), do mais novo pro mais antigo:
            // o primeiro da janela pode ter expirado com o resto bom, e o
            // primeiro em cache pode mascarar janela morta.
            const recent = [...(valid.recentUrls || [])].reverse();
            for (const segUrl of recent) {
              if (!await isFonteAllowed(segUrl)) continue;
              if (await probeSegmentMagicBytes(segUrl, {
                referer: opts.referer,
                agente: opts.agente,
                timeoutMs: 2500,
              })) { ok = true; break; }
            }
          }
        }
      }
    } else {
      // Status fora de 2xx/3xx: corpo não lido prende a conexão.
      try { await res.body?.cancel(); } catch {}
    }
  } catch {
    ok = false;
  }

  probeCache.set(cacheKey, {
    ok,
    expires: Date.now() + (ok ? PROBE_POSITIVE_TTL_MS : PROBE_NEGATIVE_TTL_MS),
  });
  if (probeCache.size > 5000) probeCache.clear();
  return { ok, cached: false };
}

export async function probeExternalFonte(
  url: string,
  opts: { referer?: string; agente?: string; timeoutMs?: number; _depth?: number } = {}
): Promise<boolean> {
  return (await probeExternalFonteWithMeta(url, opts)).ok;
}

// ---------------------------------------------------------------------------
// Validação anti-SSRF de fonte (chamada antes de qualquer fetch do servidor)
// ---------------------------------------------------------------------------
async function isFonteAllowed(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    // Hosts .invalid (marcador de painel desativado da Saimo): pulpar sem DNS
    if (parsed.hostname.toLowerCase().endsWith(".invalid")) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host.includes("vaiagora.vip") ||
      host.includes("vivlar.me") ||
      host.includes("s13-s1001604.lat") ||
      host.includes("s25-cloudfront-net.lat") ||
      host.includes("dadinhodetapioca.fun")
    ) return false;
    const pathnameLower = parsed.pathname.toLowerCase();
    if (
      pathnameLower.endsWith(".html") ||
      pathnameLower.endsWith(".htm") ||
      pathnameLower.endsWith(".txt") ||
      pathnameLower.endsWith(".php")
    ) return false;
    if (await isPrivateOrLocalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Resolver principal
// ---------------------------------------------------------------------------
export interface ResolveOptions {
  retry?: number;
  /** Deadline total da resolução (default 7000 ms — Sentinela usa timeout 7 s; probe profundo precisa de ~5s por batch de 4). */
  deadlineMs?: number;
  /** Máximo de fontes sondadas em paralelo por batelada. */
  batch?: number;
  /** Timeout de cada probe individual. */
  probeTimeoutMs?: number;
}

export async function resolveExternalChannel(
  name: string,
  opts: ResolveOptions = {}
): Promise<ResolvedExternalChannel | null> {
  const deadline = Date.now() + (opts.deadlineMs ?? 7000);
  const batchSize = opts.batch ?? 4;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 3000;

  if (BLOCKED_EXTERNAL_CHANNELS.has(normalizeChannelName(name))) return null;
  const channels = loadExternalChannels();
  if (channels.length === 0) return null;
  const channel = findExternalChannel(name, channels);
  if (channel && BLOCKED_EXTERNAL_CHANNELS.has(normalizeChannelName(channel.name))) return null;
  if (!channel || channel.fontes.length === 0) return null;

  const bases = loadExternalBases();

  // Pré-resolve URLs das fontes (diretas ou via base Xtream) e filtra:
  //  - fontes DASH (chave ClearKey) — player é HLS
  //  - fontes com URL inválida/base inexistente
  //  - fontes em hosts não permitidos (anti-SSRF — checagem DNS ativa)
  interface Candidate {
    index: number;
    url: string;
    fonte: ExternalFonte;
    ssrfOk: boolean;
  }
  const candidates: Candidate[] = [];
  // Todas as fontes passam pela corrida (com ou sem referer)
  for (let i = 0; i < channel.fontes.length; i++) {
    const fonte = channel.fontes[i];
    if (fonte.chave) continue; // DASH ClearKey — incompatível
    const url = buildFonteUrl(fonte, bases);
    if (!url) continue;
    // Circuit-breaker: pula fonte bloqueada por falhas repetidas (502/timeout)
    if (isFonteBlocked(url)) continue;
    candidates.push({ index: i, url, fonte, ssrfOk: false });
  }
  if (candidates.length === 0) return null;

  // Validação anti-SSRF em paralelo (DNS) — obrigatória antes do probe
  await Promise.all(
    candidates.map(async (c) => {
      c.ssrfOk = await isFonteAllowed(c.url);
    })
  );
  const allowed = candidates.filter((c) => c.ssrfOk);
  if (allowed.length === 0) return null;

  const getCdnPriority = (url: string): number => {
    const u = url.toLowerCase();
    for (let p = 0; p < RELIABLE_CDN_PATTERNS.length; p++) {
      if (u.includes(RELIABLE_CDN_PATTERNS[p])) return p;
    }
    return 999;
  };
  allowed.sort((a, b) => getCdnPriority(a.url) - getCdnPriority(b.url));
  const retry = Number.isSafeInteger(opts.retry) && opts.retry! > 0 ? opts.retry! : 0;
  // Probe em bateladas paralelas respeitando o deadline global; ao final,
  // escolhe a primeira fonte viva NA ORDEM ORIGINAL (a preferida da Saimo).
  const probed = new Map<number, boolean>();
  for (let i = 0; i < allowed.length; i += batchSize) {
    if (i > 0 && Date.now() > deadline) break;
    const slice = allowed.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (c) => {
        const probe = await probeExternalFonteWithMeta(c.url, {
          referer: c.fonte.referer,
          agente: c.fonte.agente,
          timeoutMs: probeTimeoutMs,
        });
        probed.set(c.index, probe.ok);
        // Resultado vindo do cache NÃO conta de novo: duas resoluções em
        // <45s sobre a mesma falha cacheada bloqueavam a fonte por 30 min.
        if (!probe.cached) {
          if (probe.ok) registraFonteSucesso(c.url);
          else registraFonteFalha(c.url);
        }
      })
    );
    if (!retry && slice.some((c) => probed.get(c.index) === true)) break;
  }

  const working = allowed.filter(c => probed.get(c.index) === true);
  if (working.length) {
    const offset = retry % working.length;
    working.push(...working.splice(0, offset));
  }
  for (const c of working) {
    if (probed.get(c.index) === true) {
      return {
        channelName: channel.name,
        fonteIndex: c.index,
        url: c.url,
        qualidade: c.fonte.qualidade,
        referer: c.fonte.referer,
        agente: c.fonte.agente,
      };
    }
  }

  // Nenhuma fonte sondada como viva. Fallback inteligente:
  //   - Se o deadline cortou antes de sondar todas (batch incompleto),
  //     retorna a primeira fonte PERMITIDA que ainda não foi sondada —
  //     pode estar viva, melhor tentar cego do que falhar.
  //   - Se TODAS foram sondadas e falharam (iscas confirmadas mortas),
  //     retorna null (502) — NUNCA servir fonte sabidamente ruim. O
  //     player tem fallback próprio para outros servers do canal, e o
  //     admin vê no painel que o canal realmente precisa de atenção.
  // Bug observado em produção: SporTV/Premiere 2 tinham iscas em #1
  // que passavam no probe raso antigo; depois do fix do probe profundo,
  // as iscas são corretamente rejeitadas, mas o fallback cego antigo
  // ainda as retornava — player recebia a isca e não reproduzia.
  for (const c of allowed) {
    if (!probed.has(c.index)) {
      return {
        channelName: channel.name,
        fonteIndex: c.index,
        url: c.url,
        qualidade: c.fonte.qualidade,
        referer: c.fonte.referer,
        agente: c.fonte.agente,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Estatísticas (rota admin)
// ---------------------------------------------------------------------------
export function externalCatalogStats(): {
  channelsCount: number;
  fontesCount: number;
  basesCount: number;
  channelsFileExists: boolean;
  basesFileExists: boolean;
} {
  const channels = loadExternalChannels();
  const bases = loadExternalBases();
  return {
    channelsCount: channels.length,
    fontesCount: channels.reduce((acc, c) => acc + c.fontes.length, 0),
    basesCount: bases.size,
    channelsFileExists: fs.existsSync(channelsFilePath()),
    basesFileExists: fs.existsSync(basesFilePath()),
  };
}

import {
  getMinhaTelaNewChannels,
  getMinhaTelaServersFor,
  minhaTelaKey,
} from "./minhatelaCatalog";

const CLEARKEY_REGEX = /^([0-9a-f]{16,64}):([0-9a-f]{16,64})$/i;

function hasUsableHlsFonte(ext: ExternalChannel, bases: Map<number, string>): boolean {
  return ext.fontes.some((f) => {
    if (f.chave) return false;
    const u = buildFonteUrl(f, bases);
    return Boolean(u) && !isFonteHostBlockedSync(u);
  });
}

function extractDashClearKey(ext: ExternalChannel, bases: Map<number, string>): { url: string; ckId: string; ckKey: string } | null {
  for (const f of ext.fontes) {
    if (!f.chave) continue;
    const m = f.chave.trim().match(CLEARKEY_REGEX);
    if (!m) continue;
    const u = buildFonteUrl(f, bases);
    if (!u || !u.startsWith("https://") || isFonteHostBlockedSync(u)) continue;
    return { url: u, ckId: m[1].toLowerCase(), ckKey: m[2].toLowerCase() };
  }
  return null;
}

/** Resolve fonte MPEG-DASH ClearKey oficial (ex.: aiv-cdn.net) diretamente do catálogo Saimo. */
export function getSaimoDashSource(name: string): { url: string; ckId: string; ckKey: string; channelName: string } | null {
  const channels = loadExternalChannels();
  if (channels.length === 0) return null;
  const bases = loadExternalBases();
  let ch = findExternalChannel(name, channels);
  if (!ch) {
    const compact = normalizeChannelName(name).replace(/[^a-z0-9]/g, "");
    if (compact.length >= 3) {
      ch = channels.find((c) => normalizeChannelName(c.name).replace(/[^a-z0-9]/g, "") === compact) || null;
    }
  }
  if (!ch) return null;
  const dash = extractDashClearKey(ch, bases);
  if (!dash) return null;
  return { ...dash, channelName: ch.name };
}

/** Publish catalogue metadata and internal resolver routes, never upstream credentials. */
export function getPublicLiveChannels(): LiveChannel[] {
  const loadedExternal = loadExternalChannels();
  const bases = loadExternalBases();
  const externalByNorm = new Map<string, ExternalChannel>();
  for (const ext of loadedExternal) {
    externalByNorm.set(normalizeChannelName(ext.name), ext);
  }
  const channels: LiveChannel[] = INITIAL_LIVE_CHANNELS.map((ch) => ({ ...ch, servers: [...ch.servers] }));
  const represented = new Set<string>();
  for (const channel of channels) {
    represented.add(normalizeChannelName(channel.name));
    for (const server of channel.servers) {
      if (server.url.startsWith('/api/external-channel?')) {
        const name = new URL(server.url, 'https://play-infinity.stream').searchParams.get('name');
        if (name) represented.add(normalizeChannelName(name));
      }
      if (server.url.startsWith('/api/bolodechocolate?')) {
        const canal = new URL(server.url, 'https://play-infinity.stream').searchParams.get('canal');
        if (canal) represented.add(normalizeChannelName(canal));
      }
    }
  }
  for (const channel of loadedExternal) {
    if (!validateExternalChannelName(channel.name).ok) continue;
    const normalized = normalizeChannelName(channel.name);
    if (BLOCKED_EXTERNAL_CHANNELS.has(normalized)) continue;
    if (represented.has(normalized)) continue;
    represented.add(normalized);
    if (/adult|\+18|xxx|porn/i.test(`${channel.category || ''} ${channel.name}`)) continue;

    const hasHls = hasUsableHlsFonte(channel, bases);
    const dash = extractDashClearKey(channel, bases);
    if (!hasHls && !dash) continue;

    const category = normalizeChannelName(channel.category || '');
    const mapped: LiveChannel['category'] = /esport|sport|futebol/.test(category) ? 'Esportes'
      : /noticia|news/.test(category) ? 'Notícias'
      : /infantil|kids|anime|desenho/.test(category) ? 'Infantil'
      : /filme|serie|cinema/.test(category) ? 'Filmes & Séries'
      : /aberta|loca[il]|region/.test(category) ? 'TV Aberta' : 'Variedades';
    let logo = '';
    try { const parsed = new URL(channel.logo || ''); if (parsed.protocol === 'https:') logo = parsed.href; } catch {}
    const servers: LiveChannel['servers'] = [];
    if (hasHls) {
      servers.push({ name: 'Servidor Multi-Fonte Saimo', url: `/api/external-channel?name=${encodeURIComponent(channel.name)}`, isProxy: false });
    }
    if (dash) {
      servers.push({ name: hasHls ? 'Servidor DASH HD' : 'Servidor 1 (DASH HD)', url: `/api/bolodechocolate?canal=${encodeURIComponent(channel.name)}`, isProxy: false });
    }
    channels.push({
      id: `saimo-${encodeURIComponent(normalized)}`, name: channel.name, category: mapped,
      logo, quality: 'HD',
      servers,
    });
  }
  // Filtra servidores externos/DASH sem fontes utilizáveis no catálogo Saimo atual
  return channels.map((ch) => {
    const srvs = ch.servers.filter((srv) => {
      if (loadedExternal.length === 0) return true;
      if (srv.url.startsWith("/api/external-channel?")) {
        try {
          const name = new URL(srv.url, "https://play-infinity.stream").searchParams.get("name");
          if (!name) return false;
          const ext = externalByNorm.get(normalizeChannelName(name)) || findExternalChannel(name, loadedExternal);
          return Boolean(ext && hasUsableHlsFonte(ext, bases));
        } catch {
          return false;
        }
      }
      return true;
    });
    return { ...ch, servers: dedupeLiveServers(srvs) };
  }).filter((ch) => ch.servers.length > 0);
}

const lastExternalSelections = new Map<string, { url: string; at: number }>();
export function recordExternalSelection(channel: string, url: string) {
  if (lastExternalSelections.size >= 500) lastExternalSelections.clear();
  lastExternalSelections.set(normalizeChannelName(channel), { url, at: Date.now() });
}

function isFonteHostBlockedSync(url: string | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      host.endsWith(".invalid") ||
      host.includes("vaiagora.vip") ||
      host.includes("vivlar.me") ||
      host.includes("s13-s1001604.lat") ||
      host.includes("s25-cloudfront-net.lat") ||
      host.includes("dadinhodetapioca.fun")
    ) return true;
    const pathnameLower = parsed.pathname.toLowerCase();
    if (
      pathnameLower.endsWith(".html") ||
      pathnameLower.endsWith(".htm") ||
      pathnameLower.endsWith(".txt") ||
      pathnameLower.endsWith(".php")
    ) return true;
    return false;
  } catch {
    return true;
  }
}

/** Administrative metadata only: no upstream paths, tokens or credentials. */
async function probeExternalDashFonte(
  url: string,
  opts: { referer?: string; agente?: string; timeoutMs?: number } = {}
): Promise<boolean> {
  const cacheKey = `${url}|${opts.referer || ""}|${opts.agente || ""}|d=0`;
  const cached = probeCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.ok;
  let ok = false;
  try {
    const headers: Record<string, string> = {
      "User-Agent": opts.agente || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "application/dash+xml, application/xml, text/xml, */*",
    };
    if (opts.referer) headers["Referer"] = opts.referer;
    const res = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(opts.timeoutMs ?? 3500) });
    if (res.ok) {
      const prefix = await readProbePrefix(res, 16 * 1024);
      const text = new TextDecoder().decode(prefix.bytes);
      ok = /<MPD[\s>]/i.test(text);
    } else {
      await res.body?.cancel();
    }
  } catch {
    ok = false;
  }
  probeCache.set(cacheKey, { ok, expires: Date.now() + (ok ? PROBE_POSITIVE_TTL_MS : PROBE_NEGATIVE_TTL_MS) });
  if (probeCache.size > 5000) probeCache.clear();
  return ok;
}

export function getAllExternalSourceDetails(): Record<string, { channel: string; sources: Array<{ index: number; host: string; quality: string | null; protocol: 'dash' | 'hls'; state: string; cached: boolean; lastSelectedAt: number | null }> }> {
  const channels = loadExternalChannels();
  const bases = loadExternalBases();
  const result: Record<string, { channel: string; sources: Array<{ index: number; host: string; quality: string | null; protocol: 'dash' | 'hls'; state: string; cached: boolean; lastSelectedAt: number | null }> }> = {};
  for (const channel of channels) {
    const selected = lastExternalSelections.get(normalizeChannelName(channel.name));
    const mappedSources = channel.fontes.map((fonte, index) => {
      const url = buildFonteUrl(fonte, bases);
      let host = '';
      try { host = url ? new URL(url).hostname : ''; } catch {}
      const cached = url ? probeCache.get(`${url}|${fonte.referer || ''}|${fonte.agente || ''}|d=0`) : undefined;
      const fresh = cached && cached.expires > Date.now();
      return {
        index, host, quality: fonte.qualidade || null,
        protocol: (fonte.chave ? 'dash' : 'hls') as 'dash' | 'hls',
        lastSelectedAt: url && selected?.url === url ? selected.at : null,
        state: !url || host.endsWith('.invalid') || isFonteHostBlockedSync(url) ? 'unavailable'
          : fresh ? (cached.ok ? 'available' : 'failed') : 'untested',
        cached: !!fresh,
        _keep: !isFonteHostBlockedSync(url) && (!url || url.startsWith('https://')),
      };
    });
    const filtered = mappedSources.filter(s => s._keep).map(({ _keep, ...rest }) => rest);
    const entry = {
      channel: channel.name,
      sources: filtered,
    };
    result[channel.name] = entry;
    const norm = normalizeChannelName(channel.name);
    if (!result[norm]) result[norm] = entry;
  }
  return result;
}

export function getExternalSourceDetails(name: string) {
  const channel = findExternalChannel(name, loadExternalChannels());
  if (!channel) return null;
  const bases = loadExternalBases();
  const selected = lastExternalSelections.get(normalizeChannelName(channel.name));
  const mappedSources = channel.fontes.map((fonte, index) => {
    const url = buildFonteUrl(fonte, bases);
    let host = '';
    try { host = url ? new URL(url).hostname : ''; } catch {}
    const cached = url ? probeCache.get(`${url}|${fonte.referer || ''}|${fonte.agente || ''}|d=0`) : undefined;
    const fresh = cached && cached.expires > Date.now();
    return {
      index, host, quality: fonte.qualidade || null,
      protocol: (fonte.chave ? 'dash' : 'hls') as 'dash' | 'hls',
      lastSelectedAt: url && selected?.url === url ? selected.at : null,
      state: !url || host.endsWith('.invalid') || isFonteHostBlockedSync(url) ? 'unavailable'
        : fresh ? (cached.ok ? 'available' : 'failed') : 'untested',
      cached: !!fresh,
      _keep: !isFonteHostBlockedSync(url) && (!url || url.startsWith('https://')),
    };
  });
  return {
    channel: channel.name,
    sources: mappedSources.filter(s => s._keep).map(({ _keep, ...rest }) => rest),
  };
}

export async function testExternalSource(name: string, index: number) {
  const channel = findExternalChannel(name, loadExternalChannels());
  const fonte = channel?.fontes[index];
  if (!fonte) return null;
  const url = buildFonteUrl(fonte, loadExternalBases());
  const start = Date.now();
  let state = 'blocked';
  if (url && await isFonteAllowed(url)) {
    probeCache.delete(`${url}|${fonte.referer || ''}|${fonte.agente || ''}|d=0`);
    probeCache.delete(`${url}|${fonte.referer || ''}|${fonte.agente || ''}|d=1`);
    state = fonte.chave
      ? (await probeExternalDashFonte(url, { referer: fonte.referer, agente: fonte.agente, timeoutMs: 3500 }) ? 'available' : 'failed')
      : (await probeExternalFonte(url, { referer: fonte.referer, agente: fonte.agente, timeoutMs: 3500 }) ? 'available' : 'failed');
  }
  return { index, protocol: (fonte.chave ? 'dash' : 'hls') as 'dash' | 'hls', state, latencyMs: Date.now() - start, checkedAt: Date.now(), cached: false };
}

export async function probeAllSourcesForExternalChannel(name: string) {
  const channel = findExternalChannel(name, loadExternalChannels());
  if (!channel || channel.fontes.length === 0) return null;
  const bases = loadExternalBases();

  const results = await Promise.all(
    channel.fontes.map(async (fonte, index) => {
      const url = buildFonteUrl(fonte, bases);
      const keep = !isFonteHostBlockedSync(url) && (!url || url.startsWith('https://'));
      let host = '';
      try { host = url ? new URL(url).hostname : ''; } catch {}
      const start = Date.now();
      let state = 'blocked';
      if (!url || host.endsWith('.invalid') || !keep) {
        state = 'unavailable';
      } else if (await isFonteAllowed(url)) {
        probeCache.delete(`${url}|${fonte.referer || ''}|${fonte.agente || ''}|d=0`);
        probeCache.delete(`${url}|${fonte.referer || ''}|${fonte.agente || ''}|d=1`);
        const ok = fonte.chave
          ? await probeExternalDashFonte(url, { referer: fonte.referer, agente: fonte.agente, timeoutMs: 3500 })
          : await probeExternalFonte(url, {
              referer: fonte.referer,
              agente: fonte.agente,
              timeoutMs: 3500,
            });
        state = ok ? 'available' : 'failed';
      }
      return {
        index,
        host,
        quality: fonte.qualidade || null,
        protocol: (fonte.chave ? 'dash' : 'hls') as 'dash' | 'hls',
        state,
        latencyMs: Date.now() - start,
        checkedAt: Date.now(),
        cached: false,
        _keep: keep,
      };
    })
  );

  return {
    channel: channel.name,
    sources: results.filter(r => r._keep).map(({ _keep, ...rest }) => rest),
  };
}

