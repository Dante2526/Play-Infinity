import { Router, Request, Response } from "express";
import { proxyStreamtapeMedia } from "../services/streamtapeMediaProxy";
import { createStreamtapeRecovery } from "../services/streamtapeRecovery";
import { createStreamtapeResolver, isStreamtapeTransientFailure } from "../services/streamtapeResolver";
import { createStreamtapeSourcePool } from "../services/streamtapeSources";
import { buildSilentPlayerErrorPage } from "../services/playerErrorPage";
import { setOwnWrapperHtmlHeaders } from "../utils/httpSecurity";
import { SCRUB_CAPTURE_SCRIPT } from "../services/scrubCaptureScript";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { getStreamtapeSources } from "../services/catalogueSources";
import { authorizeDownloadRequest } from "../services/downloadAccess";

export const streamtapeRouter = Router();

const tokenResolver = createStreamtapeResolver();
const directUrlToFileId = new Map<string, string>();
const PLACEHOLDER_FILE_ID_RE = /^(hide|hidden|none|null|undefined|false|off|0)$/i;
async function resolveStreamTapeDetails(fileId: string, refresh = false) {
  const clean = String(fileId || "").trim();
  if (!clean || PLACEHOLDER_FILE_ID_RE.test(clean)) {
    return { directUrl: null, failure: { stage: "input" as const, code: "placeholder_file_id" as const } };
  }
  const result = await tokenResolver.resolve(clean, refresh);
  if (result.directUrl) {
    if (directUrlToFileId.size >= 1000) directUrlToFileId.delete(directUrlToFileId.keys().next().value!);
    directUrlToFileId.set(result.directUrl, fileId);
  } else if (result.failure) {
    // Never log signed URLs, upstream HTML, cookies or raw exception messages.
    console.warn('[StreamTape Resolver]', JSON.stringify({ fileId, ...result.failure }));
  }
  return result;
}

// Busy das camadas de baixo (breaker/429/5xx/rede/timeout) chega ao pool
// como busy — antes virava null = fonte inválida e a seleção descia de
// camada de áudio (dublado → legendado) sob carga.
const sourcePool = createStreamtapeSourcePool({
  resolve: async (fileId, refresh) => {
    const result = await resolveStreamTapeDetails(fileId, refresh);
    if (result.directUrl) return result.directUrl;
    return isStreamtapeTransientFailure(result.failure) ? { busy: true as const } : null;
  },
});
function readIdentity(req: Request) {
  const raw = req.query.tmdbId || req.query.id;
  if (!raw) return null;
  const id = Number(raw), season = req.query.s ? Number(req.query.s) : undefined,
    episode = req.query.e ? Number(req.query.e) : undefined;
  if (!Number.isInteger(id) || id < 1 || id > 9999999999 ||
      (season === undefined) !== (episode === undefined) ||
      (season !== undefined && (!Number.isInteger(season) || season < 1 || season > 999)) ||
      (episode !== undefined && (!Number.isInteger(episode) || episode < 1 || episode > 9999))) throw new Error('invalid_identity');
  return { id, season, episode, name: String(req.query.name || '').slice(0, 160) };
}
const identityKey = (identity: NonNullable<ReturnType<typeof readIdentity>>) =>
  `${identity.id}:${identity.season ?? '-'}:${identity.episode ?? '-'}`;

