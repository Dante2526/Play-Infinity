/**
 * Proxy HLS do WatchPlay pela VPS (mesmo egress de quem assina).
 *
 * Diagnóstico (15/12/2026): playlist do CDN do Watch (*.hclod.qzz.io)
 * recusou 403 com assinatura fresca — quem pede a assinatura
 * (action_secure_sign/getPlayer) é a VPS, mas quem baixava playlist e
 * segmentos era o navegador do cliente, com outro IP. Assinatura
 * IP-bound = 403 pro cliente e verde pro monitor (que prova da VPS).
 * Mesmo motivo pelo qual o MixDrop já passa pelo /api/md-proxy.
 *
 * A URL assinada NUNCA vai pro cliente nos caminhos que o servidor
 * controla (HTML do embed, resposta do action_secure_sign e da API
 * getPlayer): ela é trocada por um token opaco cifrado (AES-256-GCM,
 * chave derivada do PROXY_SECRET — stateless, funciona nos 2 workers
 * PM2 sem registro compartilhado). Só URLs que NÓS emitimos (token) ou
 * hosts da allowlist do CDN do Watch (parâmetro `u`, caminho em que o
 * próprio player monta a URL no navegador) são aceitas — nunca proxy
 * aberto. Log só com status/host, jamais a URL assinada.
 */
import crypto from "node:crypto";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { readJsonWithCap } from "../utils/httpSecurity";

export interface WatchHlsTokenPayload {
  /** URL upstream (playlist, variante, segmento ou chave). */
  u: string;
  /** Página do player no WatchPlay (referer + re-assinatura). */
  p?: string;
  /** Playlist pai (segmento/variante/chave: re-derivar após re-assinar). */
  parent?: string;
  exp: number;
}

// 8h: filme longo + pausa não pode expirar o token no meio (2h expirava
// e o rs=1 nem chegava a re-assinar, pois o token era recusado antes).
export const WATCH_HLS_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
const TOKEN_TTL_MS = WATCH_HLS_TOKEN_TTL_MS;
// Token autêntico expirado só é aceito (com rs=1) pra re-assinar, dentro
// desta graça além do exp — nunca pra servir a URL upstream velha.
export const WATCH_HLS_TOKEN_RESIGN_GRACE_MS = 12 * 60 * 60 * 1000;
const PLAYLIST_CACHE_TTL_MS = 30 * 1000;
const PLAYLIST_CACHE_MAX = 50;
const RESIGN_REUSE_MS = 60 * 1000;
const MAX_CONCURRENT_STREAMS = 32; // por worker; VPS de 1 GB

function tokenKey(): Buffer {
  // Em produção PROXY_SECRET é obrigatório (helpers.ts encerra sem ele);
  // o fallback fixo só é alcançável fora de produção (dev/teste).
  const secret = process.env.PROXY_SECRET || "play-infinity-watch-hls-dev-only";
  return crypto.createHash("sha256").update(`watch-hls:${secret}`).digest();
}

/** Host do CDN do WatchPlay (allowlist de entrada do proxy). */
export function isWatchCdnHost(hostname: string): boolean {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "hclod.qzz.io" || host.endsWith(".hclod.qzz.io") ||
    host === "watchplay.shop" || host.endsWith(".watchplay.shop")
  );
}

/**
 * URL aceita como ENTRADA do proxy (token emitido por nós ou parâmetro
 * `u` montado no navegador): https, host da allowlist do Watch, fora da
 * blacklist. A checagem de host privado/local (DNS) é assíncrona e fica
 * na rota. URIs internas de playlist já buscada por nós podem apontar
 * pra outro host de CDN — essas só entram via token cifrado e passam
 * por `isWatchPlaylistUriAllowed`.
 */
