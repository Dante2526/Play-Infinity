/**
 * Vidsrc Routes — Stream URL decifrado + proxy de segmentos com CORS
 *
 * Arquitetura:
 * 1. /api/vidsrc-stream?tmdb=X&season=Y&episode=Z
 *    - vs_src.php → cloudorchestranova → playerUrl → streamBase
 *    - API + &stream_urls → encrypted stream_urls + WASM URL
 *    - WASM decrypt → 3 m3u8 URLs
 *    - generate.php → token (VPS IP)
 *    - Fetch master.m3u8 → rewrite URLs to go through proxy
 *    - Return rewritten m3u8 (hls.js loads this)
 *
 * 2. /api/vidsrc-proxy?url=BASE64
 *    - Generic proxy for comityofcognomen.site
 *    - If m3u8: rewrite URLs inside to also go through proxy
 *    - If segment: proxy bytes with CORS * + Range support
 *    - All requests use VPS IP (token IP-bound to VPS)
 */
import { Router } from "express";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";

const router = Router();
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Origin, Accept, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
};

// Whitelist dinâmica de domínios que o proxy pode acessar
const allowedHostsSet = new Set<string>([
  "comityofcognomen.site",
  "data.vidsrc.sh",
  "vidsrc.sh",
  "cloudorchestranova.com",
]);

