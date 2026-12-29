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
import { authorizeDownloadRequest, downloadIdentityKey } from "../services/downloadAccess";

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
  // Mesmo contrato MixDrop: pré-headers >30s não pode morrer no
  // socket global de 30s (reset sem status no byte 0).
  req.socket?.setTimeout(120_000);
  // Sem restore manual: Node aplica keepAliveTimeout no fim e
  // restaura server.timeout na próxima requisição do socket.
  const rawUrl = String(req.query.url || "").trim();
  const match = /^streamtape:([a-zA-Z0-9_-]{5,100})$/.exec(rawUrl);
  if (!match) return next();
  const fileId = match[1];
  // Identidade assinada no ticket (ver downloadAccess): parse ANTES
  // de autorizar; identidade inválida nunca casa com ticket emitido.
  let identity: ReturnType<typeof readIdentity> = null;
  let identityKey = "";
  try {
    identity = readIdentity(req);
    identityKey = identity
      ? downloadIdentityKey({
          tmdbId: identity.id,
          type: identity.season === undefined ? "movie" : "tv",
          season: identity.season,
          episode: identity.episode,
          name: identity.name,
        })
      : "";
  } catch { identity = null; identityKey = "invalid"; }
  const auth = await authorizeDownloadRequest(req, rawUrl, identityKey);
  if (auth.ok === false) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(auth.status).json({ success: false, code: auth.code, error: auth.error });
  }
  // Cópia do catálogo morta na origem (embed 404) com outra cópia viva
  // do mesmo título no pool: com identidade na URL, mede a candidata
  // e troca pela seleção verificada (Dexter New Blood S1E1,
  // 2026-12-27 — lookup entregava a morta, pool tinha outra viva).
  // Busy/transitório ou sem alternativa: caminho normal intacto.
  let effectiveFileId = fileId;
  let directUrl: string | null = null;
  // Segmento de continuação: sem re-probe no pool (ver MixDrop).
  const rangeStart = Number(String(req.headers.range || "").match(/^bytes=(\d+)-/)?.[1] || 0);
  // Sonda/preparo também pelo pool (ver MixDrop): cópia morta tem
  // que trocar na sonda, não virar 502 inalcançável pro segmento.
  if (identity && rangeStart === 0) {
    const verdict = await Promise.race([
      sourcePool.selectDetailed([{ fileId, source: "direct" as const, audio: "" }]),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 4000)),
    ]).catch(() => null);
    if (verdict?.selected) {
      directUrl = verdict.selected.directUrl;
    } else if (verdict && !verdict.transient) {
      const alternative = await selectIdentitySource(identity, [fileId]).catch(() => null);
      if (alternative?.selected) {
        effectiveFileId = alternative.selected.fileId;
        directUrl = alternative.selected.directUrl;
      }
    }
  }
  if (!directUrl) directUrl = await Promise.race([
    resolveStreamTapeToken(effectiveFileId),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 6000)),
  ]); // resolver segue aquecendo cache; cliente recebe 502 honesto
  if (!directUrl) {
    return res.status(502).send("Não foi possível resolver o vídeo do StreamTape.");
  }
  const filename = String(req.query.filename || "video.mp4").trim() || "video.mp4";
  const safeFilename = filename.replace(/[^\w\.\- ]/g, "_").substring(0, 200);
  await proxyStreamtapeMedia(req, res, {
    url: directUrl,
    fileId: effectiveFileId,
    downloadFilename: safeFilename,
    // Download: idle de corpo igual ao stall do cliente (45s);
    // 15s do streaming destruía segmento com gap da CDN.
    timeoutMs: 45000,
    // Orçamento pré-headers total < 60s (nginx proxy_read_timeout
    // padrão e headers do cliente): pool ≤8s + headers ≤15s +
    // peek ≤8s + renovação idem. Antes: 8+30+45+renovação passava
    // de 60s em título frio e o reset vinha sem status (S23
    // 2026-12-29, curl quente fazia 1,2s e não reproduzia).
    headerTimeoutMs: 10000,
    peekTimeoutMs: 5000,
    refresh: (id) => Promise.race([resolveStreamTapeToken(id, true), new Promise<null>(resolve => setTimeout(() => resolve(null), 6000))]),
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
  <script src="/mp4-mse-engine.js?v=9"></script>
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

      var mutedFallbackEngaged = false;
      // Comando manual depois da captura das prefs do fallback:
      // retry não restaura saved* por cima (re-mutava quem acabou de
      // ativar o som). POR PROPRIEDADE: mexer só no volume não pode
      // cancelar restaurar rate/mudo salvos (e vice-versa).
      var nativePrefsTouched = { rate: false, volume: false, muted: false };
      // Aviso mudo 1x por episódio de mute: retry (loadeddata/canplay/
      // seeked) re-postava e o banner voltava depois do usuário já ter
      // ativado o som. Desmutar manual rearma o aviso. Só posta se o
      // vídeo segue mudo e tocando: desmute/pausa durante o play mudo
      // em voo não pode gerar banner de som com som ligado/pausado.
      var mutedWarningPosted = false;
      var postAutoplayMutedWarningOnce = function () {
        // Mudo do usuário desarma o fallback (rodada 18): sem
        // banner pra mudo pedido, só pro mudo do autoplay.
        if (!mutedFallbackEngaged || mutedWarningPosted || v.isConnected === false || !v.muted || v.paused || userPaused) return;
        mutedWarningPosted = true;
        try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
      };
      // Play em voo ÚNICO p/ autoplay e PLAY/TOGGLE manual: caminho
      // manual chamava v.play() por fora da guarda, concorrendo com o
      // autoplay em voo — a rejeição do segundo mutava o som que o
      // usuário pediu e postava banner. PLAY durante o voo vira
      // intenção pendente: se a tentativa automática for negada, o
      // gesto novo re-tenta COM som antes do fallback mudo; pausa
      // durante o voo cancela pendente e fallback (não ressuscita).
      var autoPlayInFlight = false;
      // Voo ativo registrado (rodada 14, irmão do MixDrop):
      // booleano não dizia se o voo era manual — PLAY/TOGGLE em
      // voo no fallback MSE→nativo não era pending nem armed, o
      // load() abortava o voo e o done stale mandava sendStatus
      // pausado prematuro e rebaixava o retry nativo p/ automático.
      var activePlayFlight = null;
      var pendingManualPlay = false;
      // Tentativa automática durante o voo (tryAutoPlay da fonte
      // nativa enquanto o voo MSE ainda não assentou) enfileira
      // como automática, sem virar gesto manual (rodada 13).
      var pendingAutoPlay = false;
      // Desmute manual durante o voo: rejeição automática não
      // re-muta por cima — retry COM som 1x antes do mudo (rodada 9,
      // irmão do MixDrop).
      var manualUnmutePending = false;
      // Abort-retry com geração/dono (irmão do MixDrop): retry
      // órfão de tentativa anterior não ressuscita em canplay/
      // seeked tardio; voo novo consome a geração armada herdando
      // intenção manual/teto, pausa desarma listeners+timer.
      var abortRetryGeneration = 0;
      var armedAbortRetry = null;
      // Geração da FONTE (irmão do MixDrop, rodada 13): voo da
      // fase MSE que rejeita depois do load() nativo não arma
      // abort-retry nem cai no attemptMuted na fonte nova; só
      // libera o voo e o done processa o pending.
      var playSourceGeneration = 0;
      var invalidateAbortRetry = function () {
        abortRetryGeneration++;
        var armed = armedAbortRetry;
        armedAbortRetry = null;
        if (armed && armed.disarm) armed.disarm();
      };
      var hasLiveManualPending = function () {
        if (pendingManualPlay && v.isConnected === false) pendingManualPlay = false;
        return !!pendingManualPlay;
      };
      var playWithMutedFallback = function (manual, resumeMutedFallback, abortRetryCount) {
        if (!v || v.isConnected === false) return;
        if (autoPlayInFlight) { if (manual) pendingManualPlay = true; else pendingAutoPlay = true; return; }
        autoPlayInFlight = true;
        var flightRecord = { manual: !!manual };
        activePlayFlight = flightRecord;
        var syncActivePlayFlight = function () {
          if (activePlayFlight === flightRecord) flightRecord.manual = !!manual;
        };
        var flightSourceGeneration = playSourceGeneration;
        var isStaleFlight = function () { return flightSourceGeneration !== playSourceGeneration; };
        // Manual de quem CHAMOU, antes do órfão promover (rodada
        // 17, irmão do MixDrop): gesto novo não herda o teto.
        var callerManual = !!manual;
        // Pending órfão sem voo (rodada 15, irmão do MixDrop):
        // fallback MSE→nativo com armed manual e SEM voo ativo grava
        // pendingManualPlay e limpa o armed — a entrada só consumia
        // o armed, então o próximo voo (tryAutoPlay nativo ou PLAY
        // novo) nascia com o pending vivo: AbortError pulava o
        // armAbortRetry, NotAllowed adotava o pendente velho como
        // gesto novo. Consome na entrada: manual órfão promove este
        // voo; automática órfã é superseded por ele.
        if (pendingManualPlay || pendingAutoPlay) {
          manual = manual || !!pendingManualPlay;
          pendingManualPlay = false;
          pendingAutoPlay = false;
          syncActivePlayFlight();
        }
        // Quem consome o armed NA ENTRADA é a tentativa do retry
        // (rodada 16, irmão do MixDrop): startPlayback/tryAutoPlay
        // ouvem canplay/seeked/loadeddata ANTES do retry armado,
        // desarmavam ele herdando retries sem +1 (teto nunca
        // avançava) e perdiam o resumeMuted do attemptMuted
        // abortado. Conta a tentativa e preserva resumeMuted se
        // quem chamou não definiu.
        if (armedAbortRetry) {
          var armedRetry = armedAbortRetry;
          armedAbortRetry = null;
          abortRetryGeneration++;
          if (armedRetry.disarm) armedRetry.disarm();
          if (v.isConnected !== false) {
            manual = manual || armedRetry.manual;
            // Gesto manual NOVO não herda o teto (rodada 17):
            // PLAY/overlay/SEEK resume logo após aborts do autoplay
            // nascia já no teto e um único AbortError desistia sem
            // re-tentar. O +1 só conta quando a chamada automática
            // preempta o retry armado no evento.
            if (!callerManual) abortRetryCount = Math.max(abortRetryCount || 0, (armedRetry.retries || 0) + 1);
            if (resumeMutedFallback === undefined) resumeMutedFallback = !!armedRetry.resumeMuted;
            syncActivePlayFlight();
          }
        }
        var done = function () {
          autoPlayInFlight = false;
          if (activePlayFlight === flightRecord) activePlayFlight = null;
          // Desmute só vale pro voo em que aconteceu (irmão MixDrop).
          manualUnmutePending = false;
          if (userPaused && v && !v.paused) { try { v.pause(); } catch (e) {} }
          var pending = pendingManualPlay;
          var pendingAuto = pendingAutoPlay;
          pendingManualPlay = false;
          pendingAutoPlay = false;
          if ((pending || pendingAuto) && !userPaused && v && v.isConnected !== false && v.paused) {
            // Sem status intermediário pausado antes do retry
            // pendente (irmão do MixDrop): o modal lia pausa/gesto
            // no meio da troca; só o desfecho do retry reporta.
            // Voo manual não rebaixa pra automático só porque o
            // pendente é automático (rodada 18, irmão do MixDrop):
            // retry automático que falhasse não mandava o
            // sendStatus pausado do PLAY/TOGGLE original. Voo stale
            // (MSE pausado/não preservado) não ressuscita manual.
            playWithMutedFallback(!!(pending || (!isStaleFlight() && manual)));
          } else if (manual || pending) {
            try { sendStatus(); } catch (e) {}
          }
        };
        // AbortError é interrupção (seek/load), não bloqueio de
        // autoplay (irmão do MixDrop): sem banner e com retry quando
        // o seek/load assentar, no máximo 2x; pausa nunca ressuscita.
        var armAbortRetry = function (resumeMuted) {
          var retries = abortRetryCount || 0;
          var generation = ++abortRetryGeneration;
          if (armedAbortRetry) {
            var previousRetry = armedAbortRetry;
            armedAbortRetry = null;
            if (previousRetry.disarm) previousRetry.disarm();
            if (v.isConnected !== false) {
              manual = manual || previousRetry.manual;
              retries = Math.max(retries, previousRetry.retries || 0);
              resumeMuted = resumeMuted || !!previousRetry.resumeMuted;
            }
          }
          if (retries >= 2 || userPaused || v.isConnected === false || !v.paused) return;
          // Já pronto (readyState>=3, sem seek) NÃO desiste: seek/load
          // assentou antes da rejeição e o retry é justamente o que
          // falta p/ tocar; o teto de 400ms re-tenta com readyState>=2.
          var fired = false;
          var retryTimer = null;
          var disarm = function () {
            if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
            try {
              v.removeEventListener('canplay', retry);
              v.removeEventListener('seeked', retry);
              v.removeEventListener('loadeddata', retry);
            } catch (e) {}
          };
          var retry = function () {
            if (fired) return;
            fired = true;
            disarm();
            if (generation !== abortRetryGeneration) return;
            if (armedAbortRetry && armedAbortRetry.generation === generation) armedAbortRetry = null;
            if (flightSourceGeneration !== playSourceGeneration) return;
            // Voo novo supersede o retry, mas intenção manual não
            // morre: vira pending e o done re-tenta se seguir pausado.
            if (!userPaused && autoPlayInFlight && v.isConnected !== false) {
              if (manual) pendingManualPlay = true; else pendingAutoPlay = true;
            } else if (!userPaused && !autoPlayInFlight && v.isConnected !== false && v.paused) {
              var resume = resumeMuted && v.muted && mutedFallbackEngaged;
              if (resumeMuted && !resume) manualUnmutePending = false;
              playWithMutedFallback(manual, resume, retries + 1);
            }
          };
          armedAbortRetry = {
            generation: generation, sourceGeneration: flightSourceGeneration, manual: manual,
            retries: retries, resumeMuted: !!resumeMuted, disarm: disarm,
          };
          try {
            v.addEventListener('canplay', retry);
            v.addEventListener('seeked', retry);
            v.addEventListener('loadeddata', retry);
          } catch (e) {
            if (armedAbortRetry && armedAbortRetry.generation === generation) armedAbortRetry = null;
            return;
          }
          retryTimer = setTimeout(function () {
            retryTimer = null;
            if (!fired && generation === abortRetryGeneration && v.isConnected !== false && v.readyState >= 2 && !v.seeking) retry();
          }, 400);
        };
        var attemptMuted = function () {
          if (v.isConnected === false) { done(); return; }
          // Já mudo = mudo do usuário/salvo (rodada 18, irmão do
          // MixDrop): não engaja o fallback nem gera banner.
          if (!v.muted) mutedFallbackEngaged = true;
          nativePrefsTouched.muted = true;
          v.muted = true;
          var mp;
          try { mp = v.play(); } catch (e) {
            if (isStaleFlight()) { done(); return; }
            // Pendente só automático não bloqueia o retry com som
            // do desmute manual (rodada 18, irmão do MixDrop): só
            // pendente MANUAL assume o desfecho.
            if (!(e && e.name === "AbortError") && manualUnmutePending && v.isConnected !== false && !v.muted && !userPaused && !hasLiveManualPending()) {
              manualUnmutePending = false;
              manual = true;
              syncActivePlayFlight();
              attempt(true);
              return;
            }
            var abortSync = e && e.name === "AbortError" && !hasLiveManualPending();
            // Falha terminal do mudo: pendente automático não
            // dispara outra rodada attempt→attemptMuted já
            // bloqueada no done (rodada 18). Voo stale já saiu
            // acima, então o pendente da fonte nativa não cai aqui.
            if (abortSync || !(e && e.name === "AbortError")) pendingAutoPlay = false;
            done();
            if (abortSync) armAbortRetry(true);
            return;
          }
          // Aviso só com o play mudo tocando (igual ao MixDrop): postar
          // antes mostrava banner de som mesmo se o mudo também falhasse.
          if (mp && typeof mp.then === "function") {
            mp.then(function () { if (mutedFallbackEngaged) postAutoplayMutedWarningOnce(); done(); }, function (err) {
              if (isStaleFlight()) { done(); return; }
              if (!(err && err.name === "AbortError") && manualUnmutePending && v.isConnected !== false && !v.muted && !userPaused && !hasLiveManualPending()) {
                manualUnmutePending = false;
                manual = true;
                syncActivePlayFlight();
                attempt(true);
                return;
              }
              var retryAbort = err && err.name === "AbortError" && !hasLiveManualPending();
              if (retryAbort || !(err && err.name === "AbortError")) pendingAutoPlay = false;
              done();
              if (retryAbort) armAbortRetry(true);
            });
          } else {
            if (mutedFallbackEngaged) postAutoplayMutedWarningOnce();
            done();
          }
        };
        var attempt = function (isManualRetry) {
          var p;
          try { p = v.play(); } catch (e) {
            if (isStaleFlight()) { done(); return; }
            var abortSync = e && e.name === "AbortError" && !hasLiveManualPending();
            if (abortSync) pendingAutoPlay = false;
            done();
            if (abortSync) armAbortRetry(false);
            return;
          }
          if (!p || typeof p.then !== "function") { if (v.muted && mutedFallbackEngaged) postAutoplayMutedWarningOnce(); done(); return; }
          p.then(function () { if (v.muted && mutedFallbackEngaged) postAutoplayMutedWarningOnce(); done(); }, function(err) {
            if (isStaleFlight()) { done(); return; }
            if (err && err.name === "AbortError" && !userPaused && !hasLiveManualPending()) {
              pendingAutoPlay = false;
              done();
              armAbortRetry(false);
              return;
            }
            if (userPaused || !err || err.name !== "NotAllowedError") { done(); return; }
            // Pending novo durante o retry adotado também adota
            // (rodada 9): sem pending novo não há loop.
            if (pendingManualPlay && v.isConnected === false) pendingManualPlay = false;
            // Só pending MANUAL adota como gesto; automática
            // (pendingAutoPlay) espera o done (rodada 13).
            // Pending já mudo também adota (irmão do MixDrop):
            // exigir !muted jogava o gesto no attemptMuted, ligando
            // fallback/banner por mudo que já era do usuário.
            if (pendingManualPlay && v.isConnected !== false) {
              pendingManualPlay = false;
              manualUnmutePending = false;
              manual = true;
              syncActivePlayFlight();
              attempt(true);
              return;
            }
            if (manualUnmutePending && v.isConnected !== false && !v.muted) {
              manualUnmutePending = false;
              manual = true;
              syncActivePlayFlight();
              attempt(true);
              return;
            }
            attemptMuted();
          });
        };
        if (resumeMutedFallback && v.muted && mutedFallbackEngaged) attemptMuted();
        else { if (resumeMutedFallback) manualUnmutePending = false; attempt(manual); }
      };
      function tryAutoPlay() {
        if (!v || userPaused || hasEverPlayed || !(v.currentSrc || v.src)) return;
        playWithMutedFallback(false);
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
          // loadedmetadata nativo manda status imediato (sem lag de
          // até 2,1s do intervalo pausado comendo a graça do modal).
          readySent = false;
          // Troca de fonte invalida o abort-retry da fase MSE
          // (rodada 13, irmão do MixDrop): retry velho não dispara
          // no loadeddata/canplay nativo carregando retries da
          // fase anterior. Intenção manual armada vira pending
          // manual; pending automático velho é superseded pela
          // tentativa nativa (startPlayback/tryAutoPlay).
          playSourceGeneration++;
          if (armedAbortRetry && armedAbortRetry.manual && v.isConnected !== false) pendingManualPlay = true;
          // Play manual EM VOO (rodada 14): vira pending manual pro
          // done stale retryar como manual na fonte nativa, sem
          // sendStatus pausado prematuro. Pausa depois do gesto
          // (userPaused) não ressuscita.
          if (activePlayFlight && activePlayFlight.manual && !userPaused && v.isConnected !== false) pendingManualPlay = true;
          invalidateAbortRetry();
          pendingAutoPlay = false;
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
          nativePrefsTouched = { rate: false, volume: false, muted: false };
          // Fallback mudo engajado na fase MSE e ainda mudo segue
          // engajado no nativo (rodada 13): zerar perdia o aviso —
          // restorePrefs reaplica savedMuted, o play nativo resolve
          // sem NotAllowedError e tocava mudo sem banner. Rate/
          // volume restauram por propriedade (touched), o engaged
          // só segura o muted. Desmute do usuário (savedMuted
          // false) ou mudo dele (engaged false) não gera aviso. O
          // banner NÃO reseta aqui: mesmo episódio de mute; só
          // desmute manual rearma.
          mutedFallbackEngaged = mutedFallbackEngaged && savedMuted;
          hasEverPlayed = false;
          v.src = streamUrl;
          try { v.load(); } catch (e) {}
          // Seek uma vez, play em toda chance: play() logo após o seek
          // de retomada pode rejeitar AbortError (seek interrompe o
          // pedido) e o guard once antigo nunca tentava de novo —
          // fonte pronta e pausada esperando o dedo (Near, troca
          // manual pro StreamTape em 2026-12-25). canplay/seeked
          // re-tentam; tryAutoPlay já barra userPaused/já tocou.
          var seekApplied = false;
          // Prefs restauram UMA vez: retry restaurando saved* de
          // novo re-mutava quem ativou o som e desfazia volume/rate
          // manual feito depois da captura.
          var prefsRestored = false;
          var restorePrefs = function () {
            if (prefsRestored) return;
            prefsRestored = true;
            try {
              if (!nativePrefsTouched.rate) v.playbackRate = savedRate;
              if (!nativePrefsTouched.volume) v.volume = savedVolume;
              if (!nativePrefsTouched.muted && !mutedFallbackEngaged) v.muted = savedMuted;
            } catch (e) {}
          };
          var startPlayback = function () {
            if (!seekApplied) {
              seekApplied = true;
              if (pos > 1) {
                try { v.currentTime = pos; } catch (e) {}
              }
            }
            // Retry restaura prefs salvas (mudo inicial não gruda),
            // inclusive pausado — load() resetou o rate e quem der
            // play depois tem que ouvir na velocidade/volume de antes.
            // POR PROPRIEDADE e mesmo com play em voo: propriedade que
            // o usuário mexeu durante o voo fica (touched), as outras
            // restauram já — esperar o voo assentar perdia a
            // restauração quando o playing desarmava os listeners.
            // Com fallback mudo acionado, só o muted não restaura:
            // desmutar ali só faria o play ser negado de novo.
            restorePrefs();
            tryAutoPlay();
          };
          // Desarma ao tocar: listener eterno re-chamava tryAutoPlay
          // em seek/canplay futuros (pausa posterior não pode virar
          // play sozinho). Retry só até o primeiro playing.
          var disarmStartPlayback = function () {
            // Playing pode vencer loadedmetadata/canplay/seeked:
            // prefs restauram aqui também, senão o desarme perdia
            // rate/volume/mudo salvos (irmão do MixDrop já tocando).
            restorePrefs();
            v.removeEventListener('loadedmetadata', startPlayback);
            v.removeEventListener('canplay', startPlayback);
            v.removeEventListener('seeked', startPlayback);
            v.removeEventListener('playing', disarmStartPlayback);
          };
          v.addEventListener('loadedmetadata', startPlayback);
          v.addEventListener('canplay', startPlayback);
          v.addEventListener('seeked', startPlayback);
          v.addEventListener('playing', disarmStartPlayback);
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
            try { document.addEventListener("visibilitychange", mseParkHandler); } catch (e) {}
            try { window.addEventListener("online", mseParkHandler); } catch (e) {}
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
              var mseProvenReady = v.readyState >= 3 || (v.readyState >= 1 && v.duration > 0 && isFinite(v.duration));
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
      v.addEventListener("seeked", tryAutoPlay);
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
        if (d.type === "PAUSE" && v) { userPaused = true; pendingManualPlay = false; pendingAutoPlay = false; invalidateAbortRetry(); recovery.setPaused(true); v.pause(); sendStatus(); }
        if (d.type === "PLAY" && v) { userPaused = false; recovery.setPaused(false); playWithMutedFallback(true); }
        if (d.type === "TOGGLE_PLAY" && v) {
          if (v.paused) {
            userPaused = false; recovery.setPaused(false);
            playWithMutedFallback(true);
          } else {
            userPaused = true; pendingManualPlay = false; pendingAutoPlay = false; invalidateAbortRetry(); recovery.setPaused(true); v.pause(); sendStatus();
          }
        }
        if (d.type === "SEEK" && v && typeof d.targetTime === "number") {
          if (d.resumePlay) { userPaused = false; recovery.setPaused(false); }
          var seekTarget = clampSeekTarget(d.targetTime, v.duration);
          recovery.seek(seekTarget);
          // Seek explícito supersede a retomada mesmo pousando já:
          // sem isso, voltar pro início (0) deixava initialSeek velho
          // e o fallback MSE→nativo ressuscitava o ponto de retomada.
          initialSeek = seekTarget;
          appliedInitial = v.readyState >= 1;
          if (v.readyState >= 1) {
            v.currentTime = seekTarget;
            if (d.resumePlay && v.paused) playWithMutedFallback(true);
            sendStatus();
          }
        }
        if (d.type === "SEEK_ABSOLUTE" && v && typeof d.time === "number") {
          if (d.resumePlay) { userPaused = false; recovery.setPaused(false); }
          var absTarget = clampSeekTarget(d.time, v.duration);
          recovery.seek(absTarget);
          initialSeek = absTarget;
          appliedInitial = v.readyState >= 1;
          if (v.readyState >= 1) {
            v.currentTime = absTarget;
            if (d.resumePlay && v.paused) playWithMutedFallback(true);
            sendStatus();
          }
        }
        if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number") {
          if (d.resumePlay) { userPaused = false; recovery.setPaused(false); }
          var relBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
          var relTarget = typeof d.time === "number" && isFinite(d.time)
          ? clampSeekTarget(d.time, v.duration)
          : clampSeekTarget(relBase + d.seconds, v.duration);
          recovery.seek(relTarget);
          initialSeek = relTarget;
          appliedInitial = v.readyState >= 1;
          if (v.readyState >= 1) {
            v.currentTime = relTarget;
            if (d.resumePlay && v.paused) playWithMutedFallback(true);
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
        if (d.type === "MUTE" && v) { manualUnmutePending = false; mutedFallbackEngaged = false; nativePrefsTouched.muted = true; v.muted = true; sendStatus(); }
        if (d.type === "UNMUTE" && v) { manualUnmutePending = autoPlayInFlight; if (v.isConnected === false) pendingManualPlay = false; nativePrefsTouched.muted = true; v.muted = false; mutedFallbackEngaged = false; mutedWarningPosted = false; sendStatus(); }
        if (d.type === "SET_MUTED" && v) { nativePrefsTouched.muted = true; v.muted = !!d.muted; if (!d.muted) { manualUnmutePending = autoPlayInFlight; if (v.isConnected === false) pendingManualPlay = false; mutedFallbackEngaged = false; mutedWarningPosted = false; } else { manualUnmutePending = false; mutedFallbackEngaged = false; } sendStatus(); }
        if (d.type === "SET_VOLUME" && v && typeof d.volume === "number") { nativePrefsTouched.volume = true; v.volume = Math.max(0, Math.min(1, d.volume)); if (!d.preserveMuted) { nativePrefsTouched.muted = true; v.muted = (Math.max(0, Math.min(1, d.volume)) === 0); if (!v.muted) { manualUnmutePending = autoPlayInFlight; if (v.isConnected === false) pendingManualPlay = false; mutedFallbackEngaged = false; mutedWarningPosted = false; } else { manualUnmutePending = false; mutedFallbackEngaged = false; } } sendStatus(); }
        if (d.type === "SET_PLAYBACK_RATE" && v && typeof d.rate === "number") { nativePrefsTouched.rate = true; v.playbackRate = d.rate; sendStatus(); }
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