export function isWatchProxyEntryUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (!isWatchCdnHost(url.hostname)) return false;
    if (isServerBlacklisted(url.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/** URI de dentro de uma playlist que nós buscamos (variante/segmento/chave). */
export function isWatchPlaylistUriAllowed(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (isServerBlacklisted(url.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function mintWatchHlsToken(payload: Omit<WatchHlsTokenPayload, "exp">, now = Date.now()): string {
  const body: WatchHlsTokenPayload = { ...payload, exp: now + TOKEN_TTL_MS };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", tokenKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(body), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

export function parseWatchHlsToken(
  token: string,
  now = Date.now(),
  opts: { allowExpiredMs?: number } = {},
): WatchHlsTokenPayload | null {
  try {
    const raw = Buffer.from(String(token || ""), "base64url");
    if (raw.length < 12 + 16 + 2) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const data = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", tokenKey(), iv);
    decipher.setAuthTag(tag);
    const parsed = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
    if (!parsed || typeof parsed.u !== "string" || typeof parsed.exp !== "number") return null;
    const grace = opts.allowExpiredMs && opts.allowExpiredMs > 0 ? opts.allowExpiredMs : 0;
    if (parsed.exp + grace < now) return null;
    return parsed as WatchHlsTokenPayload;
  } catch {
    return null;
  }
}

/**
 * Origem nossa validada pra absolutizar token em JSON/HTML: com o
 * <base> do Watch no documento, '/api/watch-hls?tok=' relativo resolve
 * contra o host do Watch — fetch/XHR/loadSource têm guarda no script
 * injetado, mas o HLS NATIVO (video.src, Safari/iOS) não passa por
 * nenhuma e tomava 404. Host só da allowlist (produção + loopback de
 * dev + WATCH_ALLOWED_HOSTS); header forjado fora dela devolve "" e a
 * URL fica relativa (comportamento anterior), nunca ecoa host cru.
 */
export function deriveWatchRequestOrigin(
  hostHeader: string | undefined | null,
  protoHeader: string | undefined | null,
  fallbackProto?: string,
): string {
  const host = String(hostHeader || "").trim().toLowerCase();
  if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/.test(host)) return "";
  const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  const extra = String(process.env.WATCH_ALLOWED_HOSTS || "")
    .split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  const allowed =
    hostname === "play-infinity.stream" ||
    hostname.endsWith(".play-infinity.stream") ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    extra.includes(hostname) ||
    extra.includes(host);
  if (!allowed) return "";
  const forwarded = String(protoHeader || "").split(",")[0].trim();
  const proto = forwarded === "https" || forwarded === "http"
    ? forwarded
    : (fallbackProto === "https" ? "https" : "http");
  return `${proto}://${host}`;
}

export function watchHlsProxyUrl(
  payload: Omit<WatchHlsTokenPayload, "exp">,
  origin?: string,
): string {
  const prefix = origin && /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i.test(origin)
    ? origin
    : "";
  return `${prefix}/api/watch-hls?tok=${mintWatchHlsToken(payload)}`;
}

/**
 * Reescreve playlist (master/media): variantes, segmentos, chaves
 * (EXT-X-KEY), init (EXT-X-MAP), mídia (EXT-X-MEDIA) e legendas viram
 * tokens do proxy, com a playlist pai registrada pra re-derivação.
 * URI que não passa na validação fica como está (não inventa proxy
 * pra host banido/privado em potencial — a rota ainda valida DNS).
 */
export function rewriteWatchPlaylist(
  text: string,
  playlistUrl: string,
  ctx: { page?: string } = {},
): string {
  const toProxy = (uri: string): string => {
    let abs: string;
    try {
      abs = new URL(uri, playlistUrl).toString();
    } catch {
      return uri;
    }
    if (!isWatchPlaylistUriAllowed(abs)) return uri;
    return watchHlsProxyUrl({ u: abs, p: ctx.page, parent: playlistUrl });
  };
  return String(text || "")
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.includes('URI="')) {
        return trimmed.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${toProxy(uri)}"`);
      }
      if (trimmed.startsWith("#")) return trimmed;
      return toProxy(trimmed);
    })
    .join("\n");
}

const WATCH_SIGNATURE_PARAM_RE = /^(md5|expires|exp|token|signature|sig|key|auth)$/i;

/** URL já carrega assinatura do CDN (md5/expires e afins)? */
export function hasWatchSignatureParams(rawUrl: string): boolean {
  try {
    return [...new URL(rawUrl).searchParams.keys()].some((key) => WATCH_SIGNATURE_PARAM_RE.test(key));
  } catch {
    return false;
  }
}

export interface WatchRewriteContext {
  page?: string;
  /** Origem nossa validada (deriveWatchRequestOrigin): absolutiza o
   * token pra o HLS nativo não resolver contra o <base> do Watch. */
  origin?: string;
  /**
   * Só tokeniza URL já assinada. No getPlayer a URL vem CRUA e quem
   * assina é o player (action_secure_sign, que a nossa rota tokeniza
   * com a página): tokenizar a crua sem página quebrava a assinatura
   * do player, que passava a assinar a URL do proxy em vez da do CDN.
   */
  onlySigned?: boolean;
}

// URL de playlist do CDN do Watch em texto (HTML/JSON), com ou sem
// escape de barras (https:\/\/host\/...). Só .m3u8 — segmento solto em
// HTML não é caminho de entrada conhecido. Subdomínio é OPCIONAL: host
// pelado (hclod.qzz.io / watchplay.shop) também tokeniza; o grupo de
// labels exige ponto final, então evilwatchplay.shop não casa.
const WATCH_PLAYLIST_URL_RE =
  /https:(?:\\\/|\/){2}(?:[a-z0-9-]+\.)*(?:hclod\.qzz\.io|watchplay\.shop)(?:\\\/|\/)(?:[^\s"'<>\\]|\\\/)+?\.m3u8(?:\?[^\s"'<>]*)?/gi;

/** Troca URLs assinadas de playlist em HTML/texto por tokens do proxy. */
export function rewriteWatchStreamUrlsInText(text: string, ctx: WatchRewriteContext = {}): string {
  return String(text || "").replace(WATCH_PLAYLIST_URL_RE, (match) => {
    const clean = match.replace(/\\\//g, "/");
    if (!isWatchProxyEntryUrl(clean)) return match;
    if (ctx.onlySigned && !hasWatchSignatureParams(clean)) return match;
    return watchHlsProxyUrl({ u: clean, p: ctx.page }, ctx.origin);
  });
}

/** Idem, recursivo, pra JSON da API do Watch (getPlayer/action_secure_sign). */
export function deepRewriteWatchStreamUrls<T>(value: T, ctx: WatchRewriteContext = {}): T {
  if (typeof value === "string") {
    return rewriteWatchStreamUrlsInText(value, ctx) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRewriteWatchStreamUrls(item, ctx)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = deepRewriteWatchStreamUrls(item, ctx);
    }
    return out as T;
  }
  return value;
}

/**
 * Página do player a partir do Referer da chamada à API do Watch: o
 * iframe roda em /api/watchplayer-stream?url=<página do Watch>, então o
 * referer carrega a página no parâmetro `url`; referer direto do Watch
 * também vale. Só host da allowlist — qualquer outra coisa é undefined.
 */
export function deriveWatchPageFromReferer(referer: string | undefined | null): string | undefined {
  if (!referer) return undefined;
  try {
    const ref = new URL(referer);
    const inner = ref.searchParams.get("url");
    if (inner && isWatchProxyEntryUrl(inner)) return inner;
    if (isWatchProxyEntryUrl(referer)) return referer;
  } catch {}
  return undefined;
}

/** Corpo começa como playlist HLS (peek em URL sem extensão)? */
export function looksLikeWatchPlaylist(text: string): boolean {
  return String(text || "").replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

/** Peek truncado por Range (probe bytes=0-0 → "#") também é playlist. */
export function isWatchPlaylistPeek(text: string): boolean {
  const t = String(text || "").replace(/^\uFEFF/, "").trimStart();
  return t.length > 0 && ("#EXTM3U".startsWith(t.slice(0, 7)) || t.startsWith("#EXTM3U"));
}

/**
 * Range do cliente só vai pra segmento/chave: em playlist ele truncava
 * o manifesto e o cache guardava o pedaço como se fosse o todo.
 */
export function watchProxyRangeHeader(upstreamUrl: string, range: string | undefined): string | undefined {
  if (!range) return undefined;
  return /\.m3u8($|\?)/i.test(upstreamUrl) ? undefined : range;
}

/**
 * Peek do primeiro pedaço do corpo (URL sem extensão/content-type de
 * playlist): #EXTM3U = playlist extensionless; senão é segmento/chave.
 * O corpo é remontado com o pedaço lido — nenhum byte se perde e o
 * resto continua em stream (sem bufferizar segmento).
 */
export async function peekWatchPlaylistBody(
  upstream: Response,
): Promise<{ isPlaylist: boolean; response: Response }> {
  if (!upstream.body) return { isPlaylist: false, response: upstream };
  const reader = (upstream.body as ReadableStream<Uint8Array>).getReader();
  const buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let streamDone = false;
  while (bufferedBytes < 16 && !streamDone) {
    const { done, value } = await reader.read();
    if (done) streamDone = true;
    else if (value && value.length) {
      buffered.push(value);
      bufferedBytes += value.length;
    }
  }
  const prefix = new TextDecoder().decode(
    Buffer.concat(buffered.map((chunk) => Buffer.from(chunk))).subarray(0, 64),
  );
  const restStream = new ReadableStream<Uint8Array>({
    start(streamController) {
      for (const chunk of buffered) streamController.enqueue(chunk);
      if (streamDone) streamController.close();
    },
    async pull(streamController) {
      if (streamDone) return;
      try {
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          streamController.close();
        } else if (value) {
          streamController.enqueue(value);
        }
      } catch (err) {
        streamController.error(err);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } catch {}
    },
  });
  const response = new Response(restStream, {
    status: upstream.status,
    headers: upstream.headers,
  });
  try {
    Object.defineProperty(response, "url", { value: upstream.url, configurable: true });
  } catch {}
  return { isPlaylist: isWatchPlaylistPeek(prefix), response };
}

/** Playlist só entra no cache inteira (200) — 206 nunca é cacheado. */
export function shouldCacheWatchPlaylist(status: number): boolean {
  return status === 200;
}

/** Remove a assinatura (md5/expires e afins) pra re-assinar do zero. */
export function stripWatchSignatureParams(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    for (const key of [...url.searchParams.keys()]) {
      if (WATCH_SIGNATURE_PARAM_RE.test(key)) {
        url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

/** 401/403 = assinatura recusada: vale UMA re-assinatura antes do fallback. */
export function shouldResignWatchStatus(status: number): boolean {
  return status === 401 || status === 403;
}

// Reuso curto da última assinatura por PÁGINA + URL crua: rajada de
// retries do Hls.js (manifest/frag) não martela o action_secure_sign.
// A página entra na chave: assinatura emitida pra uma página/título não
// serve pra outra (antes a chave era só a URL crua e envenenava o
// título vizinho). Inflight dedup: rajada simultânea compartilha UMA
// chamada de assinatura em vez de N.
const resignCache = new Map<string, { signedUrl: string; at: number }>();
const resignInFlight = new Map<string, Promise<string | null>>();

function resignCacheKey(pageUrl: string, rawUrl: string): string {
  return crypto.createHash("sha256").update(`${pageUrl}\n${rawUrl}`).digest("hex");
}

export function clearWatchResignCacheForTest(): void {
  resignCache.clear();
  resignInFlight.clear();
}

/**
 * Assinatura cacheada foi recusada (401/403 no upstream): invalida pra
 * próxima tentativa assinar do zero em vez de reusar a envenenada por
 * 60s.
 */
export function invalidateWatchResignCache(pageUrl: string, rawUrl: string): void {
  resignCache.delete(resignCacheKey(pageUrl, rawUrl));
}

/**
 * Re-assina a URL crua no WatchPlay (mesmo fluxo do diagnostics:
 * GET página?action_secure_sign=1&raw_url=... → { signed_url }).
 * Retorna null em qualquer falha — quem chama cai pro fallback normal.
 * Nunca loga URL. `forceFresh` ignora o reuso de 60s (assinatura
 * cacheada recusada com 401/403).
 */
export async function resignWatchUrl(
  pageUrl: string,
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
  opts: { forceFresh?: boolean } = {},
): Promise<string | null> {
  const cacheKey = resignCacheKey(pageUrl, rawUrl);
  if (!opts.forceFresh) {
    const cached = resignCache.get(cacheKey);
    if (cached && now - cached.at < RESIGN_REUSE_MS) return cached.signedUrl;
  }
  const inFlightKey = opts.forceFresh ? `${cacheKey}:fresh` : cacheKey;
  const existing = resignInFlight.get(inFlightKey);
  if (existing) return existing;
  const job = (async (): Promise<string | null> => {
    try {
      const signTarget = new URL(pageUrl);
      if (!isWatchCdnHost(signTarget.hostname)) return null;
      signTarget.searchParams.set("action_secure_sign", "1");
      signTarget.searchParams.set("raw_url", rawUrl);
      const res = await fetchImpl(signTarget.toString(), {
        signal: AbortSignal.timeout(8000),
        redirect: "manual",
        headers: {
          Referer: pageUrl,
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "X-Requested-With": "XMLHttpRequest",
        },
      });
      if (res.status !== 200) return null;
      const data: any = await readJsonWithCap(res, 256 * 1024);
      const signedUrl = typeof data?.signed_url === "string" ? data.signed_url : null;
      if (!signedUrl || !isWatchProxyEntryUrl(signedUrl)) return null;
      if (resignCache.size >= 200) resignCache.delete(resignCache.keys().next().value!);
      resignCache.set(cacheKey, { signedUrl, at: now });
      return signedUrl;
    } catch {
      return null;
    }
  })().finally(() => {
    if (resignInFlight.get(inFlightKey) === job) resignInFlight.delete(inFlightKey);
  });
  resignInFlight.set(inFlightKey, job);
  return job;
}

/**
 * Identidade de uma URI de playlist sem a assinatura: host + pathname +
 * query não-assinatura ordenada. Só pathname casava segmento de outro
 * host/qualidade com o mesmo caminho (ex.: 720p/seg.ts em dois hosts, ou
 * ?v=720 vs ?v=1080) e re-derivava a URI errada.
 */
function watchUriIdentity(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    const params = [...url.searchParams.entries()]
      .filter(([key]) => !WATCH_SIGNATURE_PARAM_RE.test(key))
      .sort(([a], [b]) => a.localeCompare(b));
    const query = new URLSearchParams(params).toString();
    return `${url.hostname.toLowerCase()}${url.pathname}${query ? `?${query}` : ""}`;
  } catch {
    return null;
  }
}

/**
 * Acha na playlist fresca a URI correspondente ao alvo recusado
 * (mesmo host+caminho+query sem assinatura — só a assinatura muda).
 */
export function findWatchPlaylistReplacement(
  playlistText: string,
  playlistUrl: string,
  targetUrl: string,
): string | null {
  const targetIdentity = watchUriIdentity(targetUrl);
  if (!targetIdentity) return null;
  for (const line of String(playlistText || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const uriMatch = trimmed.match(/URI="([^"]+)"/);
    const uri = uriMatch ? uriMatch[1] : trimmed.startsWith("#") ? null : trimmed;
    if (!uri) continue;
    try {
      const candidate = new URL(uri, playlistUrl).toString();
      if (watchUriIdentity(candidate) === targetIdentity) return candidate;
    } catch {}
  }
  return null;
}

// Cache curto de playlist já reescrita (chave = hash da URL upstream,
// nunca a URL em si). VOD é estático; 30s absorve rajada de abertura
// sem segurar assinatura velha — segmento recusado re-assina.
const playlistCache = new Map<string, { text: string; at: number }>();

export function getCachedWatchPlaylist(upstreamUrl: string, now = Date.now()): string | null {
  const key = crypto.createHash("sha256").update(upstreamUrl).digest("hex");
  const hit = playlistCache.get(key);
  if (!hit || now - hit.at >= PLAYLIST_CACHE_TTL_MS) return null;
  return hit.text;
}

export function setCachedWatchPlaylist(upstreamUrl: string, text: string, now = Date.now()): void {
  const key = crypto.createHash("sha256").update(upstreamUrl).digest("hex");
  if (playlistCache.size >= PLAYLIST_CACHE_MAX) {
    playlistCache.delete(playlistCache.keys().next().value!);
  }
  playlistCache.set(key, { text, at: now });
}

// Admissão de streams simultâneos por worker: segmento é pipe (sem
// bufferizar), mas socket+buffer de rede por cliente soma na VPS de
// 1 GB. Cheio = 503 e o Hls.js tenta de novo (retry dele), sem fila
// infinita segurando conexão.
let activeWatchStreams = 0;

export function acquireWatchStreamSlot(): boolean {
  if (activeWatchStreams >= MAX_CONCURRENT_STREAMS) return false;
  activeWatchStreams++;
  return true;
}

export function releaseWatchStreamSlot(): void {
  activeWatchStreams = Math.max(0, activeWatchStreams - 1);
}

export function activeWatchStreamCount(): number {
  return activeWatchStreams;
}
