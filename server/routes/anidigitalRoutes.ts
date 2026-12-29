import { Router, Request, Response } from "express";
import { isPrivateOrLocalHost, signProxyUrl, verifyProxySignature } from "../utils/helpers";
import { RedirectBlockedError, fetchWithValidatedRedirects, readTextWithCap, setOwnWrapperHtmlHeaders } from "../utils/httpSecurity";
import { proxyMediaCacheHeaders, proxyMediaFraming } from "../utils/proxyStream";
import { resolveLiveSegmentContentType } from "../utils/liveHlsPlaylist";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";
import {
  ANIDIGITAL_BASE,
  buildAnidigitalWrapperHtml,
  invalidateAnidigitalByMediaUrl,
  invalidateAnidigitalIdentitiesByMediaUrl,
  isAnidigitalCdnUrl,
  resolveAnidigitalStream,
  rewriteAnidigitalPlaylist,
} from "../services/anidigitalResolver";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";

export const anidigitalRouter = Router();

/** Playlist HLS pelo conteúdo (cobre variante extensionless, sem .m3u8). */
export function isHlsManifestText(text: string): boolean {
  return String(text || "").replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

/**
 * Range do cliente só vai pra segmento: em manifesto (.m3u8) um probe
 * bytes=0-0 devolvia 206 com "#" — mesmo contrato de saimo/watchplayer.
 * (A rota /api/anidigital-stream já nunca encaminhava Range.)
 */
export function anidigitalUpstreamRangeHeader(
  url: string,
  range: string | undefined,
): string | undefined {
  if (!range) return undefined;
  return /\.m3u8?(\?|$)/i.test(url) ? undefined : range;
}

/** Peek é manifesto inteiro ou prefixo dele (probe truncado "#", "#EX"…)? */
export function isAnidigitalManifestPeek(text: string): boolean {
  const t = String(text || "").replace(/^\uFEFF/, "").trimStart();
  return t.length > 0 && ("#EXTM3U".startsWith(t.slice(0, 7)) || t.startsWith("#EXTM3U"));
}

/**
 * Content-Type de segmento anidigital: delega ao helper canônico.
 * A cópia local só normalizava image/webp — .ts mascarado de
 * image/png/text/css atravessava cru e quebrava HLS nativo sob
 * nosniff. Extensão decide (.m4s/.aac/.vtt/.key preservados).
 */
export function resolveAnidigitalSegmentContentType(url: string, upstreamContentType: string | null): string {
  return resolveLiveSegmentContentType(url, upstreamContentType || "");
}

function rewriteAnidigitalForProxy(text: string, baseUrl: string): string {
  return rewriteAnidigitalPlaylist(text, baseUrl, (absUrl) => {
    const enc = encodeURIComponent(absUrl);
    const segSig = signProxyUrl(absUrl);
    const isPlaylist = /\.m3u8?(\?|$)/i.test(absUrl);
    return `${isPlaylist ? "/api/anidigital-stream" : "/api/anidigital-segment"}?u=${enc}&sig=${segSig}`;
  });
}

const SEGMENT_IDLE_TIMEOUT_MS = 15000;

/**
 * Próximo chunk com timeout de OCIOSIDADE do upstream. O relógio só corre
 * enquanto esperamos o upstream; enquanto o cliente drena (backpressure),
 * nenhum timer está armado — cliente lento não é punido, upstream travado é.
 */
async function nextChunkWithIdleTimeout(
  iterator: AsyncIterator<Buffer>,
  idleMs: number,
  onStall: () => void
): Promise<IteratorResult<Buffer>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onStall();
          reject(new Error("upstream idle timeout"));
        }, idleMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Escreve respeitando backpressure; false se o cliente já foi embora. */
