import { randomUUID } from "node:crypto";
import { HLS_PLAYER_ASSET_URL } from "../utils/playerAssets";
import { Router, Request, Response } from "express";
import { Readable } from "node:stream";
import { getSaimoStore } from "../services/saimoSqliteStore";
import { resolveSaimoEpisodeLive, resolveSaimoMovieLive } from "../services/saimoLiveResolver";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";
import { SCRUB_CAPTURE_SCRIPT } from "../services/scrubCaptureScript";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { ABR_ESTIMATE_EXPRESSION } from "../utils/playerAbr";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { isPrivateOrLocalHost, signProxyUrl, verifyProxySignature, redactUrlForLog, redactUrlsInText } from "../utils/helpers";
import { RedirectBlockedError, fetchWithValidatedRedirects, readBytesWithCap, readTextWithCap, setOwnWrapperHtmlHeaders } from "../utils/httpSecurity";
import { createSharedFileCache } from "../services/sharedFileCache";
import { createProviderCircuitBreaker } from "../services/providerCircuitBreaker";
import { pipeUpstreamToResponse, proxyMediaCacheHeaders, proxyMediaFraming } from "../utils/proxyStream";
import { resolveLiveSegmentContentType } from "../utils/liveHlsPlaylist";
import { authorizeDownloadRequest } from "../services/downloadAccess";

export const saimoRouter = Router();

// Servidores upstream desativados catalogados pelo Saimo TV (fontes-desativadas.json)
const SAIMO_DISABLED_HOSTS = new Set([
  "146.0.32.89",
  "16-5-0-235.sslip.io",
  "168.197.104.22",
  "332nr7hbfu.xyz",
  "52d080a3e172c33fd6886a37e7288491.s23-cloudfront-net.lat",
  "5c65286fc6ace.streamlock.net",
  "86eb89e9b94c94323705944a729cf618.s25-cloudfront-net.lat",
  "aponteiecair.lat",
  "aws.s13-s1001604.lat",
  "cdn-s01.pixel-sus-4k-image.com",
  "cdn99xn-n-n-n-n-n-n-n-n-n-n-booster.carloseduardocostadelima45.workers.dev",
  "cdn99xn-n-n-n-n-n-n-n-n-n-n-booster.migueldokpa.workers.dev",
  "cnn.radiogaucha.fun",
  "cold-cliff-c5f9.p2klskwfngp4.workers.dev",
  "dbcd70beab56963578d70df985879ec7.s25-cloudfront-net.lat",
  "de0d6aa7bdb37f9e0728cdc87ce80833.s25-cloudfront-net.lat",
  "ogc-nsprt-tcl-roku-syndication.otteravision.com",
  "origin-07.nxplay.com.br",
  "pub-fac5f8b51cf64a4d9f11005cbc9792d1.r2.dev",
  "snowy-field-4b38.p2klskwfngp4.workers.dev",
  "solitary-field-9699.playercdnx.workers.dev",
  "solitary-shadow-c1e4.p2klskwfngp4.workers.dev",
  "sparkling-rain-bf1d.p2klskwfngp4.workers.dev",
  "sparkling-snow-d4c3.p2klskwfngp4.workers.dev",
  "sparkling-star-e4a9.p2klskwfngp4.workers.dev",
  "speed2.megafilmeshd9.com",
  "stmv1.video.brstream.com.br",
  "tvonhdbr.com",
  "twilight-leaf-d31b.p2klskwfngp4.workers.dev",
  "v-us-01.wisestream.io",
  "vaiagora.vip",
  "vaiquecol.com",
  "vivlar.me",
  "vods06.trendtopbr.org",
  "xn--l---------------------------_________________________-2w85c.null-null.shop",
]);