function isAllowedVidsrcHost(hostname: string): boolean {
  if (allowedHostsSet.has(hostname)) return true;
  // Bloqueia IPs privados/locais (anti-SSRF)
  if (
    hostname === "localhost" ||
    hostname.startsWith("127.") ||
    hostname.startsWith("10.") ||
    hostname.startsWith("192.168.") ||
    hostname.startsWith("172.16.") ||
    hostname.startsWith("169.254.")
  ) {
    return false;
  }
  // Permite domínios de streaming da infraestrutura do vidsrc
  return (
    hostname.endsWith(".site") ||
    hostname.endsWith(".space") ||
    hostname.endsWith(".online") ||
    hostname.endsWith(".top") ||
    hostname.endsWith(".sh") ||
    hostname.endsWith("cloudorchestranova.com") ||
    hostname.endsWith("vidsrc.sh")
  );
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ===== Cache em memória (5 min) =====
// Guarda também o token usado: se o proxy provar que ele morreu
// (401/403/404/410), as playlists cacheadas com ele saem junto — senão o
// reload do player recebe a mesma playlist com token morto por 5 min.
const streamCache = new Map<string, { m3u8: string; expires: number; token?: string }>();
const STREAM_CACHE_TTL = 5 * 60 * 1000;
// Cache negativo curto (≤60s) só pra transitório (429/5xx) da resolução.
const streamNegativeCache = new Map<string, { message: string; expires: number }>();

/** Status que provam token/arquivo morto: invalidar cache, nunca reusar. */
export function isVidsrcTokenInvalidStatus(status: number | undefined | null): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/** TTL do cache negativo Vidsrc: só 429/5xx, sempre ≤60s. */
export function vidsrcNegativeCacheTtlMs(status: number | undefined | null, requestedMs = 20000): number {
  const transient = status === 429 || (typeof status === "number" && status >= 500 && status <= 599);
  return transient ? Math.max(0, Math.min(60000, requestedMs)) : 0;
}

/** exp (ms) do JWT, ou null se não der pra ler. Não verifica assinatura. */
export function vidsrcTokenExpiresAtMs(token: string): number | null {
  try {
    const payload = String(token || "").split(".")[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof json?.exp === "number" && Number.isFinite(json.exp) ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Token utilizável agora: JWT com exp legível precisa estar no futuro
 * (com folga); sem exp legível, vale o TTL do nosso cache. Token expirado
 * NUNCA volta como válido — nem em 429, nem em falha de rede.
 */
export function isVidsrcTokenUsable(token: string, nowMs = Date.now(), skewMs = 60000): boolean {
  if (!token || !token.startsWith("eyJ")) return false;
  const expiresAt = vidsrcTokenExpiresAtMs(token);
  return expiresAt === null || expiresAt > nowMs + skewMs;
}

/** Expiração do cache do token: min(2h, exp do JWT − folga). */
export function vidsrcTokenCacheExpiryMs(token: string, nowMs = Date.now()): number {
  const cap = nowMs + 2 * 60 * 60 * 1000;
  const expiresAt = vidsrcTokenExpiresAtMs(token);
  return expiresAt === null ? cap : Math.min(cap, expiresAt - 60000);
}

/**
 * Invalida token + playlists que o usam quando o upstream prova que ele
 * morreu. Retorna quantas playlists saíram. Status fora de
 * 401/403/404/410 não invalida nada.
 */
export function invalidateVidsrcCachesForToken(token: string, status: number): number {
  if (!token || !isVidsrcTokenInvalidStatus(status)) return 0;
  for (const [origin, entry] of tokenCache.entries()) {
    if (entry.token === token) tokenCache.delete(origin);
  }
  let removed = 0;
  for (const [key, entry] of streamCache.entries()) {
    if (entry.token === token) { streamCache.delete(key); removed++; }
  }
  return removed;
}

// ===== Cache de Tokens de Autorização por Origin (evita erro 429 Too Many Requests) =====
const tokenCache = new Map<string, { token: string; expires: number }>();
const tokenInflight = new Map<string, { promise: Promise<string>; force: boolean }>();

async function fetchOriginToken(origin: string): Promise<string> {
  const cached = tokenCache.get(origin);
  // Tenta obter novo token com retry e tratamento de 429
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await fetch(`${origin}/generate.php`, { signal: AbortSignal.timeout(15000),
        headers: { "User-Agent": UA },
      });
      const text = (await resp.text()).trim();

      if (resp.ok && isVidsrcTokenUsable(text)) {
        tokenCache.set(origin, { token: text, expires: vidsrcTokenCacheExpiryMs(text) });
        return text;
      }

      if (resp.status === 429 && cached && cached.expires > Date.now() && isVidsrcTokenUsable(cached.token)) {
        console.warn(`[vidsrc] 429 Too Many Requests em ${origin}/generate.php. Reutilizando token em cache.`);
        return cached.token;
      }
    } catch (err: any) {
      console.warn(`[vidsrc] Falha ao obter token de ${origin} (tentativa ${attempt}):`, err.message);
    }

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  // Só reusa o cache se ele ainda estiver válido de verdade; token expirado
  // retornado como válido só gera 401/403 em cascata no player.
  if (cached && cached.expires > Date.now() && isVidsrcTokenUsable(cached.token)) {
    return cached.token;
  }
  if (cached) tokenCache.delete(origin);

  throw new Error(`Falha ao obter token de autorização de ${origin}`);
}

async function getOriginToken(origin: string, force = false): Promise<string> {
  const cached = tokenCache.get(origin);
  if (!force && cached && cached.expires > Date.now() && isVidsrcTokenUsable(cached.token)) {
    return cached.token;
  }
  const pending = tokenInflight.get(origin);
  if (pending) {
    if (!force || pending.force) return pending.promise;
    // Force durante job comum: encadeia um fetch novo ao fim dele, em vez
    // de retornar o job em voo (que pode trazer o token que acabou de morrer).
    return pending.promise.then(
      () => getOriginToken(origin, true),
      () => getOriginToken(origin, true),
    );
  }
  if (force) tokenCache.delete(origin);
  const promise = fetchOriginToken(origin).finally(() => {
    if (tokenInflight.get(origin)?.promise === promise) tokenInflight.delete(origin);
  });
  tokenInflight.set(origin, { promise, force });
  return promise;
}

// ===== Função: cadeia completa de decrypt =====
async function getRewrittenM3u8(tmdb: string, season: string, episode: string): Promise<string> {
  const cacheKey = `${tmdb}:${season}:${episode}`;
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.m3u8;
  const negative = streamNegativeCache.get(cacheKey);
  if (negative && negative.expires > Date.now()) throw new Error(negative.message);
  if (negative) streamNegativeCache.delete(cacheKey);
  try {
    return await resolveRewrittenM3u8(tmdb, season, episode, cacheKey);
  } catch (err: any) {
    const status = typeof err?.status === "number" ? err.status : null;
    // Falha prova que a entrada (vencida) não serve mais; transitório
    // 429/5xx ganha negativo curto pra não repetir a cadeia inteira a
    // cada retry do player.
    if (isVidsrcTokenInvalidStatus(status)) streamCache.delete(cacheKey);
    const ttl = vidsrcNegativeCacheTtlMs(status);
    if (ttl > 0) {
      if (streamNegativeCache.size >= 500) streamNegativeCache.delete(streamNegativeCache.keys().next().value!);
      streamNegativeCache.set(cacheKey, { message: String(err?.message || "vidsrc indisponível"), expires: Date.now() + ttl });
    }
    throw err;
  }
}

async function resolveRewrittenM3u8(tmdb: string, season: string, episode: string, cacheKey: string): Promise<string> {

  // 1. vs_src.php
  const r1 = await fetch(`https://vidsrc.sh/vs_src.php?type=tv&id=${tmdb}&season=${season}&episode=${episode}`, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" } });
  if (!r1.ok) throw Object.assign(new Error(`vs_src.php retornou ${r1.status}`), { status: r1.status });
  const d1 = await r1.json();
  const cloudUrl = d1.src;
  if (!cloudUrl || typeof cloudUrl !== "string") throw new Error("vs_src.php sem src");

  // 2. cloudorchestranova shell → playerUrl
  const r2 = await fetch(cloudUrl, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" } });
  if (!r2.ok) throw Object.assign(new Error(`cloud shell retornou ${r2.status}`), { status: r2.status });
  const h2 = await r2.text();
  const pm = h2.match(/"playerUrl":"([^"]+)"/);
  if (!pm) throw new Error("playerUrl not found");
  const playerUrl = "https://cloudorchestranova.com" + pm[1].replace(/\\u0026/g, "&");

  // 3. player page → streamBase (PRECISA de Referer do cloudUrl!)
  const r3 = await fetch(playerUrl, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: cloudUrl } });
  if (!r3.ok) throw Object.assign(new Error(`player page retornou ${r3.status}`), { status: r3.status });
  const h3 = await r3.text();
  const sbm = h3.match(/"streamBase":"([^"]+)"/);
  if (!sbm) throw new Error("streamBase not found");
  const streamBase = sbm[1].replace(/\\u0026/g, "&");

  // 4. API + &stream_urls → encrypted + WASM
  const streamApiUrl = `${streamBase}&season=${season}&episode=${episode}&stream_urls`;
  const r4 = await fetch(streamApiUrl, { signal: AbortSignal.timeout(15000),
    headers: { "User-Agent": UA, Accept: "application/json" },
  });
  if (!r4.ok) throw Object.assign(new Error(`stream API retornou ${r4.status}`), { status: r4.status });
  const d4 = await r4.json();
  if (!d4.data?.stream_urls || !d4.vs?.wasm_url) throw new Error("no stream_urls");

  // 5. WASM decrypt
  const enc = Buffer.from(d4.data.stream_urls, "base64");
  const wasmResp = await fetch(d4.vs.wasm_url, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA } });
  if (!wasmResp.ok) throw Object.assign(new Error(`WASM retornou ${wasmResp.status}`), { status: wasmResp.status });
  const wasmBuf = await wasmResp.arrayBuffer();
  const mod = await WebAssembly.compile(wasmBuf);
  const inst = await WebAssembly.instantiate(mod, {});
  const ptr = (inst.exports as any).alloc(enc.length);
  new Uint8Array((inst.exports as any).memory.buffer, ptr, enc.length).set(enc);
  const outLen = (inst.exports as any).decrypt(ptr, enc.length);
  const txt = new TextDecoder().decode(
    new Uint8Array((inst.exports as any).memory.buffer, ptr + 12, outLen)
  );
  const urls = txt.split("\n").filter((s) => s.trim());
  if (!urls.length) throw new Error("no decrypted URLs");

  // Registra os hosts descriptografados na whitelist dinâmica
  for (const u of urls) {
    try {
      allowedHostsSet.add(new URL(u).hostname);
    } catch {}
  }

  // 6. Token com cache e proteção anti-429
  const origin = new URL(urls[0]).origin;
  let token = await getOriginToken(origin);

  // 7. Fetch master.m3u8 (VPS IP + token). Token provado morto
  // (401/403/404/410): invalida token+playlists dele e tenta UMA vez com
  // token forçado novo, em vez de devolver o erro com o cache envenenado.
  let masterUrl = "";
  let r5: Response | undefined;
  let masterM3u8 = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    masterUrl = urls[0] + (urls[0].includes("?") ? "&" : "?") + "token=" + token;
    r5 = await fetch(masterUrl, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: "https://cloudorchestranova.com/" } });
    masterM3u8 = await r5.text();
    if (r5.ok || attempt === 1 || !isVidsrcTokenInvalidStatus(r5.status)) break;
    invalidateVidsrcCachesForToken(token, r5.status);
    token = await getOriginToken(origin, true);
  }
  // NUNCA reescrever/cachear falha: 401/403/429 ou página de erro viraria
  // "playlist" inválida servida a todos por 5 min, mesmo após o upstream voltar.
  if (!r5!.ok) {
    if (isVidsrcTokenInvalidStatus(r5!.status)) invalidateVidsrcCachesForToken(token, r5!.status);
    throw Object.assign(new Error(`master.m3u8 retornou ${r5!.status}`), { status: r5!.status });
  }
  if (!isValidM3u8Text(masterM3u8)) throw new Error("master.m3u8 inválido (sem #EXTM3U)");

  // 8. Rewrite m3u8 — todas URLs apontam pra /api/vidsrc-proxy, resolvidas
  // contra a URL real da playlist (não contra a origem).
  const rewritten = rewriteM3u8(masterM3u8, r5!.url || masterUrl, token);

  // Cache só de playlist válida
  streamNegativeCache.delete(cacheKey);
  streamCache.set(cacheKey, { m3u8: rewritten, expires: Date.now() + STREAM_CACHE_TTL, token });
  console.log(`[vidsrc] OK: tmdb=${tmdb} s${season}e${episode} → ${urls.length} URLs, token OK`);

  return rewritten;
}