async function writeChunkRespectingBackpressure(res: Response, chunk: Buffer): Promise<boolean> {
  if (res.writableEnded || res.destroyed) return false;
  if (res.write(chunk)) return true;
  await new Promise<void>((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
  return !res.writableEnded && !res.destroyed;
}


const STREAM_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * GET /api/anidigital-lookup
 * Consulta de disponibilidade por tmdb_id (SQLite-first, instantâneo) OU
 * por NOME (busca no site /func/listanime). Retorna streamUrl assinado
 * para o health-probe (probeHealthMedia) e para o playerIntegration.
 */
anidigitalRouter.get("/api/anidigital-lookup", async (req: Request, res: Response) => {
  const name = String(req.query.name || "").trim();
  const type = String(req.query.type || "movie") === "tv" ? "tv" : "movie";
  const season = req.query.s !== undefined ? Number(req.query.s) : undefined;
  const episode = req.query.e !== undefined ? Number(req.query.e) : undefined;
  const tmdbId = req.query.tmdb_id !== undefined ? Number(req.query.tmdb_id) : undefined;

  // tmdb_id (SQLite-first) OU name (live search) — pelo menos um precisa estar presente.
  if ((!tmdbId || !Number.isFinite(tmdbId)) && (!name || name.length < 2)) {
    return res.status(400).json({ error: "Invalid name or tmdb_id" });
  }

  const resolution = await resolveAnidigitalStream({
    name,
    type,
    season,
    episode,
    audio: String(req.query.audio || "dub").toLowerCase() === "leg" ? "leg" : "dub",
    tmdbId,
    force: req.query.refresh === "1" || req.query.force === "1",
  });

  const response: Record<string, unknown> = {
    available: !!resolution.m3u8,
    dub: resolution.dub,
    leg: resolution.leg,
    title: resolution.title,
    // available=false transitório (resolução falhou, título existe —
    // ex.: One Piece Ep. 324 em 2026-12-16, dub=true sem m3u8 num probe
    // e media_verified no seguinte) não é título sem fonte: o monitor
    // distingue pra não pintar SEM_FONTE permanente/transitório errado.
    ...(!resolution.m3u8
      ? { reason: resolution.failureKind === "transient" ? "transient" : "no_source" }
      : {}),
  };

  if (resolution.m3u8) {
    const u = encodeURIComponent(resolution.m3u8);
    const sig = signProxyUrl(resolution.m3u8);
    response.streamUrl = `/api/anidigital-stream?u=${u}&sig=${sig}`;
  }

  return res.json(response);
});

/**
 * GET /api/anidigital-stream?u=<m3u8-CDN>&sig=<hmac>
 * Proxy do MANIFESTO HLS apenas: valida assinatura + allowlist de CDN,
 * busca o m3u8 upstream, converte segmentos relativos em absolutos e
 * devolve. Os segmentos em si sao baixados DIRETO da CDN pelo hls.js
 * (CORS *, sem Referer) — zero banda de video na VPS (ADR-0004).
 */
anidigitalRouter.get("/api/anidigital-stream", async (req: Request, res: Response) => {
  const targetUrl = String(req.query.u || req.query.url || "");
  const sig = String(req.query.sig || "");

  if (!targetUrl || !targetUrl.startsWith("http")) {
    return res.status(400).send("URL inválida");
  }
  if (!sig || !verifyProxySignature(targetUrl, sig)) {
    return res.status(403).send("Assinatura inválida");
  }
  if (!isAnidigitalCdnUrl(targetUrl) || isServerBlacklisted(targetUrl)) {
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  res.once("close", () => {
    if (!res.writableEnded) {
      clearTimeout(timer);
      controller.abort();
    }
  });

  try {
    const upstream = await fetchWithValidatedRedirects(targetUrl, {
      headers: {
        "User-Agent": STREAM_USER_AGENT,
        "Accept-Encoding": "identity",
        Origin: "https://api.anivideo.net",
        Referer: "https://api.anivideo.net/",
      },
      signal: controller.signal,
      maxRedirects: 4,
      checkPrivateHost: isPrivateOrLocalHost,
      validateUrl: (u) => {
        const s = u.toString();
        return isAnidigitalCdnUrl(s) && !isServerBlacklisted(s);
      },
    });
    if (!upstream.ok) {
      const status = upstream.status;
      await upstream.body?.cancel?.().catch(() => {});
      // Manifesto morto (401/403/404/410, ex.: pausa longa): invalida E
      // re-resolve a identidade servindo o manifesto novo nesta
      // requisição — antes o cache 6h devolvia a mesma URL morta no
      // heartbeat (renovação ilusória). 206 nunca prova morte.
      if (status !== 206) {
        const { identity } = invalidateAnidigitalIdentitiesByMediaUrl(targetUrl, status);
        if (identity && [401, 403, 404, 410].includes(status)) {
          try {
            const resolved = await resolveAnidigitalStream({ ...identity, force: true });
            if (resolved.m3u8 && resolved.m3u8 !== targetUrl && isAnidigitalCdnUrl(resolved.m3u8)) {
              const retry = await fetchWithValidatedRedirects(resolved.m3u8, {
                headers: {
                  "User-Agent": STREAM_USER_AGENT,
                  "Accept-Encoding": "identity",
                  Origin: "https://api.anivideo.net",
                  Referer: "https://api.anivideo.net/",
                },
                signal: controller.signal,
                maxRedirects: 4,
                checkPrivateHost: isPrivateOrLocalHost,
                validateUrl: (u) => {
                  const str = u.toString();
                  return isAnidigitalCdnUrl(str) && !isServerBlacklisted(str);
                },
              });
              if (retry.ok) {
                const retryBody = await readTextWithCap(retry, 2 * 1024 * 1024);
                clearTimeout(timer);
                if (!retryBody.exceeded && retryBody.text.trimStart().startsWith("#EXTM3U")) {
                  const rewritten = rewriteAnidigitalForProxy(retryBody.text, retry.url || resolved.m3u8);
                  res.status(200);
                  res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
                  res.setHeader("Access-Control-Allow-Origin", "*");
                  res.setHeader("Cache-Control", "no-cache");
                  return res.send(rewritten);
                }
              } else {
                try { await retry.body?.cancel(); } catch {}
              }
            }
          } catch { /* re-resolução falhou: 502 honesto abaixo */ }
        }
      }
      clearTimeout(timer);
      return res.status(502).send(`Upstream HTTP ${status}`);
    }

    // O timer continua armado durante a leitura do corpo: manifesto é
    // pequeno, então o teto total de 10s não pune cliente lento (a resposta
    // só sai depois de lida) e evita corpo upstream pendurado para sempre.
    const { text, exceeded } = await readTextWithCap(upstream, 2 * 1024 * 1024);
    clearTimeout(timer);
    if (exceeded) {
      return res.status(502).send("Manifesto HLS excedeu limite de tamanho");
    }
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("#EXTM3U") || trimmed.startsWith("<")) {
      // 200 com HTML de erro = token morto disfarçado (404 sentinela);
      // 206 truncado nunca invalida.
      if (upstream.status !== 206) invalidateAnidigitalByMediaUrl(targetUrl, 404);
      return res.status(502).send("Manifesto HLS inválido");
    }

    // A CDN cdn-s01.mywallpaper-4k-image.net bloqueia XHR cross-origin de
    // play-infinity.stream com HTTP 403 (exige Origin/Referer api.anivideo.net).
    // Roteia variantes via /api/anidigital-stream e segmentos via /api/anidigital-segment.
    const rewritten = rewriteAnidigitalForProxy(text, upstream.url || targetUrl);
    res.status(200);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-cache");
    return res.send(rewritten);
  } catch (err: any) {
    clearTimeout(timer);
    if (err instanceof RedirectBlockedError) {
      if (!res.headersSent) return res.status(err.statusCode).send(err.message);
      return;
    }
    if (!res.headersSent) {
      return res.status(502).send("Manifest fetch error");
    }
  }
});

/**
 * GET /api/anidigital-segment?u=<segment-CDN>&sig=<hmac>
 * Proxy de segmentos HLS (.ts/.webp/.m4s) da CDN do AnimesDigital com
 * Origin/Referer api.anivideo.net, eliminando 403 CORS no navegador.
 */
anidigitalRouter.get("/api/anidigital-segment", async (req: Request, res: Response) => {
  const targetUrl = String(req.query.u || "");
  const sig = String(req.query.sig || "");

  if (!targetUrl || !targetUrl.startsWith("http")) {
    return res.status(400).send("URL inválida");
  }
  if (!sig || !verifyProxySignature(targetUrl, sig)) {
    return res.status(403).send("Assinatura inválida");
  }
  if (!isAnidigitalCdnUrl(targetUrl) || isServerBlacklisted(targetUrl)) {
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  res.once("close", () => {
    if (!res.writableEnded) {
      clearTimeout(timer);
      controller.abort();
    }
  });

  try {
    const upstreamHeaders: Record<string, string> = {
      "User-Agent": STREAM_USER_AGENT,
      // Sem identity o fetch descomprime gzip/br mantendo CL/CE
      // codificados: repassar o CL = ERR_CONTENT_LENGTH_MISMATCH.
      "Accept-Encoding": "identity",
      Origin: "https://api.anivideo.net",
      Referer: "https://api.anivideo.net/",
    };
    const clientRange = typeof req.headers.range === "string" && req.headers.range
      ? req.headers.range
      : undefined;
    const fetchUpstream = (includeRange: boolean) => {
      const h = { ...upstreamHeaders };
      const range = includeRange
        ? anidigitalUpstreamRangeHeader(targetUrl, clientRange)
        : undefined;
      if (range) h.Range = range;
      return fetchWithValidatedRedirects(targetUrl, {
        headers: h,
        signal: controller.signal,
        maxRedirects: 3,
        checkPrivateHost: isPrivateOrLocalHost,
        validateUrl: (u) => {
          const s = u.toString();
          return isAnidigitalCdnUrl(s) && !isServerBlacklisted(s);
        },
      });
    };

    const upstream = await fetchUpstream(true);
    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel?.().catch(() => {});
      clearTimeout(timer);
      // Segmento 401/403/404/410 = token morto: derruba a resolução
      // cacheada daquela pasta e marca a URL (catálogo não ressuscita).
      invalidateAnidigitalByMediaUrl(targetUrl, upstream.status);
      return res.status(502).send(`Segment HTTP ${upstream.status}`);
    }
    if (!upstream.body) {
      clearTimeout(timer);
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstream.body as any);
    const iterator = nodeStream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    const stall = () => {
      controller.abort();
      nodeStream.destroy();
    };
    res.once("close", () => {
      if (!res.writableEnded) stall();
    });

    // Primeiro chunk decide: playlist extensionless (variante sem .m3u8)
    // cai nesta rota de segmento; se o conteúdo é #EXTM3U, trata como
    // manifesto (rewrite + mpegurl) em vez de entregar texto como mp2t.
    // Peek mínimo: "#EXTM3U" pode vir partido entre chunks pequenos.
    const peekChunks: Buffer[] = [];
    let peekBytes = 0;
    let peekDone = false;
    while (peekBytes < 16 && !peekDone) {
      const part = await nextChunkWithIdleTimeout(iterator, SEGMENT_IDLE_TIMEOUT_MS, stall);
      if (part.done) peekDone = true;
      else {
        const buf = Buffer.from(part.value as any);
        peekChunks.push(buf);
        peekBytes += buf.byteLength;
      }
    }
    const first = { done: peekDone && peekBytes === 0, value: Buffer.concat(peekChunks) };
    // Daqui em diante quem governa é o idle por chunk, não um teto total:
    // segmento longo / cliente lento não são cortados por relógio global.
    clearTimeout(timer);
    const firstChunk: Buffer | null = first.done ? null : first.value;

    // Playlist extensionless pedida com Range veio 206 truncada (probe
    // bytes=0-0 → "#"): busca inteira sem Range e reescreve — nunca
    // entrega #EXTM3U como video/mp2t nem invalida cache pelo pedaço.
    if (
      firstChunk &&
      upstream.status === 206 &&
      isAnidigitalManifestPeek(firstChunk.toString("utf-8"))
    ) {
      nodeStream.destroy();
      const retryTimer = setTimeout(() => controller.abort(), 15000);
      try {
        const retry = await fetchUpstream(false);
        if (!retry.ok && retry.status !== 206) {
          if (retry.status !== 206) invalidateAnidigitalByMediaUrl(targetUrl, retry.status);
          return res.status(502).send(`Segment HTTP ${retry.status}`);
        }
        const { text, exceeded } = await readTextWithCap(retry, 2 * 1024 * 1024);
        if (exceeded) return res.status(502).send("Manifesto HLS excedeu limite de tamanho");
        if (!isHlsManifestText(text)) {
          if (retry.status !== 206) invalidateAnidigitalByMediaUrl(targetUrl, 404);
          return res.status(502).send("Manifesto HLS inválido");
        }
        res.status(200);
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-cache");
        return res.send(rewriteAnidigitalForProxy(text, retry.url || targetUrl));
      } finally {
        clearTimeout(retryTimer);
      }
    }

    if (
      firstChunk &&
      upstream.status === 200 &&
      isHlsManifestText(firstChunk.toString("utf-8"))
    ) {
      const chunks: Buffer[] = [firstChunk];
      let total = firstChunk.byteLength;
      const deadline = Date.now() + SEGMENT_IDLE_TIMEOUT_MS;
      for (;;) {
        const next = await nextChunkWithIdleTimeout(
          iterator,
          Math.max(1, deadline - Date.now()),
          stall
        );
        if (next.done) break;
        const buf = Buffer.from(next.value as any);
        total += buf.byteLength;
        if (total > 2 * 1024 * 1024) {
          stall();
          return res.status(502).send("Manifesto HLS excedeu limite de tamanho");
        }
        chunks.push(buf);
      }
      const text = Buffer.concat(chunks).toString("utf-8");
      res.status(200);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-cache");
      return res.send(rewriteAnidigitalForProxy(text, upstream.url || targetUrl));
    }

    // Framing validado ANTES dos headers (mesmo contrato Saimo/Byse):
    // CL/CR crus com gzip/br descomprimido pelo fetch, 206 com CL total
    // ou sem CR são o ERR_CONTENT_LENGTH_MISMATCH. 200 codificado segue
    // chunked sem CL; 206 inválido é 502 honesto (hls.js recria/fallback).
    const framing = proxyMediaFraming({
      status: upstream.status,
      contentLength: upstream.headers.get("content-length"),
      contentRange: upstream.headers.get("content-range"),
      contentEncoding: upstream.headers.get("content-encoding"),
      requestedRange: anidigitalUpstreamRangeHeader(targetUrl, clientRange) ?? null,
    });
    if (!framing.ok) {
      stall();
      return res.status(502).send("Segmento com enquadramento inválido");
    }
    res.status(framing.status);
    res.setHeader("Access-Control-Allow-Origin", "*");
    const mediaCache = proxyMediaCacheHeaders({ status: framing.status, requestedRange: anidigitalUpstreamRangeHeader(targetUrl, clientRange), publicMaxAge: 300 });
    res.setHeader("Cache-Control", mediaCache.cacheControl);
    if (mediaCache.vary) res.setHeader("Vary", mediaCache.vary);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader(
      "Content-Type",
      resolveAnidigitalSegmentContentType(upstream.url || targetUrl, upstream.headers.get("content-type"))
    );
    if (framing.contentLength !== null) {
      res.setHeader("Content-Length", String(framing.contentLength));
    }
    if (framing.contentRange) res.setHeader("Content-Range", framing.contentRange);

    // Contagem contra o prometido: excedente corta, EOF curto destrói
    // (nunca end() fingindo corpo completo) e derruba a resolução
    // cacheada — a identidade persistente mantém a re-resolução viva.
    const expectedBytes = framing.expectedBytes;
    let sentBytes = 0;
    const writeCounted = async (chunk: Buffer): Promise<boolean> => {
      let buf = chunk;
      if (expectedBytes !== null) {
        const remaining = expectedBytes - sentBytes;
        if (remaining <= 0) return true;
        if (buf.byteLength > remaining) buf = buf.subarray(0, remaining);
      }
      sentBytes += buf.byteLength;
      return writeChunkRespectingBackpressure(res, buf);
    };
    if (firstChunk && !(await writeCounted(firstChunk))) {
      stall();
      return;
    }
    for (;;) {
      if (expectedBytes !== null && sentBytes >= expectedBytes) break;
      const next = await nextChunkWithIdleTimeout(iterator, SEGMENT_IDLE_TIMEOUT_MS, stall);
      if (next.done) break;
      if (!(await writeCounted(Buffer.from(next.value as any)))) {
        stall();
        return;
      }
    }
    if (expectedBytes !== null && sentBytes < expectedBytes) {
      invalidateAnidigitalByMediaUrl(targetUrl, 404);
      stall();
      if (!res.writableEnded) res.destroy();
      return;
    }
    return res.end();
  } catch (err: any) {
    clearTimeout(timer);
    if (err instanceof RedirectBlockedError) {
      if (!res.headersSent) return res.status(err.statusCode).send(err.message);
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      return res.status(502).send("Segment fetch error");
    }
    // Erro/idle no meio do corpo: encerra a resposta em vez de pendurar.
    if (!res.writableEnded) res.destroy();
  }
});

/**
 * GET /api/anidigital-proxy-iframe
 * HTML wrapper com <video> + hls.js e protocolo postMessage WATCHPLAY
 * para a NetflixPlayerSkin (mesmo contrato do /api/saimo-proxy-iframe).
 * Resolve o titulo no animesdigital (busca → episodio → iframe → m3u8).
 */
anidigitalRouter.get("/api/anidigital-proxy-iframe", async (req: Request, res: Response) => {
  setOwnWrapperHtmlHeaders(res);
  const name = String(req.query.name || "").trim();
  const type = String(req.query.type || "movie") === "tv" ? "tv" : "movie";
  const season = req.query.s !== undefined ? Number(req.query.s) : undefined;
  const episode = req.query.e !== undefined ? Number(req.query.e) : undefined;
  const audio = String(req.query.audio || "dub").toLowerCase() === "leg" ? "leg" : "dub";
  const tmdbId = req.query.tmdb_id !== undefined ? Number(req.query.tmdb_id) : undefined;
  const rawT = Number(req.query.t);
  const initialTime = Number.isFinite(rawT) && rawT > 0 ? rawT : 0;

  if ((!tmdbId || !Number.isFinite(tmdbId)) && (!name || name.length < 2)) {
    return res.status(400).send("Nome ou tmdb_id inválido");
  }

  const resolution = await resolveAnidigitalStream({ name, type, season, episode, audio, tmdbId, force: req.query.refresh === "1" || req.query.force === "1" });

  if (!resolution.m3u8) {
    return res.status(404).send(buildSilentPlayerErrorPage({
      reason: "AnimesDigital: título não encontrado na busca",
    }));
  }

  const u = encodeURIComponent(resolution.m3u8);
  const sig = signProxyUrl(resolution.m3u8);
  const streamUrl = `/api/anidigital-stream?u=${u}&sig=${sig}`;
  const html = buildAnidigitalWrapperHtml(streamUrl, initialTime, audio);

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

// ── Harness de simulação (dev only) ──────────────────────────────────
// Serve a build da skin Netflix real de scratch/anidigital-sim/ quando
// presente (construída por scripts/build-anidigital-sim.cjs). Trava
// explícita de ambiente (não só "arquivo não existe em produção"):
// fora de dev responde 404 mesmo se scratch/ for parar na VPS.
// Dev local roda sem NODE_ENV (script dev) ou com development.
const SIM_DIR = path.resolve(process.cwd(), "scratch/anidigital-sim");

function simHarnessAllowed(): boolean {
  const env = process.env.NODE_ENV;
  return env === undefined || env === "" || env === "development";
}

anidigitalRouter.get("/sim/anidigital", (_req: Request, res: Response) => {
  if (!simHarnessAllowed()) return res.status(404).send("Not found");
  const htmlPath = path.join(SIM_DIR, "index.html");
  if (!fs.existsSync(htmlPath)) {
    return res.status(404).send("Harness não construído — rode scripts/build-anidigital-sim.cjs");
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.send(fs.readFileSync(htmlPath, "utf-8"));
});

anidigitalRouter.get("/sim/anidigital/:file", (req: Request, res: Response) => {
  if (!simHarnessAllowed()) return res.status(404).send("Not found");
  const filePath = path.join(SIM_DIR, path.basename(String(req.params.file)));
  if (!fs.existsSync(filePath)) {
    return res.status(404).send("Arquivo do harness não encontrado");
  }
  const ext = path.extname(filePath).toLowerCase();
  const types: Record<string, string> = {
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".svg": "image/svg+xml",
  };
  res.setHeader("Content-Type", types[ext] || "application/octet-stream");
  res.setHeader("Cache-Control", "no-store");
  return res.send(fs.readFileSync(filePath));
});
