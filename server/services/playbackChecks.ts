// Checks de disponibilidade VIP Player / WatchPlayer extraídos de
// encontreiLookup.ts (refatoração Fase 2, sem mudança de comportamento).
import { setBoundedMapEntry } from "../utils/boundedCache";
import { readTextWithCap } from "../utils/httpSecurity";

// Caches e deduplicação in-flight vivem aqui como singletons de módulo;
// encontreiLookup re-exporta as funções para preservar imports existentes.

// Cache de temporadas verificadas no VIP Player (TTL 30 min positivo / 5 min negativo) + deduplicação in-flight
const vipSeasonCache = new Map<string, { ok: boolean; timestamp: number }>();
const vipSeasonInFlight = new Map<string, Promise<boolean>>();
const vipMovieCache = new Map<string, { ok: boolean; timestamp: number }>();
const vipMovieInFlight = new Map<string, Promise<boolean>>();
const watchPlayerMovieCache = new Map<string, { ok: boolean; timestamp: number }>();
const watchPlayerMovieInFlight = new Map<string, Promise<boolean>>();
// Teto rígido: chave é tmdbId enumerável pelo cliente; sem teto o Map
// crescia até o OOM do worker (só expiração preguiçosa não poda).
const VIP_SEASON_TTL = 30 * 60 * 1000;
const VIP_NEGATIVE_TTL = 5 * 60 * 1000;

/** Peek somente-leitura: true/false só com check fresco em cache; null = sem evidência (nunca faz fetch). */
function peekCheck(
  cache: Map<string, { ok: boolean; timestamp: number }>,
  key: string,
  positiveTtl: number,
  negativeTtl: number,
): boolean | null {
  const cached = cache.get(key);
  if (!cached) return null;
  const ttl = cached.ok ? positiveTtl : negativeTtl;
  return Date.now() - cached.timestamp < ttl ? cached.ok : null;
}

/** VIP já verificado (temporada, episódio 1) sem rede nova; null = desconhecido. */
export function peekVipSeasonCheck(tmdb: string | number, season: string | number): boolean | null {
  return peekCheck(vipSeasonCache, `${tmdb}:${season}`, VIP_SEASON_TTL, VIP_NEGATIVE_TTL);
}

/** VIP filme já verificado sem rede nova; null = desconhecido. */
export function peekVipMovieCheck(tmdb: string | number): boolean | null {
  return peekCheck(vipMovieCache, String(tmdb), VIP_SEASON_TTL, VIP_NEGATIVE_TTL);
}

/** WatchPlayer filme já verificado sem rede nova; null = desconhecido. */
export function peekWatchPlayerMovieCheck(tmdb: string | number): boolean | null {
  // checkWatchPlayerMovie usa VIP_SEASON_TTL pra positivo e negativo.
  return peekCheck(watchPlayerMovieCache, String(tmdb), VIP_SEASON_TTL, VIP_SEASON_TTL);
}

export async function checkVipSeason(
  tmdb: string | number,
  season: string | number
): Promise<boolean> {
  const key = `${tmdb}:${season}`;
  const cached = vipSeasonCache.get(key);
  if (cached && Date.now() - cached.timestamp < (cached.ok ? VIP_SEASON_TTL : VIP_NEGATIVE_TTL)) {
    return cached.ok;
  }
  const existing = vipSeasonInFlight.get(key);
  if (existing) return existing;

  const job = (async (): Promise<boolean> => {
    try {
      const port = process.env.PORT || 3000;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(`http://localhost:${port}/api/myembed-stream?id=${tmdb}&type=tv&s=${season}&e=1`, {
        signal: controller.signal,
      });
      if (!res.ok) {
        clearTimeout(timeout);
        if (res.status !== 429 && res.status < 500) setBoundedMapEntry(vipSeasonCache, key, { ok: false, timestamp: Date.now() }, 1000);
        return false;
      }
      const { text: html, exceeded: htmlExceeded } = await readTextWithCap(res, 1024 * 1024);
      if (htmlExceeded) { clearTimeout(timeout); return false; }
      clearTimeout(timeout);
      const ok = html.includes("var hlsUrl =") || html.includes("embedplayer") || html.includes("master.m3u8");
      setBoundedMapEntry(vipSeasonCache, key, { ok, timestamp: Date.now() }, 1000);
      return ok;
    } catch {
      return false; // transitório (timeout/rede): não cacheia ausência
    } finally {
      vipSeasonInFlight.delete(key);
    }
  })();

  vipSeasonInFlight.set(key, job);
  return job;
}