type StreamtapeSelectOutcome = {
  selected: { fileId: string; directUrl: string; source: string } | null;
  /** Busy/timeout da seleção: NÃO prova ausência — o 502 é transitório
   * e não pode marcar exhausted definitivo no modal (a retomada da
   * fonte provada continua elegível). Definitivo = catálogo sem cópia
   * ou todas as cópias medidas inválidas, já após o refresh. */
  transient: boolean;
};
async function selectIdentitySource(
  identity: NonNullable<ReturnType<typeof readIdentity>>,
  exclude: string[] = [],
  mode: 'prepare' | 'consume' | 'plain' = 'plain',
): Promise<StreamtapeSelectOutcome> {
  // Ticket preparado: o health chama /api/streamtape-resolve (prepare) e o
  // iframe consome a mesma seleção verificada sem resolver/probar de novo.
  if (mode === 'consume' && !exclude.length) {
    const ticket = sourcePool.takePrepared(identityKey(identity));
    if (ticket) return { selected: ticket, transient: false };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pick = (sources: Awaited<ReturnType<typeof getStreamtapeSources>>) =>
    mode === 'prepare' && !exclude.length
      ? sourcePool.prepareDetailed(identityKey(identity), sources, exclude)
      : sourcePool.selectDetailed(sources, exclude);
  const work = (async (): Promise<StreamtapeSelectOutcome> => {
    const sources = await getStreamtapeSources(identity.id, identity.season, identity.episode, identity.name);
    const first = await pick(sources);
    if (first.selected) return first;
    // A removed/replaced file may still be present in a local snapshot. Refresh
    // both exact catalogue lookups once before leaving this provider.
    // O veredito transitório/definitivo é o da 2ª passada (a que mediu
    // com o catálogo fresco).
    return pick(await getStreamtapeSources(identity.id, identity.season, identity.episode, identity.name, true));
  })();
  // Timeout de 18s vencendo a corrida: o work órfão pode rejeitar
  // depois (discovery busy) sem ninguém aguardando — catch explícito
  // evita unhandled rejection. A corrida abaixo segue recebendo a
  // rejeição se ela chegar antes do timeout (catch é ramo separado).
  void work.catch(() => {});
  try {
    return await Promise.race([work, new Promise<StreamtapeSelectOutcome>(resolve => {
      timer = setTimeout(() => resolve({ selected: null, transient: true }), 18000);
    })]);
  } catch (err) {
    // Discovery busy não é ausência: transitório, re-sondável já.
    if ((err as any)?.busy === true || (err as any)?.code === 'DISCOVERY_BUSY') {
      return { selected: null, transient: true };
    }
    throw err;
  } finally { clearTimeout(timer); }
}
const safeScriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * Clamp de seek pra [0, duration]; duration desconhecida/Infinity só
 * limita o piso. Injetada no iframe via toString (mesma lógica) e usada
 * antes de recovery.seek/currentTime em todos os comandos de seek.
 */
export function clampStreamtapeSeekTarget(target: number, duration: number): number {
  const t = Number(target);
  if (!Number.isFinite(t)) return 0;
  const d = Number(duration);
  const upper = Number.isFinite(d) && d > 0 ? d : Infinity;
  return Math.max(0, Math.min(t, upper));
}

/** Shared, bounded resolution used by the iframe and media-token renewal. */
export async function resolveStreamTapeToken(fileId: string, refresh = false): Promise<string | null> {
  return (await resolveStreamTapeDetails(fileId, refresh)).directUrl;
}

export function invalidateStreamTapeToken(fileId: string, deadUrl: string, status: number): void {
  tokenResolver.invalidate(fileId, deadUrl, status);
  if (directUrlToFileId.get(deadUrl) === fileId) directUrlToFileId.delete(deadUrl);
}

/**
 * GET /api/streamtape-resolve
 * Resolve a URL final do MP4 do StreamTape
 */
streamtapeRouter.get("/api/streamtape-resolve", async (req: Request, res: Response) => {
  try {
    let fileId = String(req.query.fileId || "").trim();
    const identity = readIdentity(req);
    res.setHeader("Cache-Control", "no-store");
    let directUrl: string | null = null, source = 'direct';
    // Heartbeat somente-leitura: valida o fileId ATUAL sem preparar
    // ticket nem selecionar outra cópia.
    if (req.query.readonly === '1' && fileId) {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(fileId)) return res.status(400).json({ success: false, error: 'Arquivo inválido' });
      const resolution = await resolveStreamTapeDetails(fileId, false);
      if (!resolution.directUrl) return res.status(502).json({ success: false, error: 'Fonte atual não confirmada.', diagnostic: resolution.failure });
      return res.json({ success: true, source: 'readonly', fileId });
    }
    if (identity) {
      const exclude = String(req.query.exclude || '').split(',').filter(Boolean).slice(0, 32);
      if (exclude.some(value => !/^[a-zA-Z0-9_-]{1,100}$/.test(value))) return res.status(400).json({ success: false, error: 'Arquivo inválido' });
      const outcome = await selectIdentitySource(identity, exclude, 'prepare');
      const selected = outcome.selected;
      if (!selected) return res.status(502).json({ success: false, transient: outcome.transient, error: 'Nenhuma fonte StreamTape verificada para este conteúdo.', diagnostic: { stage: 'sources', code: outcome.transient ? 'selection_transient' : 'no_verified_source' } });
      fileId = selected.fileId; directUrl = selected.directUrl; source = selected.source;
    } else {
      if (!fileId) return res.status(404).json({ success: false, error: 'File ID do StreamTape não encontrado para este conteúdo.' });
      const resolution = await resolveStreamTapeDetails(fileId, req.query.refresh === "1");
      directUrl = resolution.directUrl;
      if (!directUrl) return res.status(502).json({ success: false, error: 'Não foi possível resolver o vídeo do StreamTape.', diagnostic: resolution.failure });
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({
      success: true,
      source,
      fileId,
      directUrl,
      proxyUrl: `/api/streamtape-stream?url=${encodeURIComponent(directUrl)}&fileId=${encodeURIComponent(fileId)}`
    });
  } catch (err: any) {
    res.status(err?.message === 'invalid_identity' ? 400 : 500).json({ success: false, error: 'Não foi possível consultar este conteúdo.' });
  }
});

/**
 * GET /api/download?url=streamtape:<fileId>&filename=...&ticket=...
 * Servidor alternativo do download (rotação quando o MixDrop dá 502):
 * mesmo ticket Plus amarrado a `streamtape:<id>` — sem ticket/Bearer
 * de Plus não baixa. Alvo que não é StreamTape segue p/ rota MixDrop.
 */
streamtapeRouter.get("/api/download", async (req: Request, res: Response, next) => {
  const rawUrl = String(req.query.url || "").trim();
  const match = /^streamtape:([a-zA-Z0-9_-]{5,100})$/.exec(rawUrl);
  if (!match) return next();
  const fileId = match[1];
  const auth = await authorizeDownloadRequest(req, rawUrl);
  if (auth.ok === false) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(auth.status).json({ success: false, code: auth.code, error: auth.error });
  }
  const directUrl = await resolveStreamTapeToken(fileId);
  if (!directUrl) {
    return res.status(502).send("Não foi possível resolver o vídeo do StreamTape.");
  }
  const filename = String(req.query.filename || "video.mp4").trim() || "video.mp4";
  const safeFilename = filename.replace(/[^\w\.\- ]/g, "_").substring(0, 200);
  res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
  await proxyStreamtapeMedia(req, res, {
    url: directUrl,
    fileId,
    refresh: (id) => resolveStreamTapeToken(id, true),
    invalidate: invalidateStreamTapeToken,
  });
});

