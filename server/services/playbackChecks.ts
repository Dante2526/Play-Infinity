// Checks de disponibilidade VIP Player / WatchPlayer extraídos de
// encontreiLookup.ts (refatoração Fase 2, sem mudança de comportamento).
import { readTextWithCap } from "../utils/httpSecurity";
import { createSharedFileCache } from "./sharedFileCache";
import { isWatchProxyEntryUrl, parseWatchHlsToken } from "./watchHlsProxy";

// Checks assentados são compartilhados entre workers (só o booleano +
// TTL da entrada — nunca HTML/cookie/token da sonda); deduplicação
// in-flight segue local por worker (Promise não se compartilha).
// encontreiLookup re-exporta as funções para preservar imports existentes.

// Cache de temporadas verificadas no VIP Player (TTL 30 min positivo / 5 min negativo) + deduplicação in-flight
const vipSeasonInFlight = new Map<string, Promise<boolean | null>>();
const vipMovieInFlight = new Map<string, Promise<boolean | null>>();
const watchPlayerMovieInFlight = new Map<string, Promise<boolean | null>>();
// Teto rígido: chave é tmdbId enumerável pelo cliente; sem teto o cache
// crescia até o OOM do worker (só expiração preguiçosa não poda).
const VIP_SEASON_TTL = 30 * 60 * 1000;
const VIP_NEGATIVE_TTL = 5 * 60 * 1000;
const checkShared = createSharedFileCache<boolean>({
  name: "playback-checks-cache.json",
  maxEntries: 3000,
  validate: (value): value is boolean => typeof value === "boolean",
});
const vipSeasonKey = (tmdb: string | number, season: string | number) => `vip-season:${tmdb}:${season}`;
const vipMovieKey = (tmdb: string | number) => `vip-movie:${tmdb}`;
const watchMovieKey = (tmdb: string | number) => `watch-movie:${tmdb}`;
/** Grava só veredito assentado (true/false provado) com o TTL do sinal. */
function recordCheck(key: string, ok: boolean, positiveTtl: number, negativeTtl: number): void {
  checkShared.set(key, ok, Date.now() + (ok ? positiveTtl : negativeTtl));
}

/** Peek somente-leitura: true/false só com check fresco em cache; null = sem evidência (nunca faz fetch).
 * O TTL positivo/negativo já vai na expiração da entrada compartilhada. */
function peekCheck(key: string): boolean | null {
  const cached = checkShared.get(key);
  return typeof cached === "boolean" ? cached : null;
}

/** VIP já verificado (temporada, episódio 1) sem rede nova; null = desconhecido.
 * Prova SÓ o E1 da temporada — não usar como listed de outro episódio (B1). */
export function peekVipSeasonCheck(tmdb: string | number, season: string | number): boolean | null {
  return peekCheck(vipSeasonKey(tmdb, season));
}

/** VIP filme já verificado sem rede nova; null = desconhecido. */
export function peekVipMovieCheck(tmdb: string | number): boolean | null {
  return peekCheck(vipMovieKey(tmdb));
}

/** WatchPlayer filme já verificado sem rede nova; null = desconhecido. */
export function peekWatchPlayerMovieCheck(tmdb: string | number): boolean | null {
  // checkWatchPlayerMovie usa VIP_SEASON_TTL pra positivo e negativo.
  return peekCheck(watchMovieKey(tmdb));
}

/**
 * Check VIP tri-state: true/false só com prova; null = inconclusivo
 * (401/403 é recusa de acesso/assinatura, 429/5xx/timeout é transitório
 * — nenhum deles prova ausência, então nenhum cacheia negativo; antes
 * 403 cacheava ok:false por 5min e escondia título vivo do seletor).
 */