export async function checkVipMovie(
  tmdb: string | number
): Promise<boolean> {
  const key = String(tmdb);
  const cached = vipMovieCache.get(key);
  if (cached && Date.now() - cached.timestamp < (cached.ok ? VIP_SEASON_TTL : VIP_NEGATIVE_TTL)) {
    return cached.ok;
  }
  const existing = vipMovieInFlight.get(key);
  if (existing) return existing;

  const job = (async (): Promise<boolean> => {
    try {
      const port = process.env.PORT || 3000;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`http://localhost:${port}/api/myembed-stream?id=${tmdb}&type=movie`, {
        signal: controller.signal,
      });
      if (!res.ok) {
        clearTimeout(timeout);
        if (res.status !== 429 && res.status < 500) setBoundedMapEntry(vipMovieCache, key, { ok: false, timestamp: Date.now() }, 1000);
        return false;
      }
      const { text: html, exceeded: htmlExceeded } = await readTextWithCap(res, 1024 * 1024);
      if (htmlExceeded) { clearTimeout(timeout); return false; }
      clearTimeout(timeout);
      const ok = html.includes("var hlsUrl =") || html.includes("embedplayer") || html.includes("master.m3u8");
      setBoundedMapEntry(vipMovieCache, key, { ok, timestamp: Date.now() }, 1000);
      return ok;
    } catch {
      return false; // transitório (timeout/rede): não cacheia ausência
    } finally {
      vipMovieInFlight.delete(key);
    }
  })();

  vipMovieInFlight.set(key, job);
  return job;
}

/**
 * Valida se o HTML retornado pelo WatchPlayer (`v2.watchplay.shop`) realmente aponta
 * para um stream reproduzível (ex.: `.m3u8` respondendo HTTP 200 com `#EXTM3U`).
 * Evita falso positivo em temporadas/episódios fantasmas onde o WatchPlayer devolve
 * a casca HTML HTTP 200 (2.6 KB) mas o `playlist.m3u8` na CDN retorna HTTP 404.
 */
export type WatchPlayerStreamVerdict = "live" | "dead" | "unknown";

/**
 * Veredito tri-state do stream WatchPlayer: "dead" só com prova (página de
 * ausência, sem URL de stream, playlist 404/410 ou corpo que não é HLS);
 * timeout/rede/429/5xx da CDN é "unknown" — transitório não prova morte e
 * não pode apagar presença nem cachear ausência. Verde só provado ("live"
 * exige #EXTM3U de verdade), mas unknown também não vira unavailable.
 * 401/403 também é "unknown": é recusa de assinatura (IP-bound/expirada),
 * não prova de ausência — o proxy + re-assinatura podem tocar. E o verde
 * daqui é prova SERVER-SIDE (fetch da VPS, mesmo egress de quem assina);
 * quem prova o caminho do cliente é a reprodução via /api/watch-hls.
 */
