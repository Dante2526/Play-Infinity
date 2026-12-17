import express from "express";
import { Readable } from "stream";
import { createHmac, timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import helmet from "helmet";

// NOTA DE OPERAÇÃO (auditoria 2026-12-17): este arquivo NÃO entra no
// payload de deploy (.github/workflows/main.yml), NÃO está no
// ecosystem.config.cjs (só o app principal) e setup-vps.sh/watchdog.sh
// apontam para um proxy.mjs fora do repo. As rotas equivalentes vivem no
// servidor principal (liveStreamProxy + download com ticket). Ele só roda
// se alguém subir manualmente (remote-package.json) — por isso as
// correções abaixo são de contenção: sem RCE, sem SSRF, caches com teto.
// Para fechar o proxy aberto ao subir manualmente, defina
// REMOTE_PROXY_SECRET: aí toda URL precisa de ?sig=HMAC-SHA256(url).

const app = express();
const PORT = process.env.PORT || 8080;

app.use(helmet({
  frameguard: false,
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false
}));

app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: true, limit: '10kb' }));

const liveChunkCache = new Map();
const LIVE_CACHE_MAX = 500;
const MIXDROP_CACHE_MAX = 500;

/** set com teto: purga expirados e despeja os mais antigos (ordem do Map). */
function setBoundedCache(cache, key, value, maxEntries, expiresAtOf) {
  const now = Date.now();
  for (const [k, v] of cache) {
    if (expiresAtOf(v) <= now) cache.delete(k);
  }
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    cache.delete(cache.keys().next().value);
  }
}

function isPrivateIpAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 240;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("::ffff:")) return isPrivateIpAddress(lower.slice(7));
    return /^(fc|fd|fe[89ab])/.test(lower) || lower.startsWith("ff");
  }
  return true;
}

/**
 * Host privado/local de verdade: nome interno, IP literal em qualquer
 * faixa reservada e hostname que RESOLVE para IP privado (DNS rebinding).
 * A versão anterior era só prefixo textual e nem era aplicada em redirect.
 */
async function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").trim();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (!host.includes(".") && !net.isIP(host)) return true;
  if (/\.(local|internal|lan|corp|home|onion|test|example|invalid)$/.test(host)) return true;
  if (host.includes("metadata.google") || host.includes("metadata.aws") || host.includes("metadata.azure")) return true;
  if (/^0x[0-9a-f]+(\.[0-9a-f]+)*$/i.test(host) || /^[0-9]+$/.test(host)) return true;
  if (net.isIP(host)) return isPrivateIpAddress(host);
  try {
    const records = await dns.promises.lookup(host, { all: true, verbatim: true });
    if (!records.length) return true;
    return records.some((r) => isPrivateIpAddress(r.address));
  } catch {
    return true;
  }
}

/** Valida protocolo + host público de uma URL (inicial ou de redirect). */
async function assertPublicHttpUrl(url) {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return !(await isPrivateOrLocalHost(url.hostname));
}

/**
 * fetch com redirects manuais validados hop a hop: nenhum redirect pode
 * apontar para IP privado/metadata (SSRF). Retorna null se bloqueado.
 */
async function fetchWithValidatedRedirects(initialUrl, options = {}, maxRedirects = 5) {
  let current;
  try { current = new URL(initialUrl); } catch { return null; }
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!(await assertPublicHttpUrl(current))) return null;
    const res = await fetch(current.toString(), { ...options, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const location = res.headers.get("location");
    try { await res.body?.cancel(); } catch {}
    if (!location || hop === maxRedirects) return null;
    try { current = new URL(location, current); } catch { return null; }
  }
  return null;
}

/** HMAC opcional (REMOTE_PROXY_SECRET): sem segredo configurado, sem sig. */
function proxySignature(url) {
  const secret = process.env.REMOTE_PROXY_SECRET || "";
  if (!secret) return "";
  return createHmac("sha256", secret).update(String(url)).digest("hex");
}
function hasValidProxySignature(req, url) {
  const expected = proxySignature(url);
  if (!expected) return true;
  const given = String(req.query.sig || "");
  if (given.length !== expected.length) return false;
  try { return timingSafeEqual(Buffer.from(given), Buffer.from(expected)); } catch { return false; }
}
function signedProxyParams(url) {
  const sig = proxySignature(url);
  return sig ? `&sig=${sig}` : "";
}

/** Leitura de texto com teto (manifesto/página de erro, nunca mídia). */
async function readTextWithCap(res, maxBytes = 8 * 1024 * 1024) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new Error("upstream body too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Unpacker Dean Edwards SEM executar código do upstream (mesmo contrato de
 * server/utils/packer.ts). Antes: new Function sobre o HTML de qualquer
 * host que contivesse "mixdrop." no nome = RCE no processo do proxy.
 */