async function checkVipState(
  inFlight: Map<string, Promise<boolean | null>>,
  key: string,
  path: string,
  timeoutMs: number,
): Promise<boolean | null> {
  const cached = checkShared.get(key);
  if (typeof cached === "boolean") {
    return cached;
  }
  const existing = inFlight.get(key);
  if (existing) return existing;

  const job = (async (): Promise<boolean | null> => {
    try {
      const port = process.env.PORT || 3000;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`http://localhost:${port}${path}`, { signal: controller.signal });
        if (!res.ok) {
          if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
            return null; // inconclusivo: não cacheia ausência
          }
          recordCheck(key, false, VIP_SEASON_TTL, VIP_NEGATIVE_TTL);
          return false;
        }
        const { text: html, exceeded: htmlExceeded } = await readTextWithCap(res, 1024 * 1024);
        if (htmlExceeded) return null;
        const ok = html.includes("var hlsUrl =") || html.includes("embedplayer") || html.includes("master.m3u8");
        recordCheck(key, ok, VIP_SEASON_TTL, VIP_NEGATIVE_TTL);
        return ok;
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return null; // transitório (timeout/rede): não cacheia ausência
    }
  })().finally(() => {
    if (inFlight.get(key) === job) inFlight.delete(key);
  });

  inFlight.set(key, job);
  return job;
}

export function checkVipSeasonState(
  tmdb: string | number,
  season: string | number
): Promise<boolean | null> {
  return checkVipState(
    vipSeasonInFlight, vipSeasonKey(tmdb, season),
    `/api/myembed-stream?id=${tmdb}&type=tv&s=${season}&e=1`, 2500,
  );
}

export async function checkVipSeason(
  tmdb: string | number,
  season: string | number
): Promise<boolean> {
  return (await checkVipSeasonState(tmdb, season)) === true;
}

export function checkVipMovieState(
  tmdb: string | number
): Promise<boolean | null> {
  return checkVipState(
    vipMovieInFlight, vipMovieKey(tmdb),
    `/api/myembed-stream?id=${tmdb}&type=movie`, 3500,
  );
}