/**
 * GET /api/streamtape-stream
 * Proxy resiliente de streaming para CDNs do StreamTape (suporte a Range HTTP 206 e Auto-Healer)
 */
streamtapeRouter.get("/api/streamtape-stream", async (req: Request, res: Response) => {
  const url = String(req.query.url || "").trim();
  const fileId = String(req.query.fileId || directUrlToFileId.get(url) || "").trim();
  const isScrub = req.query.__pi_scrub === '1';
  const release = isScrub ? () => {} : sourcePool.begin(fileId);
  res.once('close', release); res.once('finish', release);
  await proxyStreamtapeMedia(req, res, {
    url, fileId, refresh: id => resolveStreamTapeToken(id, true),
    // URL provada morta (401/403/404/410) sai do cache do resolver e do
    // mapa reverso — sem isso o próximo play reusaria o token morto.
    invalidate: (id, deadUrl, status) => {
      tokenResolver.invalidate(id, deadUrl, status);
      if (directUrlToFileId.get(deadUrl) === id) directUrlToFileId.delete(deadUrl);
    },
    observe: isScrub ? () => {} : (ok, latencyMs) => sourcePool.report(fileId, ok, latencyMs),
  });
});

/**
 * GET /api/streamtape-proxy-iframe
 * HTML wrapper com <video> nativo e protocolo postMessage WATCHPLAY_STATUS para a NetflixPlayerSkin
 */