/**
 * Uma playlist HLS válida começa com #EXTM3U (RFC 8216; tolera BOM e
 * whitespace inicial). Página de erro 401/403/429, HTML ou JSON nunca é
 * playlist — reescrever/cachear isso quebrava o episódio para todos os
 * usuários até o TTL do cache expirar.
 */
export function isValidM3u8Text(text: string): boolean {
  return typeof text === "string" && text.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

// ===== Rewrite m3u8: troca URLs internas por proxy URLs =====
/**
 * Resolve cada URI contra a URL REAL da playlist (new URL(uri, playlistUrl)):
 * relativo ("720p/index.m3u8"), "../seg.ts", "/absoluto" e "//cdn/..." saem
 * certos. Antes resolvia contra a ORIGEM (origin + "/" + uri), então playlist
 * em /hls/abc/master.m3u8 referenciando "720p/index.m3u8" virava
 * /720p/index.m3u8 (404) em vez de /hls/abc/720p/index.m3u8.
 */
export function rewriteM3u8(m3u8Text: string, playlistUrl: string, token: string): string {
  const toProxyUrl = (uri: string): string => {
    if (/^(data|blob):/i.test(uri)) return uri;
    const full = new URL(uri, playlistUrl);
    if (token && !full.searchParams.has("token")) {
      full.searchParams.set("token", token);
    }
    return `/api/vidsrc-proxy?url=${encodeURIComponent(Buffer.from(full.toString()).toString("base64"))}`;
  };

  return m3u8Text.split("\n").map((rawLine) => {
    const line = rawLine.trim();
    if (!line) return line;
    if (line.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/gi, (_m, uri) => {
        try {
          return `URI="${toProxyUrl(uri)}"`;
        } catch {
          return `URI="${uri}"`;
        }
      });
    }
    try {
      return toProxyUrl(line);
    } catch {
      return line;
    }
  }).join("\n");
}