export async function checkVipMovie(
  tmdb: string | number
): Promise<boolean> {
  return (await checkVipMovieState(tmdb)) === true;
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
const WATCH_STREAM_URL_RE = /url\s*:\s*["'](\/api\/watch-hls\?[^"']+|https?:\\\/\\\/[^"']+|https?:\/\/[^"']+)["']/i;

/** A página carrega uma URL de stream do player? (estrutura, não texto solto) */
export function watchPlayerHtmlHasStreamUrl(html: string): boolean {
  return Boolean(html && WATCH_STREAM_URL_RE.test(html));
}

/**
 * Página de ausência/login do WatchPlayer — só decide quando NÃO há URL
 * de stream na página. Frase solta ("série não encontrada", "404" num
 * script/id) numa página que carrega o player NÃO prova ausência: quem
 * decide é o veredito do stream (playlist 404/410 = dead, transitório =
 * unknown). Sem stream, a frase é só o rótulo do motivo — a ausência já
 * está provada pela falta da URL.
 */
export function isWatchPlayerUnavailablePage(content: string, url: string, status: number): boolean {
  if (status === 404 || status === 410) return true;
  if (status >= 400) return false; // 401/403/429/5xx: inconclusivo, não ausência
  if (watchPlayerHtmlHasStreamUrl(content || "")) return false;
  const lowerUrl = (url || "").toLowerCase();
  if (lowerUrl.includes("/login") || lowerUrl.includes("/admin") || lowerUrl.includes("/painel")) return true;
  const lower = (content || "").toLowerCase();
  return (
    lower.includes("login-card") ||
    lower.includes("login-page") ||
    lower.includes("entrar • myplayer") ||
    lower.includes("painel administrativo") ||
    (lower.includes("myplayer") && (lower.includes("bem-vindo") || lower.includes("bem vindo"))) ||
    lower.includes("série não encontrada") ||
    lower.includes("serie não encontrada") ||
    lower.includes("filme não encontrado") ||
    lower.includes("acesso protegido por sessão segura")
  );
}

export async function verifyWatchPlayerHtmlStreamVerdict(
  html: string,
  timeoutMs = 2200,
  opts: { proxyOrigin?: string; fetchImpl?: typeof fetch } = {}
): Promise<WatchPlayerStreamVerdict> {
  if (!html) return "dead";
  // Sem o pré-filtro por substring ("404"/"não encontrado" em qualquer
  // lugar da página): ele matava página viva cujo script/id continha a
  // frase. Estrutura manda — sem URL de stream é dead; com URL, o
  // status/corpo da playlist decide (404/410 dead, transitório unknown).
  // O HTML que o playback-health busca já vem REESCRITO: a URL assinada
  // virou token relativo (/api/watch-hls?tok=...). O regex antigo só
  // aceitava URL absoluta, então todo Watch provado caía em "dead" e a
  // presença era apagada. Token relativo prova pelo caminho do proxy
  // (proxyOrigin local) ou, sem origem, pelo upstream dentro do token
  // autêntico — a assinatura nunca sai daqui (sem log, sem retorno).
  const match = html.match(WATCH_STREAM_URL_RE);
  if (!match || !match[1]) return "dead";
  const found = match[1].replace(/\\\//g, "/").trim();

  let streamUrl = found;
  let referer = "https://v2.watchplay.shop/";
  let isHls = /\.m3u8(\?|$)/i.test(found);
  if (found.startsWith("/api/watch-hls?")) {
    const params = new URLSearchParams(found.slice(found.indexOf("?") + 1));
    const tok = params.get("tok");
    const entry = params.get("u");
    if (tok) {
      const payload = parseWatchHlsToken(tok);
      // Token inválido/expirado no HTML recém-buscado é inconclusivo
      // (bug nosso ou relógio), não prova de morte do título.
      if (!payload) return "unknown";
      isHls = /\.m3u8(\?|$)/i.test(payload.u);
      if (opts.proxyOrigin) {
        try {
          const viaProxy = new URL(found, opts.proxyOrigin);
          if (viaProxy.pathname !== "/api/watch-hls") return "unknown";
          streamUrl = viaProxy.toString();
        } catch {
          return "unknown";
        }
      } else {
        streamUrl = payload.u;
        if (payload.p) referer = payload.p;
      }
    } else if (entry && isWatchProxyEntryUrl(entry)) {
      isHls = /\.m3u8(\?|$)/i.test(entry);
      if (opts.proxyOrigin) {
        try {
          const viaProxy = new URL(found, opts.proxyOrigin);
          if (viaProxy.pathname !== "/api/watch-hls") return "unknown";
          streamUrl = viaProxy.toString();
        } catch {
          return "unknown";
        }
      } else {
        streamUrl = entry;
      }
    } else {
      return "unknown";
    }
  } else if (!/^https?:\/\//i.test(streamUrl)) {
    return "dead";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const fetchFn = opts.fetchImpl || fetch;
    const res = await fetchFn(streamUrl, {
      method: "GET",
      headers: {
        "Referer": referer,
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

/**
 * Tri-state do filme no WatchPlayer: null = inconclusivo (unknown do
 * verdict, 401/403/429/5xx/timeout da página) — quem consome presença
 * não pode tratar null como ausência. O wrapper booleano preserva os
 * consumidores atuais (encontrei/deadSource), que só distinguem
 * confirmado de resto.
 */
export async function checkWatchPlayerMovieState(
  tmdb: string | number
): Promise<boolean | null> {
  const key = watchMovieKey(tmdb);
  const cached = checkShared.get(key);
  if (typeof cached === "boolean") {
    return cached;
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

export async function checkWatchPlayerMovie(
  tmdb: string | number
): Promise<boolean> {
  return (await checkWatchPlayerMovieState(tmdb)) === true;
}

async function checkWatchPlayerMovieUncached(
  key: string,
  tmdb: string | number
): Promise<boolean | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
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
        if (textExceeded) return null;
        const verdict = await verifyWatchPlayerHtmlStreamVerdict(text, 2200);
        // Unknown (recusa/timeout de CDN) não cacheia ausência nem
        // colapsa em false: presença não some por inconclusivo.
        if (verdict === "unknown") return null;
        const ok = verdict === "live";
        recordCheck(key, ok, VIP_SEASON_TTL, VIP_SEASON_TTL);
        return ok;
      }
      // 401/403 da página é recusa de acesso/assinatura, não ausência:
      // não cacheia negativo (presença não some por recusa).
      if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
        return null;
      }
      recordCheck(key, false, VIP_SEASON_TTL, VIP_SEASON_TTL);
      return false;
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return null;
  }
}