function isSaimoUrlAllowed(url: string): boolean {
  if (!url || url.includes("desativado.invalid") || isServerBlacklisted(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (SAIMO_DISABLED_HOSTS.has(host)) return false;
    for (const d of SAIMO_DISABLED_HOSTS) {
      if (host.endsWith("." + d)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Fonte HLS do catálogo Saimo: master.txt (FirePlayer — embedplayer2.xyz)
 * ou .m3u8. Tudo o mais é tratado como progressivo (MP4 direto).
 * Os manifestos FirePlayer declaram múltiplos níveis de qualidade
 * (360p/720p — ABR) e faixas de áudio/legenda por idioma.
 */
function isHlsSourceUrl(u: string): boolean {
  return /(\.m3u8|\.txt)(\?|$)/i.test(u) || u.includes("embedplayer2.xyz");
}

// ── Pinning de fonte MP4 + cache negativo por URL ──────────────────────────
// Cada Range do <video> é um request novo: sem pin, a ordem de tentativa
// pode entregar ranges de encodes DIFERENTES (moov/offsets distintos) e
// corromper a reprodução. O pin fixa a fonte MP4 que funcionou por
// título/episódio/cliente; URL que falhou ganha negativo curto (≤60s) e
// vai pro fim da fila da sua família, sem ser banida de vez.
const SAIMO_PIN_TTL_MS = 2 * 60 * 60 * 1000;
const SAIMO_NEGATIVE_TTL_MS = 30000;
/** Cap de candidatos sondados por abertura (ordenados, pin garantido). */
export const SAIMO_MAX_CANDIDATES = 8;
/** Deadline TOTAL da seleção de fonte (headers/manifesto), não do corpo MP4. */
export const SAIMO_SELECTION_DEADLINE_MS = 12000;
// Pin + negativo compartilhados entre workers PM2 (arquivo atômico): o
// Range seguinte pode cair no outro worker e precisa do MESMO pin, senão
// emenda encodes diferentes.
const saimoPinShared = createSharedFileCache<{ url: string; expiresAt: number }>({
  name: "saimo-mp4-pins.json",
  maxEntries: 1000,
  validate: (value): value is { url: string; expiresAt: number } => {
    const v = value as { url: string; expiresAt: number } | null;
    return !!v && typeof v === "object" && typeof v.url === "string" &&
      typeof v.expiresAt === "number";
  },
});
const saimoMp4Pins = {
  get: (key: string) => saimoPinShared.get(key),
  set: (key: string, value: { url: string; expiresAt: number }) =>
    saimoPinShared.set(key, value, value.expiresAt),
  delete: (key: string) => saimoPinShared.delete(key),
};
const saimoFailedShared = createSharedFileCache<number>({
  name: "saimo-failed-urls.json",
  maxEntries: 1000,
  validate: (value): value is number => typeof value === "number",
});
const saimoFailedUrls = {
  get: (url: string) => saimoFailedShared.get(url),
  set: (url: string, until: number) => saimoFailedShared.set(url, until, until),
  delete: (url: string) => saimoFailedShared.delete(url),
};
// Freio por host upstream (além do negativo por URL): host caído repetido
// é pulado por 60s quando há alternativa; pin mid-range nunca é pulado.
// Chave inclui protocolo+porta: https quebrado (TLS/cert) não pode abrir
// o freio da cópia http do mesmo host (e vice-versa) — são serviços
// distintos na prática.
const saimoHostBreaker = createProviderCircuitBreaker({ failureThreshold: 3, cooldownMs: 60000 });
export function saimoBreakerKey(streamUrl: string): string {
  const parsed = new URL(streamUrl);
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}:${port}`;
}

export function saimoMp4PinKey(parts: {
  type: string; id: number; season?: number; episode?: number;
  audio: string; prefer: string; clientKey?: string;
}): string {
  return [
    parts.type, parts.id,
    parts.season === undefined ? "-" : parts.season,
    parts.episode === undefined ? "-" : parts.episode,
    parts.audio, parts.prefer, parts.clientKey || "anon",
  ].join(":");
}

/** Início (byte) de um Range simples; null = sem Range ou suffix-range. */
export function saimoRangeStart(rangeHeader: unknown): number | null {
  const match = String(rangeHeader || "").trim().match(/^bytes=(\d+)-/);
  return match ? Number(match[1]) : null;
}

/**
 * Range do cliente só vai pra fonte progressiva (MP4). Em manifesto HLS
 * (.m3u8/.txt/embedplayer2) um probe bytes=0-0 devolvia 206 com "#" e o
 * manifesto "inválido" envenenava cache negativo/breaker de fonte
 * saudável — mesmo contrato do watchProxyRangeHeader do WatchPlayer,
 * aqui cobrindo também .txt/embedplayer2 (isHlsSourceUrl).
 */
export function saimoUpstreamRangeHeader(
  url: string,
  range: string | undefined,
): string | undefined {
  if (!range) return undefined;
  if (isHlsSourceUrl(url)) return undefined;
  // Só range único bem-formado atravessa: multi-range/lixo fazia o
  // upstream responder multipart/416 e o framing rejeitar mídia boa.
  // Range inválido é ignorado (200 inteiro), nunca repassado cru.
  return /^bytes=(\d+-\d*|-\d+)$/.test(range.trim()) ? range.trim() : undefined;
}

/** Peek é manifesto inteiro ou prefixo dele (probe truncado "#", "#EX"…)? */
export function isSaimoManifestPeek(text: string): boolean {
  const t = String(text || "").replace(/^﻿/, "").trimStart();
  return t.length > 0 && ("#EXTM3U".startsWith(t.slice(0, 7)) || t.startsWith("#EXTM3U"));
}

/**
 * Clamp de seek pra [0, duration]; duration desconhecida/Infinity (live)
 * só limita o piso. Injetada no iframe via toString (mesma lógica).
 */
export function clampSaimoSeekTarget(target: number, duration: number): number {
  const t = Number(target);
  if (!Number.isFinite(t)) return 0;
  const d = Number(duration);
  const upper = Number.isFinite(d) && d > 0 ? d : Infinity;
  return Math.max(0, Math.min(t, upper));
}

/**
 * Ordena candidatos: família preferida primeiro (protoScore), dentro da
 * família a fonte pinada antes das demais, e URL em cache negativo por
 * último (ainda tentável se for a única opção). Estável pra empates.
 */
export function orderSaimoCandidates(
  candidates: string[],
  options: {
    prefer: "hls" | "mp4";
    pinnedUrl?: string | null;
    failedUntil?: { get(url: string): number | undefined };
    nowMs?: number;
  },
): string[] {
  const now = options.nowMs ?? Date.now();
  const score = (u: string) => {
    const isHls = isHlsSourceUrl(u);
    const family = isHls ? (options.prefer === "mp4" ? 1 : 0) : (options.prefer === "mp4" ? 0 : 1);
    const failed = (options.failedUntil?.get(u) || 0) > now ? 1 : 0;
    const pinned = options.pinnedUrl && u === options.pinnedUrl ? 0 : 1;
    return family * 100 + failed * 10 + pinned;
  };
  return candidates
    .map((url, index) => ({ url, index, score: score(url) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.url);
}

/** Reserva mínima do deadline de seleção pra família não-preferida ainda
 * não tentada: HLS morto/pendurado não pode gastar os 12s inteiros e o
 * MP4 bom nem ser tentado (e vice-versa com prefer=mp4). */
export const SAIMO_OTHER_FAMILY_RESERVE_MS = 3000;

/**
 * Orçamento de UM candidato dentro do deadline total de seleção.
 * Família preferida: teto próprio (HLS 4s / MP4 8s), mas sem invadir a
 * reserva da outra família quando ela ainda tem candidato não tentado.
 * Retorna 0 quando só resta a reserva — hora de trocar de família.
 */
export function saimoCandidateBudgetMs(options: {
  isHls: boolean;
  remainingMs: number;
  hasOtherFamilyRemaining: boolean;
  /** Cópias da mesma família ainda por tentar (incl. esta). */
  sameFamilyRemaining?: number;
  /** Cópia fixada por prova anterior: não divide orçamento. */
  pinned?: boolean;
}): number {
  const familyCap = options.isHls ? 4000 : 8000;
  const reserve = options.hasOtherFamilyRemaining ? SAIMO_OTHER_FAMILY_RESERVE_MS : 0;
  const usable = Math.max(0, options.remainingMs - reserve);
  // Cópia provada (pin) usa o teto da família: dividir cortava a boa
  // em 2,5–3s no frio com 4+ irmãs (revisão Carbon 2026-12-29).
  if (options.pinned) return Math.max(0, Math.min(familyCap, usable));
  // Divide o restante entre as cópias da família: 1ª cópia lenta com
  // teto cheio de 8s comia o deadline de 12s e as demais nem eram
  // tentadas (T7E26: 502 em ~11s sem provar as outras cópias). Sem
  // piso: piso de 2,5s zerava a 6ª+ cópia (Carbon); divisão igual
  // prova todas, última usa o restante inteiro.
  const siblings = Math.max(1, options.sameFamilyRemaining ?? 1);
  const share = siblings > 1 ? Math.floor(usable / siblings) : usable;
  return Math.max(0, Math.min(familyCap, usable, share));
}

/**
 * Cap de candidatos sondados garantindo pelo menos um da outra família:
 * com 8+ HLS na frente, o slice puro cortava o MP4 fora da abertura.
 */
export function capSaimoCandidates(ordered: string[], max: number = SAIMO_MAX_CANDIDATES): string[] {
  const capped = ordered.slice(0, Math.max(1, max));
  if (capped.length < 2 || ordered.length <= capped.length) return capped;
  const firstIsHls = isHlsSourceUrl(capped[0]);
  if (capped.some((url) => isHlsSourceUrl(url) !== firstIsHls)) return capped;
  const other = ordered.slice(capped.length).find((url) => isHlsSourceUrl(url) !== firstIsHls);
  if (other) capped[capped.length - 1] = other;
  return capped;
}

/**
 * Fallback dublado→legendado do Saimo (decisão do dono 2026-12-16):
 * só quando o dublado está COMPROVADAMENTE morto (toda fonte dub
 * tentada respondeu definitivo 404/410, nenhuma falha transitória) e
 * fora de range do meio (trocar de encode no meio corrompe o MP4).
 * Transitório (timeout/5xx/breaker) nunca desce pra legendado.
 */
export function saimoLegFallbackAllowed(input: {
  sawDefinitiveFailure: boolean;
  sawTransientFailure: boolean;
  midRange?: boolean;
  /** Cópias dub na fila e quantas morreram definitivo (404/410).
   *  Informados, TODAS precisam ter morrido: uma definitiva + outra
   *  pulada (breaker/budget/deadline) não prova o dublado morto. */
  dubCandidatesTotal?: number;
  dubDefinitiveFailures?: number;
}): boolean {
  if (!input.sawDefinitiveFailure || input.sawTransientFailure || input.midRange) return false;
  if (input.dubCandidatesTotal !== undefined) {
    return input.dubCandidatesTotal > 0 &&
      (input.dubDefinitiveFailures ?? 0) >= input.dubCandidatesTotal;
  }
  return true;
}

/**
 * Candidato PERMANENTEMENTE inutilizável: URL malformada, protocolo
 * não-http(s) ou host privado/local TEXTUAL (IP literal privado,
 * localhost, intranet). Isso nunca vai funcionar numa próxima
 * tentativa — tratar como transitório bloqueava a descida dub→leg pra
 * sempre (cópia dub malformada no catálogo = legendado nunca entra,
 * mesmo com o resto do dub morto provado). Conta como morte definitiva
 * DAQUELA cópia. Já domínio público que RESOLVE pra IP privado ou
 * falha de DNS (isPrivateOrLocalHost) pode mudar — segue transitório.
 */
/** Expande IPv6 (já normalizado pela URL) em 8 grupos; null se inválido. */
function expandIpv6Groups(host: string): number[] | null {
  let text = host;
  // Cauda pontuada (::ffff:1.2.3.4) vira dois grupos hex.
  const dotted = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return null;
    text = text.slice(0, dotted.index) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };
  const head = parseSide(halves[0]);
  const tail = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

export function saimoCandidatePermanentlyUnusable(streamUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(streamUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (!host.includes(".") && !host.includes(":")) return true; // intranet sem TLD
  if (/\.(local|internal|lan|corp|home|onion|test|example|invalid)$/.test(host)) return true;
  if (host.includes("metadata.google") || host.includes("metadata.aws") || host.includes("metadata.azure")) return true;
  // IPv6 literal (URL já normalizou pra hex: ::ffff:8.8.8.8 vira
  // ::ffff:808:808 — regex pontuado nunca casava). Expande os grupos e
  // classifica pelas faixas: privado/reservado é morte definitiva;
  // IPv6 PÚBLICO (incl. mapeado público) não está morto — quem decide
  // é o anti-SSRF (isPrivateOrLocalHost), que aceita literal público.
  if (host.includes(":")) {
    const groups = expandIpv6Groups(host);
    if (!groups) return true; // não expandiu: não é IPv6 válido
    // IPv4-mapeado ::ffff:a.b.c.d → classifica pelo IPv4 embutido.
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return saimoCandidatePermanentlyUnusable(`http://${v4}/`);
    }
    const [g0, g1] = groups;
    if (groups.every((g) => g === 0)) return true; // :: inespecífico
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (g0 === 0x0064 && g1 === 0xff9b) return true; // 64:ff9b::/96 NAT64
    if (g0 === 0x0100) return true; // 100::/64 discard-only
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentação
    if (g0 === 0x2002) return true; // 6to4
    return false; // IPv6 público: candidato vivo
  }
  // IPv4 literal (URL normaliza hex/octal/inteiro pra dotted).
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!v4) return false; // domínio público: quem decide é o DNS
  const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

const SAIMO_PT_AUDIO_LANGS = ["pt-br", "pt", "por", "pob"];
const SAIMO_EN_AUDIO_LANGS = ["en", "eng"];

/** A faixa casa com o idioma pedido? Aceita pt/por/pt-br/pob e en/eng. */
export function saimoAudioLanguageMatches(lang: unknown, want: "pt" | "en"): boolean {
  const normalized = String(lang || "").trim().toLowerCase().replace(/_/g, "-");
  if (!normalized) return false;
  const accepted = want === "pt" ? SAIMO_PT_AUDIO_LANGS : SAIMO_EN_AUDIO_LANGS;
  return accepted.some((code) => normalized === code || normalized.startsWith(code + "-"));
}

/**
 * Índice da faixa de áudio pro modo pedido (dub → português, leg → inglês),
 * com prioridade pt-br > pt > por > pob. -1 = nenhuma casa.
 */
export function pickSaimoAudioTrackIndex(langs: unknown[], audioParam: string): number {
  const priority = audioParam === "leg" ? SAIMO_EN_AUDIO_LANGS : SAIMO_PT_AUDIO_LANGS;
  for (const code of priority) {
    const index = langs.findIndex((lang) => {
      const normalized = String(lang || "").trim().toLowerCase().replace(/_/g, "-");
      return normalized === code || normalized.startsWith(code + "-");
    });
    if (index >= 0) return index;
  }
  return -1;
}

/**
 * Valida type/s/e dos endpoints Saimo. Antes, qualquer coisa que não fosse
 * exatamente type=tv com s+e presentes caía em findMovie(id) — inclusive
 * type=tv sem episódio e type desconhecido. Como IDs TMDB de filme e série
 * compartilham o mesmo espaço numérico, isso tocava OUTRO título em silêncio.
 * Agora: type ausente = movie (legado); type fora de {movie, tv} = erro;
 * tv exige s/e inteiros com season>=0 (especiais) e episode>=1.
 */
export function validateSaimoPlaybackParams(
  rawType: unknown,
  rawSeason: unknown,
  rawEpisode: unknown
): { ok: true; isTv: boolean; season?: number; episode?: number; error?: undefined } | { ok: false; error: string } {
  const type = rawType === undefined || rawType === null || rawType === ""
    ? "movie"
    : String(rawType).trim().toLowerCase();
  if (type === "movie") return { ok: true, isTv: false };
  if (type !== "tv") return { ok: false, error: "Invalid type" };
  const parse = (v: unknown): number =>
    typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  const season = parse(rawSeason);
  const episode = parse(rawEpisode);
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) {
    return { ok: false, error: "Invalid season/episode for tv" };
  }
  return { ok: true, isTv: true, season, episode };
}

/**
 * Whitelist do ?audio=: só "dub"|"leg" atravessam. Antes o valor cru da
 * query era interpolado em <script> do wrapper (XSS refletido same-origin:
 * audio=";payload;// quebrava a string) e poluía a chave de pin do stream.
 * Qualquer outro valor cai no default histórico "dub".
 */
export function normalizeSaimoAudio(raw: unknown): "dub" | "leg" {
  return String(raw || "").trim().toLowerCase() === "leg" ? "leg" : "dub";
}

/** Serialização segura p/ <script>: JSON + escape de "<" (anti </script>). */
function scriptJson(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/**
 * GET /api/saimo-lookup
 * Consulta disponibilidade de título no Saimo TV VOD SQLite.
 */
saimoRouter.get("/api/saimo-lookup", async (req: Request, res: Response) => {
  const rawId = req.query.id;
  const params = validateSaimoPlaybackParams(req.query.type, req.query.s, req.query.e);
  if (!params.ok) {
    return res.status(400).json({ error: params.error });
  }
  const season = params.season;
  const episode = params.episode;
  const nameHint = String(req.query.name || "").trim() || undefined;

  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: "Invalid id" });
  }

  const store = getSaimoStore();
  const ac = new AbortController();
  res.once("close", () => { if (!res.writableEnded) ac.abort(); });

  if (params.isTv) {
    let ep: any = store ? store.findEpisode(id, season as number, episode as number) : null;
    if (!ep) {
      ep = await resolveSaimoEpisodeLive(id, season as number, episode as number, { name: nameHint, signal: ac.signal });
    }
    if (!store && !ep) {
      return res.status(503).json({ error: "Saimo catalog unavailable" });
    }
    if (!ep) {
      return res.json({ available: false });
    }
    const hasDub = Array.isArray(ep.servers?.saimo_dub) && ep.servers.saimo_dub.some(isSaimoUrlAllowed);
    const hasLeg = Array.isArray(ep.servers?.saimo_leg) && ep.servers.saimo_leg.some(isSaimoUrlAllowed);
    return res.json({
      available: hasDub || hasLeg,
      title: ep.title,
      season: ep.season,
      episode: ep.episode,
      dub: hasDub,
      leg: hasLeg,
      source: ep.source === "live" ? "live" : "sqlite",
    });
  } else {
    let movie: any = store ? store.findMovie(id) : null;
    if (!movie) {
      movie = await resolveSaimoMovieLive(id, { name: nameHint, signal: ac.signal });
    }
    if (!store && !movie) {
      return res.status(503).json({ error: "Saimo catalog unavailable" });
    }
    if (!movie) {
      return res.json({ available: false });
    }
    const hasDub = Array.isArray(movie.servers?.saimo_dub) && movie.servers.saimo_dub.some(isSaimoUrlAllowed);
    const hasLeg = Array.isArray(movie.servers?.saimo_leg) && movie.servers.saimo_leg.some(isSaimoUrlAllowed);
    return res.json({
      available: hasDub || hasLeg,
      title: movie.title,
      year: movie.year,
      dub: hasDub,
      leg: hasLeg,
      source: movie.source === "live" ? "live" : "sqlite",
    });
  }
});

/**
 * Reescreve uma playlist HLS do Saimo pro proxy de segmento — URIs de
 * áudio/legenda (EXT-X-MEDIA) e linhas de segmento viram
 * /api/saimo-hls-segment?url=<absoluto>&referer=<referer>&sig=<hmac>.
 * A assinatura (mesmo padrão do /api/live-stream-proxy) garante que só
 * URLs que NÓS reescrevemos são aceitas pelo proxy de segmento — o endpoint
 * deixa de ser um proxy aberto de hosts públicos arbitrários.
 */