export async function verifyWatchPlayerHtmlStreamVerdict(
  html: string,
  timeoutMs = 2200
): Promise<WatchPlayerStreamVerdict> {
  if (!html || html.length < 300) return "dead";
  const lower = html.toLowerCase();
  if (
    lower.includes("404") ||
    lower.includes("login-card") ||
    lower.includes("login-page") ||
    lower.includes("não encontrado") ||
    lower.includes("série não encontrada") ||
    lower.includes("filme não encontrado")
  ) {
    return "dead";
  }

  const match = html.match(/url\s*:\s*["'](https?:\\\/\\\/[^"']+|https?:\/\/[^"']+)["']/i);
  if (!match || !match[1]) return "dead";
  const streamUrl = match[1].replace(/\\\//g, "/").trim();
  if (!/^https?:\/\//i.test(streamUrl)) return "dead";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const isHls = /\.m3u8(\?|$)/i.test(streamUrl);
    const res = await fetch(streamUrl, {
      method: "GET",
      headers: {
        "Referer": "https://v2.watchplay.shop/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        ...(isHls ? {} : { Range: "bytes=0-100" }),
      },
      signal: controller.signal,
    });
    if (res.status === 404 || res.status === 410) return "dead";
    if (res.status === 401 || res.status === 403) return "unknown";
    if (res.status === 429 || res.status >= 500) return "unknown";
    if (isHls) {
      if (res.status !== 200) return "dead";
      const { text: body, exceeded: bodyExceeded } = await readTextWithCap(res, 512 * 1024);
      if (bodyExceeded) return "unknown";
      return body.includes("#EXTM3U") ? "live" : "dead";
    }
    if (res.status !== 200 && res.status !== 206) return "dead";
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) return "dead";
    return "live";
  } catch {
    // Timeout/rede/abort da CDN: inconclusivo, nunca prova de morte.
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyWatchPlayerHtmlHasLiveStream(
  html: string,
  timeoutMs = 2200
): Promise<boolean> {
  return (await verifyWatchPlayerHtmlStreamVerdict(html, timeoutMs)) === "live";
}

export async function checkWatchPlayerMovie(
  tmdb: string | number
): Promise<boolean> {
  const key = String(tmdb);
  const cached = watchPlayerMovieCache.get(key);
  if (cached && Date.now() - cached.timestamp < VIP_SEASON_TTL) {
    return cached.ok;
  }
  // Dedup inflight (os checks VIP já tinham; este disparava um fetch
  // por viewer simultâneo do mesmo filme).
  const existing = watchPlayerMovieInFlight.get(key);
  if (existing) return existing;
  const job = checkWatchPlayerMovieUncached(key, tmdb);
  watchPlayerMovieInFlight.set(key, job);
  try { return await job; }
  finally { if (watchPlayerMovieInFlight.get(key) === job) watchPlayerMovieInFlight.delete(key); }
}

async function checkWatchPlayerMovieUncached(
  key: string,
  tmdb: string | number
): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(`https://v2.watchplay.shop/movie/${tmdb}`, {
      headers: {
        "Referer": "https://v2.watchplay.shop/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
      },
      signal: controller.signal,
      redirect: "follow",
    });
    if (res.status === 200) {
      const { text, exceeded: textExceeded } = await readTextWithCap(res, 1024 * 1024);
      if (textExceeded) { clearTimeout(timeout); return false; }
      clearTimeout(timeout);
      const verdict = await verifyWatchPlayerHtmlStreamVerdict(text, 2200);
      const ok = verdict === "live";
      // Unknown (timeout de CDN) não cacheia ausência por 30min.
      if (verdict !== "unknown") setBoundedMapEntry(watchPlayerMovieCache, key, { ok, timestamp: Date.now() }, 1000);
      return ok;
    }
    clearTimeout(timeout);
    // 401/403 da página é recusa de acesso/assinatura, não ausência:
    // não cacheia negativo (presença não some por recusa).
    if (res.status !== 429 && res.status !== 401 && res.status !== 403 && res.status < 500) {
      setBoundedMapEntry(watchPlayerMovieCache, key, { ok: false, timestamp: Date.now() }, 1000);
    }
    return false;
  } catch {
    return false;
  }
}
