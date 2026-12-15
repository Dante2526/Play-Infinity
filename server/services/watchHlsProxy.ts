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

const TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // cobre um filme/episódio longo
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

export function parseWatchHlsToken(token: string, now = Date.now()): WatchHlsTokenPayload | null {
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
    if (parsed.exp < now) return null;
    return parsed as WatchHlsTokenPayload;
  } catch {
    return null;
  }
}

export function watchHlsProxyUrl(payload: Omit<WatchHlsTokenPayload, "exp">): string {
  return `/api/watch-hls?tok=${mintWatchHlsToken(payload)}`;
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

// URL de playlist do CDN do Watch em texto (HTML/JSON), com ou sem
// escape de barras (https:\/\/host\/...). Só .m3u8 — segmento solto em
// HTML não é caminho de entrada conhecido.
const WATCH_PLAYLIST_URL_RE =
  /https:(?:\\\/|\/){2}[a-z0-9.-]+\.(?:hclod\.qzz\.io|watchplay\.shop)(?:\\\/|\/)(?:[^\s"'<>\\]|\\\/)+?\.m3u8(?:\?[^\s"'<>]*)?/gi;

/** Troca URLs assinadas de playlist em HTML/texto por tokens do proxy. */
export function rewriteWatchStreamUrlsInText(text: string, ctx: { page?: string } = {}): string {
  return String(text || "").replace(WATCH_PLAYLIST_URL_RE, (match) => {
    const clean = match.replace(/\\\//g, "/");
    if (!isWatchProxyEntryUrl(clean)) return match;
    return watchHlsProxyUrl({ u: clean, p: ctx.page });
  });
}

/** Idem, recursivo, pra JSON da API do Watch (getPlayer/action_secure_sign). */
export function deepRewriteWatchStreamUrls<T>(value: T, ctx: { page?: string } = {}): T {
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

/** Remove a assinatura (md5/expires e afins) pra re-assinar do zero. */
export function stripWatchSignatureParams(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(md5|expires|exp|token|signature|sig|key|auth)$/i.test(key)) {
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

// Reuso curto da última assinatura por URL crua: rajada de retries do
// Hls.js (manifest/frag) não martela o action_secure_sign; cada request
// do proxy continua tentando no máximo uma re-assinatura nova.
const resignCache = new Map<string, { signedUrl: string; at: number }>();

export function clearWatchResignCacheForTest(): void {
  resignCache.clear();
}

/**
 * Re-assina a URL crua no WatchPlay (mesmo fluxo do diagnostics:
 * GET página?action_secure_sign=1&raw_url=... → { signed_url }).
 * Retorna null em qualquer falha — quem chama cai pro fallback normal.
 * Nunca loga URL.
 */
export async function resignWatchUrl(
  pageUrl: string,
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<string | null> {
  const cacheKey = crypto.createHash("sha256").update(rawUrl).digest("hex");
  const cached = resignCache.get(cacheKey);
  if (cached && now - cached.at < RESIGN_REUSE_MS) return cached.signedUrl;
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
}

/**
 * Acha na playlist fresca a URI correspondente ao alvo recusado
 * (mesmo pathname — a assinatura/query muda, o caminho não).
 */
export function findWatchPlaylistReplacement(
  playlistText: string,
  playlistUrl: string,
  targetUrl: string,
): string | null {
  let targetPath: string;
  try {
    targetPath = new URL(targetUrl).pathname;
  } catch {
    return null;
  }
  const candidates: string[] = [];
  for (const line of String(playlistText || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const uriMatch = trimmed.match(/URI="([^"]+)"/);
    const uri = uriMatch ? uriMatch[1] : trimmed.startsWith("#") ? null : trimmed;
    if (!uri) continue;
    try {
      candidates.push(new URL(uri, playlistUrl).toString());
    } catch {}
  }
  return candidates.find((c) => {
    try {
      return new URL(c).pathname === targetPath;
    } catch {
      return false;
    }
  }) || null;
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