// ===== Endpoint: stream m3u8 reescrita =====
router.get("/api/vidsrc-stream", async (req, res) => {
  try {
    res.setHeader(CORS["Access-Control-Allow-Origin"] as string, "*");
    const tmdb = (req.query.tmdb as string) || "126027";
    const season = (req.query.season as string) || "1";
    let episode = (req.query.episode as string) || "1";

  if (parseInt(episode) > 50) {
    try {
      const tmdbRes = await fetch(
        `https://api.themoviedb.org/3/tv/${tmdb}/season/${season}?api_key=${process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY}&language=pt-BR`,
        { signal: AbortSignal.timeout(8000) }
      );
      const tmdbData = await tmdbRes.json();
      if (tmdbData.episodes) {
        const idx = tmdbData.episodes.findIndex((ep: any) => ep.episode_number === parseInt(episode));
        if (idx >= 0) episode = String(idx + 1);
      }
    } catch(err) {}
  }

    console.log(`[vidsrc-stream] tmdb=${tmdb} s${season}e${episode}`);
    const m3u8 = await getRewrittenM3u8(tmdb, season, episode);

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    return res.send(m3u8);
  } catch (err: any) {
    console.error("[vidsrc-stream] Error:", err.message);
    return res.status(502).json({ error: err.message });
  }
});

