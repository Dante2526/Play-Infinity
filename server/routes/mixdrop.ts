import { Router } from "express";
import axios from "axios";
import * as cheerio from "cheerio";
import { isPrivateOrLocalIp, isPrivateOrLocalHost, validateSafeUrl } from "../utils/helpers";

import { proxyMixdropVideo, isMixdropMediaUrl } from "../services/mixdropProxy";
import { createMixdropRecovery } from "../services/mixdropRecovery";
import { createMediaSourcePool, type CatalogueMediaSource } from "../services/mediaSourcePool";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";
import { SCRUB_CAPTURE_SCRIPT } from "../services/scrubCaptureScript";
import { readHealthPrefix } from "../services/playbackHealth";
import { isPlaceholderMp4Size } from "../services/placeholderMedia";
import { ARTPLAYER_VOLUME_FIX_SNIPPET, buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { ARTPLAYER_ASSET_URL } from "../utils/playerAssets";
import { getMixdropSources } from "../services/catalogueSources";
import { createSharedFileCache } from "../services/sharedFileCache";
import { createProviderCircuitBreaker } from "../services/providerCircuitBreaker";
import { unpackDeanEdwards } from "../utils/packer";
import { readTextWithCap, setOwnWrapperHtmlHeaders } from "../utils/httpSecurity";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { pipeUpstreamToResponse, proxyMediaFraming } from "../utils/proxyStream";
import {
  authorizeDownloadRequest,
  authorizeDownloadTicketIssue,
  issueDownloadTicket,
  downloadIdentityKey,
} from "../services/downloadAccess";
import {
  startDownloadPrepare,
  logDownloadTelemetry,
  getDownloadPrepare,
  DOWNLOAD_PREPARE_WARM_TIMEOUT_MS,
} from "../services/downloadPrepare";

type MixdropCached = { videoUrl: string; posterUrl: string; title: string; expiresAt: number };
const isMixdropCached = (value: unknown): value is MixdropCached => {
  const v = value as MixdropCached | null;
  return !!v && typeof v === "object" && typeof v.videoUrl === "string" &&
    typeof v.expiresAt === "number";
};
// Resolução + negativo compartilhados entre workers PM2 (arquivo atômico,
// prefixos r:/n:): health num worker e iframe no outro reusam o token, e
// invalidação/negativo propagam via tombstone.
const mixdropShared = createSharedFileCache<MixdropCached | number>({
  name: "mixdrop-resolve-cache.json",
  maxEntries: 2000,
  validate: (value): value is MixdropCached | number =>
    typeof value === "number" || isMixdropCached(value),
});
const mixdropMemoryCache = {
  get: (fileId: string) => {
    const value = mixdropShared.get("r:" + fileId);
    return isMixdropCached(value) ? value : undefined;
  },
  set: (fileId: string, value: MixdropCached) =>
    mixdropShared.set("r:" + fileId, value, value.expiresAt),
  delete: (fileId: string) => mixdropShared.delete("r:" + fileId),
};
// Cache negativo curto (≤60s) pra falha transitória do embed (429/5xx/
// rede/timeout) e negativo longo pra arquivo deletado (404/410): sem ele,
// cada Range/play martela um upstream em rate-limit ou re-sonda arquivo
// que não existe mais. Refresh explícito sempre ignora o negativo.
const mixdropNegativeCache = {
  get: (fileId: string) => {
    const value = mixdropShared.get("n:" + fileId);
    return typeof value === "number" ? value : undefined;
  },
  set: (fileId: string, until: number) => mixdropShared.set("n:" + fileId, until, until),
  delete: (fileId: string) => mixdropShared.delete("n:" + fileId),
};
const mixdropBreaker = createProviderCircuitBreaker();

/** Arquivo deletado (404/410) não volta: negativo de 15min (refresh fura). */
export const MIXDROP_DELETED_NEGATIVE_TTL_MS = 15 * 60 * 1000;

/** TTL do cache negativo MixDrop: transitório ≤60s; deletado 15min; resto 0. */
export function mixdropNegativeCacheTtlMs(status: number | null, requestedMs = 30000): number {
  if (status === 404 || status === 410) return MIXDROP_DELETED_NEGATIVE_TTL_MS;
  const transient = status === null || status === 429 || (status >= 500 && status <= 599);
  return transient ? Math.max(0, Math.min(60000, requestedMs)) : 0;
}

/** Transitório (busy ≠ ausência): rede/timeout, 429 e 5xx. 404/410 é
 * arquivo deletado (definitivo); 401/403 e demais são definitivos aqui. */
export function isMixdropTransientStatus(status: number | null): boolean {
  return status === null || status === 429 || (status >= 500 && status <= 599);
}

function noteMixdropResolutionFailure(fileId: string, status: number | null): boolean {
  // Embed 404/410 = arquivo removido: a URL em cache não volta a viver.
  // 401/403 do embed pode ser bloqueio transitório — não apaga um token de
  // mídia que talvez ainda funcione (quem invalida é o proxy, na mídia).
  if (status === 404 || status === 410) {
    mixdropMemoryCache.delete(fileId);
    mixdropBreaker.recordDefinitive("mixdrop");
  } else if (status === null || status === 429 || (status >= 500 && status <= 599)) {
    mixdropBreaker.recordTransientFailure("mixdrop");
  } else {
    mixdropBreaker.recordDefinitive("mixdrop");
  }
  const ttl = mixdropNegativeCacheTtlMs(status);
  if (ttl > 0) mixdropNegativeCache.set(fileId, Date.now() + ttl);
  return isMixdropTransientStatus(status);
}

export function isMixdropEmbedHost(host: string): boolean {
  const h = String(host || "").toLowerCase();
  // 2026-12-26: mxdrop.top/e/{id} passou a redirecionar 302 pra
  // mixdroop.net/e/{id}; rejeitar o destino matava toda resolucao
  // (403 definitivo interno -> 502 no painel). Host exato, sem
  // abrir subdominio arbitrario.
  if (h === "mixdroop.net") return !isServerBlacklisted(h);
  return /^(?:[a-z0-9-]+\.)*(?:mixdrop|mxdrop)\.[a-z]{2,}$/.test(h) && !isServerBlacklisted(h);
}

/** Motivo saneado da falha (sem fileId/URL): sem isto o 502 era mudo. */
function logMixdropFailure(stage: string, status: number | null): void {
  if (process.env.NODE_ENV === "test") return;
  console.warn(`[mixdrop] resolucao falhou etapa=${stage} status=${status ?? "rede"}`);
}

type MixdropToken = { videoUrl: string; posterUrl: string; title: string };
/** Outcome com o sinal transitório: sem ele o pool tratava breaker/429/5xx
 * como fonte inválida e descia de camada de áudio sob carga. */
type MixdropOutcome = { token: MixdropToken | null; transient: boolean };
const mixdropDefinitive: MixdropOutcome = { token: null, transient: false };

async function resolveFreshMixdropToken(fileId: string, host: string = "mxdrop.top"): Promise<MixdropOutcome> {
  if (!isMixdropEmbedHost(host)) { mixdropBreaker.recordDefinitive("mixdrop"); return mixdropDefinitive; }
  let embedUrl = `https://${host}/e/${fileId}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);

  try {
    // Redirect manual: cada salto revalidado (host MixDrop exato, fora da
    // blacklist, não-privado) — antes o fetch seguia pra qualquer host.
    let upstream: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      upstream = await fetch(embedUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        signal: controller.signal,
        redirect: "manual",
      });
      if (upstream.status < 300 || upstream.status >= 400) break;
      const location = upstream.headers.get("location") || "";
      try { await upstream.body?.cancel(); } catch {}
      let next: URL;
      try { next = new URL(location, embedUrl); } catch { return { token: null, transient: noteMixdropResolutionFailure(fileId, 502) }; }
      if (next.protocol !== "https:" || !isMixdropEmbedHost(next.hostname) ||
          await isPrivateOrLocalHost(next.hostname)) {
        logMixdropFailure("redirect-host", 403);
        return { token: null, transient: noteMixdropResolutionFailure(fileId, 403) };
      }
      embedUrl = next.toString();
      upstream = null;
    }
    if (!upstream) return { token: null, transient: noteMixdropResolutionFailure(fileId, 502) };
    if (!upstream.ok) { logMixdropFailure("embed", upstream.status); try { await upstream.body?.cancel(); } catch {} return { token: null, transient: noteMixdropResolutionFailure(fileId, upstream.status) }; }

    const { text: html, exceeded: htmlExceeded } = await readTextWithCap(upstream, 2 * 1024 * 1024);
    if (htmlExceeded) return { token: null, transient: noteMixdropResolutionFailure(fileId, 502) };
    // Parser puro do packer — nunca executar JS do upstream no processo.
    // Sem packer/wurl o upstream RESPONDEU: registra definitivo pra não
    // vazar a sonda half-open (provedor morto no worker até restart).
    const unpacked = unpackDeanEdwards(html);
    if (!unpacked) { logMixdropFailure("packer", upstream.status); mixdropBreaker.recordDefinitive("mixdrop"); return mixdropDefinitive; }
    const wurlMatch = unpacked.match(/MDCore\.wurl\s*=\s*['"]([^'"]+)['"]/);
    if (!wurlMatch || !wurlMatch[1]) { logMixdropFailure("wurl", upstream.status); mixdropBreaker.recordDefinitive("mixdrop"); return mixdropDefinitive; }

    let videoUrl = wurlMatch[1];
    if (videoUrl.startsWith("//")) videoUrl = "https:" + videoUrl;
    if (!isMixdropMediaUrl(videoUrl)) { logMixdropFailure("media-host", upstream.status); mixdropBreaker.recordDefinitive("mixdrop"); return mixdropDefinitive; }

    const posterMatch = unpacked.match(/MDCore\.poster\s*=\s*['"]([^'"]+)['"]/);
    const titleMatch = html.match(/<title>MixDrop - Watch ([^<]+)<\/title>/i);
    let posterUrl = posterMatch && posterMatch[1] ? posterMatch[1] : "";
    if (posterUrl.startsWith("//")) posterUrl = "https:" + posterUrl;
    let pageTitle = titleMatch && titleMatch[1] ? titleMatch[1].trim() : "Play Infinity • MixDrop Stream";

    const result = { videoUrl, posterUrl, title: pageTitle };
    mixdropBreaker.recordSuccess("mixdrop");
    mixdropNegativeCache.delete(fileId);
    mixdropMemoryCache.set(fileId, {
      ...result,
      expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutos (tokens do MixDrop expiram rapidamente)
    });

    return { token: result, transient: false };
  } catch (err) {
    return { token: null, transient: noteMixdropResolutionFailure(fileId, null) };
  } finally {
    clearTimeout(timeoutId);
  }
}

type MixdropResolution = MixdropOutcome;
// Job em voo com a marca de como nasceu: refreshes concorrentes compartilham
// um job refresh, mas um refresh que chega durante um job comum encadeia uma
// resolução nova ao fim dele — o job comum pode devolver justamente o token
// que o proxy acabou de provar morto.
const mixdropResolutions = new Map<string, { promise: Promise<MixdropResolution>; refresh: boolean }>();
function resolveMixdropToken(fileId: string, refresh = false): Promise<MixdropResolution> {
  const pending = mixdropResolutions.get(fileId);
  if (pending) {
    if (!refresh || pending.refresh) return pending.promise;
    return pending.promise.then(
      () => resolveMixdropToken(fileId, true),
      () => resolveMixdropToken(fileId, true),
    );
  }
  const cached = mixdropMemoryCache.get(fileId);
  if (!refresh && cached && cached.expiresAt > Date.now() + 60000) return Promise.resolve({ token: cached, transient: false });
  if (!refresh && !(cached && cached.expiresAt > Date.now())) {
    const negativeUntil = mixdropNegativeCache.get(fileId);
    if (negativeUntil && negativeUntil > Date.now()) {
      // Negativo transitório dura ≤60s; o de deletado, 15min. Restando
      // mais de 60s é deletado (definitivo); o resto é busy — na dúvida
      // (deletado já no fim do TTL) busy é o lado seguro: retry, sem
      // trocar de camada de áudio.
      return Promise.resolve({ token: null, transient: negativeUntil - Date.now() <= 60000 });
    }
    if (negativeUntil) mixdropNegativeCache.delete(fileId);
  }
  // Freio por provedor (refresh do proxy fura: é recuperação do play).
  // Breaker aberto é busy transitório, nunca ausência.
  if (!mixdropBreaker.allow("mixdrop", { force: refresh })) {
    return Promise.resolve(cached && cached.expiresAt > Date.now()
      ? { token: cached, transient: false }
      : { token: null, transient: true });
  }
  const request = resolveFreshMixdropToken(fileId).then(outcome => {
    const result = outcome.token;
    // Stale-if-error transitório: token anterior ainda válido (só entrou
    // na margem de 60s) vale mais que derrubar o play. Deletado (404/410)
    // apaga o cache em noteMixdropResolutionFailure, então não volta.
    if (!result && !refresh && cached && cached.expiresAt > Date.now() &&
        (mixdropNegativeCache.get(fileId) || 0) > Date.now()) return { token: cached, transient: false };
    return outcome;
  }).finally(() => {
    if (mixdropResolutions.get(fileId)?.promise === request) mixdropResolutions.delete(fileId);
  });
  mixdropResolutions.set(fileId, { promise: request, refresh }); return request;
}

function refreshMixdropUrl(fileId: string, expiredUrl: string): Promise<string | null> {
  const cached = mixdropMemoryCache.get(fileId);
  if (cached && cached.expiresAt > Date.now() + 60000 && cached.videoUrl !== expiredUrl) {
    return Promise.resolve(cached.videoUrl);
  }
  return resolveMixdropToken(fileId, true).then(outcome => outcome.token?.videoUrl || null);
}
const mixdropPool = createMediaSourcePool({
  resolve: async (fileId, refresh) => {
    const outcome = await resolveMixdropToken(fileId, refresh);
    if (outcome.token) return outcome.token.videoUrl;
    return outcome.transient ? { busy: true as const } : null;
  },
  probe: async (url, signal) => {
    if (!isMixdropMediaUrl(url)) return false;
    const response = await fetch(url, { signal, headers: { Range: 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Referer: 'https://mxdrop.top/', Origin: 'https://mxdrop.top' } });
    // 429/5xx da CDN = busy transitório, não fonte morta (não desce áudio).
    if (response.status === 429 || response.status >= 500) { await response.body?.cancel().catch(() => {}); return { busy: true as const }; }
    const bytes = await readHealthPrefix(response, 1024);
    // ftyp sozinho aprova placeholder anti-cópia de ~60s (poucos MB).
    return response.ok && bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === 'ftyp' && !isPlaceholderMp4Size(response.headers, response.status);
  },
});
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, String.fromCharCode(92) + 'u003c');

const router = Router();

  router.get("/api/md-stream", async (req, res) => {
    // Wrapper proprio: CSP restritiva; Artplayer same-origin
    // (playerAssets), excecao provada restante = poster https do
    // provedor (residual em httpSecurity).
    setOwnWrapperHtmlHeaders(res, { imgHttps: true });
    try {
      let rawUrl = String(req.query.url || "").trim();
      const id = req.query.id ? Number(req.query.id) : undefined;
      const season = req.query.s ? Number(req.query.s) : undefined, episode = req.query.e ? Number(req.query.e) : undefined;
      const context = id ? { id, season, episode, name: String(req.query.name || '').slice(0, 160) } : null;
      let selected: Awaited<ReturnType<typeof mixdropPool.select>> = null;
      // Heartbeat somente-leitura: valida o fileId ATUAL (token/cache)
      // sem preparar ticket nem selecionar outra cópia.
      const readonlyFileId = String(req.query.fileId || '').trim();
      if (req.query.readonly === '1' && readonlyFileId) {
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(readonlyFileId)) return res.status(400).json({ success: false, error: 'Arquivo inválido' });
        rawUrl = 'https://mxdrop.top/e/' + readonlyFileId;
      } else if (req.query.id) {
        if (!id || !Number.isInteger(id) || id < 1 || id > 9999999999 ||
            (season === undefined) !== (episode === undefined) ||
            (season !== undefined && (!Number.isInteger(season) || season < 1 || season > 999)) ||
            (episode !== undefined && (!Number.isInteger(episode) || episode < 1 || episode > 9999))) return res.status(400).json({ error: 'Conteúdo inválido' });
        // Teto alto mas seguro (ids validados abaixo): truncar em 4 fazia a
        // 5ª cópia morta excluída voltar p/ seleção em loop.
        const exclude = String(req.query.exclude || '').split(',').filter(Boolean).slice(0, 32);
        if (exclude.some(value => !/^[a-zA-Z0-9_-]{1,100}$/.test(value))) return res.status(400).json({ error: 'Arquivo inválido' });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const urlFileMatch = rawUrl.match(/\/(?:f|e)\/([a-zA-Z0-9_-]{6,100})/);
        const explicitUrlFileId = urlFileMatch ? urlFileMatch[1] : "";
        const mergeExplicitCandidate = (list: Awaited<ReturnType<typeof getMixdropSources>>): CatalogueMediaSource[] => {
          // Hint explícito NÃO prova pertencimento ao título nem dublagem
          // (o StreamTape ignora o fileId do cliente quando há identidade):
          // com catálogo, só vale quem está nele; sem catálogo, entra como
          // áudio DESCONHECIDO — nunca rotulado Dublado.
          if (!explicitUrlFileId || list.length) return list;
          return [{ fileId: explicitUrlFileId, source: 'direct' as const, audio: '' }];
        };
        // Ticket preparado: health/prewarm chamam format=json (prepare) e
        // o iframe consome a mesma seleção verificada sem resolver de novo.
        // Com exclude (troca de cópia) ou fileId explícito divergente, o
        // ticket não vale e a seleção roda normal.
        const ticketKey = `${id}:${season ?? '-'}:${episode ?? '-'}`;
        const isJson = req.query.format === 'json';
        if (!isJson && !exclude.length) {
          const peeked = mixdropPool.peekPrepared(ticketKey);
          if (peeked && (!explicitUrlFileId || peeked.fileId === explicitUrlFileId)) selected = mixdropPool.takePrepared(ticketKey);
        }
        const pick = (list: Awaited<ReturnType<typeof getMixdropSources>>) =>
          isJson && !exclude.length
            ? mixdropPool.prepare(ticketKey, mergeExplicitCandidate(list), exclude)
            : mixdropPool.select(mergeExplicitCandidate(list), exclude);
        const work = selected ? Promise.resolve(selected) : (async () => {
          const first = await pick(await getMixdropSources(id, season, episode, context!.name));
          return first || pick(await getMixdropSources(id, season, episode, context!.name, true));
        })();
        // Timeout de 18s vencendo a corrida: o work órfão pode rejeitar
        // depois (discovery busy) sem ninguém aguardando — catch
        // explícito evita unhandled rejection derrubando/logando o
        // worker. A corrida abaixo segue recebendo a rejeição se ela
        // chegar antes do timeout (catch é ramo separado).
        void work.catch(() => {});
        try { selected = await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 18000); })]); }
        catch (err: any) {
          // Discovery busy não é ausência nem fonte morta: 502
          // transitório desta abertura, próxima tenta de verdade.
          if (err?.busy !== true && err?.code !== 'DISCOVERY_BUSY') throw err;
          selected = null;
        }
        finally { clearTimeout(timer); }
        if (!selected) {
          if (req.query.format === 'json') return res.status(502).json({ success: false, error: 'Nenhuma fonte MixDrop verificada para este conteúdo.' });
          return res.status(502).send(buildSilentPlayerErrorPage({
            reason: "MixDrop: fontes indisponíveis",
            exhaustedKey: "mixdropExhausted",
          }));
        }
        rawUrl = 'https://mxdrop.top/e/' + selected.fileId;
      }
      if (!rawUrl) {
        return res.status(400).send("Parâmetro 'url' é obrigatório.");
      }

      const safeCheck = validateSafeUrl(rawUrl);
      if (!safeCheck.valid || !safeCheck.parsedUrl) {
        return res.status(400).send("URL inválida ou não autorizada.");
      }

      const host = safeCheck.parsedUrl.hostname.toLowerCase();
      if (!isMixdropEmbedHost(host)) {
        return res.status(400).send("Domínio fornecido não pertence à rede MixDrop.");
      }

      const sendFallbackHtml = (statusCode: number, message: string) => {
        // Sinal interno invisível: nunca expõe texto/mensagem crua no iframe —
        // o modal mantém o spinner e aciona o fallback silencioso.
        return res.status(statusCode).send(buildSilentPlayerErrorPage({ reason: message }));
      };

      const fileMatch = safeCheck.parsedUrl.pathname.match(/\/(?:f|e)\/([a-zA-Z0-9_-]+)/);
      const fileId = fileMatch ? fileMatch[1] : "";
      if (!fileId) {
        return res.status(400).send("ID de arquivo do MixDrop não encontrado.");
      }

      const cached = mixdropMemoryCache.get(fileId);
      let videoUrl = "";
      let posterUrl = "";
      let pageTitle = "Play Infinity • MixDrop Stream";

      if (selected) {
        // Fonte já verificada pelo pool (probe de bytes): usar direto, sem
        // forçar uma renovação que pode falhar e derrubar um play viável.
        videoUrl = selected.directUrl;
        if (cached) {
          posterUrl = cached.posterUrl;
          pageTitle = cached.title || pageTitle;
        }
      } else if (req.query.refresh !== '1' && cached && cached.expiresAt > Date.now() + 60000) {
        videoUrl = cached.videoUrl;
        posterUrl = cached.posterUrl;
        pageTitle = cached.title || pageTitle;
      } else {
        const fresh = (await resolveFreshMixdropToken(fileId, host)).token;
        if (!fresh) {
          return sendFallbackHtml(502, "Não foi possível desembalar os dados do player do MixDrop. Arquivo possivelmente deletado.");
        }
        videoUrl = fresh.videoUrl;
        posterUrl = fresh.posterUrl;
        pageTitle = fresh.title;
      }
      // Keep the same VPS egress for CDN tokens and preserve the original
      // embed ID even when the MP4 object has a different filename.
      const streamUrl = `/api/md-proxy?url=${encodeURIComponent(videoUrl)}&fileId=${encodeURIComponent(fileId)}`;

      if (req.query.format === 'json') {
        const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.protocol === 'https';
        const originHost = req.headers.host;
        const fullProxyUrl = `${isHttps ? 'https' : 'http'}://${originHost}${streamUrl}`;
        return res.json({ success: true, videoUrl: fullProxyUrl, proxyUrl: streamUrl, fileId, source: selected?.source || 'direct' });
      }

      return res.send(`
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
          <meta name="referrer" content="no-referrer">
          <title>${String(pageTitle).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</title>
          <style>
            html, body {
              margin: 0;
              padding: 0;
              width: 100%;
              height: 100%;
              background: #000;
              overflow: hidden;
            }
            #artplayer-container {
              position: absolute;
              top: 0;
              left: 0;
              width: 100%;
              height: 100%;
              background: #000;
            }
            video {
              object-fit: contain !important;
              width: 100% !important;
              height: 100% !important;
            }
            .art-mask,
            .art-top,
            .art-bottom,
            .art-controls,
            .art-controls-left,
            .art-controls-center,
            .art-controls-right,
            .art-state,
            .art-loading,
            .art-notice,
            .art-settings,
            .art-contextmenu,
            .art-progress,
            .btn, .button, [class*="ad"], [id*="ad"] {
              display: none !important;
              opacity: 0 !important;
              visibility: hidden !important;
              pointer-events: none !important;
            }
          </style>
          <script src="${ARTPLAYER_ASSET_URL}"></script>
          <script src="/mp4-mse-engine.js?v=9"></script>
        </head>
        <body>
          <div id="artplayer-container"></div>
          <script>
            (function() {
              window.parent.postMessage({ type: 'WATCHPLAY_SOURCE', provider: 'mixdrop', fileId: ${scriptJson(fileId)}, source: ${scriptJson(selected?.source || 'direct')}, playerFrameUrl: window.location.href }, '*');
              var videoUrl = ${JSON.stringify(streamUrl)};
              window.__PI_SCRUB_SOURCE__ = { url: videoUrl, kind: "mp4" };
              ${SCRUB_CAPTURE_SCRIPT}
              var posterUrl = ${JSON.stringify(posterUrl)};
              var initialResumeAt = ${Math.max(0, Number(req.query.t) || 0)};
              var resumeAt = ${Math.max(0, Number(req.query.t) || 0)};
              var startPaused = ${req.query.paused === '1'};
              // Intenção de pausa do usuário (comandos da skin) e se o
              // playback já começou alguma vez: el.paused sozinho não
              // distingue "usuário pausou" de "ainda não começou" (autoplay
              // inicial/fallback cedo), e startPaused só cobre a abertura.
              var userPauseIntent = startPaused;
              var playbackEverStarted = false;
              // Aviso mudo 1x por episódio de mute (ready, fallback
              // MSE→nativo e PLAY compartilham): retry re-postava e o
              // banner voltava depois do usuário ativar o som.
              // Desmutar manual rearma o aviso. Só posta se segue mudo
              // e tocando: desmute/pausa durante o play mudo em voo
              // não gera banner de som com som ligado/pausado.
              var autoplayMutedWarningPosted = false;
              var postAutoplayMutedWarningOnce = function (el) {
                // Pending vivo em OUTRO elemento ainda decide o
                // desfecho (done pausa este e retrya o pendente):
                // banner agora seria prematuro e consumiria o flag
                // do post no momento certo (rodada 11).
                if (pendingManualPlay && pendingManualPlay.el && pendingManualPlay.el !== el &&
                    pendingManualPlay.el.isConnected !== false && pendingManualPlay.el.paused) return;
                // Mudo pedido pelo usuário (MUTE/SET_MUTED/volume 0
                // desarma o fallback, rodada 18) não gera banner:
                // só o mudo do fallback de autoplay avisa.
                if (!mutedFallbackEngaged || autoplayMutedWarningPosted || !el || el.isConnected === false || !el.muted || el.paused || userPauseIntent) return;
                autoplayMutedWarningPosted = true;
                try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {}
              };
              // Pausa capturada no fallback MSE→nativo, mas VIVA: play
              // manual depois da captura (PLAY/TOGGLE/overlay/seek com
              // resume) limpa — wasPaused congelado no closure
              // re-pausava a fonte que o usuário mandou tocar.
              var wasPaused = false;
              // Comando manual depois da captura das prefs do
              // fallback: retry não restaura saved* por cima
              // (re-mutava quem acabou de ativar o som). POR
              // PROPRIEDADE: mexer só no volume não cancela restaurar
              // rate/mudo salvos (e vice-versa).
              var mseNativePrefsTouched = { rate: false, volume: false, muted: false };
              // Fallback mudo acionado (qualquer caminho: ready,
              // MSE→nativo, PLAY/TOGGLE): retry de prefs não desmuta
              // por cima dele. Era local do attemptPlay — PLAY mutando
              // não marcava e a restauração desmutava de volta.
              var mutedFallbackEngaged = false;
              // Play em voo ÚNICO p/ autoplay, MSE→nativo, ready,
              // overlay e PLAY/TOGGLE manual: caminho manual chamava
              // play() por fora da guarda, concorrendo com a tentativa
              // em voo — a rejeição do segundo mutava o som pedido e
              // postava banner. PLAY durante o voo vira intenção
              // pendente: tentativa automática negada re-tenta COM som
              // pelo gesto novo antes do fallback mudo; pausa durante
              // o voo cancela pendente e fallback (não ressuscita).
              var playInFlight = false;
              // Voo ativo registrado (rodada 14): booleano sozinho não
              // expunha manual/el/playFn/callbacks — play manual EM
              // VOO na hora do fallback MSE→nativo (overlay/PLAY/
              // TOGGLE/SEEK resume) não era pending nem armed, então
              // wasPaused re-pausava a fonte nativa e o reject stale
              // descartava onMutedFail/onSuccess (overlay travado
              // sobre o vídeo tocando). Descriptor sincroniza com as
              // mutações do voo (adoção/absorb/armed herdado).
              var activePlayFlight = null;
              var pendingManualPlay = null;
              // Desmute manual durante o voo (UNMUTE/SET_MUTED false/
              // volume>0/overlay): a rejeição da tentativa automática
              // não pode re-mutar por cima dele — consome a intenção
              // num retry COM som antes do fallback mudo (rodada 9).
              var manualUnmutePending = false;
              // Abort-retry armado tem geração e dono: sem isto, um
              // retry que nunca assentou (load travado) ficava órfão
              // no elemento e um canplay/seeked muito depois — já
              // noutra tentativa/fonte — ressuscitava callbacks e
              // intenção velhos. Só a geração mais recente vive;
              // voo novo consome a armada (mesclando callbacks/
              // intenção manual) e pausa desarma de verdade
              // (listeners + timer), não só bloqueia na hora.
              var abortRetryGeneration = 0;
              var armedAbortRetry = null;
              // Geração da FONTE: fallback MSE→nativo incrementa.
              // Voo que nasceu na fase MSE e só rejeita depois do
              // load() da fonte nativa é voo velho: não arma
              // abort-retry, não adota pending e não cai no
              // attemptMuted por cima da fonte nova (rodada 13) —
              // só libera o voo e o done processa o pending
              // (manual preservado ou tentativa nativa enfileirada).
              var playSourceGeneration = 0;
              var invalidateAbortRetry = function () {
                abortRetryGeneration++;
                var armed = armedAbortRetry;
                armedAbortRetry = null;
                if (armed && armed.disarm) armed.disarm();
              };
              var playWithMutedFallback = function (el, playFn, manual, onMutedFail, onSuccess, resumeMutedFallback, abortRetryCount) {
                var isLiveEl = function (candidate) { return !!candidate && candidate.isConnected !== false; };
                // Pending em elemento morto não suprime onMutedFail/
                // abort-retry nem bloqueia o fallback do vivo: trata
                // como ausente e limpa (rodada 9).
                var hasLivePending = function () {
                  if (pendingManualPlay && !isLiveEl(pendingManualPlay.el)) pendingManualPlay = null;
                  return !!pendingManualPlay;
                };
                if (!isLiveEl(el)) return;
                if (playInFlight) {
                  // Automática COM callback também enfileira: MSE→nativo
                  // durante voo do ready perdia o onMutedFail (overlay
                  // nunca aparecia se o voo falhasse no mudo).
                  if (manual || onMutedFail || onSuccess) {
                    // Pendente novo MESCLA callbacks em vez de
                    // sobrescrever: overlay clicado e PLAY da skin
                    // durante o mesmo voo perdiam o onSuccess do
                    // overlay (ficava sobre o vídeo tocando) ou o
                    // onMutedFail do PLAY (overlay nunca voltava).
                    var prevPending = hasLivePending() ? pendingManualPlay : null;
                    var chainCb = function (a, b) {
                      if (!a) return b;
                      if (!b || a === b) return a;
                      return function () { a(); b(); };
                    };
                    pendingManualPlay = {
                      el: el, playFn: playFn,
                      // Automática com callback enfileira SEM virar
                      // gesto manual (rodada 13): pending guarda o
                      // manual de quem enfileirou (mesclando com o
                      // anterior); done/adoção só tratam como gesto
                      // se manual de verdade.
                      manual: !!(manual || (prevPending && prevPending.manual)),
                      onMutedFail: chainCb(prevPending && prevPending.onMutedFail, onMutedFail),
                      onSuccess: chainCb(prevPending && prevPending.onSuccess, onSuccess),
                    };
                  }
                  return;
                }
                playInFlight = true;
                var flightRecord = { el: el, playFn: playFn, manual: !!manual, onMutedFail: onMutedFail, onSuccess: onSuccess, callbacksPreserved: false };
                activePlayFlight = flightRecord;
                var syncActivePlayFlight = function () {
                  if (activePlayFlight !== flightRecord) return;
                  flightRecord.el = el;
                  flightRecord.playFn = playFn;
                  flightRecord.manual = !!manual;
                  flightRecord.onMutedFail = onMutedFail;
                  flightRecord.onSuccess = onSuccess;
                };
                var flightSourceGeneration = playSourceGeneration;
                var isStaleFlight = function () { return flightSourceGeneration !== playSourceGeneration; };
                var hasLiveManualPending = function () { return hasLivePending() && !!pendingManualPlay.manual; };
                // Abort com pending só AUTOMÁTICO: absorve o pending
                // (callbacks/elemento novos) neste voo e arma o
                // abort-retry — sem isto o done retryava na hora,
                // antes do seek/load assentar, promovendo a
                // automática a gesto manual (rodada 13).
                var absorbAutoPending = function () {
                  if (!hasLivePending() || pendingManualPlay.manual) return;
                  var pending = pendingManualPlay;
                  pendingManualPlay = null;
                  el = pending.el;
                  playFn = pending.playFn;
                  var chainAbsorb = function (a, b) {
                    if (!a) return b;
                    if (!b || a === b) return a;
                    return function () { a(); b(); };
                  };
                  onMutedFail = chainAbsorb(onMutedFail, pending.onMutedFail);
                  onSuccess = chainAbsorb(onSuccess, pending.onSuccess);
                  syncActivePlayFlight();
                };
                // Falha terminal do attemptMuted com pendente só
                // AUTOMÁTICO no MESMO elemento (rodada 18): absorve o
                // pendente (callbacks encadeados) em vez de o done
                // disparar outra rodada attempt→attemptMuted já
                // sabidamente bloqueada — e o onMutedFail encadeado
                // dispara 1x, sem overlay prematuro por cima do
                // retry. Pendente em outro elemento vivo, manual ou
                // pausa do usuário: done decide, sem absorver.
                var absorbAutoPendingOnMutedFail = function () {
                  if (!hasLivePending() || pendingManualPlay.manual || pendingManualPlay.el !== el || userPauseIntent || !isLiveEl(el) || !el.paused) return false;
                  absorbAutoPending();
                  return true;
                };
                // Manual de quem CHAMOU, capturado antes do órfão
                // promover o voo (rodada 17): gesto novo zera o teto
                // herdado; órfão preservado é continuação e conta.
                var callerManual = !!manual;
                // Pending órfão sem voo (rodada 15): fallback MSE→nativo
                // com armed manual e SEM voo ativo grava pendingManualPlay
                // e limpa o armed — mas a entrada só consumia o armed.
                // O próximo voo (attemptPlay nativo automático ou PLAY
                // novo) nascia com o pending vivo: AbortError pulava o
                // armAbortRetry e retryava no meio do seek, NotAllowed
                // adotava o pendente velho como gesto novo e attemptMuted
                // suprimia onMutedFail/ciclo duplicado. Consome/mescla na
                // entrada (como o armed): manual/callbacks do pendente
                // vivo entram neste voo; el/playFn são os da chamada
                // nova (elemento/fonte atuais); pendente morto cai sem
                // mesclar callbacks.
                if (hasLivePending()) {
                  var orphanPending = pendingManualPlay;
                  pendingManualPlay = null;
                  manual = manual || !!orphanPending.manual;
                  var chainOrphan = function (a, b) {
                    if (!a) return b;
                    if (!b || a === b) return a;
                    return function () { a(); b(); };
                  };
                  onMutedFail = chainOrphan(orphanPending.onMutedFail, onMutedFail);
                  onSuccess = chainOrphan(orphanPending.onSuccess, onSuccess);
                  syncActivePlayFlight();
                }
                // Voo novo supersede o abort-retry armado: consome a
                // geração (desarma listeners/timer) e herda intenção
                // manual, teto de retries e callbacks vivos — sem
                // isto o retry órfão disparava depois do desfecho
                // deste voo, por cima de pausa/fonte nova. Quem
                // consome o armed NA ENTRADA é a tentativa do retry
                // (rodada 16): startPlayback/tryAutoPlay ouvem
                // canplay/seeked ANTES do retry armado, então o voo
                // deles desarmava o retry herdando retries sem +1 —
                // o teto nunca avançava (retries preso em 0, overlay
                // terminal nunca aparecia) e o resumeMuted do
                // attemptMuted abortado se perdia (entrava attempt
                // com som em vez de retomar mudo). Conta a tentativa
                // e preserva resumeMuted se quem chamou não definiu.
                if (armedAbortRetry) {
                  var armedRetry = armedAbortRetry;
                  armedAbortRetry = null;
                  abortRetryGeneration++;
                  if (armedRetry.disarm) armedRetry.disarm();
                  if (isLiveEl(armedRetry.el)) {
                    manual = manual || armedRetry.manual;
                    // Gesto manual NOVO não herda o teto (rodada 17):
                // PLAY/overlay/SEEK resume logo após aborts do autoplay
                // nascia já no teto e um único AbortError desistia sem
                // re-tentar. O +1 só conta quando a chamada automática
                // preempta o retry armado no evento.
                if (!callerManual) abortRetryCount = Math.max(abortRetryCount || 0, (armedRetry.retries || 0) + 1);
                    if (resumeMutedFallback === undefined) resumeMutedFallback = !!armedRetry.resumeMuted;
                    var chainArmed = function (a, b) {
                      if (!a) return b;
                      if (!b || a === b) return a;
                      return function () { a(); b(); };
                    };
                    onMutedFail = chainArmed(armedRetry.onMutedFail, onMutedFail);
                    onSuccess = chainArmed(armedRetry.onSuccess, onSuccess);
                    syncActivePlayFlight();
                  }
                }
                var done = function (ok) {
                  playInFlight = false;
                  if (activePlayFlight === flightRecord) activePlayFlight = null;
                  // Desmute só vale pro voo em que aconteceu: flag
                  // sobrevivendo ao settle vazava pro próximo PLAY e
                  // duplicava a tentativa com som antes do mudo.
                  manualUnmutePending = false;
                  if (userPauseIntent && el && !el.paused) { try { el.pause(); } catch (e) {} }
                  var pending = pendingManualPlay;
                  pendingManualPlay = null;
                  // Pendente em elemento já removido (reattach trocou o
                  // <video>) não retrya nem declara sucesso no elemento
                  // morto: só elemento vivo manda no desfecho.
                  var pendingLive = !!(pending && isLiveEl(pending.el));
                  var willRetry = !!(pendingLive && !userPauseIntent && pending.el.paused);
                  // onSuccess só com reprodução de fato: pausa durante
                  // o voo pausava o elemento aqui e o onSuccess do
                  // overlay removia o botão mesmo pausado. Com retry
                  // pendente, o sucesso desta tentativa ainda não é o
                  // desfecho — callbacks esperam o retry assentar.
                  if (!willRetry) {
                    // Voo stale não dispara onSuccess (rodada 16).
                    if (ok && !userPauseIntent && isLiveEl(el) && !el.paused && onSuccess && !flightRecord.callbacksPreserved && !isStaleFlight()) onSuccess();
                    if (pendingLive && !userPauseIntent && !pending.el.paused && pending.onSuccess) pending.onSuccess();
                    // Status intermediário pausado antes do retry
                    // pendente fazia o modal ler pausa/gesto no meio
                    // da troca: só o desfecho final reporta.
                    try { sendStatus(); } catch (e) {}
                  } else {
                    if (pending.el !== el && el && !el.paused) { try { el.pause(); } catch (e) {} }
                    var chainDone = function (a, b) {
                      if (!a) return b;
                      if (!b || a === b) return a;
                      return function () { a(); b(); };
                    };
                    // Callback do voo original só mescla se o elemento
                    // dele segue vivo: morto não manda no desfecho do
                    // retry vivo (rodada 11). Voo stale também não
                    // (rodada 16): manual MSE pausado pelo usuário não
                    // foi preservado no fallback; PLAY nativo novo
                    // enfileirou pending e o done stale encadeava
                    // onMutedFail/onSuccess do voo cancelado no voo
                    // novo (overlay duplicado/travado).
                    var originalLive = isLiveEl(el) && !flightRecord.callbacksPreserved && !isStaleFlight();
                    // Voo manual vivo não rebaixa pra automático só
                    // porque o pendente é automático (rodada 18):
                    // activePlayFlight.manual=false perdia a intenção
                    // e os callbacks encadeados num fallback MSE→nativo
                    // durante o retry (wasPaused re-pausava a fonte).
                    playWithMutedFallback(pending.el, pending.playFn, !!(pending.manual || (originalLive && manual)),
                      chainDone(originalLive ? onMutedFail : null, pending.onMutedFail),
                      chainDone(originalLive ? onSuccess : null, pending.onSuccess));
                  }
                };
                // AbortError é interrupção (seek/load), não bloqueio de
                // autoplay: não muta, não posta banner e não mostra
                // overlay — re-tenta quando o seek/load assentar
                // (canplay/seeked), no máximo 2x. Pausa do usuário
                // (userPauseIntent) nunca ressuscita.
                var armAbortRetry = function (resumeMuted) {
                  var retries = abortRetryCount || 0;
                  // Geração nova invalida qualquer retry armado antes
                  // (órfão de tentativa anterior): desarma o velho e
                  // herda intenção/callbacks/teto dele se ainda vivo.
                  var generation = ++abortRetryGeneration;
                  if (armedAbortRetry) {
                    var previousRetry = armedAbortRetry;
                    armedAbortRetry = null;
                    if (previousRetry.disarm) previousRetry.disarm();
                    if (isLiveEl(previousRetry.el)) {
                      manual = manual || previousRetry.manual;
                      retries = Math.max(retries, previousRetry.retries || 0);
                      // Resume mudo do retry anterior não se perde
                      // ao re-armar (rodada 16): a retomada segue
                      // mudo se o fallback continua engajado.
                      resumeMuted = resumeMuted || !!previousRetry.resumeMuted;
                      var chainPrevious = function (a, b) {
                        if (!a) return b;
                        if (!b || a === b) return a;
                        return function () { a(); b(); };
                      };
                      onMutedFail = chainPrevious(previousRetry.onMutedFail, onMutedFail);
                      onSuccess = chainPrevious(previousRetry.onSuccess, onSuccess);
                    }
                  }
                  if (retries >= 2) {
                    // Teto do abort-retry é terminal: sem isto o
                    // onMutedFail do PLAY/MSE morria e o overlay nunca
                    // aparecia. Com voo novo em andamento, enfileira
                    // os callbacks no pending em vez de declarar a
                    // falha por cima de quem pode tocar.
                    if (!userPauseIntent && isLiveEl(el) && el.paused && onMutedFail) {
                      if (playInFlight) playWithMutedFallback(el, playFn, manual, onMutedFail, onSuccess);
                      else if (hasLivePending()) {
                        var chainCeil = function (a, b) {
                          if (!a) return b;
                          if (!b || a === b) return a;
                          return function () { a(); b(); };
                        };
                        pendingManualPlay.onMutedFail = chainCeil(pendingManualPlay.onMutedFail, onMutedFail);
                        pendingManualPlay.onSuccess = chainCeil(pendingManualPlay.onSuccess, onSuccess);
                      } else onMutedFail();
                    }
                    return;
                  }
                  if (userPauseIntent || !isLiveEl(el) || !el.paused) return;
                  // Já pronto (readyState>=3, sem seek) NÃO é motivo
                  // pra desistir: era exatamente o caso em que o
                  // retry tinha que acontecer (seek/load assentou
                  // antes da rejeição) e a fonte ficava pausada
                  // esperando o dedo. O teto de 400ms abaixo
                  // re-tenta com readyState>=2.
                  var fired = false;
                  var retryTimer = null;
                  var disarm = function () {
                    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
                    try {
                      el.removeEventListener('canplay', retry);
                      el.removeEventListener('seeked', retry);
                      el.removeEventListener('loadeddata', retry);
                    } catch (e) {}
                  };
                  var retry = function () {
                    if (fired) return;
                    fired = true;
                    disarm();
                    // Geração velha não ressuscita: voo novo/pausa/
                    // retry mais novo já consumiu ou invalidou esta.
                    if (generation !== abortRetryGeneration) return;
                    if (armedAbortRetry && armedAbortRetry.generation === generation) armedAbortRetry = null;
                    // Retry armado na fase MSE não dispara na fonte
                    // nativa (fallback já invalidou; guarda dupla).
                    if (flightSourceGeneration !== playSourceGeneration) return;
                    // Tentativa nova já em voo supersede o retry, mas
                    // os callbacks dele não morrem: enfileira no
                    // pending (done só re-tenta se seguir pausado, sem
                    // duplicar play se o voo novo tocar).
                    if (!userPauseIntent && playInFlight && isLiveEl(el) && (manual || onMutedFail || onSuccess)) {
                      playWithMutedFallback(el, playFn, manual, onMutedFail, onSuccess);
                    } else if (!userPauseIntent && !playInFlight && isLiveEl(el) && el.paused) {
                      // Desmute manual enquanto o retry estava armado:
                      // retoma COM som, não re-muta (rodada 9).
                      var resume = resumeMuted && el.muted && mutedFallbackEngaged;
                      if (resumeMuted && !resume) manualUnmutePending = false;
                      playWithMutedFallback(el, playFn, manual, onMutedFail, onSuccess, resume, retries + 1);
                    }
                  };
                  armedAbortRetry = {
                    generation: generation, sourceGeneration: flightSourceGeneration, el: el, playFn: playFn, manual: manual,
                    onMutedFail: onMutedFail, onSuccess: onSuccess,
                    retries: retries, resumeMuted: !!resumeMuted, disarm: disarm,
                  };
                  try {
                    el.addEventListener('canplay', retry);
                    el.addEventListener('seeked', retry);
                    el.addEventListener('loadeddata', retry);
                  } catch (e) {
                    if (armedAbortRetry && armedAbortRetry.generation === generation) armedAbortRetry = null;
                    return;
                  }
                  // Seeked/canplay podem ter passado antes da rejeição
                  // assentar: teto curto re-tenta se já está pronto.
                  retryTimer = setTimeout(function () {
                    retryTimer = null;
                    if (!fired && generation === abortRetryGeneration && isLiveEl(el) && el.readyState >= 2 && !el.seeking) retry();
                  }, 400);
                };
                var attemptMuted = function () {
                  // Elemento pode ter desconectado durante o attempt:
                  // não muta nem toca elemento morto (playFn pode ser
                  // art.play() do elemento novo) — done decide pending.
                  if (!isLiveEl(el)) { done(false); return; }
                  // Já mudo antes do fallback = mudo do usuário/
                  // salvo, não do autoplay (rodada 18): não engaja
                  // nem gera banner. Engajado de antes segue true.
                  if (!el.muted) mutedFallbackEngaged = true;
                  mseNativePrefsTouched.muted = true;
                  el.muted = true;
                  var mp;
                  try { mp = playFn(); } catch (e) {
                    if (isStaleFlight()) { done(false); return; }
                    // Desmute durante o voo mudo (voz/slider, sem PLAY):
                    // uma tentativa com som antes do onMutedFail.
                    // Pendente só automático não bloqueia o retry com
                    // som do desmute manual (rodada 18): só pendente
                    // MANUAL assume o desfecho, igual ao attempt.
                    if (!(e && e.name === "AbortError") && manualUnmutePending && isLiveEl(el) && !el.muted && !userPauseIntent && !hasLiveManualPending()) {
                      manualUnmutePending = false;
                      manual = true;
                      syncActivePlayFlight();
                      attempt(true);
                      return;
                    }
                    var abortSync = e && e.name === "AbortError" && !hasLiveManualPending();
                    if (!abortSync && !(e && e.name === "AbortError")) absorbAutoPendingOnMutedFail();
                    var failSync = !abortSync && onMutedFail && !userPauseIntent && isLiveEl(el) && el.paused && !hasLivePending();
                    if (abortSync) absorbAutoPending();
                    done(false);
                    if (abortSync) armAbortRetry(true);
                    if (failSync) onMutedFail();
                    return;
                  }
                  if (!mp || typeof mp.then !== "function") { if (mutedFallbackEngaged) postAutoplayMutedWarningOnce(el); done(true); return; }
                  mp.then(function () { if (mutedFallbackEngaged) postAutoplayMutedWarningOnce(el); done(true); }, function (err) {
                    if (isStaleFlight()) { done(false); return; }
                    // AbortError (seek/load interrompeu o play mudo) não
                    // é bloqueio: overlay/banner não aparecem e o retry
                    // pós-seek/load retoma mudo (banner só se tocar).
                    // Pausa durante o voo ou PLAY pendente assumindo:
                    // overlay/fallback do attempt velho não aparece.
                    var aborted = err && err.name === "AbortError";
                    if (!aborted && manualUnmutePending && isLiveEl(el) && !el.muted && !userPauseIntent && !hasLiveManualPending()) {
                      manualUnmutePending = false;
                      manual = true;
                      syncActivePlayFlight();
                      attempt(true);
                      return;
                    }
                    if (!aborted) absorbAutoPendingOnMutedFail();
                    var fail = !aborted && onMutedFail && !userPauseIntent && isLiveEl(el) && el.paused && !hasLivePending();
                    var retryAbort = aborted && !hasLiveManualPending();
                    if (retryAbort) absorbAutoPending();
                    done(false);
                    if (retryAbort) armAbortRetry(true);
                    if (fail) onMutedFail();
                  });
                };
                var attempt = function (isManualRetry) {
                  var p;
                  try { p = playFn(); } catch (e) {
                    if (isStaleFlight()) { done(false); return; }
                    var abortSync = e && e.name === "AbortError" && !hasLiveManualPending();
                    if (abortSync) absorbAutoPending();
                    done(false);
                    if (abortSync) armAbortRetry(false);
                    return;
                  }
                  if (!p || typeof p.then !== "function") { if (el.muted && mutedFallbackEngaged) postAutoplayMutedWarningOnce(el); done(true); return; }
                  p.then(function () { if (el.muted && mutedFallbackEngaged) postAutoplayMutedWarningOnce(el); done(true); }, function (err) {
                    if (isStaleFlight()) { done(false); return; }
                    if (err && err.name === "AbortError" && !userPauseIntent && !hasLiveManualPending()) {
                      absorbAutoPending();
                      done(false);
                      armAbortRetry(false);
                      return;
                    }
                    if (userPauseIntent || !err || err.name !== "NotAllowedError") { done(false); return; }
                    var pendingAdopt = pendingManualPlay;
                    // Pending NOVO durante o retry adotado também é
                    // adotado (rodada 9): exigir !isManualRetry fazia
                    // o attemptMuted re-mutar por cima do PLAY/desmute
                    // novo. Sem pending novo não há loop: a adoção
                    // consome o pendente.
                    // Pending já mudo também adota: exigir !muted
                    // jogava o gesto manual no attemptMuted, que
                    // ligava mutedFallbackEngaged e postava banner
                    // por um mudo que já era do usuário/fallback.
                    // Adoção consome o pendente, sem loop. Só pending
                    // MANUAL adota como gesto (rodada 13): automática
                    // com callback espera o done e retrya como
                    // automática, sem repetir attempt com som como se
                    // fosse gesto novo do usuário.
                    if (pendingAdopt && pendingAdopt.manual && isLiveEl(pendingAdopt.el)) {
                      var pending = pendingAdopt;
                      pendingManualPlay = null;
                      var adoptOriginalLive = isLiveEl(el);
                      el = pending.el;
                      playFn = pending.playFn;
                      manual = true;
                      // Callbacks do pendente mesclam com os da
                      // tentativa automática: substituir perdia o
                      // onSuccess/onMutedFail de quem começou o voo.
                      var chainAdopt = function (a, b) {
                        if (!a) return b;
                        if (!b || a === b) return a;
                        return function () { a(); b(); };
                      };
                      onMutedFail = chainAdopt(adoptOriginalLive ? onMutedFail : null, pending.onMutedFail);
                      onSuccess = chainAdopt(adoptOriginalLive ? onSuccess : null, pending.onSuccess);
                      syncActivePlayFlight();
                      manualUnmutePending = false;
                      attempt(true);
                      return;
                    }
                    if (pendingAdopt && !isLiveEl(pendingAdopt.el)) pendingManualPlay = null;
                    // Desmute manual sem PLAY pendente (volume/UNMUTE
                    // durante o voo): retry COM som 1x antes de mutar.
                    if (manualUnmutePending && isLiveEl(el) && !el.muted) {
                      manualUnmutePending = false;
                      manual = true;
                      syncActivePlayFlight();
                      attempt(true);
                      return;
                    }
                    attemptMuted();
                  });
                };
                if (resumeMutedFallback && el.muted && mutedFallbackEngaged) attemptMuted();
                else { if (resumeMutedFallback) manualUnmutePending = false; attempt(manual); }
              };
              // Seek pedido antes do loadedmetadata (readyState 0 ou
              // duration 0/NaN): diferir e aplicar no loadedmetadata/
              // canplay/durationchange, como BYSE/Saimo/StreamTape.
              // Antes o clamp com duration=0 zerava o alvo e o
              // currentTime em readyState 0 se perdia.
              var pendingSeekTarget = null;
              var pendingSeekEndMargin = 0;
              var pendingSeekResumePlay = false;
              function clampMixdropSeekTarget(t, duration, endMargin) {
                var upper = isFinite(duration) && duration > 0
                  ? Math.max(0, duration - (endMargin || 0))
                  : Infinity;
                return Math.max(0, Math.min(t, upper));
              }
              function applyPendingSeek() {
                if (pendingSeekTarget === null) return false;
                var v = (typeof art !== "undefined" && art && art.video) || document.querySelector("video");
                if (!v || v.readyState < 1 || !(v.duration > 0 || v.duration === Infinity)) return false;
                var t = clampMixdropSeekTarget(pendingSeekTarget, v.duration, pendingSeekEndMargin);
                var resumePlay = pendingSeekResumePlay;
                pendingSeekTarget = null;
                pendingSeekEndMargin = 0;
                pendingSeekResumePlay = false;
                initialResumeAt = t;
                if (typeof bufferRecovery !== "undefined" && bufferRecovery && bufferRecovery.command) {
                  try { bufferRecovery.command("SEEK"); } catch (e) {}
                }
                try {
                  if (typeof art !== "undefined" && art) art.currentTime = t;
                  else v.currentTime = t;
                } catch (e) { try { v.currentTime = t; } catch (e2) {} }
                if (resumePlay && v.paused && !userPauseIntent) {
                  userPauseIntent = false;
                  wasPaused = false;
                  playWithMutedFallback(v, function () { return v.play(); }, true);
                }
                return true;
              }
              function requestSeek(t, endMargin, resumePlay) {
                pendingSeekTarget = Math.max(0, t);
                pendingSeekEndMargin = endMargin || 0;
                pendingSeekResumePlay = !!resumePlay;
                initialResumeAt = pendingSeekTarget;
                applyPendingSeek();
              }
              function bindPendingSeek(v) {
                if (!v || v.__piPendingSeekBound || typeof v.addEventListener !== "function") return;
                v.__piPendingSeekBound = true;
                v.addEventListener("loadedmetadata", applyPendingSeek);
                v.addEventListener("canplay", applyPendingSeek);
                v.addEventListener("durationchange", applyPendingSeek);
              }

              // Opção A: transmuxing MP4 → fMP4 via MSE — baixa o vídeo em janelas
              // de ~6s (fetch Range) e alimenta o MediaSource com buffer controlado.
              // Fallback gracioso pro playback nativo (src direto) em qualquer falha.
              var mseDeadlineTimer = null;
              var msePlayingHandler = null;
              var msePlayingVideo = null;
              var mseParkHandler = null;
              var mseParkVideo = null;
              var mseSeekHandler = null;
              var mseSeekVideo = null;
              // Geração por attach: callback/listener/deadline de attach
              // anterior (reattach, engine destruído) não pode derrubar
              // nem limpar o prazo do attach atual.
              var mseAttachGeneration = 0;
              // URL do attach vigente: reattach com URL nova e fallback
              // nativo não pode recarregar a videoUrl original.
              var mseAttachUrl = videoUrl;
              // Elemento do attach vigente: mseNative só era chamado
              // de dentro do customType (que RECEBE o video), mas
              // procurava o elemento em artInstance/querySelector —
              // no callback síncrono do attach o Artplayer ainda nem
              // terminou de construir (artInstance só nasce depois)
              // e, se a busca falhasse, o fallback retornava false
              // sem marcar __piMseNative nem postar o diagnóstico:
              // quem chamava atribuía o src nativo por fora da
              // guarda e a graça MSE→nativo nunca chegava ao modal.
              var mseAttachVideo = null;
              // Motivo de transição real que não pôde postar por
              // falta de elemento: o retry (attach_null do mesmo
              // attach) posta ELE, não o attach_null suprimido.
              var msePendingDiagnosticReason = null;
              var clearMseDeadline = function () {
                if (mseDeadlineTimer) { clearTimeout(mseDeadlineTimer); mseDeadlineTimer = null; }
                if (msePlayingHandler && msePlayingVideo) {
                  try { msePlayingVideo.removeEventListener('playing', msePlayingHandler); } catch (e) {}
                }
                msePlayingHandler = null;
                msePlayingVideo = null;
                if (mseSeekHandler && mseSeekVideo) {
                  try { mseSeekVideo.removeEventListener('seeked', mseSeekHandler); } catch (e) {}
                }
                mseSeekHandler = null;
                mseSeekVideo = null;
                if (mseParkHandler) {
                  if (mseParkVideo) {
                    try { mseParkVideo.removeEventListener('play', mseParkHandler); } catch (e) {}
                  }
                  try { document.removeEventListener('visibilitychange', mseParkHandler); } catch (e) {}
                  try { window.removeEventListener('online', mseParkHandler); } catch (e) {}
                  mseParkHandler = null;
                  mseParkVideo = null;
                }
              };
              // Diagnóstico nativeFallback só se um engine MSE existiu
              // de fato: no_mse/attach_null nascem nativos em t≈0 (sem
              // tempo MSE comido, watchdog do modal já cobre) e postar
              // a graça ali era falso MSE→nativo — StreamTape sem
              // engine também não posta. Flag (não o engine atual):
              // mseNative destrói o engine antes de postar, e retry
              // após el ausente ainda é transição MSE→nativo real.
              // A flag liga também no callback do attach (síncrono ou
              // não): codec/fatal síncrono caía pro nativo ANTES do
              // attach retornar engine, a flag ainda era false e o
              // diagnóstico/graça nunca postava.
              var mseEngineEverAttached = false;
              var mseDiagnosticReason = function (reason) {
                var raw = String(reason || "");
                // Prefixo de quem chamou não entra no motivo:
                // fatal:codec_* escondia o codec e fatal:mse_*
                // duplicava o mse_fatal: (igual ao StreamTape).
                while (raw.indexOf("fatal:") === 0) raw = raw.slice("fatal:".length);
                // Codec: corta DEPOIS do prefixo e preserva o mime
                // inteiro (vídeo+áudio), igual ao StreamTape. Sem
                // colon/mime continua codec, sem detalhe vazio.
                if (raw === "codec_unsupported" || raw.indexOf("codec_unsupported:") === 0) {
                  var codecDetail = raw.slice("codec_unsupported".length).replace(/^:/, "")
                    .replace(/[^a-zA-Z0-9_:.\/=;,-]/g, "").slice(0, 140);
                  return codecDetail ? "mse_codec:" + codecDetail : "mse_codec";
                }
                var r = raw.replace(/[^a-zA-Z0-9_:.\/-]/g, "").slice(0, 80);
                if (r === "mse_timeout") return "mse_timeout";
                if (r === "mse_fatal" || r === "mse_fatal:") return "mse_fatal";
                if (r.indexOf("mse_fatal:") === 0) return r;
                return r ? "mse_fatal:" + r : "mse_fatal";
              };
              var mseNative = function (reason) {
                try { console.log('[md-mse] fallback nativo:', reason); } catch (e) {}
                clearMseDeadline();
                if (window.__piMseNative) return true; // já está no nativo (recovery pode ter recarregado)
                // Destroy só DEPOIS da guarda __piMseNative (igual ao
                // StreamTape): destroy pode disparar onFatal/onFallback
                // síncrono (sb.abort/ms.close) e, com a guarda ainda
                // baixa, a reentrada recursava no mseNative, postava o
                // diagnóstico com o motivo do callback e recarregava o
                // src por cima da carga que esta chamada ia iniciar.
                // mseAttachVideo primeiro: em reattach que recria o
                // Artplayer, customType.mp4 recebe o <video> novo
                // enquanto window.artInstance ainda pode apontar pra
                // instância antiga — priorizar artInstance atribuía
                // o src no elemento velho e deixava o novo sem src.
                var el = mseAttachVideo || (window.artInstance && window.artInstance.video) || document.querySelector('video');
                // Sem elemento não assumiu a carga: quem chamou atribui o
                // src direto (customType). Marcar __piMseNative aqui sem
                // elemento travaria qualquer retry posterior — mas o
                // motivo de uma transição real fica pendente pro retry
                // postar o diagnóstico/graça em vez de perdê-lo.
                if (!el) {
                  if (window.__piMseEngine) {
                    try { window.__piMseEngine.destroy(); } catch (e) {}
                    window.__piMseEngine = null;
                  }
                  // Callback síncrono do destroy pode ter achado o
                  // elemento e assumido o nativo: não retorna false
                  // (quem chamou atribuiria o src de novo por cima).
                  if (window.__piMseNative) return true;
                  if (mseEngineEverAttached && reason !== 'no_mse' && reason !== 'attach_null') {
                    msePendingDiagnosticReason = reason;
                  }
                  return false;
                }
                var effectiveReason = msePendingDiagnosticReason || reason;
                msePendingDiagnosticReason = null;
                var shouldPostDiagnostic = mseEngineEverAttached &&
                  effectiveReason !== 'no_mse' && effectiveReason !== 'attach_null';
                // Guarda ANTES do post/load: reentrada (callback do
                // load, segundo mseNative) já enxerga o nativo e não
                // duplica diagnóstico nem recarrega o src.
                window.__piMseNative = true;
                if (shouldPostDiagnostic) {
                  try { window.parent.postMessage({ type: "WATCHPLAY_DIAGNOSTIC", provider: "srv_mixdrop", reason: mseDiagnosticReason(effectiveReason), nativeFallback: true }, "*"); } catch (e) {}
                }
                // Troca de fonte invalida o abort-retry armado na
                // fase MSE (rodada 13): retry velho disparava no
                // loadeddata/canplay da fonte nativa — inclusive
                // dando play sozinho com wasPaused sem intenção do
                // usuário — carregando retries/callbacks da fase
                // anterior. Intenção MANUAL (pending ou retry
                // armado) não morre: vira pending manual pro voo
                // nativo consumir; pending só automático é da fase
                // velha e a tentativa nativa o supersede.
                playSourceGeneration++;
                var preservedManualPlay = !!(pendingManualPlay && pendingManualPlay.manual &&
                  pendingManualPlay.el && pendingManualPlay.el.isConnected !== false);
                // Play manual EM VOO (rodada 14): não é pending nem
                // armed — sem preservar aqui, wasPaused virava true
                // (playbackEverStarted + el.paused) e o attemptPlay
                // nativo pausava em vez de tocar; o load() abortava
                // o voo e o done stale descartava manual/callbacks
                // (onSuccess do overlay nunca removia o overlay).
                // Vira pending manual com callbacks mesclados;
                // callbacksPreserved impede o done stale de mesclar
                // os originais de novo (duplicaria). Pausa do usuário
                // depois do gesto não ressuscita.
                if (activePlayFlight && activePlayFlight.manual && !userPauseIntent &&
                    activePlayFlight.el && activePlayFlight.el.isConnected !== false) {
                  var chainActive = function (a, b) {
                    if (!a) return b;
                    if (!b || a === b) return a;
                    return function () { a(); b(); };
                  };
                  // Só mescla callbacks do pending se ele foi
                  // preservado de verdade (rodada 15): pendente
                  // automático da fase MSE velha (descartado abaixo)
                  // ou de elemento morto encadeava onMutedFail/
                  // onSuccess no pending manual novo. el/playFn do
                  // voo ativo capturados em locais: closure fallback
                  // não pode reler o mutável activePlayFlight depois.
                  var prevPendingForActive = preservedManualPlay ? pendingManualPlay : null;
                  var activeFlightEl = activePlayFlight.el;
                  var activeFlightPlayFn = activePlayFlight.playFn;
                  pendingManualPlay = {
                    el: preservedManualPlay ? pendingManualPlay.el : activeFlightEl,
                    playFn: preservedManualPlay ? pendingManualPlay.playFn : (activeFlightPlayFn || function () { return activeFlightEl.play(); }),
                    manual: true,
                    onMutedFail: chainActive(activePlayFlight.onMutedFail, prevPendingForActive && prevPendingForActive.onMutedFail),
                    onSuccess: chainActive(activePlayFlight.onSuccess, prevPendingForActive && prevPendingForActive.onSuccess),
                  };
                  activePlayFlight.callbacksPreserved = true;
                  preservedManualPlay = true;
                }
                if (armedAbortRetry && armedAbortRetry.manual && armedAbortRetry.el &&
                    armedAbortRetry.el.isConnected !== false) {
                  var armedManual = armedAbortRetry;
                  if (preservedManualPlay) {
                    var chainPreserved = function (a, b) {
                      if (!a) return b;
                      if (!b || a === b) return a;
                      return function () { a(); b(); };
                    };
                    pendingManualPlay.onMutedFail = chainPreserved(armedManual.onMutedFail, pendingManualPlay.onMutedFail);
                    pendingManualPlay.onSuccess = chainPreserved(armedManual.onSuccess, pendingManualPlay.onSuccess);
                  } else {
                    pendingManualPlay = {
                      el: armedManual.el, playFn: armedManual.playFn || function () { return armedManual.el.play(); },
                      manual: true, onMutedFail: armedManual.onMutedFail, onSuccess: armedManual.onSuccess,
                    };
                    preservedManualPlay = true;
                  }
                }
                invalidateAbortRetry();
                if (pendingManualPlay && !pendingManualPlay.manual) pendingManualPlay = null;
                if (window.__piMseEngine) {
                  try { window.__piMseEngine.destroy(); } catch (e) {}
                  window.__piMseEngine = null;
                }
                // Pausa vigente ANTES de src/load (load reseta o elemento):
                // intenção viva do usuário (userPauseIntent nasce de
                // startPaused e PLAY/TOGGLE atualizam), ou el.paused
                // depois de já ter tocado (pausa da recovery/holding não
                // é do usuário). startPaused cru é stale: PLAY antes do
                // fallback limpava a intenção e o capture re-pausava.
                var recoveryHolding = typeof bufferRecovery !== 'undefined' && bufferRecovery && bufferRecovery.holding;
                wasPaused = !preservedManualPlay && (userPauseIntent || (!!el.paused && playbackEverStarted && !recoveryHolding));
                // Seek diferido pendente vence a posição atual (que
                // ainda é a antiga/0 antes do metadata). Sem pendente,
                // initialResumeAt só vale enquanto nada tocou (posição
                // ainda não carregada): depois de tocar, currentTime 0
                // é legítimo (voltou pro início) e não pode cair no
                // ponto de retomada velho.
                var pos = pendingSeekTarget !== null ? pendingSeekTarget : ((el && el.currentTime) || (!playbackEverStarted ? initialResumeAt : 0) || 0);
                // initialResumeAt passa a ser a posição do fallback: o
                // art.on("ready") relê ele e não pode ressuscitar a
                // retomada antiga por cima do pos (ex.: pos 0).
                initialResumeAt = pos;
                var posEndMargin = pendingSeekEndMargin;
                var posResumePlay = pendingSeekResumePlay;
                pendingSeekTarget = null;
                pendingSeekEndMargin = 0;
                pendingSeekResumePlay = false;
                if (posResumePlay) { wasPaused = false; userPauseIntent = false; }
                // load() reseta playbackRate p/ 1: preserva velocidade/volume.
                var savedRate = (el && el.playbackRate) || 1;
                var savedVolume = el && typeof el.volume === 'number' ? el.volume : 1;
                var savedMuted = !!(el && el.muted);
                mseNativePrefsTouched = { rate: false, volume: false, muted: false };
                // Fallback mudo que engajou na fase MSE e segue mudo
                // continua engajado na fonte nativa (rodada 13):
                // zerar aqui perdia o aviso — restorePrefs reaplica
                // savedMuted, o play nativo resolve sem
                // NotAllowedError e tocava mudo sem banner. Desmute
                // do usuário (savedMuted false) ou mudo dele
                // (engaged false) não gera aviso. Banner não reseta:
                // mesmo episódio de mute.
                mutedFallbackEngaged = mutedFallbackEngaged && savedMuted;
                if (el) {
                  el.src = mseAttachUrl || videoUrl;
                  try { el.load(); } catch (e) {}
                  // Seek uma vez, play em toda chance (irmão do
                  // StreamTape): play() após o seek de retomada pode
                  // rejeitar AbortError e o once antigo deixava a
                  // fonte pronta pausada esperando o dedo.
                  var seekApplied = false;
                  // Prefs restauram UMA vez, POR PROPRIEDADE e mesmo
                  // com play em voo: propriedade mexida durante o voo
                  // fica (touched), as outras restauram já — esperar
                  // o voo assentar perdia a restauração quando o
                  // playing desarmava os listeners. Com fallback mudo
                  // acionado, só o muted não restaura (desmutar ali só
                  // faria o play ser negado de novo).
                  var prefsRestored = false;
                  var restorePrefs = function () {
                    // Prefs restauram ANTES da pausa e mesmo já
                    // tocando: load() resetou o rate e fonte pausada
                    // (ou já em reprodução no canplay, sem passar pelo
                    // attemptPlay) nunca restaurava — tocava em 1x/
                    // volume errado e o playing desarmava os listeners.
                    if (prefsRestored) return;
                    prefsRestored = true;
                    try {
                      if (!mseNativePrefsTouched.rate) el.playbackRate = savedRate;
                      if (!mseNativePrefsTouched.volume) el.volume = savedVolume;
                      if (!mseNativePrefsTouched.muted && !mutedFallbackEngaged) el.muted = savedMuted;
                    } catch (e) {}
                  };
                  var attemptPlay = function () {
                    restorePrefs();
                    if (wasPaused || userPauseIntent) {
                      try { el.pause(); } catch (e) {}
                      return;
                    }
                    playWithMutedFallback(el, function () { return el.play(); }, false, function () {
                      if (window.artInstance && window.artInstance.play) {
                        window.artInstance.play().catch(function () {});
                      }
                    });
                  };
                  var startPlayback = function () {
                    if (!seekApplied) {
                      seekApplied = true;
                      if (pos > 1) {
                        if (typeof bufferRecovery !== 'undefined' && bufferRecovery && bufferRecovery.command) {
                          try { bufferRecovery.command('SEEK'); } catch (e) {}
                        }
                        try { el.currentTime = clampMixdropSeekTarget(pos, el.duration, posEndMargin); } catch (e) {}
                      }
                    }
                    // Prefs mesmo se já tocando (PLAY/ready venceu o
                    // canplay): sem isto o restore dependia de estar
                    // pausado e o playing desarmava sem restaurar.
                    restorePrefs();
                    // userPauseIntent relido aqui: pausa pedida entre o
                    // load e o canplay também segura o play. Retry usa o
                    // mesmo attemptPlay: AbortError do seek não perde o
                    // fallback mudo se o retry for negado por autoplay.
                    if (el.paused) attemptPlay();
                  };
                  // Desarma ao tocar: seek/canplay futuros (scrub com
                  // pausa, stall) não podem re-disparar play sozinho.
                  var disarmStartPlayback = function () {
                    restorePrefs();
                    el.removeEventListener('loadedmetadata', startPlayback);
                    el.removeEventListener('canplay', startPlayback);
                    el.removeEventListener('seeked', startPlayback);
                    el.removeEventListener('playing', disarmStartPlayback);
                  };
                  el.addEventListener('loadedmetadata', startPlayback);
                  el.addEventListener('canplay', startPlayback);
                  el.addEventListener('seeked', startPlayback);
                  el.addEventListener('playing', disarmStartPlayback);
                  if (el.readyState >= 2) {
                    startPlayback();
                  }
                }
                return true;
              };

              ${ARTPLAYER_VOLUME_FIX_SNIPPET}
              var art = new Artplayer({
                container: "#artplayer-container",
                url: videoUrl,
                type: "mp4",
                customType: {
                  mp4: function (video, url, artInstance) {
                    // Novo attach invalida tudo do anterior: geração
                    // nova (callback/listener velho vira no-op), prazo
                    // e listener playing removidos, engine anterior
                    // destruído (senão dois engines brigam pelo mesmo
                    // <video> no reattach).
                    var attachGeneration = ++mseAttachGeneration;
                    mseAttachUrl = url;
                    mseAttachVideo = video;
                    msePendingDiagnosticReason = null;
                    clearMseDeadline();
                    if (window.__piMseEngine) {
                      try { window.__piMseEngine.destroy(); } catch (e) {}
                      window.__piMseEngine = null;
                    }
                    // Flag do diagnóstico é DESTE attach: callback
                    // síncrono (no_mse) antes do engine retornar não
                    // herda o "engine existiu" do attach anterior.
                    mseEngineEverAttached = false;
                    if (window.__piMseNative) { video.src = url; return; }
                    if (window.PlayInfinityMp4Mse && window.MediaSource && typeof window.MediaSource.isTypeSupported === 'function') {
                      var engine = null;
                      try {
                        engine = window.PlayInfinityMp4Mse.attach(video, url, {
                          initialTime: initialResumeAt > 2 ? initialResumeAt : 0,
                          onFatal: function (reason) {
                            if (attachGeneration !== mseAttachGeneration) return;
                            mseEngineEverAttached = true;
                            mseNative('fatal:' + reason);
                          },
                          onFallback: function (reason) {
                            if (attachGeneration !== mseAttachGeneration) return;
                            // no_mse nasce nativo (sem graça); qualquer
                            // outro fallback é engine real, mesmo síncrono.
                            if (reason !== 'no_mse') mseEngineEverAttached = true;
                            mseNative(reason);
                          }
                        });
                      } catch (e) {
                        engine = null;
                      }
                      if (attachGeneration !== mseAttachGeneration) {
                        // Reattach reentrante durante callback síncrono:
                        // este engine é do attach velho.
                        if (engine) { try { engine.destroy(); } catch (e) {} }
                        return;
                      }
                      if (window.__piMseNative) {
                        // Callback síncrono já caiu pro nativo e atribuiu
                        // src+load: engine retornado depois é zumbi, não
                        // sobrescreve __piMseEngine nem arma deadline.
                        if (engine) { try { engine.destroy(); } catch (e) {} }
                        window.__piMseEngine = null;
                        return;
                      }
                      window.__piMseEngine = engine;
                      if (engine) mseEngineEverAttached = true;
                      if (engine) {
                        // Mesmo prazo do StreamTape: sem playing em 4,5s o
                        // nativo assume com tempo de entregar metadados
                        // antes do watchdog de 8s do modal (MixDrop não
                        // tinha prazo e o MSE comia a janela inteira).
                        // Guarda POR ATTACH: playbackEverStarted é da
                        // sessão (fonte anterior tocou não prova esta).
                        var attachPlayed = false;
                        var mseDeadlineRearms = 0;
                        // Baseline já nasce no alvo da retomada/seek
                        // pendente: salto inicial não é progresso, mas
                        // tocar a partir dele também não parece salto.
                        var mseDeadlineLastTime = Math.max(video.currentTime || 0, initialResumeAt || 0);
                        var mseDeadlineLastCheckAt = Date.now();
                        // Mesmo contrato do StreamTape: pausa intencional/
                        // autoplay bloqueado com fonte provada, aba oculta
                        // ou offline ESTACIONA o prazo (sem loop de 1s) e
                        // volta a contar no play/volta da aba/rede; fonte
                        // provada com play pendente ganha graça limitada.
                        var mseDeadlineParkWorthy = function () {
                          // userPauseIntent nasce de startPaused e é
                          // atualizado nos comandos; startPaused cru é
                          // stale depois do primeiro play e estacionaria
                          // pausa que não é mais do usuário.
                          return (video.paused && (userPauseIntent || (video.readyState >= 2 && video.duration > 0))) ||
                            (typeof document !== 'undefined' && document.hidden) ||
                            (typeof navigator !== 'undefined' && navigator.onLine === false);
                        };
                        var parkMseDeadline = function () {
                          if (mseParkHandler) return;
                          mseParkVideo = video;
                          mseParkHandler = function () {
                            if (attachGeneration !== mseAttachGeneration) return;
                            var handler = mseParkHandler;
                            mseParkHandler = null;
                            mseParkVideo = null;
                            try { video.removeEventListener('play', handler); } catch (e) {}
                            try { document.removeEventListener('visibilitychange', handler); } catch (e) {}
                            try { window.removeEventListener('online', handler); } catch (e) {}
                            if (attachPlayed || window.__piMseNative) { clearMseDeadline(); return; }
                            if (mseDeadlineParkWorthy()) { parkMseDeadline(); return; }
                            // Progresso feito ESTACIONADO (aba oculta/
                            // offline tocando, playing perdido) prova
                            // reprodução: resetar a baseline sem julgar
                            // apagava a prova e o prazo novo virava
                            // mse_timeout falso na volta. Seek pousando
                            // (seeking/pendente) não prova.
                            var parkedCur = video.currentTime || 0;
                            var parkedElapsedSec = Math.max(0, (Date.now() - mseDeadlineLastCheckAt) / 1000);
                            var parkedDeltaSec = parkedCur - mseDeadlineLastTime;
                            if (!video.paused && !video.seeking && pendingSeekTarget === null && parkedDeltaSec > 0.25 && parkedDeltaSec <= parkedElapsedSec * 2 + 0.5) {
                              attachPlayed = true;
                              playbackEverStarted = true;
                              clearMseDeadline();
                              return;
                            }
                            mseDeadlineRearms = 0;
                            // Alvo só entra na baseline se o seek ainda
                            // não pousou (pendente/seeking/sem
                            // metadados): seek que falhou e tocou do
                            // início deixava a baseline no alvo velho,
                            // delta sempre negativo, prova morta.
                            var parkedTarget = pendingSeekTarget !== null
                              ? pendingSeekTarget
                              : ((video.seeking || video.readyState < 1) ? (initialResumeAt || 0) : 0);
                            mseDeadlineLastTime = Math.max(parkedCur, parkedTarget);
                            mseDeadlineLastCheckAt = Date.now();
                            armMseDeadline(4500);
                          };
                          video.addEventListener('play', mseParkHandler);
                          try { document.addEventListener('visibilitychange', mseParkHandler); } catch (e) {}
                          try { window.addEventListener('online', mseParkHandler); } catch (e) {}
                        };
                        var armMseDeadline = function (delayMs) {
                          var timerId = setTimeout(function () {
                            // Timer velho não anula a referência do timer
                            // do attach atual (clear não alcançaria ele).
                            if (mseDeadlineTimer === timerId) mseDeadlineTimer = null;
                            if (attachGeneration !== mseAttachGeneration) return;
                            if (attachPlayed || window.__piMseNative) { clearMseDeadline(); return; }
                            // Progresso real sem playing: timeout era falso.
                            // Salto de seek/retomada não prova reprodução:
                            // seeking/pendente o currentTime já está no
                            // alvo, e seek curto cabia na janela do delta
                            // (falso progresso, deadline desarmado com o
                            // MSE travado no pouso). Igual ao estacionado.
                            var cur = video.currentTime || 0;
                            var elapsedSec = Math.max(0, (Date.now() - mseDeadlineLastCheckAt) / 1000);
                            var deltaSec = cur - mseDeadlineLastTime;
                            // Não zerar baseline antes do seek pousar:
                            // estacionar/rearmar com currentTime=0
                            // apagava o alvo e salto curto posterior
                            // virava falso progresso.
                            var armTarget = pendingSeekTarget !== null
                              ? pendingSeekTarget
                              : ((video.seeking || video.readyState < 1) ? (initialResumeAt || 0) : 0);
                            mseDeadlineLastTime = Math.max(cur, armTarget);
                            mseDeadlineLastCheckAt = Date.now();
                            if (!video.paused && !video.seeking && pendingSeekTarget === null && deltaSec > 0.25 && deltaSec <= elapsedSec * 2 + 0.5) {
                              attachPlayed = true;
                              playbackEverStarted = true;
                              clearMseDeadline();
                              return;
                            }
                            if (mseDeadlineParkWorthy()) { parkMseDeadline(); return; }
                            var mseProvenReady = video.readyState >= 3 || (video.readyState >= 1 && video.duration > 0 && isFinite(video.duration));
                            if (mseProvenReady && mseDeadlineRearms < 3) {
                              mseDeadlineRearms++;
                              armMseDeadline(1000);
                              return;
                            }
                            mseNative('mse_timeout');
                          }, delayMs);
                          mseDeadlineTimer = timerId;
                        };
                        armMseDeadline(4500);
                        msePlayingVideo = video;
                        msePlayingHandler = function () {
                          if (attachGeneration !== mseAttachGeneration) return;
                          attachPlayed = true;
                          playbackEverStarted = true;
                          clearMseDeadline();
                        };
                        video.addEventListener('playing', msePlayingHandler, { once: true });
                        // Seek/retomada que pousa depois do attach zera
                        // a baseline: salto curto não vira prova de
                        // reprodução; avanço real depois do pouso prova.
                        mseSeekVideo = video;
                        mseSeekHandler = function () {
                          if (attachGeneration !== mseAttachGeneration) return;
                          mseDeadlineLastTime = video.currentTime || 0;
                          mseDeadlineLastCheckAt = Date.now();
                        };
                        video.addEventListener('seeked', mseSeekHandler);
                      }
                      if (!engine && !mseNative('attach_null')) video.src = url;
                    } else {
                      // mseNative já atribui src+load; atribuir video.src
                      // de novo abortava a carga recém-iniciada (iOS/Safari
                      // sem MSE). Só atribui se ele não achou o elemento.
                      if (!mseNative('no_mse')) video.src = url;
                    }
                  }
                },
                poster: posterUrl || "",
                autoplay: ${req.query.paused !== '1'},
                muted: false,
                volume: 1,
                playsInline: true,
                controls: [],
                theme: "#e50914",
                moreVideoAttr: {
                  preload: "auto",
                  playsinline: "true",
                  "webkit-playsinline": "true"
                }
              });
              try { art.volume = 1; if (art.video) art.video.volume = 1; } catch(e) {}
              // ready NÃO força volume=1 por cima de SET_VOLUME já
              // recebido (restore do volume salvo chegava antes do
              // ready e era sobrescrito p/ 1).
              art.on("ready", function() { if (!window.__piMixdropVolumeSet) { try { art.volume = 1; if (art.video) art.video.volume = 1; } catch(e) {} } });
              ${buildPlayerAudioNormalizerScript('art.video || document.querySelector("video")')}

              window.artInstance = art;
              var bufferRecovery = (${createMixdropRecovery.toString()})(art.video, {
                sourceUrl: videoUrl,
                startPaused: startPaused,
                reloadAfterMs: ${context ? 4000 : 6000}, stallTimeoutMs: ${context ? 10000 : 20000}, retryWindowMs: ${context ? 6000 : 20000},
                onFatal: function(reason) {
                  window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: reason, mixdropFileId: ${scriptJson(fileId)}, playerFrameUrl: window.location.href }, "*");
                }
              });
              window.addEventListener("pagehide", function() { bufferRecovery.destroy(); });
              bindPendingSeek(art.video || document.querySelector("video"));

              function sendStatus() {
                var v = art.video || document.querySelector("video");
                if (!v) return;
                if (!v.paused) playbackEverStarted = true;
                var dur = v.duration || art.duration || 0;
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
                    paused: !!v.paused && !bufferRecovery.holding,
                    buffering: bufferRecovery.holding || (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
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

              function notifyReady() {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_READY" }, "*");
                } catch(e) {}
                sendStatus();
              }

              function notifyEnded() {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
                } catch(e) {}
              }

              var _mixdropStatusInterval = setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 7 !== 0) return; sendStatus(); }, 300);
              window.addEventListener("pagehide", function() { clearInterval(_mixdropStatusInterval); });
              // Metadados (inclusive do fallback MSE→nativo) avisam na
              // hora, sem lag do intervalo pausado comendo a graça.
              if (art.video) art.video.addEventListener("loadedmetadata", function() { sendStatus(); });

              // Auto-Healer A/V Sync para MixDrop
              (function initAVSyncMixdrop() {
                var lastFrameCallbackTime = Date.now();
                var lastCheckedCurrentTime = 0;
                var lastTotalFrames = 0;
                var stallTicks = 0;
                var isHealing = false;
                var lastHealAt = 0;

                function trackFrameRender(v) {
                  if (!v) return;
                  if (typeof v.requestVideoFrameCallback === 'function' && !v._rvfcActive) {
                    v._rvfcActive = true;
                    function onFrame() {
                      lastFrameCallbackTime = Date.now();
                      if (v && !v.paused) {
                        v.requestVideoFrameCallback(onFrame);
                      } else if (v) {
                        v._rvfcActive = false;
                      }
                    }
                    try { v.requestVideoFrameCallback(onFrame); } catch(e) { v._rvfcActive = false; }
                  }
                }

                window.addEventListener("pagehide", function() { clearInterval(_mixdropAvInterval); });
                var _mixdropAvInterval = setInterval(function() {
                  var v = art.video || document.querySelector("video");
                  // Aba oculta/minimizada: rVFC para de disparar e totalVideoFrames
                  // congela mesmo com o audio andando. Sem esta guarda o healer via
                  // "imagem congelada" falsa e curava/derrubava ao minimizar.
                  // Reancora as baselines pra volta nao curar no 1o tick visivel.
                  if (document.hidden) {
                    stallTicks = 0;
                    lastFrameCallbackTime = Date.now();
                    if (v) {
                      lastCheckedCurrentTime = v.currentTime || 0;
                      if (typeof v.getVideoPlaybackQuality === 'function') {
                        try { var qh = v.getVideoPlaybackQuality(); if (qh && typeof qh.totalVideoFrames === 'number') lastTotalFrames = qh.totalVideoFrames; } catch(e) {}
                      }
                    }
                    return;
                  }
                  if (!v) return;
                  trackFrameRender(v);

                  if (v.paused || v.ended || v.seeking || v.readyState < 2) {
                    stallTicks = 0;
                    lastFrameCallbackTime = Date.now();
                    lastCheckedCurrentTime = v.currentTime || 0;
                    return;
                  }

                  var now = Date.now();
                  var cur = v.currentTime || 0;
                  var audioMoving = cur > (lastCheckedCurrentTime + 0.35);
                  lastCheckedCurrentTime = cur;

                  if (audioMoving) {
                    var frameFresh = false;
                    if (typeof v.requestVideoFrameCallback === 'function') {
                      if ((now - lastFrameCallbackTime) < 1800) frameFresh = true;
                    }
                    if (typeof v.getVideoPlaybackQuality === 'function') {
                      try {
                        var q = v.getVideoPlaybackQuality();
                        if (q && typeof q.totalVideoFrames === 'number') {
                          if (q.totalVideoFrames > lastTotalFrames) {
                            frameFresh = true;
                            lastTotalFrames = q.totalVideoFrames;
                          }
                        }
                      } catch(e) {}
                    }

                    var bufA = 0;
                    try {
                      for (var bi = 0; bi < v.buffered.length; bi++) {
                        if (cur >= v.buffered.start(bi) && cur <= v.buffered.end(bi)) {
                          bufA = v.buffered.end(bi) - cur;
                          break;
                        }
                      }
                    } catch(e) {}

                    if (!frameFresh && bufA >= 2.0 && (typeof v.requestVideoFrameCallback === 'function' || typeof v.getVideoPlaybackQuality === 'function')) {
                      stallTicks++;
                      if (stallTicks >= 4 && (now - lastHealAt > 5000) && !isHealing) {
                        isHealing = true;
                        lastHealAt = now;
                        stallTicks = 0;
                        try {
                          var nowP = v.currentTime;
                          v.currentTime = nowP + 0.005;
                          v._rvfcActive = false;
                          trackFrameRender(v);
                        } catch(err) {}
                        finally { setTimeout(function() { isHealing = false; }, 800); }
                      }
                    } else {
                      stallTicks = 0;
                    }
                  }
                }, 800);
              })();

              art.on("ready", function() {
                // Resume inicial também difere se metadata ainda não
                // chegou; seek do usuário já pendente vence o resume.
                if (initialResumeAt > 0 && pendingSeekTarget === null && (!window.__piMseEngine || window.__piMseNative)) { requestSeek(initialResumeAt, 0, false); }
                notifyReady();
                var v = art.video || document.querySelector("video");
                if (v) {
                  v.setAttribute("referrerpolicy", "no-referrer");
                  v.setAttribute("playsinline", "true");
                }
                // userPauseIntent já nasce do paused=1 e é vivo: PLAY
                // antes do ready limpa e o ready não re-pausa por cima.
                if (userPauseIntent) { art.pause(); return; }
                // Autoplay com fallback pelo helper único (em voo,
                // banner e engaged compartilhados com PLAY/MSE→nativo).
                playWithMutedFallback(v, function () { return art.play(); }, false);
              });

              art.on("play", sendStatus);
              art.on("pause", sendStatus);
              art.on("timeupdate", sendStatus);
              art.on("video:ended", notifyEnded);

              // ===== TELEMETRIA MIXDROP (somente F12) =====
              // Rastreia travamentos, tela preta e quedas do stream. Comando manual:
              // mixdropStats() (contexto do iframe) ou playerStats() (contexto top).
              (function initMixdropTelemetry() {
                var TAG = "%c[MixDrop Telemetria]";
                var TAG_CSS = "background:#e50914;color:#fff;font-weight:bold;padding:2px 6px;border-radius:3px;";
                var startedAt = Date.now();
                var timeline = [];
                var totalStalls = 0;
                var totalStallSec = 0;
                var stallStart = 0;
                var lastCmdAt = 0;
                var everPlayed = false;
                var ERR_NAMES = { 1: "ABORTED (cancelado)", 2: "NETWORK (rede/stream caiu)", 3: "DECODE (falha de decodificacao)", 4: "SRC_NOT_SUPPORTED (fonte invalida)" };

                function vid() { return art.video || document.querySelector("video"); }

                function bufAhead(v) {
                  try {
                    var cur = v.currentTime || 0;
                    for (var i = 0; i < v.buffered.length; i++) {
                      if (cur >= v.buffered.start(i) && cur <= v.buffered.end(i)) {
                        return +(v.buffered.end(i) - cur).toFixed(2);
                      }
                    }
                  } catch (e) {}
                  return 0;
                }

                function quality(v) {
                  if (v && typeof v.getVideoPlaybackQuality === "function") {
                    try {
                      var q = v.getVideoPlaybackQuality();
                      return { totalFrames: q.totalVideoFrames || 0, droppedFrames: q.droppedVideoFrames || 0, corruptedFrames: q.corruptedVideoFrames || 0 };
                    } catch (e) {}
                  }
                  return null;
                }

                function push(kind, extra) {
                  var v = vid();
                  var e = {
                    "t+": ((Date.now() - startedAt) / 1000).toFixed(1) + "s",
                    evento: kind,
                    pos: v ? +(v.currentTime || 0).toFixed(1) : 0,
                    buffer: v ? bufAhead(v) : 0,
                    ready: v ? v.readyState : -1,
                    rede: v ? v.networkState : -1,
                    pausado: v ? v.paused : null,
                    info: extra || ""
                  };
                  timeline.push(e);
                  if (timeline.length > 60) timeline.shift();
                  return e;
                }

                function warn(kind, extra) {
                  var e = push(kind, extra);
                  console.warn(TAG + " " + kind + (extra ? " - " + extra : ""), TAG_CSS, e);
                }

                function dump() {
                  console.groupCollapsed(TAG + " LINHA DO TEMPO (ultimos " + timeline.length + " eventos)", TAG_CSS);
                  console.table(timeline);
                  console.groupEnd();
                }

                function toParent(ev, extra) {
                  try {
                    var m = { type: "PLAYER_TELEMETRY_EVENT", event: ev };
                    for (var k in extra) m[k] = extra[k];
                    window.parent.postMessage(m, "*");
                  } catch (e) {}
                }

                function stall(reason) {
                  var v = vid();
                  if (!v || v.paused && !bufferRecovery.holding || v.ended || v.seeking) return;
                  var q = quality(v);
                  if ((v.currentTime || 0) > 0.1 || (q && q.totalFrames > 0) || stallStart > 0) everPlayed = true;
                  // Buffering inicial antes do 1º quadro (posição 0s, 0 quadros, sem playing prévio) não é engasgo mid-playback.
                  if (!everPlayed && !bufferRecovery.holding) return;
                  var now = Date.now();
                  if (!stallStart) { stallStart = now; totalStalls++; }
                  push("stall", reason);
                  toParent("stall", {
                    reason: "MixDrop: " + reason,
                    duration: +((now - stallStart) / 1000).toFixed(2),
                    bufferAhead: bufAhead(v),
                    currentTime: +(v.currentTime || 0).toFixed(1),
                    src: v.currentSrc || v.src || "",
                    quality: q,
                    totalStalls: totalStalls
                  });
                }

                function recovered() {
                  if (!stallStart) return;
                  var d = +((Date.now() - stallStart) / 1000).toFixed(2);
                  totalStallSec += d;
                  stallStart = 0;
                  var v = vid();
                  push("recovered", d + "s");
                  toParent("recovered", { stallDuration: d, bufferAhead: v ? bufAhead(v) : 0, currentTime: v ? +(v.currentTime || 0).toFixed(1) : 0 });
                }

                function stats() {
                  var v = vid();
                  if (!v) { console.warn(TAG + " video indisponivel", TAG_CSS); return null; }
                  var q = quality(v);
                  var s = {
                    "Tempo Atual": +(v.currentTime || 0).toFixed(2) + "s",
                    "Duracao": +(v.duration || 0).toFixed(2) + "s",
                    "Pausado": v.paused,
                    "Buffer a Frente": bufAhead(v) + "s",
                    "Resolucao": (v.videoWidth || 0) + "x" + (v.videoHeight || 0),
                    "Estado de Rede": ["EMPTY (0)", "IDLE (1)", "LOADING (2)", "NO_SOURCE (3)"][v.networkState] || v.networkState,
                    "Ready State": v.readyState + " (4 = ok, 0-2 = sem dados para tocar)",
                    "Erro da midia": v.error ? (ERR_NAMES[v.error.code] || v.error.code) : "nenhum",
                    "Engasgos": totalStalls,
                    "Tempo Total Travado": +totalStallSec.toFixed(2) + "s",
                    "Quadros": q ? (q.droppedFrames + " drops / " + q.totalFrames + " total") : "N/A",
                    "Aba visivel": document.visibilityState,
                    "Fonte": v.currentSrc || v.src
                  };
                  console.log(TAG + " RELATORIO", TAG_CSS);
                  console.table(s);
                  dump();
                  return s;
                }
                window.mixdropStats = stats;

                // Marca comandos do usuario para distinguir pausa solicitada de pausa inesperada
                window.addEventListener("message", function(e) {
                  if (e.source !== window.parent) return;
                  var d = e.data;
                  if (!d || typeof d !== "object") return;
                  if (d.type === "REQUEST_PLAYER_STATS") { stats(); return; }
                  if (/^(PLAY|PAUSE|TOGGLE_PLAY|SEEK|SEEK_ABSOLUTE|SEEK_RELATIVE|seek|SKIP_INTRO)$/.test(String(d.type))) {
                    lastCmdAt = Date.now();
                  }
                });

                function attach() {
                  var v = vid();
                  if (!v || v._mdTelemetry) return;
                  v._mdTelemetry = true;
                  v.addEventListener("loadedmetadata", function() { push("metadata", "dur=" + Math.round(v.duration || 0) + "s " + v.videoWidth + "x" + v.videoHeight); });
                  v.addEventListener("waiting", function() { if (bufAhead(v) < 5) stall("waiting (buffer esgotado)"); });
                  v.addEventListener("stalled", function() { if (bufAhead(v) < 2) stall("stalled (proxy/CDN parou de enviar dados)"); });
                  v.addEventListener("playing", function() { everPlayed = true; if (!bufferRecovery.holding) recovered(); });
                  v.addEventListener("play", function() { push("play"); });
                  v.addEventListener("seeking", function() { push("seeking", "alvo=" + (+(v.currentTime || 0).toFixed(1)) + "s"); });
                  v.addEventListener("seeked", function() { push("seeked"); });
                  v.addEventListener("abort", function() { push("abort", "carga cancelada"); });
                  v.addEventListener("ended", function() { push("ended"); notifyEnded(); });
                  v.addEventListener("emptied", function() { warn("EMPTIED", "elemento de video foi esvaziado/reiniciado"); });
                  v.addEventListener("pause", function() {
                    if (v.ended || bufferRecovery.holding) return;
                    if (Date.now() - lastCmdAt > 1500) {
                      warn("PAUSA NAO SOLICITADA", "o navegador/player pausou sozinho (aba oculta, autoplay, erro?)");
                    } else {
                      push("pause", "solicitada");
                    }
                  });
                  v.addEventListener("error", function() {
                    var er = v.error;
                    warn("ERRO DE MIDIA", "codigo=" + (er ? er.code : "?") + " " + (er ? (ERR_NAMES[er.code] || "") : "") + (er && er.message ? " | " + er.message : ""));
                    dump();
                  });
                }
                attach();
                art.on("ready", attach);

                document.addEventListener("visibilitychange", function() { push("aba", document.visibilityState); });
                window.addEventListener("error", function(e) { warn("ERRO JS NO IFRAME", (e && e.message) || ""); });
                window.addEventListener("unhandledrejection", function(e) { warn("PROMISE REJEITADA NO IFRAME", String(e && e.reason)); });
                window.addEventListener("offline", function() { warn("NAVEGADOR OFFLINE"); });
                window.addEventListener("online", function() { push("navegador voltou online"); });

                // Vigia de congelamento (tempo parado) e de "audio andando sem quadros" (tela preta)
                var lastT = 0;
                var lastWall = Date.now();
                var lastFrames = 0;
                var frozenTicks = 0;
                var noFrameTicks = 0;
                var noFrameReported = false;
                var freezeFatalSent = false;
                window.addEventListener("pagehide", function() { clearInterval(_mixdropFreezeInterval); });
                var _mixdropFreezeInterval = setInterval(function() {
                  var v = vid();
                  // Aba oculta: navegador suspende a apresentacao (e pode
                  // congelar currentTime sem pausar) — nao e freeze real.
                  // Reancora baselines e nao conta tick rumo ao fatal.
                  if (document.hidden) {
                    if (v) lastT = v.currentTime || 0;
                    lastWall = Date.now();
                    frozenTicks = 0;
                    freezeFatalSent = false;
                    noFrameTicks = 0;
                    var qh = v ? quality(v) : null;
                    if (qh) lastFrames = qh.totalFrames;
                    return;
                  }
                  if (!v) return;
                  var now = Date.now();
                  var cur = v.currentTime || 0;
                  var q = quality(v);
                  if (v.paused && !bufferRecovery.holding || v.ended || v.seeking) {
                    if (stallStart) recovered();
                    lastT = cur;
                    lastWall = now;
                    frozenTicks = 0;
                    freezeFatalSent = false;
                    noFrameTicks = 0;
                    if (q) lastFrames = q.totalFrames;
                    return;
                  }
                  var dt = cur - lastT;
                  var wall = (now - lastWall) / 1000;
                  lastT = cur;
                  lastWall = now;

                  var currentBuf = bufAhead(v);
                  if (bufferRecovery.holding || dt < 0.05 && currentBuf < 0.5) {
                    stall("waiting (buffer esgotado)");
                    frozenTicks = 0;
                    return;
                  }
                  if (stallStart && dt > 0.05) recovered();
                  if (wall >= 0.7 && dt < 0.05 && currentBuf >= 0.8) {
                    frozenTicks++;
                    if (frozenTicks >= 2) stall("frame_freeze (tempo do video parado, sem evento waiting)");
                    
                    // Auto-Healer: Descongelamento automático de frame travado
                    if (frozenTicks === 3) {
                      console.log("%c[MixDrop Auto-Healer] ⚡ Micro-nudge (+0.01s) aplicado para destravar video", "color:#f59e0b;font-weight:bold;");
                      try {
                        v.currentTime = Math.max(0, (v.currentTime || 0) + 0.01);
                        v.play().catch(function() {});
                      } catch(e) {}
                    } else if (frozenTicks === 6) {
                      console.log("%c[MixDrop Auto-Healer] ⚡ Macro-nudge (-0.2s + play) aplicado para destravar video", "color:#f59e0b;font-weight:bold;");
                      try {
                        v.currentTime = Math.max(0, (v.currentTime || 0) - 0.2);
                        v.play().catch(function() {});
                      } catch(e) {}
                    } else if (frozenTicks >= 10 && !freezeFatalSent) {
                      freezeFatalSent = true;
                      console.log("%c[MixDrop Auto-Healer] 🚨 Frame freeze persistente (>10s). Notificando parent...", "color:#ef4444;font-weight:bold;");
                      try {
                        window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: "frame_freeze_unrecoverable", mixdropFileId: ${scriptJson(fileId)}, playerFrameUrl: window.location.href }, "*");
                      } catch(e) {}
                    }
                  } else {
                    if (frozenTicks >= 2) recovered();
                    frozenTicks = 0;
                    freezeFatalSent = false;
                  }

                  if (q) {
                    if (dt > 0.35 && q.totalFrames === lastFrames) {
                      noFrameTicks++;
                      if (noFrameTicks >= 3 && !noFrameReported) {
                        noFrameReported = true;
                        warn("VIDEO SEM QUADROS (tela preta/congelada com tempo andando)", "frames=" + q.totalFrames + " drops=" + q.droppedFrames);
                        dump();
                      }
                    } else {
                      if (noFrameReported && q.totalFrames > lastFrames) { noFrameReported = false; push("quadros voltaram"); }
                      noFrameTicks = 0;
                    }
                    lastFrames = q.totalFrames;
                  }
                }, 1000);

                console.log(TAG + " ativa. Digite mixdropStats() para o relatorio e a linha do tempo.", TAG_CSS);
              })();

              var _playBlocked = false; // Flag pra evitar loop de retry

              // Overlay de play: quando navegador bloqueia autoplay, mostra botão grande.
              // Clique direto no vídeo = gesto do usuário = play permitido.
              function showPlayOverlay() {
                if (document.getElementById("mixdrop-play-overlay")) return;
                var overlay = document.createElement("div");
                overlay.id = "mixdrop-play-overlay";
                overlay.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;z-index:9999;cursor:pointer;";
                var btn = document.createElement("div");
                btn.style.cssText = "width:80px;height:80px;border-radius:50%;background:#e50914;display:flex;align-items:center;justify-content:center;box-shadow:0 0 30px rgba(229,9,20,0.5);";
                btn.innerHTML = '<svg width="32" height="32" viewBox="0 0 24 24" fill="white"><path d="M8 5v14l11-7z"/></svg>';
                overlay.appendChild(btn);
                overlay.addEventListener("click", function() {
                  userPauseIntent = false;
                  wasPaused = false;
                  mseNativePrefsTouched.muted = true;
                  art.muted = false;
                  manualUnmutePending = playInFlight;
                  if (pendingManualPlay && pendingManualPlay.el && pendingManualPlay.el.isConnected === false) pendingManualPlay = null;
                  mutedFallbackEngaged = false;
                  autoplayMutedWarningPosted = false;
                  var ov = art.video || document.querySelector("video");
                  playWithMutedFallback(ov, function () { return art.play(); }, true, null, function() {
                    _playBlocked = false;
                    overlay.remove();
                    console.log("[MixDrop] Play iniciado por clique do usuário");
                  });
                });
                document.body.appendChild(overlay);
              }

              window.addEventListener("message", function(e) {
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
                              var _subUrl = null;
                              try { _subUrl = new URL(e.data.url, window.location.origin); } catch(_subErr) {}
                              if (!_subUrl || (_subUrl.protocol !== 'https:' && _subUrl.protocol !== 'http:') || _subUrl.origin !== window.location.origin) return;
                              track.src = _subUrl.href;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { if (this.track) this.track.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          if (tr.track) tr.track.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

                if (!e.data) return;
                var v = art.video || document.querySelector("video");

                if (e.data.type === "TOGGLE_PLAY" && bufferRecovery.holding) {
                  userPauseIntent = true;
                  pendingManualPlay = null;
                  invalidateAbortRetry();
                  bufferRecovery.command("PAUSE");
                  art.pause();
                  sendStatus();
                  return;
                }
                bufferRecovery.command(String(e.data.type || ""));
                switch (e.data.type) {
                  case "PLAY":
                    if (!v || v.isConnected === false) break;
                    userPauseIntent = false;
                    wasPaused = false;
                    _playBlocked = false;
                    var existingOv = document.getElementById("mixdrop-play-overlay");
                    if (existingOv) existingOv.remove();
                    if (v) {
                      playWithMutedFallback(v, function () { return v.play(); }, true, function() {
                        _playBlocked = true;
                        showPlayOverlay();
                      });
                    }
                    break;
                  case "PAUSE":
                    userPauseIntent = true;
                    pendingManualPlay = null;
                    invalidateAbortRetry();
                    if (art) art.pause();
                    else if (v) v.pause();
                    sendStatus();
                    break;
                  case "TOGGLE_PLAY":
                    if (_playBlocked) { showPlayOverlay(); return; }
                    if (v && v.isConnected !== false) {
                      userPauseIntent = !v.paused;
                      if (v.paused) wasPaused = false;
                      if (!v.paused) {
                        pendingManualPlay = null;
                        invalidateAbortRetry();
                        if (art) art.pause();
                        else v.pause();
                        sendStatus();
                      } else {
                        playWithMutedFallback(v, function () { return art ? art.play() : v.play(); }, true, function() {
                          _playBlocked = true;
                          showPlayOverlay();
                        });
                      }
                    }
                    break;
                  case "SEEK":
                  case "SEEK_ABSOLUTE":
                  case "SEEK_RELATIVE":
                    // SEEK_RELATIVE encadeado (±10s repetido): skin manda
                    // e.data.time com o alvo otimista acumulado; usar só
                    // currentTime+seconds perdia os toques em sequência
                    // (seek ainda não pousou). time vence quando presente.
                    // Base do relativo antes do metadata: seek pendente
                    // / resume inicial, não o currentTime ainda em 0.
                    var relBase = v && v.readyState >= 1
                      ? (v.currentTime || 0)
                      : (pendingSeekTarget !== null ? pendingSeekTarget : (initialResumeAt || (v ? v.currentTime : 0) || 0));
                    var t = e.data.type === "SEEK_RELATIVE" && typeof e.data.time === "number" && isFinite(e.data.time)
                      ? e.data.time
                      : e.data.type === "SEEK_RELATIVE" && typeof e.data.seconds === "number"
                      ? relBase + e.data.seconds
                      : (typeof e.data.time === "number" ? e.data.time : e.data.targetTime);
                    if (typeof t === "number" && isFinite(t)) {
                      // Clamp só com duration > 0 (duration 0 zerava o
                      // alvo) e aplicação diferida sem metadata; o
                      // resumePlay espera o seek pousar.
                      if (e.data.resumePlay) { userPauseIntent = false; wasPaused = false; }
                      requestSeek(t, 0, !!(e.data.resumePlay && v && v.paused));
                      sendStatus();
                    }
                    break;
                  case "SKIP_INTRO":
                    var sec = Number(e.data.seconds) || 40;
                    var cur = v && v.readyState >= 1
                      ? (v.currentTime || 0)
                      : (pendingSeekTarget !== null ? pendingSeekTarget : (initialResumeAt || (v ? v.currentTime : 0) || 0));
                    // Margem de 5s do fim aplicada no clamp final
                    // (duration pode só existir no loadedmetadata).
                    requestSeek(cur + sec, 5, false);
                    sendStatus();
                    break;
                  case "SET_VOLUME":
                    if (typeof e.data.volume === "number") {
                      mseNativePrefsTouched.volume = true;
                      var volVal = Math.max(0, Math.min(1, e.data.volume));
                      window.__piMixdropVolumeSet = true;
                      if (art) {
                        art.volume = volVal;
                        // Volume 0 manual muta; preserveMuted (restore
                        // automático) não desmuta nem muta.
                        if (!e.data.preserveMuted) { mseNativePrefsTouched.muted = true; art.muted = (volVal === 0); if (!art.muted) { manualUnmutePending = playInFlight; if (pendingManualPlay && pendingManualPlay.el && pendingManualPlay.el.isConnected === false) pendingManualPlay = null; mutedFallbackEngaged = false; autoplayMutedWarningPosted = false; } else { manualUnmutePending = false; mutedFallbackEngaged = false; } }
                      } else if (v) {
                        v.volume = volVal;
                        if (!e.data.preserveMuted) { mseNativePrefsTouched.muted = true; v.muted = (volVal === 0); if (!v.muted) { manualUnmutePending = playInFlight; if (pendingManualPlay && pendingManualPlay.el && pendingManualPlay.el.isConnected === false) pendingManualPlay = null; mutedFallbackEngaged = false; autoplayMutedWarningPosted = false; } else { manualUnmutePending = false; mutedFallbackEngaged = false; } }
                      }
                      sendStatus();
                    }
                    break;
                  case "MUTE":
                    manualUnmutePending = false;
                    mutedFallbackEngaged = false;
                    mseNativePrefsTouched.muted = true;
                    if (art) art.muted = true;
                    else if (v) v.muted = true;
                    sendStatus();
                    break;
                  case "UNMUTE":
                    manualUnmutePending = playInFlight;
                    if (pendingManualPlay && pendingManualPlay.el && pendingManualPlay.el.isConnected === false) pendingManualPlay = null;
                    mseNativePrefsTouched.muted = true;
                    if (art) art.muted = false;
                    else if (v) v.muted = false;
                    mutedFallbackEngaged = false;
                    autoplayMutedWarningPosted = false;
                    sendStatus();
                    break;
                  case "SET_MUTED":
                  case "setMuted":
                    mseNativePrefsTouched.muted = true;
                    if (art) art.muted = !!e.data.muted;
                    else if (v) v.muted = !!e.data.muted;
                    if (!e.data.muted) { manualUnmutePending = playInFlight; if (pendingManualPlay && pendingManualPlay.el && pendingManualPlay.el.isConnected === false) pendingManualPlay = null; mutedFallbackEngaged = false; autoplayMutedWarningPosted = false; } else { manualUnmutePending = false; mutedFallbackEngaged = false; }
                    sendStatus();
                    break;
                  case "SET_PLAYBACK_RATE":
                    if (typeof e.data.rate === "number") {
                      mseNativePrefsTouched.rate = true;
                      if (art) art.playbackRate = e.data.rate;
                      else if (v) v.playbackRate = e.data.rate;
                      sendStatus();
                    }
                    break;
                  case "REQUEST_STATUS":
                    sendStatus();
                    break;
                }
              });
            })();
          </script>
        </body>
        </html>
      `);
    } catch (err: any) {
      console.error("[MixDrop Stream Error]:", err);
      return res.status(500).send("Erro interno ao processar stream do MixDrop.");
    }
  });

  // Streaming with bounded recovery and byte-exact CDN resume.
  router.get("/api/md-proxy", async (req, res) => {
    let videoUrl = String(req.query.url || "").trim();
    const explicitId = String(req.query.fileId || "").trim();
    if (explicitId && !/^[a-zA-Z0-9_-]+$/.test(explicitId)) {
      return res.status(400).send("ID de arquivo inválido.");
    }
    // Compatibility with already-open tabs created before fileId was carried.
    let legacyId = "";
    try { legacyId = new URL(videoUrl).pathname.match(/\/([a-zA-Z0-9_-]+)\.mp4$/)?.[1] || ""; } catch {}
    const fileId = explicitId || legacyId;
    if (!isMixdropMediaUrl(videoUrl)) return res.status(400).send("URL de vídeo inválida.");
    if (fileId && req.query.refresh === '1') {
      mixdropMemoryCache.delete(fileId);
      const fresh = await refreshMixdropUrl(fileId, videoUrl);
      if (!fresh) return res.status(502).send("Não foi possível renovar o vídeo.");
      videoUrl = fresh;
    } else if (fileId) {
      // Cache ainda válido e diferente: usa sem renovar. Sem cache válido,
      // tenta PRIMEIRO a URL recebida — ela pode estar viva mesmo com o
      // nosso cache vencido; renovar antes só adiciona um scrape (e um
      // ponto de falha) a cada play. Se estiver morta, o proxy renova 1x.
      const cached = mixdropMemoryCache.get(fileId);
      if (cached && cached.expiresAt > Date.now() + 60000) videoUrl = cached.videoUrl;
    }
    const isScrub = req.query.__pi_scrub === '1';
    const release = isScrub ? () => {} : mixdropPool.begin(fileId);
    res.once('close', release); res.once('finish', release);
    await proxyMixdropVideo(req, res, {
      videoUrl,
      // Só erro de token (401/403/404/410) apaga o cache — e só se a URL
      // morta ainda for a cacheada. Stall/reset genérico não invalida.
      onTokenInvalid: (_status, deadUrl) => {
        if (fileId && mixdropMemoryCache.get(fileId)?.videoUrl === deadUrl) {
          mixdropMemoryCache.delete(fileId);
        }
      },
      observe: isScrub ? () => {} : (ok, latencyMs) => mixdropPool.report(fileId, ok, latencyMs),
      renewUrl: fileId ? () => refreshMixdropUrl(fileId, videoUrl) : undefined,
    });
  });

  // TMDB Proxy (Oculta a chave de API do cliente e evita vazamento no DevTools)

  // Alvo do download: fileId direto ou URL completa do MixDrop.
  // Compartilhado entre emissão de ticket e o GET — mesma validação.
  const parseDownloadTarget = (
    rawUrl: string,
  ): { provider: "mixdrop" | "streamtape" | "saimo"; fileId: string; host: string; claimId: string } | { error: string } => {
    if (!rawUrl) return { error: "Parâmetro 'url' é obrigatório." };
    // StreamTape é o servidor alternativo do download: alvo namespaced
    // e ticket amarrado a `streamtape:<id>` (ticket MixDrop do mesmo
    // id cru não vale p/ ele). Quem serve é a rota do StreamTape.
    // Saimo Turbo (MP4 progressivo) também baixa: alvo namespaced,
    // ticket amarrado ao alvo inteiro; quem serve é a rota do Saimo.
    if (/^saimo:\d{1,10}:(?:movie:(?:dub|leg)|tv:\d{1,3}:\d{1,4}:(?:dub|leg))$/.test(rawUrl)) {
      return { provider: "saimo", fileId: rawUrl, host: "saimo", claimId: rawUrl };
    }
    const streamtapeMatch = /^streamtape:([a-zA-Z0-9_-]{5,100})$/.exec(rawUrl);
    if (streamtapeMatch) {
      return { provider: "streamtape", fileId: streamtapeMatch[1], host: "streamtape.com", claimId: rawUrl };
    }
    if (/^[a-zA-Z0-9_-]{5,40}$/.test(rawUrl) && !rawUrl.includes("/") && !rawUrl.includes(":")) {
      return { provider: "mixdrop", fileId: rawUrl, host: "mxdrop.top", claimId: rawUrl };
    }
    const safeCheck = validateSafeUrl(rawUrl);
    if (!safeCheck.valid || !safeCheck.parsedUrl) {
      return { error: "URL inválida ou não autorizada." };
    }
    const parsedHost = safeCheck.parsedUrl.hostname.toLowerCase();
    if (!parsedHost.includes("mixdrop.") && !parsedHost.includes("mxdrop.")) {
      return { error: "Domínio fornecido não pertence à rede MixDrop." };
    }
    const fileMatch = safeCheck.parsedUrl.pathname.match(/\/(?:f|e)\/([a-zA-Z0-9_-]+)/);
    if (!fileMatch) {
      return { error: "ID de arquivo do MixDrop não encontrado na URL." };
    }
    return { provider: "mixdrop", fileId: fileMatch[1], host: parsedHost, claimId: fileMatch[1] };
  };

  /** Identidade do título p/ fallback de cópia morta no download:
   * mesma validação do md-stream (ints com teto, nome cortado). */
  const parseDownloadIdentity = (raw: any): { tmdbId: number; type: "movie" | "tv"; season?: number; episode?: number; name: string } | null => {
    const tmdbId = Number(raw?.tmdbId);
    const type = raw?.type === "tv" ? "tv" : raw?.type === "movie" ? "movie" : null;
    if (!type || !Number.isInteger(tmdbId) || tmdbId < 1 || tmdbId > 9999999999) return null;
    const name = String(raw?.name || "").slice(0, 160);
    if (type === "movie") return { tmdbId, type, name };
    const season = Number(raw?.season), episode = Number(raw?.episode);
    if (!Number.isInteger(season) || season < 1 || season > 999 ||
        !Number.isInteger(episode) || episode < 1 || episode > 9999) return null;
    return { tmdbId, type, season, episode, name };
  };
  const identityFromQuery = (query: any) => parseDownloadIdentity({
    tmdbId: query?.tmdbId, type: query?.type,
    season: query?.s, episode: query?.e, name: query?.name,
  });
  /** Outra cópia MixDrop verificada do mesmo título (pool com probe),
   * excluindo a morta. Refresh live 1x se a 1ª seleção não achou. */
  const selectAlternativeMixdropCopy = async (
    identity: NonNullable<ReturnType<typeof parseDownloadIdentity>>,
    excludeFileId: string,
  ) => {
    const pick = (list: Awaited<ReturnType<typeof getMixdropSources>>) =>
      mixdropPool.select(list, [excludeFileId]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      const first = await pick(await getMixdropSources(identity.tmdbId, identity.season, identity.episode, identity.name));
      return first || pick(await getMixdropSources(identity.tmdbId, identity.season, identity.episode, identity.name, true));
    })();
    void work.catch(() => {});
    try {
      return await Promise.race([work, new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), 18000);
      })]);
    } catch { return null; } finally { clearTimeout(timer); }
  };

  // POST /api/download-ticket — trava do download NO SERVIDOR.
  // Bearer Firebase + Plus ativo/vitalício (doc do usuário) emite
  // ticket assinado amarrado ao fileId; o cliente então baixa pela
  // URL com ticket (navegador/TV via <a>, nativo via fetch). Sem
  // login 401 AUTH_REQUIRED; sem plano 403 PLUS_REQUIRED (o cliente
  // traduz no card do Plus); plano não confirmável 503 próprio.
  router.post("/api/download-ticket", async (req, res) => {
    try {
      const auth = await authorizeDownloadTicketIssue(req);
      if (auth.ok === false) {
        return res.status(auth.status).json({ success: false, code: auth.code, error: auth.error });
      }
      const rawUrl = String(req.body?.url || "").trim();
      const filename = String(req.body?.filename || "video.mp4").trim() || "video.mp4";
      const target = parseDownloadTarget(rawUrl);
      if ("error" in target) {
        return res.status(400).json({ success: false, code: "DOWNLOAD_TARGET_INVALID", error: target.error });
      }
      // Identidade do título (validada): permite à rota de download
      // trocar cópia morta do catálogo por outra verificada do mesmo
      // título/episódio. Ela é ASSINADA no ticket — sem isso, trocar
      // tmdbId/s/e/name na query baixava outro título com o mesmo
      // ticket. Inválida é ignorada, nunca erro.
      const identity = parseDownloadIdentity(req.body?.identity);
      const { ticket, expiresAt } = issueDownloadTicket(
        auth.uid, target.claimId, Date.now(),
        // Saimo não carrega identidade na URL (alvo já é a identidade):
        // assinar só onde o fallback de cópia usa a query.
        target.provider === "saimo" ? "" : downloadIdentityKey(identity),
      );
      const identityParams = identity && target.provider !== "saimo"
        ? `&tmdbId=${identity.tmdbId}&type=${identity.type}` +
          (identity.type === "tv" ? `&s=${identity.season}&e=${identity.episode}` : "") +
          (identity.name ? `&name=${encodeURIComponent(identity.name)}` : "")
        : "";
      const downloadUrl =
        `/api/download?url=${encodeURIComponent(rawUrl)}` +
        `&filename=${encodeURIComponent(filename)}` +
        `&ticket=${encodeURIComponent(ticket)}${identityParams}`;
      res.setHeader("Cache-Control", "no-store");
      return res.json({ success: true, downloadUrl, expiresAt });
    } catch (err: any) {
      console.error("[Download Ticket Error]:", err);
      return res.status(500).json({ success: false, code: "DOWNLOAD_TICKET_ERROR", error: "Erro interno ao autorizar o download." });
    }
  });

  // POST /api/download-prepare { downloadUrl } — fase de preparo
  // (2026-12-29): aquece pool/token/peek em background via loopback
  // na própria rota /api/download (Range bytes=0-0) e devolve um
  // prepareId consultável. O cliente só abre o fetch de bytes quando
  // "ready"; failed/expired = fallback pro caminho direto. A URL
  // precisa ser a de download já autorizada (ticket válido p/ alvo).
  router.post("/api/download-prepare", async (req, res) => {
    try {
      const raw = String(req.body?.downloadUrl || "").trim();
      let parsed: URL;
      try { parsed = new URL(raw, "http://localhost"); } catch {
        return res.status(400).json({ success: false, code: "DOWNLOAD_PREPARE_INVALID" });
      }
      if (parsed.pathname !== "/api/download") {
        return res.status(400).json({ success: false, code: "DOWNLOAD_PREPARE_INVALID" });
      }
      const target = parseDownloadTarget(String(parsed.searchParams.get("url") || ""));
      if ("error" in target) {
        return res.status(400).json({ success: false, code: "DOWNLOAD_TARGET_INVALID", error: target.error });
      }
      const identity = identityFromQuery(Object.fromEntries(parsed.searchParams));
      const auth = await authorizeDownloadRequest(
        { query: { ticket: parsed.searchParams.get("ticket") || "" }, header: () => "" },
        target.claimId,
        target.provider === "saimo" ? "" : downloadIdentityKey(identity),
      );
      if (auth.ok === false) {
        logDownloadTelemetry({ provider: target.provider, stage: "prepare-auth-failed", status: auth.status, ms: 0 });
        return res.status(auth.status).json({ success: false, code: auth.code, error: auth.error });
      }
      const port = Number(process.env.PORT || 3000);
      const warm = async (): Promise<number> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DOWNLOAD_PREPARE_WARM_TIMEOUT_MS);
        try {
          const resp = await fetch(
            `http://127.0.0.1:${port}/api/download?${parsed.searchParams.toString()}`,
            { headers: { Range: "bytes=0-0", "x-download-prepare": "1" }, signal: controller.signal },
          );
          try { await resp.body?.cancel(); } catch {}
          return resp.status;
        } finally { clearTimeout(timer); }
      };
      const { prepareId, state } = startDownloadPrepare({
        uid: auth.uid, claimId: target.claimId, provider: target.provider, warm,
      });
      res.setHeader("Cache-Control", "no-store");
      return res.json({ success: true, prepareId, state });
    } catch (err: any) {
      console.error("[Download Prepare Error]:", err?.message || err);
      return res.status(500).json({ success: false, code: "DOWNLOAD_PREPARE_ERROR" });
    }
  });

  // GET /api/download-prepare/:id — estado do preparo (id aleatório
  // de 24 bytes; resposta sem nenhum dado do alvo/usuário).
  router.get("/api/download-prepare/:id", (req, res) => {
    const entry = getDownloadPrepare(String(req.params.id || ""));
    res.setHeader("Cache-Control", "no-store");
    if (!entry) return res.status(404).json({ success: false, code: "DOWNLOAD_PREPARE_EXPIRED" });
    return res.json({ success: true, state: entry.state, status: entry.status, ms: entry.ms });
  });

  // /api/download?url=<mixdrop_fileId>&filename=<filename>&ticket=<ticket>
  // Resolve fileId → MP4 URL real (reusando cache do /api/mixdrop-stream) e faz proxy
  // do stream com Content-Disposition: attachment pra forçar download.
  // Mesmo IP que gerou o token da CDN mxcontent.net, evita 403 no navegador.
  // FECHADO: exige ticket válido p/ este arquivo ou Bearer de Plus
  // ativo/vitalício (downloadAccess) — fileId sozinho não baixa mais.
  router.get("/api/download", async (req, res, next) => {
    // Pré-headers (pool+token+peek+renovação) passa de 30s na VPS
    // saturada: o socket global de 30s (server.setTimeout) destruía
    // a conexão antes dos headers = reset TypeError no cliente
    // ("conexão interrompida" no byte 0, Frisco King 2026-12-29).
    // Cliente espera headers por 60s; socket acompanha com folga e
    // volta ao padrão no fim (keep-alive reusado).
    req.socket?.setTimeout(120_000);
    const downloadStartedAt = Date.now();
    // Sem restore manual: o Node aplica keepAliveTimeout no fim e
    // restaura server.timeout na próxima requisição do socket
    // (restore em finish/close sobrescrevia keepAlive e podia
    // rebaixar o timeout de requisição nova no mesmo socket).
    try {
      const rawUrl = String(req.query.url || "").trim();
      const filename = String(req.query.filename || "video.mp4").trim();

      const target = parseDownloadTarget(rawUrl);
      if ("error" in target) {
        return res.status(400).send(target.error);
      }
      const { host, claimId } = target;
      let fileId = target.fileId;
      // Alvo StreamTape é servido pela rota dele (mesmo ticket Plus).
      if (target.provider === "streamtape") return next();

      const downloadIdentity = identityFromQuery(req.query);
      const auth = await authorizeDownloadRequest(
        req, claimId, downloadIdentityKey(downloadIdentity),
      );
      if (auth.ok === false) {
        res.setHeader("Cache-Control", "no-store");
        return res.status(auth.status).json({ success: false, code: auth.code, error: auth.error });
      }

      // Reusa cache do mixdrop-stream (mesmo Map em memória) e, quando vencido,
      // resolve pelo resolvedor CANÔNICO (resolveFreshMixdropToken): TTL de 10 min
      // — igual a todo o resto do app. O scraping inline daqui gravava expiresAt
      // de 4 HORAS antes mesmo de saber se o token da CDN funciona; um 403 deixava
      // a URL morta presa no cache por 4h, quebrando downloads nesse worker sem
      // nenhuma chance de auto-cura (o caminho de streaming se cura sozinho via
      // pool probe + renewUrl do md-proxy; este aqui não tinha nada).
      let videoUrl = "";
      // Cópia do catálogo pode ter morrido na origem enquanto outra
      // cópia do mesmo título segue viva no pool (Dexter New Blood
      // S1E1, 2026-12-27). Com identidade, o pool mede a candidata
      // (cache de medição 30s: segmentos seguintes não re-sondam) e,
      // morta definitiva, troca pela seleção verificada do título.
      // Busy/transitório ou sem alternativa: caminho normal intacto
      // (cópia não-MP4 que o probe ftyp reprova também segue normal).
      // Segmento de continuação (Range start>0): cópia já provada
      // pela sonda/segmento anterior — re-sondar no pool a cada
      // segmento (cache de medição 30s) só adiciona pré-headers e
      // contenção de admissão no meio do download. Fallback de
      // cópia morta é decisão do início (start=0).
      const rangeStart = Number(String(req.headers.range || "").match(/^bytes=(\d+)-/)?.[1] || 0);
      // Sonda bytes=0-0 e aquecimento do prepare TAMBÉM passam pelo
      // pool (auditoria v186): pular a sonda tornava a auto-cura de
      // cópia morta inalcançável — primária morta virava 502 na sonda
      // e o cliente nunca chegava ao segmento. Medição do pool é
      // cacheada (30s) e o prepare aquece antes; corrida de 4s capa
      // o custo pré-headers. Continuação (start>0) segue sem pool.
      if (downloadIdentity && rangeStart === 0) {
        const verdict = await Promise.race([
          mixdropPool.selectDetailed([{ fileId, source: "direct" as const, audio: "" }]),
          new Promise<null>(resolve => setTimeout(() => resolve(null), 4000)),
        ]).catch(() => null);
        if (verdict?.selected) {
          videoUrl = verdict.selected.directUrl;
        } else if (verdict && !verdict.transient) {
          const alternative = await selectAlternativeMixdropCopy(downloadIdentity, fileId);
          if (alternative) {
            fileId = alternative.fileId;
            videoUrl = alternative.directUrl;
          }
        }
      }
      const cached = mixdropMemoryCache.get(fileId);

      if (videoUrl) {
        // já resolvida e provada pelo pool acima
      } else if (cached && cached.expiresAt > Date.now() + 60000) {
        videoUrl = cached.videoUrl;
      } else {
        const fresh = (await Promise.race([
          host === "mxdrop.top" ? resolveMixdropToken(fileId) : resolveFreshMixdropToken(fileId, host),
          new Promise<{ token: null }>(resolve => setTimeout(() => resolve({ token: null }), 6000)),
        ])).token; // resolver segue aquecendo cache; cliente recebe 502 honesto
        if (!fresh) {
          return res.status(502).send("Não foi possível desembalar os dados do player do MixDrop. Arquivo possivelmente deletado.");
        }
        videoUrl = fresh.videoUrl;
      }

      // Sanitiza filename (remove caracteres problemáticos pra header)
      const safeFilename = filename.replace(/[^\w\.\- ]/g, '_').substring(0, 200);

      // Content-Disposition só no commit (upstream validado):
      // presetado, sobrevivia no 502 e baixava .mp4 de erro.
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Accel-Buffering", "no");

      // Headers de request pro upstream (CDN mxcontent.net) — inclui Range se veio do cliente
      const upstreamHeaders: Record<string, string> = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": "https://mxdrop.top/",
        "Origin": "https://mxdrop.top",
        "Connection": "keep-alive",
      };
      if (req.headers.range) {
        upstreamHeaders["Range"] = req.headers.range as string;
      }

      // Faz proxy do stream do MP4 direto pro cliente. Controller POR
      // fetch (não um compartilhado): o peek precisa abortar o fetch
      // travado sem envenenar o retry com signal já abortado, e cada
      // tentativa — inclusive o retry pós-peek — ganha timeout de
      // headers próprio (antes o timer era limpo após o 1º fetch e o
      // retryUpstream podia pendurar pra sempre esperando headers).
      let activeController: AbortController | null = null;
      res.once("close", () => {
        if (!res.writableEnded) activeController?.abort();
      });
      const fetchUpstream = async (): Promise<{ upstream: Response; controller: AbortController }> => {
        const controller = new AbortController();
        activeController = controller;
        const headersTimer = setTimeout(() => controller.abort(), 10000); // orçamento pré-headers total ~25s
        try {
          const upstream = await fetch(videoUrl, { signal: controller.signal, headers: upstreamHeaders });
          return { upstream, controller };
        } finally {
          clearTimeout(headersTimer);
        }
      };

      try {
        // Token morto/expirado OU CDN transitória (429/5xx, reset):
        // renova 1x com token fresco antes de devolver 502 — antes só
        // 401/403/404/410 renovava e um 502 da CDN ia direto pro
        // cliente, que repetia a mesma cópia em loop de retry.
        let renewed = false;
        const renewOnce = async (): Promise<boolean> => {
          if (renewed || Date.now() - downloadStartedAt > 15000) return false;
          renewed = true;
          if (mixdropMemoryCache.get(fileId)?.videoUrl === videoUrl) mixdropMemoryCache.delete(fileId);
          const fresh = (await Promise.race([
            host === "mxdrop.top" ? resolveMixdropToken(fileId, true) : resolveFreshMixdropToken(fileId, host),
            new Promise<{ token: null }>(resolve => setTimeout(() => resolve({ token: null }), 6000)),
          ])).token;
          if (!fresh) return false;
          videoUrl = fresh.videoUrl;
          return true;
        };
        let upstream: Response;
        let upstreamController: AbortController;
        try {
          ({ upstream, controller: upstreamController } = await fetchUpstream());
        } catch (fetchErr) {
          // Cliente foi embora: não renova nem busca de novo. Timeout de
          // headers/reset da CDN renova 1x (controller novo no retry).
          if (res.writableEnded || (res as any).destroyed) throw fetchErr;
          if (!(await renewOnce())) throw fetchErr;
          ({ upstream, controller: upstreamController } = await fetchUpstream());
        }
        if ([401, 403, 404, 410, 429, 500, 502, 503, 504].includes(upstream.status)) {
          void upstream.body?.cancel().catch(() => {});
          upstreamController.abort();
          if (await renewOnce()) {
            ({ upstream, controller: upstreamController } = await fetchUpstream());
          }
        }

        if (!upstream.ok) {
          // Token renovado também morto: não deixa a URL morta no cache.
          if ((upstream.status === 401 || [403, 404, 410].includes(upstream.status)) &&
              mixdropMemoryCache.get(fileId)?.videoUrl === videoUrl) {
            mixdropMemoryCache.delete(fileId);
          }
          try { await upstream.body?.cancel(); } catch {}
          upstreamController.abort();
          return res.status(502).send(`CDN retornou status ${upstream.status}`);
        }

        // Download ≠ streaming: aqui o Content-Length é o que habilita o
        // progresso REAL no cliente (downloadService divide received/total —
        // sem ele a barra fica em 0% o download inteiro). Repassamos o tamanho
        // sempre que o upstream o declara sem re-codificar o corpo (200 completo
        // ou 206 parcial). A política "chunked sempre" do /api/md-proxy existe
        // para abort de player em streaming; num download, falha explícita
        // (conexão fechada antes do total prometido) é a semântica correta.
        // Framing validado (mesmo contrato Saimo/Byse): só CL/CR
        // coerentes com status/Range/CE são repassados — 206 com CL
        // total ou CR inválido corrompia a retomada do download, e
        // gzip/br descomprimido pelo fetch mantinha o CL codificado.
        // 200 codificado segue chunked (sem progresso, sem mismatch);
        // 206 inválido é 502 (cliente re-tenta com token fresco).
        let framing = proxyMediaFraming({
          status: upstream.status,
          contentLength: upstream.headers.get("content-length"),
          contentRange: upstream.headers.get("content-range"),
          contentEncoding: upstream.headers.get("content-encoding"),
          requestedRange: typeof req.headers.range === "string" ? req.headers.range : null,
          tolerateFullContentLength: true, // download corta no span
        });
        if (!framing.ok || !upstream.body) {
          try { await upstream.body?.cancel(); } catch {}
          upstreamController.abort();
          return res.status(502).send("CDN retornou enquadramento inválido");
        }
        // Peek pré-commit (mesmo contrato Saimo/md-proxy): corpo que
        // nasce morto (headers 206/CL e EOF/reset sem o 1º byte) NÃO
        // pode virar destroy pré-headers = reset sem status no cliente
        // ("conexão interrompida" no byte 0, retry na mesma cópia).
        // Lê o 1º chunk antes de comprometer headers; morto no peek
        // renova o token 1x e, persistindo, devolve 502 HTTP honesto
        // (cliente rotaciona de fonte). Truncado DEPOIS do 1º byte
        // segue destroy pós-commit, sem fingir corpo completo.
        const peekFirstChunk = async (body: ReadableStream<Uint8Array>, fetchController: AbortController) => {
          const reader = body.getReader();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const first = await Promise.race([
              reader.read(),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  // Aborta o FETCH travado, não só rejeita a corrida:
                  // sem abort o socket upstream ficava aberto enquanto
                  // o retry abria outra conexão (e o cancel do reader
                  // podia pendurar atrás do read travado).
                  fetchController.abort();
                  reject(new Error("peek timeout"));
                }, 5000);
              }),
            ]);
            if (first.done || !first.value?.byteLength) {
              fetchController.abort();
              try { await reader.cancel(); } catch {}
              return null;
            }
            return { reader, first: first.value };
          } catch {
            fetchController.abort();
            try { await reader.cancel(); } catch {}
            return null;
          } finally {
            if (timer) clearTimeout(timer);
          }
        };
        let peeked = await peekFirstChunk(upstream.body as ReadableStream<Uint8Array>, upstreamController);
        if (!peeked && !res.writableEnded && !(res as any).destroyed && await renewOnce()) {
          try {
            // fetchUpstream: timeout de headers também no retry (antes
            // herdava o signal sem timer e pendurava pra sempre).
            const retry = await fetchUpstream();
            const retryUpstream = retry.upstream;
            const retryFraming = retryUpstream.ok ? proxyMediaFraming({
              status: retryUpstream.status,
              contentLength: retryUpstream.headers.get("content-length"),
              contentRange: retryUpstream.headers.get("content-range"),
              contentEncoding: retryUpstream.headers.get("content-encoding"),
              requestedRange: typeof req.headers.range === "string" ? req.headers.range : null,
              tolerateFullContentLength: true,
            }) : null;
            if (retryFraming?.ok && retryUpstream.body) {
              upstream = retryUpstream;
              upstreamController = retry.controller;
              framing = retryFraming;
              peeked = await peekFirstChunk(upstream.body as ReadableStream<Uint8Array>, upstreamController);
            } else {
              try { await retryUpstream.body?.cancel(); } catch {}
              retry.controller.abort();
            }
          } catch { /* cai no 502 abaixo */ }
        }
        if (!peeked) {
          if (mixdropMemoryCache.get(fileId)?.videoUrl === videoUrl) mixdropMemoryCache.delete(fileId);
          res.removeHeader("Content-Length");
          res.removeHeader("Content-Range");
          res.removeHeader("Content-Disposition");
          return res.status(502).send("CDN não entregou o arquivo.");
        }
        res.status(framing.status);
        res.setHeader("Content-Type", "video/mp4");
        if (!req.headers.range) res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
        res.setHeader("Accept-Ranges", "bytes");
        if (framing.contentLength !== null) {
          res.setHeader("Content-Length", String(framing.contentLength));
        }
        if (framing.contentRange) res.setHeader("Content-Range", framing.contentRange);

        const { Readable } = await import("stream");
        const { reader: peekReader, first: firstChunk } = peeked;
        const sourceReadable = Readable.from((async function* () {
          try {
            yield Buffer.from(firstChunk);
            for (;;) {
              const next = await peekReader.read();
              if (next.done) return;
              if (next.value?.byteLength) yield Buffer.from(next.value);
            }
          } finally {
            // Pipe cortou no prometido (sonda 1 byte com CDN
            // ignorando Range): sem cancelar, o upstream seguia
            // baixando o arquivo inteiro pro vazio pela VPS.
            try { await peekReader.cancel(); } catch {}
          }
        })());
        // Idle-timeout do corpo: o teto de 60s cobre só os headers de
        // cada fetch; CDN que para de mandar bytes sem fechar
        // segurava o download pra sempre. 30s sem chunk do UPSTREAM =
        // aborta — o relógio não corre esperando o cliente drenar
        // (download pausado/buffer cheio não é CDN travada; o
        // arm-on-data anterior derrubava download saudável em 30s).
        // Erro da origem: 206 destrói (não fingir corpo completo),
        // 200 encerra com end() mesmo sem os bytes prometidos.
        // Commit explícito (mesmo contrato StreamTape): sem flush,
        // corpo que nasce truncado destrói o socket antes dos headers
        // e o cliente vê reset sem status/CL ("conexão interrompida"
        // no byte 0) em vez do 206 prometido não entregue.
        if (typeof res.flushHeaders === "function") res.flushHeaders();
        pipeUpstreamToResponse(sourceReadable, res, {
          idleMs: 45000,
          expectedBytes: framing.expectedBytes,
          onTimeout: () => upstreamController.abort(),
          endOnError: upstream.status !== 206,
        });
      } catch (proxyErr: any) {
        activeController?.abort();
        console.error("[MixDrop Download Proxy Error]:", proxyErr);
        // Throw pós-headers não pode virar send() em socket comprometido.
        if (res.headersSent) { res.destroy(); return; }
        res.removeHeader("Content-Length");
        res.removeHeader("Content-Range");
        res.removeHeader("Content-Disposition");
        return res.status(502).send("Erro no proxy do download.");
      }
    } catch (err: any) {
      console.error("[MixDrop Download Error]:", err);
      return res.status(500).send("Erro interno no download.");
    }
  });

export default router;