streamtapeRouter.get("/api/streamtape-proxy-iframe", async (req: Request, res: Response) => {
  setOwnWrapperHtmlHeaders(res);
  try {
    const identity = readIdentity(req);
    let fileId = String(req.query.fileId || '').trim();
    const initialTime = Math.max(0, Number(req.query.t) || 0);
    let directUrl: string | null = null;
    let selectionTransient = false;
    if (identity) {
      // Do not trust a stale client fileId from the previous episode: candidates
      // must come from the exact current movie/season/episode in both catalogues.
      const outcome = await selectIdentitySource(identity, [], 'consume');
      selectionTransient = outcome.transient;
      if (outcome.selected) { fileId = outcome.selected.fileId; directUrl = outcome.selected.directUrl; }
    } else if (fileId) {
      directUrl = await resolveStreamTapeToken(fileId);
    }

    if (!directUrl) {
      // Falha de resolução é sinal INTERNO (postMessage + fallback silencioso),
      // nunca UI visível: a página renderizada é preta e muda. O usuário vê o
      // spinner do modal enquanto o próximo servidor é acionado.
      // Transitório (busy/timeout da seleção de 18s) NÃO é exhausted:
      // sem a flag, o modal só troca de servidor e a fonte continua
      // elegível à retomada provada. Definitivo marca exhausted +
      // exhaustedDefinitive (cópias distintas esgotadas de verdade).
      return res.status(502).send(buildSilentPlayerErrorPage(selectionTransient
        ? { reason: "StreamTape: seleção temporariamente indisponível" }
        : {
            reason: "StreamTape: Não foi possível iniciar este vídeo",
            exhaustedKey: "streamtapeExhausted",
            extra: { exhaustedDefinitive: true },
          }));
    }

    // Stream URL usando nosso proxy que garante headers, CORS e renovação via Auto-Healer
    const streamUrl = `/api/streamtape-stream?url=${encodeURIComponent(directUrl)}&fileId=${encodeURIComponent(fileId)}`;

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
  <script src="/mp4-mse-engine.js?v=8"></script>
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
  <script>
    (function() {
      var v = document.getElementById("video");
      var hasEverPlayed = false;
      var userPaused = false;
      var readySent = false;
      var initialSeek = ${initialTime};
      var streamUrl = ${JSON.stringify(streamUrl)};
      var clampSeekTarget = ${clampStreamtapeSeekTarget.toString()};
      window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "mp4" };
      ${SCRUB_CAPTURE_SCRIPT}

      function tryAutoPlay() {
        if (!v || userPaused || hasEverPlayed || !(v.currentSrc || v.src)) return;
        var p = v.play();
        if (p && typeof p.catch === "function") {
          p.catch(function(err) {
            if (userPaused) return;
            if (!err || err.name !== "NotAllowedError") return;
            v.muted = true;
            try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
            v.play().catch(function(){});
          });
        }
      }

      // Diagnóstico pro modal (só registro; nunca esconde o servidor):
      // mse_timeout | mse_codec | mse_fatal | native_error.
      var reportDiagnostic = function (reason, nativeFallback) {
        try { window.parent.postMessage({ type: "WATCHPLAY_DIAGNOSTIC", provider: "srv_streamtape", reason: reason, nativeFallback: !!nativeFallback }, "*"); } catch(e) {}
      };
      var diagnosticReason = function (reason) {
        var raw = String(reason || "");
        // Prefixo de quem chamou não entra no motivo: fatal:codec_*
        // escondia o codec e fatal:mse_* duplicava o mse_fatal:.
        while (raw.indexOf("fatal:") === 0) raw = raw.slice("fatal:".length);
        // Codec: corta DEPOIS do prefixo e preserva o mime inteiro
        // (vídeo+áudio); slice(0,80) no bruto comia o codec de áudio.
        // Sem colon/mime (codec_unsupported seco ou com mime vazio)
        // continua sendo codec — não vira mse_fatal genérico nem
        // mse_codec: com detalhe vazio pendurado.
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

      // Opção A: transmuxing MP4 → fMP4 via MSE (janelas de ~6s com fetch Range).
      // Fallback gracioso pro <video> nativo em qualquer falha do engine.
      var engineAttached = false;
      var mseNativeFn = null;
      var mseDeadlineTimer = null;
      var msePlayingHandler = null;
      var mseParkHandler = null;
      var mseSeekHandler = null;
      // Deadline + listeners nascem e morrem juntos: listener once
      // esquecido disparava no playing do nativo e limpava timer que
      // não era dele; handler estacionado idem.
      var clearMseDeadline = function () {
        if (mseDeadlineTimer) { clearTimeout(mseDeadlineTimer); mseDeadlineTimer = null; }
        if (msePlayingHandler) { try { v.removeEventListener("playing", msePlayingHandler); } catch (e) {} msePlayingHandler = null; }
        if (mseSeekHandler) { try { v.removeEventListener("seeked", mseSeekHandler); } catch (e) {} mseSeekHandler = null; }
        if (mseParkHandler) {
          try { v.removeEventListener("play", mseParkHandler); } catch (e) {}
          try { document.removeEventListener("visibilitychange", mseParkHandler); } catch (e) {}
          try { window.removeEventListener("online", mseParkHandler); } catch (e) {}
          mseParkHandler = null;
        }
      };
      if (window.PlayInfinityMp4Mse && window.MediaSource && typeof window.MediaSource.isTypeSupported === 'function') {
        var mseNative = function (reason) {
          try { console.log('[st-mse] fallback nativo:', reason); } catch (e) {}
          clearMseDeadline();
          if (window.__piMseNative) return;
          // Guarda ANTES do diagnóstico/destroy/load (igual ao
          // MixDrop): destroy do engine pode chamar onFatal/onFallback
          // de forma síncrona e, sem a guarda já subida, a reentrada
          // duplicava o diagnóstico e recarregava o src por cima da
          // carga que esta chamada ainda ia iniciar.
          window.__piMseNative = true;
          // Nasceu nativo (sem MSE/attach null) não é transição
          // MSE→nativo: sem diagnóstico nem graça falsa no modal,
          // igual ao MixDrop. Callback síncrono real (codec/fatal)
          // posta aqui mesmo, antes do attach retornar.
          if (reason !== "no_mse" && reason !== "attach_null") {
            reportDiagnostic(diagnosticReason(reason), true);
          }
          if (window.__piMseEngine) {
            try { window.__piMseEngine.destroy(); } catch (e) {}
            window.__piMseEngine = null;
          }
          // Posição 0 legítima (já tocou e voltou pro início, ou seek
          // já aplicado) fica 0: initialSeek só vale enquanto a
          // retomada ainda não pousou (não carregou/não tocou). Sem a
          // guarda, currentTime 0 caía no ponto de retomada velho.
          var pos = v.currentTime || (!appliedInitial && !hasEverPlayed ? initialSeek : 0) || 0;
          // initialSeek passa a ser a posição do fallback: applySeek e
          // recovery.getTime releem ele durante o load nativo e não
          // podem ressuscitar a retomada antiga por cima do pos.
          initialSeek = pos;
          appliedInitial = false;
          // load() reseta playbackRate p/ 1: preserva velocidade/volume.
          var savedRate = v.playbackRate || 1;
          var savedVolume = typeof v.volume === "number" ? v.volume : 1;
          var savedMuted = !!v.muted;
          hasEverPlayed = false;
          v.src = streamUrl;
          try { v.load(); } catch (e) {}
          var started = false;
          var startPlayback = function () {
            if (started) return;
            started = true;
            if (pos > 1) {
              try { v.currentTime = pos; } catch (e) {}
            }
            try { v.playbackRate = savedRate; v.volume = savedVolume; v.muted = savedMuted; } catch (e) {}
            tryAutoPlay();
          };
          v.addEventListener('loadedmetadata', startPlayback, { once: true });
          v.addEventListener('canplay', startPlayback, { once: true });
          if (v.readyState >= 2) {
            startPlayback();
          }
        };
        mseNativeFn = mseNative;
        try {
          var engine = window.PlayInfinityMp4Mse.attach(v, streamUrl, {
            initialTime: initialSeek > 2 ? initialSeek : 0,
            onFatal: mseNative,
            onFallback: mseNative
          });
          if (window.__piMseNative) {
            // Callback síncrono do attach já caiu pro nativo: engine
            // retornado depois é zumbi — destrói e não sobrescreve
            // o src nativo nem arma deadline por cima dele.
            if (engine) { try { engine.destroy(); } catch (e) {} }
            window.__piMseEngine = null;
            engineAttached = true;
          } else {
            window.__piMseEngine = engine;
            engineAttached = !!engine;
          }
        } catch (e) {
          engineAttached = !!window.__piMseNative;
        }
        if (engineAttached && !window.__piMseNative) {
          // Prazo do MSE: sem primeiro frame/playing em 4,5s (arquivo
          // frio, moov grande, CDN lenta), força o nativo uma vez. O
          // watchdog sem-metadados do modal também é 8s com alternativa
          // verificada: prazo MSE de 8s fazia os dois vencerem juntos e
          // o nativo nascia já descartado (Harry Potter S1E1, Near
          // 2026-12-25: mse_fatal + sem metadados após 8s).
          var mseDeadlineRearms = 0;
          // Baseline já nasce no alvo da retomada: currentTime ainda
          // em 0 e o seek inicial pousando em 1800s não é progresso,
          // mas tocar a partir de 1800s também não pode parecer salto.
          var mseDeadlineLastTime = Math.max(v.currentTime || 0, initialSeek || 0);
          var mseDeadlineLastCheckAt = Date.now();
          // Pausa intencional/autoplay bloqueado com fonte provada,
          // aba oculta ou offline: o prazo ESTACIONA (sem polling de
          // 1s pra sempre) e só volta a contar no play/volta da aba/
          // volta da rede. Sem isto era loop infinito de rearm — e
          // pausa sem metadado ainda virava mse_timeout falso.
          var mseDeadlineParkWorthy = function () {
            return (v.paused && (userPaused || (v.readyState >= 2 && v.duration > 0))) ||
              (typeof document !== "undefined" && document.hidden) ||
              (typeof navigator !== "undefined" && navigator.onLine === false);
          };
          var parkMseDeadline = function () {
            if (mseParkHandler) return;
            mseParkHandler = function () {
              var handler = mseParkHandler;
              mseParkHandler = null;
              try { v.removeEventListener("play", handler); } catch (e) {}
              try { document.removeEventListener("visibilitychange", handler); } catch (e) {}
              try { window.removeEventListener("online", handler); } catch (e) {}
              if (hasEverPlayed || window.__piMseNative) { clearMseDeadline(); return; }
              if (mseDeadlineParkWorthy()) { parkMseDeadline(); return; }
              // Progresso feito ESTACIONADO (aba oculta/offline
              // tocando, evento playing perdido) prova reprodução:
              // resetar a baseline sem julgar apagava a prova e o
              // prazo novo virava mse_timeout falso na volta. Seek
              // ainda pousando não prova (salto, não reprodução).
              var parkedCur = v.currentTime || 0;
              var parkedElapsedSec = Math.max(0, (Date.now() - mseDeadlineLastCheckAt) / 1000);
              var parkedDeltaSec = parkedCur - mseDeadlineLastTime;
              if (!v.paused && !v.seeking && parkedDeltaSec > 0.25 && parkedDeltaSec <= parkedElapsedSec * 2 + 0.5) {
                hasEverPlayed = true;
                clearMseDeadline();
                return;
              }
              mseDeadlineRearms = 0;
              // Alvo de retomada só entra na baseline se o seek ainda
              // não pousou (seeking ou sem metadados): seek que falhou
              // e tocou do início deixava a baseline no alvo velho,
              // delta sempre negativo e a prova de progresso morta.
              mseDeadlineLastTime = Math.max(parkedCur, (v.seeking || v.readyState < 1) ? (initialSeek || 0) : 0);
              mseDeadlineLastCheckAt = Date.now();
              armMseDeadline(4500);
            };
            v.addEventListener("play", mseParkHandler);
            document.addEventListener("visibilitychange", mseParkHandler);
            window.addEventListener("online", mseParkHandler);
          };
          var armMseDeadline = function (delayMs) {
            var timerId = setTimeout(function () {
              if (mseDeadlineTimer === timerId) mseDeadlineTimer = null;
              if (hasEverPlayed || window.__piMseNative) { clearMseDeadline(); return; }
              // Progresso real sem evento playing (perdido): currentTime
              // avançou em ritmo de reprodução — timeout aqui era falso.
              // Salto de seek/retomada não prova: seeking o currentTime
              // já está no alvo e seek curto cabia na janela do delta
              // (falso progresso, deadline desarmado com MSE travado).
              var cur = v.currentTime || 0;
              var elapsedSec = Math.max(0, (Date.now() - mseDeadlineLastCheckAt) / 1000);
              var deltaSec = cur - mseDeadlineLastTime;
              // Não zerar baseline antes do seek pousar: estacionar/
              // rearmar com currentTime=0 apagava o alvo e salto
              // curto posterior virava falso progresso.
              mseDeadlineLastTime = Math.max(cur, (v.seeking || v.readyState < 1) ? (initialSeek || 0) : 0);
              mseDeadlineLastCheckAt = Date.now();
              if (!v.paused && !v.seeking && deltaSec > 0.25 && deltaSec <= elapsedSec * 2 + 0.5) {
                hasEverPlayed = true;
                clearMseDeadline();
                return;
              }
              if (mseDeadlineParkWorthy()) { parkMseDeadline(); return; }
              // Fonte provada (dados atuais/futuros) com play pendente:
              // graça LIMITADA de 3×1s — nem timeout falso imediato aos
              // 4,5s, nem loop de rearm que nunca força o nativo.
              var mseProvenReady = v.readyState >= 3 || (v.readyState >= 2 && v.duration > 0);
              if (mseProvenReady && mseDeadlineRearms < 3) {
                mseDeadlineRearms++;
                armMseDeadline(1000);
                return;
              }
              mseNative("mse_timeout");
            }, delayMs);
            mseDeadlineTimer = timerId;
          };
          armMseDeadline(4500);
          msePlayingHandler = function () { clearMseDeadline(); };
          v.addEventListener("playing", msePlayingHandler, { once: true });
          // Seek/retomada que pousa depois do attach zera a baseline:
          // salto curto (ex.: retomada em 8s) não vira prova de
          // reprodução, e avanço real depois do pouso volta a provar.
          mseSeekHandler = function () {
            mseDeadlineLastTime = v.currentTime || 0;
            mseDeadlineLastCheckAt = Date.now();
          };
          v.addEventListener("seeked", mseSeekHandler);
        }
      }
      if (!engineAttached) v.src = streamUrl;
      ${buildPlayerAudioNormalizerScript("v")}

      // Posiciona no segundo salvo (URL ?t= ou SEEK recebido antes do readyState >= 1)
      var appliedInitial = false;
      var applySeek = function() {
        if (window.__piMseEngine && !window.__piMseNative) return;
        if (!appliedInitial && v && v.readyState >= 1 && initialSeek > 0) {
          appliedInitial = true;
          try { v.currentTime = clampSeekTarget(initialSeek, v.duration); } catch(e) {}
        }
      };
      v.addEventListener("loadedmetadata", applySeek);
      v.addEventListener("canplay", applySeek);
      v.addEventListener("play", applySeek);

      function sendStatus() {
        if (!v) return;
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
            paused: !!v.paused, buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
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

      var _streamtapeStatusInterval = setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 7 !== 0) return; sendStatus(); }, 300);
      window.addEventListener("pagehide", function() { clearInterval(_streamtapeStatusInterval); });

      v.addEventListener("loadedmetadata", function() {
        if (!readySent) {
          readySent = true;
          try { window.parent.postMessage({ type: "WATCHPLAY_READY" }, "*"); } catch(e) {}
          sendStatus();
        }
      });
      v.addEventListener("loadeddata", tryAutoPlay);
      v.addEventListener("canplay", tryAutoPlay);
      v.addEventListener("playing", function() {
        hasEverPlayed = true;
      });
      v.addEventListener("play", function() {
        try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PLAYING" }, "*"); } catch(e) {}
      });
      v.addEventListener("pause", function() {
        try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PAUSED" }, "*"); } catch(e) {}
      });
      v.addEventListener("ended", function() {
        try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*"); } catch(e) {}
      });

      v.addEventListener("error", function() {
        if (!window.__piMseEngine || window.__piMseNative) reportDiagnostic("native_error");
      });

      // Retry even when the first media request fails before any playback.
      var recovery = (${createStreamtapeRecovery.toString()})(v, {
        fileId: ${safeScriptJson(fileId)},
        context: ${safeScriptJson(identity)},
        getTime: function() { return v.currentTime || (!appliedInitial && !hasEverPlayed ? initialSeek : 0) || 0; },
        onMseFailure: function(reason) { if (mseNativeFn) mseNativeFn(reason); },
        onFatal: function(reason) {
          try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: reason, streamtapeExhausted: true, playerFrameUrl: window.location.href }, "*"); } catch(e) {}
        }
      });

      // Receptor de comandos da NetflixPlayerSkin
      window.addEventListener("message", function(event) {
        if (event.source !== window.parent || !event.data) return;
        var d = event.data;
        if (d.type === "PAUSE" && v) { userPaused = true; recovery.setPaused(true); v.pause(); sendStatus(); }
        if (d.type === "PLAY" && v) { userPaused = false; recovery.setPaused(false); v.play().then(sendStatus).catch(function(err){ if(err && err.name === "NotAllowedError") { v.muted = true; try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {} v.play().then(sendStatus).catch(function(){}); } }); }
        if (d.type === "TOGGLE_PLAY" && v) {
          if (v.paused) {
            userPaused = false; recovery.setPaused(false);
            v.play().then(sendStatus).catch(function(err){ if(err && err.name === "NotAllowedError") { v.muted = true; try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {} v.play().then(sendStatus).catch(function(){}); } });
          } else {
            userPaused = true; recovery.setPaused(true); v.pause(); sendStatus();
          }
        }
        if (d.type === "SEEK" && v && typeof d.targetTime === "number") {
          var seekTarget = clampSeekTarget(d.targetTime, v.duration);
          recovery.seek(seekTarget);
          // Seek explícito supersede a retomada mesmo pousando já:
          // sem isso, voltar pro início (0) deixava initialSeek velho
          // e o fallback MSE→nativo ressuscitava o ponto de retomada.
          initialSeek = seekTarget;
          appliedInitial = v.readyState >= 1;
          if (v.readyState >= 1) {
            v.currentTime = seekTarget;
            sendStatus();
          }
        }
        if (d.type === "SEEK_ABSOLUTE" && v && typeof d.time === "number") {
          var absTarget = clampSeekTarget(d.time, v.duration);
          recovery.seek(absTarget);
          initialSeek = absTarget;
          appliedInitial = v.readyState >= 1;
          if (v.readyState >= 1) {
            v.currentTime = absTarget;
            sendStatus();
          }
        }
        if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number") {
          var relBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
          var relTarget = typeof d.time === "number" && isFinite(d.time)
          ? clampSeekTarget(d.time, v.duration)
          : clampSeekTarget(relBase + d.seconds, v.duration);
          recovery.seek(relTarget);
          initialSeek = relTarget;
          appliedInitial = v.readyState >= 1;
          if (v.readyState >= 1) {
            v.currentTime = relTarget;
          }
          sendStatus();
        }
        if (d.type === "SKIP_INTRO" && v) {
          var secIntro = typeof d.seconds === "number" ? d.seconds : 40;
          var introBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
          var introRaw = introBase + secIntro;
          if (isFinite(v.duration) && v.duration > 0) introRaw = Math.min(introRaw, v.duration - 5);
          var introTarget = clampSeekTarget(introRaw, v.duration);
          recovery.seek(introTarget);
          initialSeek = introTarget;
          appliedInitial = v.readyState >= 1;
          if (v.readyState >= 1) {
            v.currentTime = introTarget;
          }
          sendStatus();
        }
        if (d.type === "MUTE" && v) { v.muted = true; sendStatus(); }
        if (d.type === "UNMUTE" && v) { v.muted = false; sendStatus(); }
        if (d.type === "SET_MUTED" && v) { v.muted = !!d.muted; sendStatus(); }
        if (d.type === "SET_VOLUME" && v && typeof d.volume === "number") { v.volume = Math.max(0, Math.min(1, d.volume)); if (!d.preserveMuted) v.muted = (Math.max(0, Math.min(1, d.volume)) === 0); sendStatus(); }
        if (d.type === "SET_PLAYBACK_RATE" && v && typeof d.rate === "number") { v.playbackRate = d.rate; sendStatus(); }
        if (d.type === "REQUEST_STATUS") { sendStatus(); }
      });

      // Quando não usa MSE (src direto), inicia imediatamente; com MSE, loadeddata/canplay inicia ao chegar o 1º GOP.
      if (!engineAttached) tryAutoPlay();
    })();
  </script>
</body>
</html>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.send(html);
  } catch (err: any) {
    res.status(500).send(buildSilentPlayerErrorPage({
      reason: "StreamTape: Erro interno no servidor",
    }));
  }
});

export default streamtapeRouter;