function rewriteHlsPlaylist(text: string, sourceUrl: string, referer: string): string {
  // Base é a URL efetiva inteira (callers passam effectiveUrl):
  // lastIndexOf("/") caía dentro da query com "/" e resolvia segmento
  // relativo contra lixo. new URL(uri, sourceUrl) cobre absoluto,
  // protocol-relative e query-only.
  const proxyUrl = (absoluteUrl: string): string => {
    const sig = signProxyUrl(absoluteUrl);
    return `/api/saimo-hls-segment?url=${encodeURIComponent(absoluteUrl)}&referer=${encodeURIComponent(referer)}&sig=${sig}`;
  };
  return text.split("\n").map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.includes('URI="')) {
      return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
        const fullUri = uri.startsWith("http") ? uri : new URL(uri, sourceUrl).toString();
        return `URI="${proxyUrl(fullUri)}"`;
      });
    }
    if (trimmed.startsWith("#")) return trimmed;
    const fullSegUrl = trimmed.startsWith("http") ? trimmed : new URL(trimmed, sourceUrl).toString();
    return proxyUrl(fullSegUrl);
  }).join("\n");
}

/**
 * GET /api/saimo-hls-segment
 * Proxy para segmentos de vídeo (.ts, .js, .css) ou sub-playlists HLS com Referer adequado.
 *
 * As sub-playlists do FirePlayer (embedplayer2.xyz/m3/<base64>) vêm SEM
 * extensão e com content-type text/plain — por isso a detecção de playlist
 * lê o prefixo do buffer e confirma #EXTM3U no conteúdo (a extensão/CT só
 * servem de hint pra decidir se vale a pena inspecionar). Binários nunca
 * passam pelo caminho de texto: o que não é playlist é servido byte a byte
 * do MESMO buffer (corrige o bug do body consumido por text() quando o
 * upstream devolvia página de erro em URL .txt).
 */
// Negativo curto por URL de segmento que o upstream recusou (403/404/410):
// hls.js repetia o mesmo segmento sem parar (loop 2026-12-30) martelando
// origem e VPS. Dentro da janela responde na hora, sem ir ao upstream;
// a renovação do manifesto gera URLs novas (chave diferente) e fura.
const saimoSegmentRefused = new Map<string, number>();
export async function handleSaimoHlsSegment(req: Request, res: Response): Promise<void | Response> {
  const targetUrl = String(req.query.url || "");
  if (!targetUrl || !targetUrl.startsWith("http")) {
    return res.status(400).send("URL inválida");
  }

  // Só URLs que saíram do nosso rewrite de playlist (assinadas com o
  // PROXY_SECRET) são aceitas — fecha o uso como proxy aberto de hosts
  // públicos arbitrários. Mesmo padrão do /api/live-stream-proxy.
  const sig = String(req.query.sig || "");
  if (!sig || !verifyProxySignature(targetUrl, sig)) {
    return res.status(403).send("Assinatura inválida");
  }

  if (!isSaimoUrlAllowed(targetUrl)) {
    return res.status(403).send("Host não permitido");
  }

  try {
    const parsedHost = new URL(targetUrl).hostname;
    if (await isPrivateOrLocalHost(parsedHost)) {
      return res.status(403).send("Host privado não permitido");
    }
  } catch {
    return res.status(400).send("URL inválida");
  }

  const refusedUntil = saimoSegmentRefused.get(targetUrl) || 0;
  if (refusedUntil > Date.now()) {
    return res.status(403).send("Segmento recusado pelo upstream (negativo curto)");
  }
  const referer = String(req.query.referer || (targetUrl.includes("embedplayer2.xyz") ? "https://embedplayer2.xyz/" : ""));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armTimer = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  };
  armTimer(12000);
  // Stream binário em pipe: o close do cliente destrói a origem na hora,
  // além de abortar o fetch — corpo legado/mock não ligado ao signal (ou
  // pipe esperando drain) seguia baixando segmento pra ninguém.
  let activeStream: { destroy?: () => void } | null = null;
  const onClientClose = () => {
    if (!res.writableEnded) {
      clearTimeout(timer);
      controller.abort();
      try { activeStream?.destroy?.(); } catch {}
    }
  };
  res.once?.("close", onClientClose);
  // Range do cliente (EXT-X-BYTERANGE/init segment do hls.js) só pra
  // mídia: manifesto (.m3u8/.txt/embedplayer2) nunca leva Range — o
  // helper já barra e só deixa range único bem-formado passar. Sem
  // encaminhar, o upstream devolvia o arquivo inteiro pra um pedido de
  // pedaço e o player montava o segmento no offset errado.
  const requestedRange = saimoUpstreamRangeHeader(
    targetUrl,
    typeof req.headers.range === "string" ? req.headers.range : undefined,
  );

  try {
    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      // Sem identity o fetch anuncia gzip/br, o undici descomprime e
      // CL/CR passam a descrever a representação codificada — framing
      // abaixo rejeitaria 206 bom e o 200 sairia sem CL confiável.
      "Accept-Encoding": "identity",
    };
    if (requestedRange) headers["Range"] = requestedRange;
    if (referer) {
      headers["Referer"] = referer;
      try { headers["Origin"] = new URL(referer).origin; } catch {}
    }

    const upstream = await fetchWithValidatedRedirects(targetUrl, {
      headers,
      signal: controller.signal,
      maxRedirects: 4,
      checkPrivateHost: isPrivateOrLocalHost,
      validateUrl: (u) => isSaimoUrlAllowed(u.toString()),
    });

    if (!upstream.ok) {
      clearTimeout(timer);
      if ([403, 404, 410].includes(upstream.status)) {
        if (saimoSegmentRefused.size > 500) saimoSegmentRefused.clear();
        saimoSegmentRefused.set(targetUrl, Date.now() + 30000);
      }
      // 416 é resposta legítima ao Range (além do EOF): repassa o
      // Content-Range bytes */total pro player saber o tamanho real.
      const upstreamCr = upstream.headers.get("content-range") || "";
      if (upstream.status === 416 && /^bytes \*\/\d+$/.test(upstreamCr.trim())) {
        res.setHeader("Content-Range", upstreamCr.trim());
      }
      try { await upstream.body?.cancel(); } catch {}
      controller.abort();
      return res.status(upstream.status).send(`Upstream HTTP ${upstream.status}`);
    }

    const contentType = upstream.headers.get("content-type") || "";
    const contentLen = Number(upstream.headers.get("content-length") || "0");
    // Playlist? Hint por extensão/CT — o FirePlayer serve sub-playlists
    // (/m3/<base64>) como text/plain SEM extensão, então text/plain entra.
    // A prova final é o conteúdo (#EXTM3U) lido do buffer.
    const maybePlaylist = (
      targetUrl.includes(".m3u8") ||
      targetUrl.includes(".txt") ||
      contentType.includes("mpegurl") ||
      contentType.includes("text/plain")
    ) && (!Number.isFinite(contentLen) || contentLen <= 4 * 1024 * 1024);
    if (maybePlaylist) {
      armTimer(12000);
      // Sem Content-Length, Number(""||"0")=0 passava no teto e o
      // arrayBuffer() baixava o corpo INTEIRO sem limite (OOM na VPS
      // de 1GB com upstream hostil/quebrado). Leitura com teto real:
      // excedeu = 502 transitório, nunca playlist truncada servida.
      const { bytes: cappedBytes, exceeded: cappedExceeded } =
        await readBytesWithCap(upstream, 4 * 1024 * 1024);
      clearTimeout(timer);
      if (cappedExceeded) {
        return res.status(502).send("Upstream playlist excedeu limite");
      }
      const buf = Buffer.from(cappedBytes);
      const head = buf.subarray(0, 512).toString("utf-8").trimStart();
      if (head.startsWith("#EXTM3U")) {
        // 206 aqui é playlist PARCIAL (Range não vai pra manifesto, mas
        // upstream quebrado pode fatiar sozinho): reescrever o pedaço
        // entregaria manifesto truncado como se fosse inteiro.
        if (upstream.status === 206) {
          return res.status(502).send("Upstream returned partial playlist");
        }
        const text = buf.toString("utf-8");
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Access-Control-Allow-Origin", "*");
        const effectiveUrl = upstream.url || targetUrl;
        const rewritten = rewriteHlsPlaylist(text, effectiveUrl, referer);
        return res.send(rewritten);
      }
      // HTML de erro nunca vira segmento (mesmo contrato do caminho
      // binário abaixo): demuxer descartaria e travaria sem erro.
      if (contentType.toLowerCase().includes("text/html") || /^<(?:!doctype\s+html|html[\s>])/i.test(head)) {
        clearTimeout(timer);
        return res.status(502).send("Upstream returned HTML instead of media segment");
      }
      // Não é playlist (binário com CT textual...) — serve
      // os bytes EXATOS do buffer: nunca cai no pipe com body já consumido.
      // CT normalizado pela extensão: segmento .ts mascarado de
      // text/plain/image/* sob nosniff quebra o HLS nativo.
      // Framing validado igual ao pipe: 206 sem CR/coerência com o
      // Range pedido (ou CL que o buffer não entregou) é 502, nunca
      // segmento no offset errado; CL servido é o do buffer real.
      const bufferedFraming = proxyMediaFraming({
        status: upstream.status,
        contentLength: upstream.headers.get("content-length"),
        contentRange: upstream.headers.get("content-range"),
        contentEncoding: upstream.headers.get("content-encoding"),
        requestedRange: requestedRange ?? null,
      });
      if (!bufferedFraming.ok || buf.length === 0 ||
          (bufferedFraming.expectedBytes !== null && bufferedFraming.expectedBytes !== buf.length)) {
        return res.status(502).send("Upstream segment framing inválido");
      }
      res.status(bufferedFraming.status);
      res.setHeader("Content-Type", resolveLiveSegmentContentType(upstream.url || targetUrl, contentType));
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Length", String(buf.length));
      if (bufferedFraming.contentRange) res.setHeader("Content-Range", bufferedFraming.contentRange);
      const bufferedCache = proxyMediaCacheHeaders({ status: bufferedFraming.status, requestedRange, publicMaxAge: 3600 });
      res.setHeader("Cache-Control", bufferedCache.cacheControl);
      if (bufferedCache.vary) res.setHeader("Vary", bufferedCache.vary);
      return res.end(buf);
    }

    // Segmento binário de vídeo/áudio: nunca repassa páginas HTML de erro (200 OK text/html)
    // como segmento para o hls.js, pois o demuxer descarta os bytes e trava sem disparar NETWORK_ERROR.
    if (contentType.toLowerCase().includes("text/html")) {
      clearTimeout(timer);
      try { if (upstream.body && typeof (upstream.body as any).cancel === "function") await (upstream.body as any).cancel(); } catch {}
      return res.status(502).send("Upstream returned HTML instead of media segment");
    }
    // Framing (status/CL/CR/CE) validado ANTES de comprometer headers,
    // mesmo contrato do MP4 Saimo/MixDrop/StreamTape: 206 com CL total,
    // sem CR ou em offset diferente do Range pedido é segmento montado
    // no lugar errado; repassar CL cru de corpo codificado é
    // ERR_CONTENT_LENGTH_MISMATCH. Inválido/sem corpo = 502 honesto
    // (antes: status cru sem CL/CR, e body nulo pendurava a resposta).
    const framing = proxyMediaFraming({
      status: upstream.status,
      contentLength: upstream.headers.get("content-length"),
      contentRange: upstream.headers.get("content-range"),
      contentEncoding: upstream.headers.get("content-encoding"),
      requestedRange: requestedRange ?? null,
    });
    if (!framing.ok || !upstream.body) {
      clearTimeout(timer);
      try { await upstream.body?.cancel(); } catch {}
      controller.abort();
      return res.status(502).send("Upstream segment framing inválido");
    }
    res.status(framing.status);
    // Segmento mascarado (image/png/text/css) sob nosniff quebra HLS
    // nativo: normaliza pela extensão, preservando .m4s/.aac/.vtt/.key.
    res.setHeader("Content-Type", resolveLiveSegmentContentType(upstream.url || targetUrl, contentType));
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Accept-Ranges", "bytes");
    if (framing.contentLength !== null) {
      res.setHeader("Content-Length", String(framing.contentLength));
    }
    if (framing.contentRange) res.setHeader("Content-Range", framing.contentRange);
    const mediaCache = proxyMediaCacheHeaders({ status: framing.status, requestedRange, publicMaxAge: 3600 });
    res.setHeader("Cache-Control", mediaCache.cacheControl);
    if (mediaCache.vary) res.setHeader("Vary", mediaCache.vary);
    res.setHeader("X-Accel-Buffering", "no");

    const bodyAny = upstream.body as any;
    const nodeStream = typeof bodyAny.pipe === "function" ? bodyAny : Readable.fromWeb(upstream.body as any);
    activeStream = nodeStream;
    clearTimeout(timer);
    // Idle só esperando byte do upstream, nunca no drain do cliente
    // (arm-on-data derrubava segmento com cliente pausado/buffer cheio).
    // expectedBytes: excedente cortado no prometido, truncado destrói
    // (nunca end() fingindo segmento completo).
    pipeUpstreamToResponse(nodeStream, res, {
      idleMs: 15000,
      expectedBytes: framing.expectedBytes,
      onTimeout: () => controller.abort(),
    });
    return;
  } catch (err: any) {
    clearTimeout(timer);
    // Cliente já foi embora (close abortou o fetch): nada a responder.
    if ((res as any).destroyed || res.writableEnded) return;
    if (err instanceof RedirectBlockedError) {
      if (!res.headersSent) {
        return res.status(err.statusCode).send(err.message);
      }
      return;
    }
    if (!res.headersSent) {
      res.status(502).send("Segment fetch error");
    }
  }
}
saimoRouter.get("/api/saimo-hls-segment", handleSaimoHlsSegment);