function unpackDeanEdwards(html) {
  const pm = String(html || "").match(
    /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([^']+)'\.split\('\|'\)/
  );
  if (!pm) return "";
  if (pm[1].length > 512 * 1024 || pm[4].length > 256 * 1024) return "";
  let p = pm[1].replace(/\\'/g, "'");
  const a = Number(pm[2]);
  let c = Number(pm[3]);
  const k = pm[4].split("|");
  if (!Number.isFinite(a) || a < 2 || a > 36 || !Number.isFinite(c) || c > 2000) return "";
  while (c--) {
    if (k[c]) p = p.replace(new RegExp(`\\b${c.toString(a)}\\b`, "g"), k[c]);
  }
  return p;
}

/** Host MixDrop de verdade: rótulo registrável exato (não substring). */
function isMixdropHost(hostname) {
  return /^(?:[a-z0-9-]+\.)*(?:mixdrop|mxdrop)\.[a-z]{2,}$/.test(String(hostname || "").toLowerCase());
}

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

app.get("/api/live-stream-proxy", async (req, res) => {
  try {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");

    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }

    const rawUrl = req.query.url;
    if (!rawUrl) return res.status(400).send("URL ausente");

    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return res.status(400).send("Formato de URL invalido");
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return res.status(403).send("Protocolo invalido.");
    }

    if (await isPrivateOrLocalHost(parsed.hostname)) {
      return res.status(403).send("Acesso a IP privado bloqueado.");
    }
    if (!hasValidProxySignature(req, rawUrl.trim())) {
      return res.status(403).send("Assinatura invalida.");
    }

    const isSegment = req.query.is_segment === "true" || rawUrl.includes(".ts") || rawUrl.includes(".m4s") || rawUrl.includes(".mp4");
    const isM3U8Request = rawUrl.includes(".m3u8");
    
    const cached = isM3U8Request ? liveChunkCache.get(rawUrl) : null;
    if (cached && cached.expires > Date.now()) {
      res.setHeader("Content-Type", cached.contentType);
      res.setHeader("Cache-Control", "public, max-age=2, immutable");
      res.setHeader("X-Cache-Status", "HIT-MEMORY");
      return res.send(cached.buffer);
    }

    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept": "*/*",
      "X-Forwarded-For": "177.100.100.1"
    };

    if (req.query.referer) {
      headers["Referer"] = req.query.referer;
    }

    const upstreamRes = await fetchWithValidatedRedirects(rawUrl, {
      headers,
      signal: AbortSignal.timeout(12000)
    });
    if (!upstreamRes) {
      return res.status(403).send("Redirecionamento bloqueado ou falha de proxy");
    }
    const currentUrl = upstreamRes.url || rawUrl;

    if (!upstreamRes.ok) {
      return res.status(upstreamRes.status).send(`Upstream status: ${upstreamRes.status}`);
    }

    const finalUrl = upstreamRes.url || currentUrl;
    const contentType = (upstreamRes.headers.get("content-type") || "").toLowerCase();
    let isM3U8 = req.query.is_manifest === "true" ||
                 rawUrl.includes(".m3u8") || 
                 finalUrl.includes(".m3u8") ||
                 contentType.includes("mpegurl") || 
                 contentType.includes("x-mpegurl") || 
                 contentType.includes("vnd.apple.mpegurl");

    let upstreamText = null;
    if (!isSegment) {
      if (isM3U8 || rawUrl.includes("up.kiwi") || !contentType.includes("mp2t")) {
        upstreamText = await readTextWithCap(upstreamRes);
        if (upstreamText.includes("#EXTM3U")) {
          isM3U8 = true;
        }
      }
    }

    if (isM3U8) {
      const text = upstreamText !== null ? upstreamText : await readTextWithCap(upstreamRes);

      // Validação estrita de M3U8: impede que erros 404 em HTML ou corpos vazios sejam repassados como 200 m3u8
      if (!text.trimStart().startsWith("#EXTM3U") && !text.includes("#EXTM3U")) {
        console.warn(`[live-stream-proxy] Upstream não-m3u8 recebido para ${rawUrl} (size=${text.length})`);
        liveChunkCache.delete(rawUrl);
        return res.status(502).send("Upstream retornou conteúdo inválido (não-m3u8)");
      }

      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=2, immutable");
      
      const isKiwi = rawUrl.includes("up.kiwi") || req.query.kiwi === "true";

      // Remove lixo HTML/PHP warnings anteriores a #EXTM3U que quebram o parser
      let cleanText = text;
      const m3uIdx = cleanText.indexOf("#EXTM3U");
      if (m3uIdx !== -1) {
        cleanText = cleanText.slice(m3uIdx);
      }

      const lines = cleanText.split("\n");
      const filteredLines = [];
      let skipNextLine = false;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        
        if (!trimmed) {
          filteredLines.push(line);
          continue;
        }

        // Descarta avisos HTML inseridos no meio ou fim da playlist
        if (trimmed.startsWith("<") || trimmed.includes("</") || trimmed.includes("WARNING")) {
          continue;
        }

        if (skipNextLine && !trimmed.startsWith("#")) {
          skipNextLine = false;
          continue; 
        }
        skipNextLine = false;

        if (trimmed.startsWith("#EXT-X-STREAM-INF:")) {
          // Permitimos o ABR cair ate 480p em redes instaveis para evitar travamentos
          const resMatch = trimmed.match(/RESOLUTION=\d+x(\d+)/i);
          if (resMatch && parseInt(resMatch[1], 10) < 480) {
            skipNextLine = true;
            continue; 
          }
        }

        filteredLines.push(line);
      }

      let baseReferer = req.query.referer;
      if (!baseReferer) {
        try {
          baseReferer = new URL(finalUrl).origin + "/";
        } catch {
          baseReferer = "";
        }
      }
      const refererParam = baseReferer ? `&referer=${encodeURIComponent(baseReferer)}` : "";
      
      const proto = req.headers["x-forwarded-proto"] || (req.secure ? "https" : "http");
      const host = req.headers["x-forwarded-host"] || req.headers["host"] || "play-infinity.stream";
      const finalProto = (host.includes("play-infinity.stream") || proto === "https") ? "https" : proto;
      const baseUrl = `${finalProto}://${host}`;

      let lastTag = "";
      const mappedLines = filteredLines.map(line => {
        const trimmed = line.trim();
        if (!trimmed) return line;

        if (trimmed.startsWith("#")) {
          lastTag = trimmed.split(":")[0];
          return trimmed.replace(/URI="([^"]+)"/, (match, uri) => {
            try {
              const fullUri = uri.startsWith("http") ? uri : new URL(uri, finalUrl).toString();
              if (fullUri.startsWith("https://") && fullUri.includes("plutotv.net")) return `URI="${fullUri}"`;
              return `URI="${baseUrl}/api/live-stream-proxy?url=${encodeURIComponent(fullUri)}${refererParam}&is_segment=true&kiwi=${isKiwi}${signedProxyParams(fullUri)}"`;
            } catch {
              return `URI="${uri}"`;
            }
          });
        }

        try {
          const fullSegUrl = trimmed.startsWith("http") ? trimmed : new URL(trimmed, finalUrl).toString();
          if (fullSegUrl.startsWith("https://") && fullSegUrl.includes("plutotv.net")) return fullSegUrl;
          const isStreamManifest = lastTag === "#EXT-X-STREAM-INF";
          const segParam = isStreamManifest ? "&is_manifest=true" : "&is_segment=true";
          return `${baseUrl}/api/live-stream-proxy?url=${encodeURIComponent(fullSegUrl)}${refererParam}${segParam}&kiwi=${isKiwi}${signedProxyParams(fullSegUrl)}`;
        } catch {
          return trimmed;
        }
      });
      const rewritten = mappedLines.join("\n");
      
      const rewrittenBuffer = Buffer.from(rewritten, "utf-8");
      if (rewrittenBuffer.length > 0 && rewritten.includes("#EXTM3U")) {
        setBoundedCache(liveChunkCache, rawUrl, {
          buffer: rewrittenBuffer,
          contentType: "application/vnd.apple.mpegurl; charset=utf-8",
          expires: Date.now() + 2500
        }, LIVE_CACHE_MAX, (v) => v.expires);
      }

      return res.send(rewrittenBuffer);
    }

    if (req.query.is_segment !== "true" && (rawUrl.includes("up.kiwi") || contentType.includes("mp2t") || finalUrl.endsWith(".ts"))) {
      // Anti-máscara: se o upstream retornou HTML de erro (Xtream 404 "XC_VM - Debug Mode",
      // página de login, etc.), NÃO gerar manifesto sintético fake — falhar explícito com 502.
      // Sem isso, o proxy cria um m3u8 sintético apontando pra um segmento que também vai falhar,
      // levando o hls.js a um loop de levelParsingError em vez de trocar de servidor.
      if (upstreamText !== null && upstreamText.length > 0 && upstreamText.length < 8000 &&
          !upstreamText.includes("#EXTM3U") && !upstreamText.includes("#EXTINF")) {
        const looksLikeHtml = upstreamText.includes("<html") || upstreamText.includes("<!DOCTYPE") ||
                              upstreamText.includes("XC_VM") || upstreamText.includes("Debug Mode") ||
                              upstreamText.includes("<title>");
        const looksLikeJson = upstreamText.trimStart().startsWith("{") || upstreamText.trimStart().startsWith("[");
        if (looksLikeHtml || looksLikeJson) {
          console.warn(`[live-stream-proxy] Upstream retornou conteúdo não-MPEG-TS em vez de stream contínuo (provável Xtream 404): ${rawUrl} (size=${upstreamText.length})`);
          liveChunkCache.delete(rawUrl);
          return res.status(502).send("Upstream indisponível (Xtream 404 ou página de erro)");
        }
      }

      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=5");
      const EXTINF_SECONDS = 10;
      const seq = Math.floor(Date.now() / 1000 / EXTINF_SECONDS);
      const proto = req.headers["x-forwarded-proto"] || (req.secure ? "https" : "http");
      const host = req.headers["x-forwarded-host"] || req.headers["host"] || "play-infinity.stream";
      const finalProto = (host.includes("play-infinity.stream") || proto === "https") ? "https" : proto;
      const baseUrl = `${finalProto}://${host}`;
      const manifest = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        `#EXT-X-TARGETDURATION:${EXTINF_SECONDS}`,
        `#EXT-X-MEDIA-SEQUENCE:${seq}`,
        `#EXTINF:${EXTINF_SECONDS.toFixed(1)},`,
        `${baseUrl}/api/live-stream-proxy?url=${encodeURIComponent(finalUrl)}&is_segment=true${signedProxyParams(finalUrl)}`
      ].join("\n");
      return res.send(manifest);
    }

    let finalContentType = contentType || "video/MP2T";
    if ((req.query.is_segment === "true" || isSegment) && !contentType.includes("mpegurl")) {
      finalContentType = "video/MP2T";
    }
    res.setHeader("Content-Type", finalContentType);
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");

    if (upstreamText !== null) {
      return res.send(Buffer.from(upstreamText, "utf-8"));
    } else if (upstreamRes.body) {
      const stream = Readable.fromWeb(upstreamRes.body);
      stream._readableState.highWaterMark = 256 * 1024;

      const isContinuousTs = req.query.is_segment === "true" && (rawUrl.includes("up.kiwi") || finalUrl.endsWith(".ts") || contentType.includes("mp2t"));
      let cutoff = null;
      if (isContinuousTs) {
        cutoff = setTimeout(() => {
          try {
            stream.unpipe(res);
            stream.destroy();
            res.end();
          } catch (_) {}
        }, 30000);
      }

      const clearCutoff = () => {
        if (cutoff) {
          clearTimeout(cutoff);
          cutoff = null;
        }
      };

      stream.on("end", clearCutoff);
      stream.on("close", clearCutoff);
      stream.on("error", clearCutoff);
      res.on("close", () => {
        clearCutoff();
        try {
          stream.destroy();
        } catch (_) {}
      });

      // pipe() respeita backpressure (pausa o upstream quando o cliente
      // não drena); write() manual acumulava chunk em memória sem teto.
      stream.pipe(res);
      return;
    } else {
      const buffer = Buffer.from(await upstreamRes.arrayBuffer());
      return res.send(buffer);
    }
  } catch (err) {
    console.warn("[Live Stream Proxy Warning]:", err?.message || err, "URL:", req.query?.url);
    return res.status(502).send("Upstream stream unavailable");
  }
});

// Cache em memória para resolução de links MixDrop na VPS Oracle
const mixdropDownloadCache = new Map();

/**
 * Endpoint de download de mídia via Oracle VPS
 * Extrai o arquivo .mp4 real do MixDrop e transmite direto para o navegador com cabeçalho de download
 */
app.get("/api/download", async (req, res) => {
  try {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");

    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }

    const rawUrl = String(req.query.url || "").trim();
    const customFilename = String(req.query.filename || "").trim();

    if (!rawUrl) {
      return res.status(400).send("Parâmetro 'url' é obrigatório.");
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).send("URL inválida.");
    }

    const host = parsed.hostname.toLowerCase();
    if (!isMixdropHost(host)) {
      return res.status(400).send("Apenas fontes MixDrop são suportadas para download.");
    }

    if (!hasValidProxySignature(req, rawUrl)) {
      return res.status(403).send("Assinatura invalida.");
    }
    const fileMatch = parsed.pathname.match(/\/(?:f|e)\/([a-zA-Z0-9_-]+)/);
    const fileId = fileMatch ? fileMatch[1] : "";
    if (!fileId) {
      return res.status(400).send("ID de arquivo MixDrop não encontrado.");
    }

    let videoDirectUrl = "";
    let pageTitle = "PlayInfinity_Media";
    const cached = mixdropDownloadCache.get(fileId);

    if (cached && cached.expiresAt > Date.now() + 60000) {
      videoDirectUrl = cached.videoUrl;
      pageTitle = cached.title || pageTitle;
    } else {
      const embedUrl = `https://${host}/e/${fileId}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      try {
        const upstream = await fetchWithValidatedRedirects(embedUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
          },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (!upstream) {
          return res.status(403).send("Redirecionamento do MixDrop bloqueado.");
        }
        if (!upstream.ok) {
          return res.status(502).send(`MixDrop retornou status ${upstream.status}`);
        }

        const html = await readTextWithCap(upstream, 2 * 1024 * 1024);
        const unpacked = unpackDeanEdwards(html);
        if (!unpacked) {
          return res.status(502).send("Não foi possível desembalar os dados do MixDrop.");
        }
        const wurlMatch = unpacked.match(/MDCore\.wurl\s*=\s*['"]([^'"]+)['"]/);
        const titleMatch = html.match(/<title>MixDrop - Watch ([^<]+)<\/title>/i);

        if (!wurlMatch || !wurlMatch[1]) {
          return res.status(502).send("Arquivo direto não encontrado no MixDrop.");
        }

        videoDirectUrl = wurlMatch[1];
        if (videoDirectUrl.startsWith("//")) videoDirectUrl = "https:" + videoDirectUrl;

        if (titleMatch && titleMatch[1]) {
          pageTitle = titleMatch[1].trim();
        }

        setBoundedCache(mixdropDownloadCache, fileId, {
          videoUrl: videoDirectUrl,
          title: pageTitle,
          expiresAt: Date.now() + 3 * 60 * 60 * 1000,
        }, MIXDROP_CACHE_MAX, (v) => v.expiresAt);
      } catch (scrapErr) {
        clearTimeout(timeoutId);
        console.error("[MixDrop Scraper Error]:", scrapErr?.message || scrapErr);
        return res.status(502).send("Falha ao resolver arquivo no MixDrop.");
      }
    }

    // Nome final do arquivo
    const finalFilename = customFilename.slice(0, 180) || `${pageTitle.replace(/[^\w\s.-]/gi, "_")}.mp4`;

    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Referer": `https://${host}/`,
    };

    if (req.headers.range) {
      headers["Range"] = req.headers.range;
    }

    const downloadController = new AbortController();
    const connectTimeout = setTimeout(() => downloadController.abort(), 15000);
    let requestClosed = false;
    res.on("close", () => {
      requestClosed = true;
      clearTimeout(connectTimeout);
      downloadController.abort();
    });

    let mediaRes;
    try {
      mediaRes = await fetchWithValidatedRedirects(videoDirectUrl, { headers, signal: downloadController.signal });
    } finally {
      clearTimeout(connectTimeout);
    }

    if (requestClosed) {
      try { await mediaRes?.body?.cancel(); } catch (_) {}
      return;
    }
    if (!mediaRes) {
      return res.status(403).send("Redirecionamento da mídia bloqueado.");
    }

    res.status(mediaRes.status);
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(finalFilename)}"`);
    res.setHeader("Cache-Control", "no-cache, no-transform");

    const contentLength = mediaRes.headers.get("content-length");
    if (contentLength) res.setHeader("Content-Length", contentLength);

    const contentRange = mediaRes.headers.get("content-range");
    if (contentRange) res.setHeader("Content-Range", contentRange);

    const acceptRanges = mediaRes.headers.get("accept-ranges");
    if (acceptRanges) res.setHeader("Accept-Ranges", acceptRanges);

    if (!mediaRes.body) {
      return res.end();
    }

    const stream = Readable.fromWeb(mediaRes.body);
    stream.pipe(res);

    res.once("close", () => {
      try {
        stream.destroy();
      } catch (_) {}
    });
  } catch (err) {
    console.error("[Download Proxy Error]:", err?.message || err);
    if (!res.headersSent) {
      res.status(500).send("Erro ao processar download.");
    }
  }
});

app.listen(PORT, () => {
  console.log(`Video proxy running on port ${PORT}`);
});