// ===== Endpoint: proxy de sub-playlists e segmentos =====
router.get("/api/vidsrc-proxy", async (req, res) => {
  try {
    const encodedUrl = req.query.url as string;
    if (!encodedUrl) return res.status(400).json({ error: "url parameter required" });

    const targetUrl = Buffer.from(encodedUrl, "base64").toString("utf-8");
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return res.status(400).json({ error: "invalid url" });
    }

    // Whitelist check
    if (!isAllowedVidsrcHost(parsed.hostname)) {
      console.warn(`[vidsrc-proxy] Host não permitido: ${parsed.hostname}`);
      return res.status(403).json({ error: "host not allowed" });
    }

    // Headers pra upstream
    const headers: Record<string, string> = {
      "User-Agent": UA,
      Referer: "https://cloudorchestranova.com/",
    };

    // Range support (pra seek/scrubber)
    if (req.headers.range) {
      headers["Range"] = req.headers.range as string;
    }

    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = (ms: number) => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => controller.abort(), ms);
    };
    armTimeout(15000);
    req.once("close", () => { clearTimeout(timeoutId); controller.abort(); });

    const upstream = await fetch(targetUrl, { signal: controller.signal, headers });
    if (!upstream.ok && upstream.status !== 206) {
      clearTimeout(timeoutId);
      // Token morto provado: sai do cache junto com as playlists que o
      // usam, pro próximo load do player resolver com token novo.
      invalidateVidsrcCachesForToken(parsed.searchParams.get("token") || "", upstream.status);
      return res.status(upstream.status).json({ error: `upstream ${upstream.status}` });
    }

    const contentType = upstream.headers.get("content-type") || "";

    // CORS
    for (const [k, v] of Object.entries(CORS)) {
      res.setHeader(k, v);
    }

    // Pass through content headers (sem content-length para evitar ERR_CONTENT_LENGTH_MISMATCH em cortes de conexão)
    for (const h of ["content-type", "content-range", "accept-ranges"]) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }

    // Se for m3u8 (playlist), rewrite URLs
    if (contentType.includes("mpegurl") || contentType.includes("m3u8") || targetUrl.includes(".m3u8")) {
      armTimeout(12000);
      const text = await upstream.text();
      clearTimeout(timeoutId);
      if (!isValidM3u8Text(text)) {
        return res.status(502).json({ error: "upstream playlist inválida (sem #EXTM3U)" });
      }
      // Resolve relativos contra a URL real desta playlist; token vem da query
      const token = parsed.searchParams.get("token") || "";
      const rewritten = rewriteM3u8(text, upstream.url || targetUrl, token);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      return res.send(rewritten);
    }

    // Senão: segmento binário — proxy streaming direto sem alocar todo o arquivo na RAM da VPS
    res.status(upstream.status);
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("X-Accel-Buffering", "no");
    if (!upstream.headers.get("content-type")) {
      res.setHeader("Content-Type", "video/mp2t");
    }
    if (!upstream.body) {
      clearTimeout(timeoutId);
      return res.end();
    }
    clearTimeout(timeoutId);
    // Idle-timeout só enquanto espera bytes do upstream (reader.read),
    // nunca no drain de um cliente lento — padrão MixDrop. Com
    // pipe()+timer por 'data', backpressure pausava a origem e o timer
    // matava um segmento saudável.
    const reader = upstream.body.getReader();
    const client = new AbortController();
    const onClose = () => { if (!client.signal.aborted) client.abort(); controller.abort(); };
    res.once("close", onClose);
    try {
      const { once } = (await import("node:events")) as any;
      while (!client.signal.aborted) {
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              idleTimer = setTimeout(() => {
                reject(new Error("upstream parado"));
                controller.abort();
              }, 15000);
            }),
          ]);
        } finally { clearTimeout(idleTimer); }
        if (chunk.done) { res.end(); return; }
        if (!chunk.value.byteLength) continue;
        if (!res.write(chunk.value)) await once(res, "drain", { signal: client.signal });
      }
    } catch {
      controller.abort();
      if (!client.signal.aborted && !res.writableEnded) {
        if (upstream.status === 206) res.destroy();
        else res.end();
      }
    } finally {
      res.off("close", onClose);
      void reader.cancel().catch(() => {});
    }
    return;
  } catch (err: any) {
    console.error("[vidsrc-proxy] Error:", err.message);
    return res.status(502).json({ error: err.message });
  }
});