/**
 * GET /api/saimo-proxy-iframe
 * HTML wrapper com suporte a <video> nativo e hls.js com protocolo postMessage WATCHPLAY_STATUS para a NetflixPlayerSkin.
 *
 * ?prefer=hls (default) — usa hls.js quando o título tem fontes HLS no
 *   catálogo: ABR (troca de qualidade sozinho quando a rede oscila),
 *   multi-áudio e legendas embutidas dos manifestos FirePlayer.
 * ?prefer=mp4 — MP4 progressivo direto (início rápido, seek instantâneo);
 *   HLS só quando o título não tem nenhuma fonte MP4.
 */
export async function handleSaimoProxyIframe(req: Request, res: Response): Promise<void | Response> {
  setOwnWrapperHtmlHeaders(res);
  const rawId = req.query.id;
  const params = validateSaimoPlaybackParams(req.query.type, req.query.s, req.query.e);
  if (!params.ok) {
    return res.status(400).send(params.error);
  }
  const type = params.isTv ? "tv" : "movie";
  const season = params.season;
  const episode = params.episode;
  const audio = normalizeSaimoAudio(req.query.audio);
  const rawT = Number(req.query.t);
  const initialTime = Number.isFinite(rawT) && rawT > 0 ? rawT : 0;
  const nameHint = String(req.query.name || "").trim() || undefined;

  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).send("ID inválido");
  }

  const store = getSaimoStore();
  const isTv = params.isTv;
  let item: any = store ? (isTv ? store.findEpisode(id, season as number, episode as number) : store.findMovie(id)) : null;
  if (!item) {
    const ac = new AbortController();
    res.once?.("close", () => { if (!res.writableEnded) ac.abort(); });
    item = isTv
      ? await resolveSaimoEpisodeLive(id, season as number, episode as number, { name: nameHint, signal: ac.signal })
      : await resolveSaimoMovieLive(id, { name: nameHint, signal: ac.signal });
  }
  if (!store && !item) {
    return res.status(503).send("Catálogo Saimo indisponível");
  }

  if (!item) {
    return res.status(404).send(buildSilentPlayerErrorPage({
      reason: "Saimo Play: Conteúdo não encontrado no catálogo",
      exhaustedKey: "saimoExhausted",
    }));
  }

  let candidates: string[] = audio === "leg" ? (item.servers?.saimo_leg || []) : (item.servers?.saimo_dub || []);
  if (!candidates.length) {
    candidates = [...(item.servers?.saimo_dub || []), ...(item.servers?.saimo_leg || [])];
  }
  const allowed = candidates.filter(isSaimoUrlAllowed);
  if (!allowed.length) {
    return res.status(404).send(buildSilentPlayerErrorPage({
      reason: "Saimo Play: Todas as fontes desativadas",
      exhaustedKey: "saimoExhausted",
    }));
  }

  // ── Protocolo do playback ──
  // (a) HLS é o DEFAULT: manifestos FirePlayer do Saimo têm ABR (360p/720p
  //     escolhidos pela banda do aparelho), faixas de áudio por idioma e
  //     legendas embutidas — o MP4 progressivo não tem nada disso.
  // (b) prefer=mp4: o usuário escolheu início rápido — MP4 direto, HLS só
  //     se o título não tem NENHUMA fonte MP4.
  // A decisão aqui precisa ser consistente com a ordenação do
  // /api/saimo-stream (mesmo critério isHlsSourceUrl), e o prefer é
  // repassado na URL do stream para alinhar os dois lados.
  const preferParam = String(req.query.prefer || "hls").toLowerCase() === "mp4" ? "mp4" : "hls";
  const hlsSources = allowed.filter(isHlsSourceUrl);
  const mp4Sources = allowed.filter(u => !isHlsSourceUrl(u));
  const useHls = preferParam === "mp4" ? mp4Sources.length === 0 : hlsSources.length > 0;
  const isHlsCandidate = useHls;

  const streamParams = new URLSearchParams({ id: String(id), type, audio, prefer: useHls ? "hls" : "mp4" });
  if (isTv) {
    streamParams.set("s", String(season));
    streamParams.set("e", String(episode));
  }
  // Sessão por abertura do iframe: pin MP4 é desta reprodução, não do
  // IP (outro aparelho/scrub no mesmo IP não contamina nem é contaminado).
  const clientSession = String(req.query.session || "").slice(0, 64);
  streamParams.set("session", /^[A-Za-z0-9_-]{8,64}$/.test(clientSession) ? clientSession : randomUUID());
  const streamUrl = `/api/saimo-stream?${streamParams}`;

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
  <style>
    body, html { margin: 0; padding: 0; background: #000; overflow: hidden; width: 100%; height: 100%; }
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
      var streamUrl = ${scriptJson(streamUrl)};
      var audioParam = ${scriptJson(audio)};
      var initialSeek = ${initialTime};
      var isHls = ${isHlsCandidate ? "true" : "false"};
      window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: isHls ? "hls" : "mp4" };
      ${SCRUB_CAPTURE_SCRIPT}
      /* Escada de retry: cada modo (hls.js / <video> nativo) é tentado uma
         vez. O /api/saimo-stream ordena as fontes pelo prefer, mas pode
         cair na outra família se as preferidas morrerem — os retries
         abaixo trocam o protocolo UMA vez antes de reportar fatal. */
      /* Família inexistente no catálogo já nasce "tentada": título só
         MP4 (Hora de Aventura T7E25) com erro nativo transitório
         trocava pra hls.js, que parseava o MP4 como manifesto e
         reportava fatal — a única fonte morria sem retomada. Idem
         só-HLS trocando pro nativo com m3u8. */
      var triedHls = isHls || ${hlsSources.length === 0 ? "true" : "false"};
      var triedNative = !isHls || ${mp4Sources.length === 0 ? "true" : "false"};
      var fatalReported = false;
      var statusInterval = null;
      var hls = null;
      var pausedAtMs = null;
      var netRenewedOnce = false;
      /* Orçamento de renovação por rede: FRAG_LOADED de outro segmento
         (áudio/vídeo) resetava o flag e o segmento 403 recriava o HLS
         em loop sem parar (2026-12-30). Só avança de verdade (>15s de
         posição) devolve orçamento; teto 2 renovações por posição. */
      var netRenewalCount = 0;
      var netRenewalPos = -1;
      function canRenewNet() {
        if (netRenewalPos >= 0 && v.currentTime - netRenewalPos > 15) {
          netRenewalCount = 0; netRenewalPos = -1; netRenewedOnce = false;
        }
        return netRenewalCount < 2;
      }
      function noteNetRenewal() {
        netRenewalCount++; netRenewedOnce = true;
        netRenewalPos = v.currentTime || 0;
      }
      /* Nativo (HLS Safari/iOS sem MSE ou MP4 direto): renovação =
         reload do mesmo streamUrl (/api/saimo-stream re-seleciona
         fonte/pin) na posição, 1 retry por episódio de falha. */
      var nativeActive = false;
      var nativeRenewedOnce = false;
      var nativeReloadPos = 0;
      var pendingNetRenewal = false;
      function isOffline() { return typeof navigator !== "undefined" && navigator.onLine === false; }
      // Pausa intencional: autoPlay (MANIFEST_PARSED/swap de erro/init)
      // nunca dá play por cima de PAUSE explícito da skin.
      var userPaused = false;
      /* Troca de família (HLS<->MP4) e recriação do HLS resetam o
         elemento (load()/destroy+attach): playbackRate volta p/ 1 e a
         posição zera. Captura antes e restaura no MANIFEST_PARSED/
         applySeek. muted só é reaplicado se estava mudo — forçar
         unmute aqui atropelaria o fallback mudo do autoplay. */
      var pendingRate = null, pendingVolume = null, pendingMuted = null;
      function capturePlaybackState() {
        pendingRate = v.playbackRate || 1;
        pendingVolume = typeof v.volume === "number" ? v.volume : 1;
        pendingMuted = !!v.muted;
        return v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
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
      var clampSeekTarget = ${clampSaimoSeekTarget.toString()};
      /* Renovação HLS de verdade: manifesto VOD (ENDLIST) já parseado não
         é rebuscado por startLoad — ele só retoma o carregamento de
         fragmentos com as URLs de segmento velhas (expiradas após pausa
         longa). Recriar a instância na mesma posição força manifesto +
         sub-playlists + URLs de segmento frescos do /api/saimo-stream
         (que re-seleciona fonte e re-assina o rewrite), sem perder o
         ponto: startPosition/applySeek usam initialSeek. Faixas de
         áudio/legenda são reaplicadas no MANIFEST_PARSED (pickTracks). */
      function recreateHlsAtPosition() {
        capturePlaybackState();
        var pos = v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
        var dur = Number(v.duration) || 0;
        if (dur > 10 && pos >= dur - 5) pos = Math.min(pos, dur - 1);
        initialSeek = pos > 0 ? pos : 0;
        appliedInitial = false;
        try { if (hls) hls.destroy(); } catch(e) {}
        hls = null;
        startHls();
      }
      /* Retomada após pausa longa (>2min): URLs assinadas envelhecem
         pausadas — renova o HLS inteiro na posição em vez de só
         startLoad, e devolve o orçamento de recuperação de rede. */
      /* Retorna true se recriou o HLS: quem chamou NÃO pode dar play
         síncrono na linha seguinte (vídeo desanexado pelo destroy —
         AbortError e disputa com o autoPlay do MANIFEST_PARSED, que
         é quem dá play e restaura rate/volume). */
      function reloadNativeAtPosition() {
        capturePlaybackState();
        var pos = v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
        var dur = Number(v.duration) || 0;
        if (dur > 10 && pos >= dur - 5) pos = Math.min(pos, dur - 1);
        initialSeek = pos > 0 ? pos : 0;
        appliedInitial = false;
        nativeReloadPos = initialSeek;
        try { v.src = streamUrl; v.load(); } catch(e) {}
        autoPlay();
      }
      function resumeAfterLongPause() {
        var longPause = pausedAtMs && Date.now() - pausedAtMs > 120000;
        /* Offline não renova nem destrói a fonte: mantém pausedAtMs
           p/ renovar no online/próximo PLAY — buffer ainda toca. */
        if (longPause && isOffline()) return false;
        pausedAtMs = null;
        if (longPause && hls) {
          netRenewedOnce = false; netRenewalCount = 0; netRenewalPos = -1;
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
      ${buildPlayerAudioNormalizerScript("v")}

      function reportFatal(reason) {
        if (fatalReported) return;
        fatalReported = true;
        if (statusInterval) {
          clearInterval(statusInterval);
          statusInterval = null;
        }
        try { if (hls) hls.destroy(); } catch(e) {}
        try {
          window.parent.postMessage({
            type: "WATCHPLAY_ERROR",
            saimoExhausted: true,
            reason: reason || "Saimo Play: erro fatal na reprodução",
            playerFrameUrl: window.location.href
          }, "*");
        } catch(e) {}
      }

      function autoPlay() {
        /* Pausa do usuário segura qualquer play automático (recovery
           de NETWORK_ERROR recriando HLS, fallback de família):
           sem esta guarda o vídeo tocava sozinho pausado. */
        if (userPaused) return;
        var p = v.play();
        if (p !== undefined) {
          p.catch(function(err) {
            /* Só NotAllowedError é autoplay bloqueado; AbortError/
               NotSupportedError não forçam mute (auto-mute falso). */
            if (!err || err.name !== "NotAllowedError") return;
            v.muted = true;
            v.play().then(function() {
              try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
              sendStatus();
            }).catch(function() {});
          });
        }
      }

      /* Faixas de áudio/legenda por idioma: os manifestos FirePlayer do
         Saimo declaram audio eng/por (+ legendas por). dub → áudio
         português; leg → áudio original + legenda PT. */
      function pickTracks() {
        if (!hls) return;
        try {
          // Mesma regra de pickSaimoAudioTrackIndex (server): aceita
          // pt/por/pt-br/pob e en/eng — os manifestos declaram por/eng,
          // que o prefixo "pt"/"en" antigo não casava direito.
          var priority = audioParam === "leg" ? ["en", "eng"] : ["pt-br", "pt", "por", "pob"];
          var matchLang = function(lang, code) {
            var l = String(lang || "").trim().toLowerCase().replace(/_/g, "-");
            return l === code || l.indexOf(code + "-") === 0;
          };
          var at = hls.audioTracks || [];
          if (at.length > 1) {
            for (var p = 0; p < priority.length; p++) {
              var found = -1;
              for (var i = 0; i < at.length; i++) {
                if (matchLang(at[i].lang, priority[p])) { found = i; break; }
              }
              if (found >= 0) {
                if (hls.audioTrack !== found) hls.audioTrack = found;
                break;
              }
            }
          }
          var hasPtAudio = at.some(function(track) {
            return ["pt-br", "pt", "por", "pob"].some(function(code) { return matchLang(track.lang, code); });
          });
          if (audioParam === "leg" || (at.length > 0 && !hasPtAudio)) {
            var st = hls.subtitleTracks || [];
            var ptCodes = ["pt-br", "pt", "por", "pob"];
            for (var q = 0; q < ptCodes.length; q++) {
              var subFound = -1;
              for (var j = 0; j < st.length; j++) {
                if (matchLang(st[j].lang, ptCodes[q])) { subFound = j; break; }
              }
              if (subFound >= 0) { hls.subtitleTrack = subFound; break; }
            }
          }
        } catch(e) {}
      }

      function swapPrefer(url, want) {
        return url.replace(/([?&]prefer=)(hls|mp4)/i, "$1" + want);
      }

      function startHls() {
        if (hls) return;
        nativeActive = false;
        hls = new window.Hls({
          enableWorker: true,
          maxBufferLength: 30, maxMaxBufferLength: 60, backBufferLength: 30, maxBufferSize: 40 * 1000 * 1000,
          startPosition: initialSeek > 0 ? initialSeek : -1,
          lowLatencyMode: false,
          capLevelToPlayerSize: false,
          abrEwmaDefaultEstimate: ${ABR_ESTIMATE_EXPRESSION},
          abrBandWidthFactor: 0.85,
          abrBandWidthUpFactor: 0.7,
          manifestLoadingTimeOut: 8000,
          levelLoadingTimeOut: 8000,
          fragLoadingTimeOut: 10000,
          manifestLoadingMaxRetry: 1,
          levelLoadingMaxRetry: 1,
          fragLoadingMaxRetry: 1
        });
        hls.loadSource(streamUrl);
        hls.attachMedia(v);
        hls.on(window.Hls.Events.MANIFEST_PARSED, function() {
          pickTracks();
          restorePlaybackPrefs();
          autoPlay();
        });
        hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, function() { pickTracks(); });
        hls.on(window.Hls.Events.ERROR, function(event, data) {
          if (!data) return;
          var details = data.details || "";
          /* Offline: erro de rede não troca de família, não recria e
             não mata — a renovação acontece no evento online. */
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && isOffline()) {
            pendingNetRenewal = true;
            return;
          }
          /* Recusa definitiva do segmento (403/404/410): retry do
             hls.js só repete a mesma URL recusada — para o loader na
             hora e decide já: troca de família no início, renova o
             manifesto uma vez no meio (URL fresca), senão fatal p/
             cascata trocar de servidor. Sem loop de 403. */
          var respCode = data.response && data.response.code;
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && [403, 404, 410].indexOf(respCode) >= 0) {
            try { hls.stopLoad(); } catch(e) {}
            if (v.readyState < 2 && !triedNative) {
              triedNative = true;
              var savedPos403 = capturePlaybackState();
              initialSeek = savedPos403; appliedInitial = false;
              try { hls.destroy(); } catch(e) {} hls = null;
              streamUrl = swapPrefer(streamUrl, "mp4"); window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "mp4" };
              nativeActive = true;
              v.src = streamUrl;
              v.load();
              autoPlay();
              return;
            }
            if (v.currentTime > 0 && canRenewNet()) {
              noteNetRenewal();
              recreateHlsAtPosition();
              return;
            }
            reportFatal("HLS segmento recusado " + respCode + ": " + details);
            return;
          }
          /* Falha de rede inicial (manifesto, sub-playlist de áudio/vídeo ou 1º segmento retornando 502/HTML)
             antes de iniciar a reprodução: tenta prefer=mp4 imediatamente sem aguardar múltiplos retries. */
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && v.readyState < 2 && /manifest|fragLoadError|levelLoadError|levelParsingError|audioTrackLoadError/i.test(details)) {
            if (!triedNative) {
              triedNative = true;
              var savedPos = capturePlaybackState();
              initialSeek = savedPos; appliedInitial = false;
              try { hls.destroy(); } catch(e) {} hls = null;
              streamUrl = swapPrefer(streamUrl, "mp4"); window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "mp4" };
              nativeActive = true;
              v.src = streamUrl;
              v.load();
              autoPlay();
              return;
            }
            reportFatal("HLS rede: " + details);
            return;
          }
          if (!data.fatal) return;
          switch (data.type) {
            case window.Hls.ErrorTypes.NETWORK_ERROR:
              /* URL de segmento expirada no meio do VOD: startLoad
                 reusaria as URLs velhas do manifesto ENDLIST já
                 parseado. Recria uma vez na posição (manifesto/URLs
                 frescos); flag fora da instância evita loop — a nova
                 instância nasce sem _netRecoveredOnce próprio. */
              if (v.currentTime > 0 && canRenewNet()) {
                noteNetRenewal();
                recreateHlsAtPosition();
                break;
              }
              reportFatal("HLS rede: " + details);
              break;
            case window.Hls.ErrorTypes.MEDIA_ERROR:
              /* recoverMediaError não lança síncrono: sem contador,
                 segmento corrompido/codec incompatível virava loop
                 infinito de tela preta sem fallback. 1ª recupera, 2ª
                 troca codec de áudio, 3ª+ reporta fatal. */
              hls._mediaFails = (hls._mediaFails || 0) + 1;
              if (hls._mediaFails > 3) { reportFatal("HLS mídia fatal: " + details); }
              else { try { if (hls._mediaFails === 2) hls.swapAudioCodec(); hls.recoverMediaError(); } catch(e) { reportFatal("HLS mídia fatal: " + details); } }
              break;
            default:
              reportFatal("HLS fatal: " + details);
              break;
          }
        });
        hls.on(window.Hls.Events.FRAG_LOADED, function() {
          // Só progresso real devolve orçamento (ver canRenewNet):
          // segmento vizinho carregando não apaga o 403 do outro.
          if (netRenewalPos >= 0 && v.currentTime - netRenewalPos > 15) {
            netRenewalCount = 0; netRenewalPos = -1; netRenewedOnce = false;
          }
        });
        hls.on(window.Hls.Events.FRAG_BUFFERED, function() {
          if (hls) hls._mediaFails = 0;
        });
      }

      var appliedInitial = false;
      var applySeek = function() {
        if (v && v.readyState >= 1) restorePlaybackPrefs();
        if (!appliedInitial && v && v.readyState >= 1 && initialSeek > 0) {
          appliedInitial = true;
          var dur = Number(v.duration) || 0;
          var safeTarget = (dur > 10 && initialSeek >= dur - 5) ? Math.min(initialSeek, dur - 1) : clampSeekTarget(initialSeek, v.duration);
          if (hls && Math.abs((v.currentTime || 0) - safeTarget) < 3) return;
          try { v.currentTime = safeTarget; } catch(e) {}
        }
      };
      v.addEventListener("loadedmetadata", applySeek);
      v.addEventListener("canplay", applySeek);
      v.addEventListener("play", applySeek);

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
      window.addEventListener("pagehide", function() {
        if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
        try { if (hls) hls.destroy(); } catch(e) {}
        hls = null;
      });

      v.addEventListener("play", function() {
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
        /* Reset programático (removeAttribute+load) não é erro real de rede */
        if (!v.currentSrc) return;
        /* Offline: não troca de família nem reporta fatal por flap de
           rede; erro persistente ao voltar renova no online. */
        if (isOffline()) { v._piErrorWhileOffline = true; return; }
        /* Erros de mídia com hls.js/MSE acoplado são tratados pelo
           recoverMediaError do hls.js — não derruba o playback aqui. */
        if (hls) return;
        /* 1 retry nativo na posição antes da troca de família/fatal:
           URL assinada expirada (pausa longa) não é fonte morta. */
        /* Erro já no início (posição 0, sem metadados): seleção fria
           que devolve 502/reset transitório não é fonte morta — uma
           recarga com seleção fresca antes do fatal. Sem isto, título
           só-MP4 (triedHls já nasce true) morria no 1º soluço e a
           cascata terminava em Indisponível (T7E25, 2026-12-29). */
        var errCode = v.error && v.error.code;
        var formatError = errCode === 3 || errCode === 4;
        if (nativeActive && !nativeRenewedOnce && !(formatError && !triedHls && window.Hls && window.Hls.isSupported())) {
          nativeRenewedOnce = true;
          setTimeout(reloadNativeAtPosition, 800);
          return;
        }
        /* Fonte direta falhou: o servidor pode ter caído num HLS (todas as
           MP4 mortas — o <video> nativo não toca m3u8 fora do Safari).
           Tenta hls.js com prefer=hls UMA vez antes de reportar fatal. */
        if (!triedHls && window.Hls && window.Hls.isSupported()) {
          triedHls = true;
          /* MP4 (Turbo) -> HLS: capturar posição/rate/volume/muted
             ANTES do removeAttribute+load, senão volta p/ 0:00 (o
             caminho inverso HLS->MP4 já salvava). */
          var savedPos = capturePlaybackState();
          initialSeek = savedPos;
          appliedInitial = false;
          try { v.removeAttribute("src"); v.load(); } catch(e) {}
          streamUrl = swapPrefer(streamUrl, "hls"); window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "hls" };
          startHls();
          return;
        }
        reportFatal("Erro no elemento <video>");
      });

      // Inicialização: HLS com hls.js ou MP4 direto com video.src
      if (isHls && window.Hls && window.Hls.isSupported()) {
        try {
          startHls();
        } catch(err) {
          nativeActive = true;
          v.src = streamUrl;
          v.load();
          autoPlay();
        }
      } else {
        nativeActive = true;
        v.src = streamUrl;
        v.load();
        autoPlay();
      }

      window.addEventListener("online", function() {
        if (pendingNetRenewal && hls && !userPaused) {
          pendingNetRenewal = false;
          netRenewedOnce = false; netRenewalCount = 0; netRenewalPos = -1;
          recreateHlsAtPosition();
          return;
        }
        if (v._piErrorWhileOffline && v.error) {
          v._piErrorWhileOffline = false;
          if (nativeActive && !hls && !nativeRenewedOnce) {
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
          var seekTarget = clampSeekTarget(d.targetTime, v.duration);
          if (v.readyState >= 1) {
            v.currentTime = seekTarget;
            if (d.resumePlay && v.paused) autoPlay();
            sendStatus();
          } else {
            initialSeek = seekTarget;
            appliedInitial = false;
          }
        }
        if (d.type === "SEEK_ABSOLUTE" && v && typeof d.time === "number") {
          if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
          var absTarget = clampSeekTarget(d.time, v.duration);
          if (v.readyState >= 1) {
            v.currentTime = absTarget;
            if (d.resumePlay && v.paused) autoPlay();
            sendStatus();
          } else {
            initialSeek = absTarget;
            appliedInitial = false;
          }
        }
        if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number") {
          if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
          var relBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
          var relTarget = typeof d.time === "number" && isFinite(d.time)
          ? clampSeekTarget(d.time, v.duration)
          : clampSeekTarget(relBase + d.seconds, v.duration);
          if (v.readyState >= 1) {
            v.currentTime = relTarget;
            if (d.resumePlay && v.paused) autoPlay();
          } else {
            initialSeek = relTarget;
            appliedInitial = false;
          }
          sendStatus();
        }
        if (d.type === "SKIP_INTRO" && v) {
          var secIntro = typeof d.seconds === "number" ? d.seconds : 40;
          var introBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
          var introRaw = introBase + secIntro;
          if (isFinite(v.duration) && v.duration > 0) introRaw = Math.min(introRaw, v.duration - 5);
          var introTarget = clampSeekTarget(introRaw, v.duration);
          if (v.readyState >= 1) {
            v.currentTime = introTarget;
          } else {
            initialSeek = introTarget;
            appliedInitial = false;
          }
          sendStatus();
        }
        if (d.type === "MUTE" && v) { v.muted = true; if (pendingMuted !== null) pendingMuted = true; sendStatus(); }
        if (d.type === "UNMUTE" && v) { v.muted = false; if (pendingMuted !== null) pendingMuted = false; sendStatus(); }
        if (d.type === "SET_VOLUME" && v && typeof d.volume === "number") {
          v.volume = Math.max(0, Math.min(1, d.volume));
          if (!d.preserveMuted) v.muted = (Math.max(0, Math.min(1, d.volume)) === 0);
          sendStatus();
        }
        if (d.type === "SET_MUTED" && v) {
          v.muted = !!d.muted;
          if (pendingMuted !== null) pendingMuted = !!d.muted;
          sendStatus();
        }
        if (d.type === "SET_PLAYBACK_RATE" && v) {
          var rate = typeof d.rate === "number" ? d.rate : d.playbackRate;
          if (typeof rate === "number") { v.playbackRate = rate; sendStatus(); }
        }
        if (d.type === "REQUEST_STATUS") {
          sendStatus();
        }
      });
    })();
  </script>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
}
saimoRouter.get("/api/saimo-proxy-iframe", handleSaimoProxyIframe);

/**
 * GET /api/saimo-stream
 * Proxy de streaming do Saimo TV com suporte a Range requests (206 Partial Content) para MP4 e reescrita de playlists HLS.
 *
 * ?prefer=hls (default) — fontes HLS primeiro: os manifestos FirePlayer
 *   trazem ABR (a qualidade troca sozinha quando a rede oscila),
 *   multi-áudio e legendas embutidas.
 * ?prefer=mp4 — MP4 progressivo primeiro (início rápido, seek instantâneo).
 * Sem prefer — HLS primeiro (mesmo default do iframe).
 * A ordenação é só de PRIORIDADE: se as fontes preferidas morrerem, o loop
 * cai naturalmente na outra família (o iframe tem a escada de retry que
 * troca o protocolo do lado do player quando isso acontece).
 */
export async function handleSaimoStream(req: Request, res: Response, opts?: { mp4Only?: boolean; downloadFilename?: string }): Promise<void | Response> {
  const rawId = req.query.id;
  const params = validateSaimoPlaybackParams(req.query.type, req.query.s, req.query.e);
  if (!params.ok) {
    return res.status(400).send(params.error);
  }
  const season = params.season;
  const episode = params.episode;
  const audio = normalizeSaimoAudio(req.query.audio);

  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).send("Invalid id");
  }

  const store = getSaimoStore();
  const nameHint = String(req.query.name || "").trim() || undefined;
  let item: any = store
    ? (params.isTv ? store.findEpisode(id, season as number, episode as number) : store.findMovie(id))
    : null;
  if (!item) {
    const ac = new AbortController();
    res.once?.("close", () => { if (!res.writableEnded) ac.abort(); });
    item = params.isTv
      ? await resolveSaimoEpisodeLive(id, season as number, episode as number, { name: nameHint, signal: ac.signal })
      : await resolveSaimoMovieLive(id, { name: nameHint, signal: ac.signal });
  }
  if (!store && !item) {
    return res.status(503).send("Saimo catalog unavailable");
  }
  if (!item) return res.status(404).send(params.isTv ? "Episode not found" : "Movie not found");
  const dubCandidates: string[] = item.servers?.saimo_dub || [];
  const legCandidates: string[] = item.servers?.saimo_leg || [];
  // Pedido leg: só leg (com dub de reserva se não há leg, histórico).
  // Pedido dub: dub primeiro; leg entra no fim da fila como último
  // recurso, gated por saimoLegFallbackAllowed no loop (só dub
  // comprovadamente morto, nunca transitório).
  let candidates: string[] = audio === "leg"
    ? (legCandidates.length ? legCandidates : dubCandidates)
    : (dubCandidates.length ? dubCandidates : legCandidates);
  const legFallbackCandidates: string[] = audio !== "leg" && dubCandidates.length
    ? legCandidates.filter((url) => !candidates.includes(url))
    : [];

  // Download: só MP4 progressivo vira arquivo; manifesto HLS servido
  // como .mp4 seria arquivo quebrado. Sem MP4 = 502 honesto e o
  // cliente rotaciona p/ outra fonte (MixDrop/StreamTape).
  const downloadable = (url: string) => isSaimoUrlAllowed(url) && (!opts?.mp4Only || !isHlsSourceUrl(url));
  const allowedCandidates = candidates.filter(downloadable);
  const allowedLegFallback = legFallbackCandidates.filter(downloadable);
  if (!allowedCandidates.length) {
    return res.status(opts?.mp4Only ? 502 : 404).send(opts?.mp4Only ? "Saimo sem MP4 baixável para este título" : "No stream sources available");
  }

  // (a) HLS antes de MP4 por padrão: ABR + multi-áudio + legendas dos
  // manifestos FirePlayer. prefer=mp4 inverte (início rápido / seek direto).
  const prefer = String(req.query.prefer || "").toLowerCase() === "mp4" ? "mp4" : "hls";
  // Pinning MP4 por título/episódio/cliente: a fonte que funcionou continua
  // sendo a dos próximos Ranges (nunca emendar encodes diferentes).
  const sessionKey = String(req.query.session || req.query.sid || "").slice(0, 64);
  const isScrub = req.query.__pi_scrub === "1";
  // Sem sessão explícita NÃO há pin: chave por IP misturava aparelhos e
  // o scrub (mesmo IP) trocava a cópia do playback principal.
  const clientKey = sessionKey;
  const pinKey = saimoMp4PinKey({
    type: params.isTv ? "tv" : "movie", id, season, episode, audio, prefer,
    clientKey: String(clientKey),
  });
  const pin = clientKey && !isScrub ? saimoMp4Pins.get(pinKey) : undefined;
  const pinnedUrl = pin && pin.expiresAt > Date.now() &&
    (allowedCandidates.includes(pin.url) || allowedLegFallback.includes(pin.url))
    ? pin.url : null;
  if (pin && !pinnedUrl) saimoMp4Pins.delete(pinKey);
  const rangeStart = saimoRangeStart(req.headers.range);
  // Range no meio do arquivo com fonte pinada: SÓ ela. Se morreu, erro
  // explícito pro player recarregar do início — servir esse range de outro
  // encode corrompe o MP4 (offsets/moov diferentes).
  const midRangePinned = prefer === "mp4" && pinnedUrl !== null &&
    rangeStart !== null && rangeStart > 0;
  const orderedCandidates = midRangePinned
    ? [pinnedUrl as string]
    : orderSaimoCandidates(allowedCandidates, { prefer, pinnedUrl, failedUntil: saimoFailedUrls });
  const legFallbackSet = new Set<string>(
    midRangePinned ? [] : allowedLegFallback,
  );
  const finalCandidates = midRangePinned
    ? capSaimoCandidates(orderedCandidates)
    : [
        ...capSaimoCandidates(orderedCandidates),
        ...capSaimoCandidates(
          orderSaimoCandidates(allowedLegFallback, { prefer, pinnedUrl, failedUntil: saimoFailedUrls }),
        ),
      ];
  if (pinnedUrl && !finalCandidates.includes(pinnedUrl)) {
    finalCandidates[finalCandidates.length - 1] = pinnedUrl;
  }
  // sawTransientFailure é SÓ do dub: é o que o gate dub→leg lê. Falha
  // transitória de cópia leg vai pra sawLegTransientFailure — ela não
  // pode envenenar o gate e bloquear a PRÓXIMA cópia leg (antes o
  // markSourceFailed sem guard fazia isso: 1ª leg 5xx/timeout e a 2ª
  // leg nem era tentada), mas segue contando pro 502 final (leg
  // temporariamente fora não é "não existe"/404).
  let sawTransientFailure = false;
  let sawLegTransientFailure = false;
  let sawDefinitiveFailure = false;
  const dubDefinitiveDead = new Set<string>();
  const dubCandidatesTotal = audio !== "leg" && legFallbackSet.size
    ? finalCandidates.filter((url) => !legFallbackSet.has(url)).length
    : 0;
  const noteTransientFailure = (url: string) => {
    if (legFallbackSet.has(url)) sawLegTransientFailure = true;
    else sawTransientFailure = true;
  };
  const markSourceFailed = (url: string, definitive = false) => {
    if (definitive) {
      sawDefinitiveFailure = true;
      if (!legFallbackSet.has(url)) dubDefinitiveDead.add(url);
    } else noteTransientFailure(url);
    if (isScrub) return; // stall do scrub não penaliza a cópia principal
    saimoFailedUrls.set(url, Date.now() + SAIMO_NEGATIVE_TTL_MS);
    // Definitiva (404/malformada/protocolo) não conta pro freio —
    // contrato do breaker: só transitória pune o host. Antes toda
    // morte definitiva (inclusive ftp:// do mesmo host) abria o
    // breaker da cópia http(s) saudável.
    try {
      if (definitive) saimoHostBreaker.recordDefinitive(saimoBreakerKey(url));
      else saimoHostBreaker.recordTransientFailure(saimoBreakerKey(url));
    } catch {}
    // Fora de mid-range, fonte pinada que falhou perde o pin e a próxima
    // que funcionar vira o novo pin. Em mid-range o pin fica (ver acima).
    if (!midRangePinned && saimoMp4Pins.get(pinKey)?.url === url) saimoMp4Pins.delete(pinKey);
  };
  const markSourceOk = (url: string, isMp4: boolean) => {
    if (isScrub) return;
    saimoFailedUrls.delete(url);
    try { saimoHostBreaker.recordSuccess(saimoBreakerKey(url)); } catch {}
    if (isMp4 && clientKey) {
      // Só grava o pin compartilhado quando muda ou está perto de vencer:
      // markSourceOk roda a cada Range e não pode virar escrita em disco
      // por request.
      const current = saimoMp4Pins.get(pinKey);
      if (!current || current.url !== url || current.expiresAt < Date.now() + SAIMO_PIN_TTL_MS / 2) {
        saimoMp4Pins.set(pinKey, { url, expiresAt: Date.now() + SAIMO_PIN_TTL_MS });
      }
    }
  };

  const clientAborted = new AbortController();
  res.once?.("close", () => {
    if (!res.writableEnded) {
      clientAborted.abort();
    }
  });

  // Tenta as fontes em ordem de prioridade, dentro do deadline TOTAL de
  // seleção: cada candidato recebe min(timeout da família, restante).
  const selectionDeadlineAt = Date.now() + SAIMO_SELECTION_DEADLINE_MS;
  for (let candidateIndex = 0; candidateIndex < finalCandidates.length; candidateIndex++) {
    const streamUrl = finalCandidates[candidateIndex];
    if (clientAborted.signal.aborted) break;
    // Último recurso legendado: só com dublado comprovadamente morto.
    // Pin leg de sessão anterior (já caiu pra leg) segue direto.
    if (legFallbackSet.has(streamUrl) && streamUrl !== pinnedUrl &&
        !saimoLegFallbackAllowed({
          sawDefinitiveFailure,
          sawTransientFailure,
          midRange: rangeStart !== null && rangeStart > 0,
          dubCandidatesTotal,
          dubDefinitiveFailures: dubDefinitiveDead.size,
        })) {
      break;
    }
    const selectionRemaining = selectionDeadlineAt - Date.now();
    if (selectionRemaining <= 0) {
      // Deadline com dub não tentado não prova dub morto.
      noteTransientFailure(streamUrl);
      break;
    }
    // Orçamento deste candidato com reserva pra outra família: sem isso,
    // 3 HLS pendurados (4s cada) comiam o deadline e o MP4 bom nem era
    // tentado. Budget 0 = só resta a reserva: pula pra outra família.
    const candidateIsHls = isHlsSourceUrl(streamUrl);
    const hasOtherFamilyRemaining = finalCandidates
      .slice(candidateIndex + 1)
      .some((url) => isHlsSourceUrl(url) !== candidateIsHls);
    const candidateBudgetMs = saimoCandidateBudgetMs({
      isHls: candidateIsHls,
      remainingMs: selectionRemaining,
      hasOtherFamilyRemaining,
      sameFamilyRemaining: finalCandidates
        .slice(candidateIndex)
        .filter((url) => isHlsSourceUrl(url) === candidateIsHls && !legFallbackSet.has(url)).length,
      pinned: streamUrl === pinnedUrl,
    });
    if (candidateBudgetMs <= 0) {
      noteTransientFailure(streamUrl);
      continue;
    }
    const candidateDeadlineAt = Date.now() + candidateBudgetMs;

    // Malformada/IP privado literal: morte definitiva DESTA cópia —
    // não bloqueia a descida pra legendado quando o resto do dub
    // também morreu provado. Domínio que resolve privado/falha DNS
    // é transitório (pode mudar) e segue bloqueando a descida.
    if (saimoCandidatePermanentlyUnusable(streamUrl)) {
      markSourceFailed(streamUrl, true);
      continue;
    }
    let parsedHost = "";
    try {
      parsedHost = new URL(streamUrl).hostname;
      if (await isPrivateOrLocalHost(parsedHost)) {
        noteTransientFailure(streamUrl);
        continue;
      }
    } catch {
      noteTransientFailure(streamUrl);
      continue;
    }
    // Host com breaker aberto é pulado se há alternativa (pin nunca).
    // Pular dub por breaker é transitório: não desce pra legendado.
    if (streamUrl !== pinnedUrl && finalCandidates.length > 1 &&
        saimoHostBreaker.isOpen(saimoBreakerKey(streamUrl))) {
      noteTransientFailure(streamUrl);
      continue;
    }

    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), Math.max(1, candidateBudgetMs));

    const onAbort = () => timeoutCtrl.abort();
    clientAborted.signal.addEventListener("abort", onAbort, { once: true });

    try {
      // Range só pra MP4: em manifesto HLS o probe bytes=0-0 truncava o
      // #EXTM3U e a fonte saudável era marcada morta (cache/breaker).
      let rangeForwarded = false;
      const fetchCandidate = async (includeRange: boolean) => {
        const headers: Record<string, string> = {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          // Sem identity o fetch anuncia gzip/br, a CDN pode codificar e
          // o undici descomprime mantendo CL/CR da representação
          // codificada — repassar isso é ERR_CONTENT_LENGTH_MISMATCH.
          // Mesmo pedido dos proxies MixDrop/StreamTape/BYSE.
          "Accept-Encoding": "identity",
        };
        if (streamUrl.includes("embedplayer2.xyz")) {
          headers["Referer"] = "https://embedplayer2.xyz/";
          headers["Origin"] = "https://embedplayer2.xyz";
        }
        if (includeRange) {
          const range = saimoUpstreamRangeHeader(
            streamUrl,
            typeof req.headers.range === "string" ? req.headers.range : undefined,
          );
          if (range) {
            headers["Range"] = range;
            rangeForwarded = true;
          }
        }
        return fetchWithValidatedRedirects(streamUrl, {
          headers,
          signal: timeoutCtrl.signal,
          maxRedirects: 4,
          checkPrivateHost: isPrivateOrLocalHost,
          validateUrl: (u) => isSaimoUrlAllowed(u.toString()),
        });
      };

      let upstreamRes = await fetchCandidate(true);

      clearTimeout(timer);

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        clientAborted.signal.removeEventListener("abort", onAbort);
        // 416 é Range fora do arquivo (probe/seek além do fim), não
        // prova de fonte morta: não envenena cache/breaker nem solta pin.
        if (upstreamRes.status !== 416) {
          markSourceFailed(streamUrl, upstreamRes.status === 404 || upstreamRes.status === 410);
        }
        continue;
      }

      let contentType = upstreamRes.headers.get("content-type") || "";

      // Manifesto sem extensão classificado como MP4 (CT de playlist)
      // que honrou o Range e veio 206 truncado: rebusca inteiro sem
      // Range dentro do orçamento do candidato — nunca julga (nem
      // marca morta) a fonte pelo pedaço. Mesmo contrato do WatchPlayer.
      if (upstreamRes.status === 206 && rangeForwarded &&
          (contentType.includes("mpegurl") || contentType.includes("text/plain"))) {
        try { await upstreamRes.body?.cancel(); } catch {}
        const retryTimer = setTimeout(
          () => timeoutCtrl.abort(),
          Math.max(1, candidateDeadlineAt - Date.now()),
        );
        try {
          upstreamRes = await fetchCandidate(false);
        } finally {
          clearTimeout(retryTimer);
        }
        if (!upstreamRes.ok && upstreamRes.status !== 206) {
          clientAborted.signal.removeEventListener("abort", onAbort);
          if (upstreamRes.status !== 416) {
            markSourceFailed(streamUrl, upstreamRes.status === 404 || upstreamRes.status === 410);
          }
          continue;
        }
        contentType = upstreamRes.headers.get("content-type") || "";
      }

      // Manifesto extensionless mascarado de octet-stream: o refetch acima
      // só cobre CT de playlist. Probe pequeno do início (bytes=0-0/0-1023)
      // vindo 206 é peeked: se for prefixo de #EXTM3U, rebusca inteiro sem
      // Range; se for MP4 de verdade, serve os bytes bufferizados como veio
      // (nunca pina nem serve "#" como vídeo).
      if (upstreamRes.status === 206 && rangeForwarded && rangeStart === 0) {
        const peekLen = Number(upstreamRes.headers.get("content-length") || "0");
        const peekCt = contentType.toLowerCase();
        if (peekLen > 0 && peekLen <= 8192 &&
            (!peekCt || peekCt.includes("octet-stream"))) {
          // CL declarado <=8KB não garante corpo <=8KB: teto na leitura.
          const { bytes: peekBytes, exceeded: peekExceeded } =
            await readBytesWithCap(upstreamRes, 8192);
          if (peekExceeded) {
            clientAborted.signal.removeEventListener("abort", onAbort);
            continue; // inconclusivo, não marca fonte morta
          }
          const peekBuf = Buffer.from(peekBytes);
          if (isSaimoManifestPeek(peekBuf.toString("utf-8"))) {
            const retryTimer = setTimeout(
              () => timeoutCtrl.abort(),
              Math.max(1, candidateDeadlineAt - Date.now()),
            );
            try {
              upstreamRes = await fetchCandidate(false);
            } finally {
              clearTimeout(retryTimer);
            }
            if (!upstreamRes.ok && upstreamRes.status !== 206) {
              clientAborted.signal.removeEventListener("abort", onAbort);
              if (upstreamRes.status !== 416) {
                markSourceFailed(streamUrl, upstreamRes.status === 404 || upstreamRes.status === 410);
              }
              continue;
            }
            contentType = upstreamRes.headers.get("content-type") || "";
            // Refetch sem Range de manifesto extensionless octet-stream:
            // força o caminho de manifesto abaixo pelo conteúdo.
            if (!contentType.includes("mpegurl") && !contentType.includes("text/plain")) {
              contentType = "application/vnd.apple.mpegurl";
            }
          } else {
            // Peek bufferizado também passa pelo framing: CL era o
            // tamanho real, mas o CR cru podia prometer span maior que
            // o corpo (gzip/CL mentiroso) — 206 incoerente pro <video>.
            const peekFraming = proxyMediaFraming({
              status: upstreamRes.status,
              contentLength: upstreamRes.headers.get("content-length"),
              contentRange: upstreamRes.headers.get("content-range"),
              contentEncoding: upstreamRes.headers.get("content-encoding"),
              requestedRange: typeof req.headers.range === "string" ? req.headers.range : null,
            });
            if (!peekFraming.ok || peekFraming.expectedBytes !== peekBuf.length) {
              clientAborted.signal.removeEventListener("abort", onAbort);
              markSourceFailed(streamUrl);
              continue;
            }
            clientAborted.signal.removeEventListener("abort", onAbort);
            markSourceOk(streamUrl, !isHlsSourceUrl(streamUrl));
            res.status(206);
            if (opts?.downloadFilename) {
              res.setHeader("Content-Disposition", `attachment; filename="${opts.downloadFilename}"`);
            }
            res.setHeader("Content-Type", contentType || "video/mp4");
            res.setHeader("Accept-Ranges", "bytes");
            res.setHeader("Content-Length", String(peekBuf.length));
            if (peekFraming.contentRange) res.setHeader("Content-Range", peekFraming.contentRange);
            res.setHeader("Access-Control-Allow-Origin", "*");
            if (legFallbackSet.has(streamUrl)) res.setHeader("X-PlayInfinity-Saimo-Audio", "leg");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Accel-Buffering", "no");
            return res.send(peekBuf);
          }
        }
      }
      clientAborted.signal.removeEventListener("abort", onAbort);

      // Verifica se é manifesto HLS (.m3u8 ou .txt começando com #EXTM3U)
      const isHlsUrl = isHlsSourceUrl(streamUrl);
      const contentLen = Number(upstreamRes.headers.get("content-length") || "0");
      const withinTextLimit = !Number.isFinite(contentLen) || contentLen <= 2 * 1024 * 1024;
      if (withinTextLimit && (isHlsUrl || contentType.includes("mpegurl") || contentType.includes("text/plain"))) {
        // Corpo do manifesto com deadline (antes o timer era limpo nos
        // headers e um corpo pendurado segurava a abertura pra sempre).
        // Corpo do manifesto dentro do orçamento DESTE candidato (antes
        // podia gastar todo o restante do deadline, inclusive a reserva
        // do MP4, pingando bytes abaixo do idle-timeout).
        const { text, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024, {
          timeoutMs: Math.max(1, candidateDeadlineAt - Date.now()),
          idleTimeoutMs: Math.min(4000, Math.max(1, candidateDeadlineAt - Date.now())),
        });
        if (exceeded) {
          // 206 é pedaço pedido por Range, não prova de morte.
          if (upstreamRes.status !== 206) markSourceFailed(streamUrl);
          continue;
        }
        const trimmed = text.trimStart();
        // Se for HTML de erro (404, nginx, etc) ou security error.
        // Manifesto truncado por Range (206, ex. probe bytes=0-0 → "#")
        // nunca marca a fonte morta: pedaço não prova ausência.
        if (trimmed.startsWith("<") || trimmed.includes("security error") || !trimmed.startsWith("#EXTM3U")) {
          if (upstreamRes.status !== 206) markSourceFailed(streamUrl);
          continue;
        }

        // Manifesto HLS válido! Reescreve URLs para o proxy de segmento do Saimo
        // (rewriteHlsPlaylist também registra hosts dinâmicos de segmento no
        // allowlist — CDNs FirePlayer tipo cincloud1.xyz).
        const effectiveStreamUrl = upstreamRes.url || streamUrl;
        const referer = effectiveStreamUrl.includes("embedplayer2.xyz") ? "https://embedplayer2.xyz/" : effectiveStreamUrl;
        const rewritten = rewriteHlsPlaylist(text, effectiveStreamUrl, referer);
        markSourceOk(streamUrl, false);

        res.status(200);
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Access-Control-Allow-Origin", "*");
        if (legFallbackSet.has(streamUrl)) res.setHeader("X-PlayInfinity-Saimo-Audio", "leg");
        res.setHeader("Cache-Control", "no-cache");
        return res.send(rewritten);
      }

      // 200 não-vídeo (HTML/JSON/texto/erro disfarçado) nunca é servido
      // nem pinado: só vídeo/octet-stream (CDNs variam o rótulo do MP4).
      const ct = contentType.toLowerCase();
      if (ct && !ct.startsWith("video/") && !ct.includes("octet-stream") && !ct.includes("mp4")) {
        try { await upstreamRes.body?.cancel(); } catch {}
        markSourceFailed(streamUrl);
        continue;
      }

      // Enquadramento validado ANTES de comprometer headers/pin: CL/CR
      // crus do upstream (206 com CL total, gzip descomprimido pelo
      // fetch mantendo CL codificado, 206 sem CR ou em offset errado)
      // são o ERR_CONTENT_LENGTH_MISMATCH + "sem metadados" do cliente.
      // Inválido = fonte falha transitória, próximo candidato — nunca
      // promete ao navegador byte que o corpo não vai entregar.
      const framing = proxyMediaFraming({
        status: upstreamRes.status,
        contentLength: upstreamRes.headers.get("content-length"),
        contentRange: upstreamRes.headers.get("content-range"),
        contentEncoding: upstreamRes.headers.get("content-encoding"),
        requestedRange: rangeForwarded && typeof req.headers.range === "string"
          ? req.headers.range
          : null,
      });
      if (!framing.ok || !upstreamRes.body) {
        try { await upstreamRes.body?.cancel(); } catch {}
        markSourceFailed(streamUrl);
        continue;
      }
      if (req.destroyed || clientAborted.signal.aborted) {
        try { await upstreamRes.body.cancel(); } catch {}
        return;
      }
      const commitMp4Headers = () => {
        res.status(framing.status);
        if (opts?.downloadFilename) {
          res.setHeader("Content-Disposition", `attachment; filename="${opts.downloadFilename}"`);
        }
        res.setHeader("Content-Type", contentType || "video/mp4");
        res.setHeader("Accept-Ranges", "bytes");
        if (framing.contentLength !== null) {
          res.setHeader("Content-Length", String(framing.contentLength));
        }
        if (framing.contentRange) res.setHeader("Content-Range", framing.contentRange);
        res.setHeader("Access-Control-Allow-Origin", "*");
        if (legFallbackSet.has(streamUrl)) res.setHeader("X-PlayInfinity-Saimo-Audio", "leg");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Accel-Buffering", "no");
      };
      const bodyAny = upstreamRes.body as any;
      // Idle-timeout só esperando bytes do upstream (reader.read), nunca
      // no drain de cliente lento. Fallback pipeUpstreamToResponse pra
      // corpos sem getReader (mocks/legado), mesmo modelo de idle.
      if (typeof bodyAny.getReader === "function" && typeof (res as any).write === "function") {
        const reader = bodyAny.getReader();
        const client = new AbortController();
        const onClose = () => { if (!client.signal.aborted) client.abort(); timeoutCtrl.abort(); };
        if (typeof res.once === "function") res.once("close", onClose);
        const expectedBytes = framing.expectedBytes;
        let sentBytes = 0;
        let committed = false;
        const readWithTimeout = async (timeoutMs: number) => {
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              reader.read(),
              new Promise<never>((_, reject) => {
                idleTimer = setTimeout(() => {
                  reject(new Error("upstream parado"));
                  timeoutCtrl.abort();
                }, Math.max(1, timeoutMs));
                if (typeof (idleTimer as any)?.unref === "function") (idleTimer as any).unref();
              }),
            ]);
          } finally { clearTimeout(idleTimer); }
        };
        try {
          const { once } = (await import("node:events")) as any;
          // Peek pré-commit: na abertura (sem Range ou do byte 0) segura
          // até 512 KiB — cobre o moov faststart típico — dentro do
          // orçamento do candidato. Fonte que trunca/para/erro nesse
          // trecho cai pro próximo candidato SEM headers enviados e sem
          // virar pin: antes, markSourceOk rodava nos headers, o corpo
          // morria, o navegador via CL prometido sem metadados e o
          // fallback repetia a mesma fonte pinada. Mid-range só exige o
          // 1º chunk (metadado já existe; buffer grande atrasaria seek).
          const peekTarget = rangeStart === null || rangeStart === 0
            ? Math.min(512 * 1024, expectedBytes ?? 512 * 1024)
            : 1;
          const peekDeadlineAt = Math.max(
            Date.now() + 1000,
            Math.min(candidateDeadlineAt, selectionDeadlineAt),
          );
          const buffered: Uint8Array[] = [];
          let bufferedBytes = 0;
          let upstreamDone = false;
          while (bufferedBytes < peekTarget && !upstreamDone) {
            if (client.signal.aborted || clientAborted.signal.aborted) {
              try { await reader.cancel(); } catch {}
              return;
            }
            const chunk = await readWithTimeout(peekDeadlineAt - Date.now());
            if (chunk.done) { upstreamDone = true; break; }
            if (!chunk.value.byteLength) continue;
            let value = chunk.value;
            if (expectedBytes !== null && bufferedBytes + value.byteLength > expectedBytes) {
              value = value.subarray(0, expectedBytes - bufferedBytes);
            }
            if (value.byteLength) {
              buffered.push(value);
              bufferedBytes += value.byteLength;
            }
            if (expectedBytes !== null && bufferedBytes >= expectedBytes) break;
          }
          if (bufferedBytes === 0 ||
              (upstreamDone && expectedBytes !== null && bufferedBytes < expectedBytes)) {
            // Vazio/truncado antes de qualquer byte ao cliente: troca de
            // fonte em vez de entregar mismatch.
            try { await reader.cancel(); } catch {}
            markSourceFailed(streamUrl);
            continue;
          }
          commitMp4Headers();
          committed = true;
          // Só fonte que entregou bytes de verdade vira pin/sucesso.
          markSourceOk(streamUrl, !isHlsSourceUrl(streamUrl));
          const writeValue = async (value: Uint8Array): Promise<boolean> => {
            sentBytes += value.byteLength;
            if (!(res as any).write(value)) {
              await once(res as any, "drain", { signal: client.signal });
            }
            return !client.signal.aborted && !clientAborted.signal.aborted;
          };
          for (const value of buffered) {
            if (!(await writeValue(value))) return;
          }
          buffered.length = 0;
          while (!upstreamDone &&
                 (expectedBytes === null || sentBytes < expectedBytes) &&
                 !client.signal.aborted && !clientAborted.signal.aborted) {
            const chunk = await readWithTimeout(opts?.downloadFilename ? 45000 : 15000);
            if (chunk.done) { upstreamDone = true; break; }
            if (!chunk.value.byteLength) continue;
            let value = chunk.value;
            if (expectedBytes !== null && sentBytes + value.byteLength > expectedBytes) {
              // Excedente além do CL prometido: corta e encerra limpo.
              value = value.subarray(0, expectedBytes - sentBytes);
            }
            if (value.byteLength && !(await writeValue(value))) return;
          }
          if (client.signal.aborted || clientAborted.signal.aborted) return;
          if (expectedBytes !== null && sentBytes < expectedBytes) {
            // Truncou depois do commit: mismatch já é inevitável neste
            // request, mas a fonte perde pin/entra no negativo pra
            // próxima tentativa não repetir a mesma cópia.
            markSourceFailed(streamUrl);
            if (typeof (res as any).destroy === "function") (res as any).destroy();
            return;
          }
          res.end();
          return;
        } catch {
          timeoutCtrl.abort();
          if (client.signal.aborted || clientAborted.signal.aborted) return;
          if (!committed) {
            // Erro/stall no peek: nenhum header saiu — próximo candidato.
            markSourceFailed(streamUrl);
            continue;
          }
          markSourceFailed(streamUrl);
          if (typeof (res as any).destroy === "function") (res as any).destroy();
          return;
        } finally {
          if (typeof (res as any).off === "function") (res as any).off("close", onClose);
          try { await reader.cancel(); } catch {}
        }
      }
      commitMp4Headers();
      markSourceOk(streamUrl, !isHlsSourceUrl(streamUrl));
      const nodeStream: any = typeof bodyAny.pipe === "function"
        ? bodyAny
        : Readable.fromWeb(upstreamRes.body as any);
      // Mesmo modelo do reader acima: idle só no upstream, contagem
      // contra o CL prometido e fonte marcada falha se truncar.
      pipeUpstreamToResponse(nodeStream, res, {
        idleMs: opts?.downloadFilename ? 45000 : 15000,
        expectedBytes: framing.expectedBytes,
        onTimeout: () => timeoutCtrl.abort(),
        onIncomplete: () => markSourceFailed(streamUrl),
      });
      return;
    } catch (e: any) {
      clearTimeout(timer);
      clientAborted.signal.removeEventListener("abort", onAbort);
      if (clientAborted.signal.aborted) return;
      markSourceFailed(streamUrl);
      console.warn(`[saimo-stream] Falha ao conectar em ${redactUrlForLog(streamUrl)}:`, redactUrlsInText(e?.message || e));
    }
  }

  if (!res.headersSent) {
    // Deadline/transitório não é "não existe": 502 (retry/fallback),
    // 404 definitivo só quando toda fonte respondeu 404/410.
    const deadlineHit = Date.now() >= selectionDeadlineAt;
    if (deadlineHit || sawTransientFailure || sawLegTransientFailure || !sawDefinitiveFailure) {
      res.status(502).send("Saimo sources temporarily unavailable");
    } else {
      res.status(404).send("Stream not found in Saimo servers");
    }
  }
}
saimoRouter.get("/api/saimo-stream", (req, res) => handleSaimoStream(req, res));