// ===== Endpoint: player HTML (iframe + hls.js + postMessage) =====
// Mesmo padrão do /api/native-player: NetflixPlayerSkin comunica via postMessage
router.get("/api/vidsrc-player", async (req, res) => {
  const tmdb = (req.query.tmdb as string) || "126027";
  const season = (req.query.season as string) || "1";
  let episode = (req.query.episode as string) || "1";

  if (parseInt(episode) > 50) {
    try {
      const tmdbRes = await fetch(
        `https://api.themoviedb.org/3/tv/${tmdb}/season/${season}?api_key=${process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY}&language=pt-BR`,
        { signal: AbortSignal.timeout(8000) }
      );
      const tmdbData = await tmdbRes.json();
      if (tmdbData.episodes) {
        const idx = tmdbData.episodes.findIndex((ep: any) => ep.episode_number === parseInt(episode));
        if (idx >= 0) episode = String(idx + 1);
      }
    } catch(err) {}
  }

  const rawT = Number(req.query.t);
  const initialTime = Number.isFinite(rawT) && rawT > 0 ? rawT : 0;
  const streamUrl = `/api/vidsrc-stream?tmdb=${tmdb}&season=${season}&episode=${episode}`;

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<meta name="referrer" content="no-referrer">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  html,body { width:100%; height:100%; background:#000; overflow:hidden; }
  video { width:100%; height:100%; object-fit:contain; background:#000; outline:none; }
  #loader { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:#000; }
  .spinner { width:50px; height:50px; border:4px solid rgba(255,255,255,0.1); border-left-color:#E50914; border-radius:50%; animation:spin 1s linear infinite; }
  @keyframes spin { 100% { transform:rotate(360deg); } }
</style>
</head>
<body>
<div id="loader"><div class="spinner"></div></div>
<video id="v" playsinline webkit-playsinline></video>
<script src="/api/byse-hls.js"></script>
<script>
var video=document.getElementById('v'),loader=document.getElementById('loader');
var initialSeek=${initialTime};
var appliedInitial=false;
var hls=null;
var seekPending=false;
${buildPlayerAudioNormalizerScript("video")}
function applySeek(){
  if(!appliedInitial && video && video.readyState>=1 && initialSeek>0){
    appliedInitial=true;
    try{ video.currentTime=initialSeek; }catch(e){}
  }
}
function autoPlay(){
  var p=video.play();
  if(p!==undefined){
    p.then(sendStatus).catch(function(){
      video.muted=true;
      video.play().then(function(){
        try{ window.parent.postMessage({type:'WATCHPLAY_AUTOPLAY_MUTED'},'*'); }catch(e){}
        sendStatus();
      }).catch(function(){});
    });
  }
}
function sendStatus(){
  if(!video)return;
  var bufferedEnd=0;
  if(video.buffered&&video.buffered.length>0){
    bufferedEnd=video.buffered.end(video.buffered.length-1);
  }
  window.parent.postMessage({
    type:'WATCHPLAY_STATUS',
    data:{
      currentTime:video.currentTime||0,
      duration:video.duration||0,
      paused:video.paused,
      buffering:(video.readyState<2 && !(video.duration>0) && !(video.currentTime>0)) || (video.readyState<3 && !video.paused),
      muted:video.muted,
      volume:video.volume,
      buffered:bufferedEnd,
      playbackRate:video.playbackRate||1,
      readyState:video.readyState
    }
  },'*');
}
function initHls(url){
  loader.style.display='none';
  video.addEventListener('loadedmetadata',applySeek);
  video.addEventListener('canplay',applySeek);
  video.addEventListener('play',function(){applySeek();sendStatus();});
  video.addEventListener('pause',sendStatus);
  video.addEventListener('timeupdate',sendStatus);
  video.addEventListener('durationchange',sendStatus);
  video.addEventListener('volumechange',sendStatus);
  video.addEventListener('progress',sendStatus);
  video.addEventListener('playing',sendStatus);
  video.addEventListener('waiting',sendStatus);
  video.addEventListener('ended',function(){window.parent.postMessage({type:'WATCHPLAY_VIDEO_ENDED'},'*');});
  video.addEventListener('error',function(){if(hls)return;window.parent.postMessage({type:'WATCHPLAY_ERROR',reason:'video_error'},'*');});
  setInterval(sendStatus,500);

  if(window.Hls&&window.Hls.isSupported()){
    hls=new window.Hls({
      startPosition:initialSeek>0?initialSeek:-1,
      maxBufferLength:60,
      maxMaxBufferLength:120,
      maxBufferHole:0.5,
      maxSeekHole:2,
      nudgeOffset:0.2,
      backBufferLength:90,
      enableWorker:true,
      lowLatencyMode:false
    });
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.MANIFEST_PARSED,function(){
      applySeek();
      autoPlay();
    });
    var netRetries=0,mediaRetries=0;
    hls.on(window.Hls.Events.FRAG_LOADED,function(){netRetries=0;mediaRetries=0;});
    hls.on(window.Hls.Events.ERROR,function(e,data){
      if(data&&data.fatal){
        // Retry com teto: startLoad/recoverMediaError infinitos prendem o
        // player num token morto sem nunca acionar o fallback do modal.
        if(data.type===window.Hls.ErrorTypes.NETWORK_ERROR&&netRetries<3){netRetries++;setTimeout(function(){try{hls.startLoad();}catch(err){}},Math.min(4000,700*netRetries));}
        else if(data.type===window.Hls.ErrorTypes.MEDIA_ERROR&&mediaRetries<2){mediaRetries++;try{hls.recoverMediaError();}catch(err){window.parent.postMessage({type:'WATCHPLAY_ERROR',reason:'hls_fatal:'+data.type},'*');}}
        else{window.parent.postMessage({type:'WATCHPLAY_ERROR',reason:'hls_fatal:'+data.type},'*');}
      }
    });
    // Fix audio/video desync após seek
    hls.on(window.Hls.Events.BUFFER_APPENDED,function(){
      if(seekPending){
        seekPending=false;
        try{
          // Sincroniza audio com video após fragmento carregado
          if(hls && hls.startLoad){
            hls.startLoad();
          }
        }catch(e){}
      }
    });
  }else if(video.canPlayType('application/vnd.apple.mpegurl')){
    video.src=url;
    video.addEventListener('loadedmetadata',function(){
      applySeek();
      autoPlay();
    });
  }
}
initHls('${streamUrl}');

// Receber comandos da NetflixPlayerSkin
window.addEventListener('message',function(e){
  if (e.source !== window.parent) return;
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                      if (!vid) vid = document.querySelector('video');
                      if (vid) {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (e.data.url) {
                              var track = document.createElement('track');
                              track.id = 'playinfinity-subtitle';
                              track.kind = 'captions';
                              track.label = e.data.label || 'Português (Brasil)';
                              track.srclang = 'pt-BR';
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

  if(!video)return;
  var cmd=e.data;
  if(!cmd||!cmd.type)return;
  try{
    if(cmd.type==='PLAY'||cmd.type==='play'){autoPlay();}
    else if(cmd.type==='PAUSE'||cmd.type==='pause'){video.pause();sendStatus();}
    else if(cmd.type==='TOGGLE_PLAY'||cmd.type==='togglePlay'){
      if(video.paused){
        var p=video.play();
        if(p!==undefined){
          p.then(sendStatus).catch(function(){
            video.muted=true;
            video.play().then(sendStatus).catch(function(){});
          });
        }
      }else{
        video.pause();
        sendStatus();
      }
    }
    else if(cmd.type==='SEEK'||cmd.type==='seek'||cmd.type==='SEEK_ABSOLUTE'||cmd.type==='SEEK_RELATIVE'){
      var target=typeof cmd.time==='number'?cmd.time:cmd.targetTime;
      if(typeof target!=='number'&&typeof cmd.seconds==='number'){target=(video.currentTime||0)+cmd.seconds;}
      if(typeof target==='number'&&!isNaN(target)){
        seekPending=true;
        if(video.readyState>=1){
          video.currentTime=Math.max(0,Math.min(target,(video.duration||99999)));
          if(hls){hls.startLoad();}
          sendStatus();
        }else{
          initialSeek=Math.max(0,target);
          appliedInitial=false;
        }
      }
    }
    else if(cmd.type==='SKIP_INTRO'){
      var sec=Number(cmd.seconds)||85;
      seekPending=true;
      video.currentTime=Math.max(0,Math.min((video.currentTime||0)+sec,(video.duration||99999)-5));
      if(hls){hls.startLoad();}
    }
    else if(cmd.type==='SET_PLAYBACK_RATE'||cmd.type==='setPlaybackRate'){
      video.playbackRate=Number(cmd.rate)||1;
    }
    else if(cmd.type==='SET_VOLUME'&&typeof cmd.volume==='number'){video.volume=Math.max(0,Math.min(1,cmd.volume));video.muted=(cmd.volume===0);}
    else if(cmd.type==='setMuted'||cmd.type==='SET_MUTED'){video.muted=!!cmd.muted;}
    else if(cmd.type==='REQUEST_STATUS'){sendStatus();return;}
    sendStatus();
  }catch(err){}
});
</script>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.send(html);
});

// Cache de verificação de temporada no vidsrc: positivo 30 min, negativo
// só 60s — ausência pode ser transitória e não deve esconder a temporada
// por meia hora.
const vidsrcSeasonCache = new Map<string, { ok: boolean; timestamp: number }>();
const VIDSRC_SEASON_TTL = 30 * 60 * 1000;
const VIDSRC_SEASON_NEGATIVE_TTL = 60 * 1000;

export async function checkVidsrcSeason(
  tmdb: string | number,
  season: string | number
): Promise<boolean> {
  const key = `${tmdb}:${season}`;
  const cached = vidsrcSeasonCache.get(key);
  if (cached && Date.now() - cached.timestamp < (cached.ok ? VIDSRC_SEASON_TTL : VIDSRC_SEASON_NEGATIVE_TTL)) {
    return cached.ok;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);

    const r1 = await fetch(
      `https://vidsrc.sh/vs_src.php?type=tv&id=${tmdb}&season=${season}&episode=1`,
      {
        headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" },
        signal: controller.signal,
      }
    );
    if (!r1.ok) { clearTimeout(timeout); return false; } // erro HTTP transitório não entra no cache negativo
    const d1 = await r1.json();
    if (!d1.src) {
      clearTimeout(timeout);
      vidsrcSeasonCache.set(key, { ok: false, timestamp: Date.now() });
      return false;
    }

    const r2 = await fetch(d1.src, {
      headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" },
      signal: controller.signal,
    });
    if (!r2.ok) { clearTimeout(timeout); return false; }
    const h2 = await r2.text();
    const pm = h2.match(/"playerUrl":"([^"]+)"/);
    if (!pm) {
      clearTimeout(timeout);
      vidsrcSeasonCache.set(key, { ok: false, timestamp: Date.now() });
      return false;
    }
    const playerUrl = "https://cloudorchestranova.com" + pm[1].replace(/\\u0026/g, "&");

    const r3 = await fetch(playerUrl, {
      headers: { "User-Agent": UA, Referer: d1.src },
      signal: controller.signal,
    });
    if (!r3.ok) { clearTimeout(timeout); return false; }
    const h3 = await r3.text();
    const sbm = h3.match(/"streamBase":"([^"]+)"/);
    if (!sbm) {
      clearTimeout(timeout);
      vidsrcSeasonCache.set(key, { ok: false, timestamp: Date.now() });
      return false;
    }
    const streamBase = sbm[1].replace(/\\u0026/g, "&");

    const streamApiUrl = `${streamBase}&season=${season}&episode=1&stream_urls`;
    const r4 = await fetch(streamApiUrl, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!r4.ok) return false;
    const d4 = await r4.json();
    const hasStreams = Boolean(d4.data?.stream_urls);

    vidsrcSeasonCache.set(key, { ok: hasStreams, timestamp: Date.now() });
    return hasStreams;
  } catch {
    return false;
  }
}

export default router;