/** Alvo de download Saimo: `saimo:<tmdbId>:movie:<dub|leg>` ou
 * `saimo:<tmdbId>:tv:<s>:<e>:<dub|leg>`. O Saimo Turbo já entrega MP4
 * progressivo com Range pelo mesmo proxy — é arquivo direto baixável,
 * atrás do mesmo ticket Plus (claim = alvo inteiro). */
export function parseSaimoDownloadTarget(raw: string) {
  const m = /^saimo:(\d{1,10}):(movie|tv)(?::(\d{1,3}):(\d{1,4}))?:(dub|leg)$/.exec(String(raw || "").trim());
  if (!m) return null;
  const [, id, type, s, e, audio] = m;
  if (type === "tv" && (!s || !e)) return null;
  if (type === "movie" && (s || e)) return null;
  return { id, type, season: s, episode: e, audio };
}

saimoRouter.get("/api/download", async (req: Request, res: Response, next) => {
  // Mesmo contrato MixDrop/StreamTape: pré-headers >30s não pode
  // morrer no socket global de 30s (reset sem status no byte 0).
  req.socket?.setTimeout(120_000);
  // Sem restore manual: Node aplica keepAliveTimeout no fim e
  // restaura server.timeout na próxima requisição do socket.
  const rawUrl = String(req.query.url || "").trim();
  if (!rawUrl.startsWith("saimo:")) return next();
  const target = parseSaimoDownloadTarget(rawUrl);
  if (!target) return res.status(400).send("Alvo de download Saimo inválido.");
  const auth = await authorizeDownloadRequest(req, rawUrl);
  if (auth.ok === false) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(auth.status).json({ success: false, code: auth.code, error: auth.error });
  }
  const filename = String(req.query.filename || "video.mp4").trim() || "video.mp4";
  const safeFilename = filename.replace(/[^\w\.\- ]/g, "_").substring(0, 200);
  // Sessão estável por alvo: pin do mesmo encode entre Ranges/retomada.
  req.query = {
    id: target.id, type: target.type, audio: target.audio, prefer: "mp4",
    ...(target.season ? { s: target.season, e: target.episode } : {}),
    session: `dl-${rawUrl}`.slice(0, 64),
  } as Request["query"];
  return handleSaimoStream(req, res, { mp4Only: true, downloadFilename: safeFilename });
});
