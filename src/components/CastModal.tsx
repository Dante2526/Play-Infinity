import React, { useEffect, useRef, useState } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { Cast, Tv, Smartphone, QrCode, MonitorUp, X, MonitorSmartphone, ChevronLeft, Copy, Check, Play } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { Chromecast } from '@caprockapps/capacitor-chromecast';

import { registerPlugin } from '@capacitor/core';
const RokuDiscovery = registerPlugin<any>('RokuDiscovery');

import { findMovieByTmdbId, findEpisode, buildMixdropStreamUrl } from '../services/encontreiCatalog';
import {
  loadCastFramework, isChromiumBrowser, buildWebCastLoadRequest, isCastUserCancel,
  isDirectCastUrl, resolveCastStartTime, isNativeCastEndEvent, isNativeCastMediaError,
  validateCastMediaUrl, classifyCastProbe, isUsableCastSubtitleUrl,
  parseCastReceiverTimeSec, readCastProbeBodyStart,
  createLatestOnlyGate, buildWebVideoCasterIntent, buildCastQrUrl,
} from '../services/webCastSdk';
import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { setPlaybackLeaseStillActive } from '../services/playbackLease';

/**
 * Origem p/ absolutizar URL que a TV/app externo vai buscar: no
 * nativo (bundle local capacitor://localhost) window.location.origin
 * não existe fora do aparelho — a base pública da API é quem resolve
 * /api/... e links relativos. Na web getApiBaseUrl() é '' e a origem
 * da página já é a pública.
 */
function castBaseOrigin(): string {
  return getApiBaseUrl() || window.location.origin;
}

export interface CastMediaDetails {
  mediaType: 'movie' | 'series';
  tmdbId: number;
  imdbId?: string;
  season?: number;
  episode?: number;
}

export type CastTransport = 'chromecast' | 'external';

export interface CastSessionState {
  active: boolean;
  isLive: boolean;
  url: string | null;
  title: string | null;
  startedAtMs: number | null;
  /** chromecast = sessão nossa encerrável; external = app externo (WVC/Remote/Presentation). */
  transport: CastTransport | null;
  /** Erro real do receiver/encerramento; null = nenhum. Nunca sucesso fingido. */
  error: string | null;
  /** Legenda externa que não foi junto (aviso p/ UI), ou null. */
  subtitleWarning: string | null;
  playerState: string | null;
  currentTimeSec: number | null;
  autoplay: boolean;
}

const INACTIVE_CAST_STATE: CastSessionState = {
  active: false, isLive: false, url: null, title: null, startedAtMs: null,
  transport: null, error: null, subtitleWarning: null, playerState: null,
  currentTimeSec: null, autoplay: true,
};

let castSessionState: CastSessionState = INACTIVE_CAST_STATE;
const castSessionListeners = new Set<(state: CastSessionState) => void>();

function publishCastSession(next: CastSessionState): void {
  castSessionState = next;
  for (const listener of [...castSessionListeners]) {
    try { listener(castSessionState); } catch { /* ouvinte quebrado não derruba o cast */ }
  }
}

export function getCastSessionState(): CastSessionState {
  return castSessionState;
}

/** Sessão de cast observável: player pausa o local e acompanha zap/troca. */
export function subscribeCastSession(listener: (state: CastSessionState) => void): () => void {
  castSessionListeners.add(listener);
  return () => { castSessionListeners.delete(listener); };
}

// Geração da sessão: endCastSession invalida operações em voo
// (loadMedia de zap/modal que termina depois NÃO ressuscita cast
// sem lease — item 4). markSeq distingue sessão nova da anterior
// p/ o abort de uma operação velha não matar a sessão nova.
let castSessionGen = 0;
let castMarkSeq = 0;
const reloadGate = createLatestOnlyGate();
let reloadChain: Promise<unknown> = Promise.resolve();
let nativeSessionId: string | null = null;
let recoveryTimer: number | null = null;
let recoveryState: { url: string; count: number; lastErrorAtMs: number } | null = null;

function clearRecoveryTimer(): void {
  if (recoveryTimer !== null && typeof window !== 'undefined') window.clearTimeout(recoveryTimer);
  recoveryTimer = null;
}

function publishCastEnded(error: string | null = null): void {
  clearRecoveryTimer();
  nativeSessionId = null;
  publishCastSession({ ...INACTIVE_CAST_STATE, error });
}

/**
 * Recuperação de erro do receiver (item 6): uma tentativa de
 * recarregar a mesma mídia (posição conhecida no VOD, borda no
 * Live). Segunda falha/erro = sessão encerrada com erro visível no
 * estado — nunca TV morta com badge de "transmitindo".
 */
function handleCastMediaError(): void {
  const state = castSessionState;
  if (!state.active || !state.url || state.transport !== 'chromecast') return;
  // Janela por URL (não por startedAt: o reload da recuperação
  // renova o startedAt e o próximo erro ganharia outra tentativa
  // p/ sempre). Tocando de verdade (PLAYING) zera a janela.
  const now = Date.now();
  if (recoveryState && recoveryState.url === state.url
      && now - recoveryState.lastErrorAtMs < 60000 && recoveryState.count >= 1) {
    publishCastEnded('A TV interrompeu a reprodução e não conseguiu retomar. Toque em transmitir para tentar de novo.');
    return;
  }
  recoveryState = { url: state.url, count: 1, lastErrorAtMs: now };
  const gen = castSessionGen;
  const markSeq = castMarkSeq;
  clearRecoveryTimer();
  recoveryTimer = window.setTimeout(() => {
    recoveryTimer = null;
    if (gen !== castSessionGen || markSeq !== castMarkSeq || !castSessionState.active) return;
    void reloadCastMedia({
      url: state.url as string,
      title: state.title || undefined,
      isLive: state.isLive,
      startTimeSec: state.isLive ? 0 : (state.currentTimeSec ?? undefined),
      autoplay: state.autoplay,
      force: true,
    }).then((ok) => {
      if (!ok && gen === castSessionGen && markSeq === castMarkSeq && castSessionState.active) {
        publishCastEnded('A TV interrompeu a reprodução e não conseguiu retomar. Toque em transmitir para tentar de novo.');
      }
    });
  }, 1500);
}

let webCastDisconnectBound = false;
/**
 * Desconexão externa (TV/botão do Chrome/outro sender encerrou): sem
 * ouvir SESSION_STATE_CHANGED a sessão observável ficava ativa p/
 * sempre — local pausado, lease segurado, zap recarregando TV morta.
 */
function bindWebCastDisconnect(): void {
  if (webCastDisconnectBound || typeof window === 'undefined') return;
  const framework = (window as any)?.cast?.framework;
  const ctx = framework?.CastContext?.getInstance?.();
  const eventType = framework?.CastContextEventType?.SESSION_STATE_CHANGED;
  if (!ctx || !eventType || typeof ctx.addEventListener !== 'function') return;
  webCastDisconnectBound = true;
  ctx.addEventListener(eventType, (event: any) => {
    const state = String(event?.sessionState || '');
    if (/SESSION_ENDING|SESSION_ENDED|NO_SESSION/.test(state) && castSessionState.active) {
      publishCastEnded();
    }
  });
}

/**
 * Erro/fim da mídia no receiver web: Media.addUpdateListener com
 * idleReason ERROR dispara a recuperação; FINISHED/CANCELLED encerra
 * o estado (filme acabou na TV não segura tela/lease).
 */
function bindWebCastMedia(session: any): void {
  try {
    const media = typeof session?.getMediaSession === 'function' ? session.getMediaSession() : null;
    if (!media || typeof media.addUpdateListener !== 'function' || media.__piCastBound) return;
    media.__piCastBound = true;
    media.addUpdateListener((isAlive: boolean) => {
      if (!castSessionState.active || castSessionState.transport !== 'chromecast') return;
      const idleReason = String(media.idleReason || '');
      if (!isAlive && /^ERROR$/i.test(idleReason)) { handleCastMediaError(); return; }
      if (!isAlive && /^(FINISHED|CANCELLED|CANCELED)$/i.test(idleReason)) { publishCastEnded(); return; }
      const playerState = media.playerState ? String(media.playerState) : castSessionState.playerState;
      if (/^PLAYING$/i.test(playerState || '')) recoveryState = null;
      // Posição lida INDEPENDENTE do PLAYING: o else-if antigo só lia
      // fora do PLAYING, então tocando de verdade a posição ficava
      // null e a recuperação recarregava em 0:00. Update sem posição
      // provada mantém a anterior (nunca vira 0).
      let rawTime: unknown = null;
      try {
        rawTime = typeof media.getEstimatedTime === 'function' ? media.getEstimatedTime() : null;
      } catch { rawTime = null; }
      const currentTimeSec = parseCastReceiverTimeSec(rawTime) ?? castSessionState.currentTimeSec;
      const changed = playerState !== castSessionState.playerState
        || Math.abs((currentTimeSec ?? 0) - (castSessionState.currentTimeSec ?? 0)) >= 5;
      castSessionState = { ...castSessionState, playerState, currentTimeSec };
      if (changed) publishCastSession(castSessionState);
    });
  } catch { /* SDK sem media session: SESSION_STATE_CHANGED segue cobrindo o fim */ }
}

// Fim/desconexão/erro do cast NATIVO (Android/Capacitor) pelos
// eventos REAIS do plugin instalado (item 2): SESSION_ENDED,
// SESSION_UPDATE (status stopped/disconnected) e MEDIA_UPDATE
// (playerState/idleReason/currentTime). Os nomes antigos
// (sessionEnded/disconnected/...) nunca eram emitidos.
let nativeCastDisconnectBound = false;
function bindNativeCastDisconnect(): void {
  if (nativeCastDisconnectBound || !Capacitor.isNativePlatform()) return;
  const anyCast = Chromecast as any;
  if (typeof anyCast.addListener !== 'function') return;
  nativeCastDisconnectBound = true;
  const onEvent = (eventName: string) => (payload: any) => {
    const payloadSessionId = payload?.sessionId ? String(payload.sessionId) : null;
    if (eventName === 'SESSION_STARTED' && payloadSessionId) nativeSessionId = payloadSessionId;
    if (!castSessionState.active) return;
    // Evento de sessão anterior não derruba a sessão nova.
    if (payloadSessionId && nativeSessionId && payloadSessionId !== nativeSessionId) return;
    if (payloadSessionId && !nativeSessionId) nativeSessionId = payloadSessionId;
    if (isNativeCastMediaError(eventName, payload)) {
      handleCastMediaError();
      return;
    }
    if (isNativeCastEndEvent(eventName, payload)) {
      publishCastEnded();
      return;
    }
    if (eventName === 'MEDIA_UPDATE') {
      if (/^playing$/i.test(String(payload?.playerState || ''))) recoveryState = null;
      const playerState = payload?.playerState ? String(payload.playerState) : castSessionState.playerState;
      // Validar ANTES de converter: Number(null)/Number("") = 0
      // finito e um MEDIA_UPDATE sem posição apagava a posição
      // conhecida p/ 0 (recuperação/controle recarregavam do início).
      const currentTimeSec = parseCastReceiverTimeSec(payload?.currentTime)
        ?? castSessionState.currentTimeSec;
      const changed = playerState !== castSessionState.playerState
        || Math.abs((currentTimeSec ?? 0) - (castSessionState.currentTimeSec ?? 0)) >= 5;
      castSessionState = { ...castSessionState, playerState, currentTimeSec };
      if (changed) publishCastSession(castSessionState);
    }
  };
  for (const eventName of ['SESSION_STARTED', 'SESSION_ENDED', 'SESSION_UPDATE', 'MEDIA_UPDATE', 'MEDIA_LOAD']) {
    try {
      const handle = anyCast.addListener(eventName, onEvent(eventName));
      if (handle && typeof handle.catch === 'function') handle.catch(() => {});
    } catch { /* plugin sem esse evento: segue sem ele */ }
  }
}

function markCastStarted(input: {
  url: string;
  title?: string;
  isLive: boolean;
  transport?: CastTransport;
  subtitleWarning?: string | null;
  autoplay?: boolean;
  /** Posição de partida já provada (loadMedia aceito nela). */
  currentTimeSec?: number | null;
}): void {
  bindWebCastDisconnect();
  bindNativeCastDisconnect();
  castMarkSeq += 1;
  publishCastSession({
    active: true,
    isLive: input.isLive,
    url: input.url,
    title: input.title || null,
    startedAtMs: Date.now(),
    transport: input.transport || 'chromecast',
    error: null,
    subtitleWarning: input.subtitleWarning || null,
    playerState: null,
    // Não zerar a posição de partida conhecida: erro do receiver
    // antes do primeiro update de posição recuperava em 0:00 mesmo
    // com o load tendo começado no meio do título.
    currentTimeSec: input.isLive ? null : parseCastReceiverTimeSec(input.currentTimeSec),
    autoplay: input.autoplay !== false,
  });
  // Checker do heartbeat do lease "cast" apontando p/ o estado de
  // MÓDULO (sobrevive ao desmonte dos Detalhes ao navegar com a TV
  // tocando; cai em SESSION_ENDED/desconexão/endCastSession e o
  // heartbeat libera a tela sozinho, sem lease preso). Registrado
  // aqui, síncrono e antes do onCastStarted do pai, p/ nenhum
  // checker de ref de componente sobrescrever. Sem sessão "cast"
  // (cast do Live usa o slot "live") é no-op.
  setPlaybackLeaseStillActive("cast", () => castSessionState.active);
}

// Sonda de tipo p/ URL sem extensão provada (Live extensionless ou
// atrás de proxy): lê os primeiros bytes e classifica de verdade
// (#EXTM3U vs HTML vs content-type). Sem prova = null = recusa.
// Só resultado POSITIVO entra no cache: null cacheado sem TTL
// bloqueava a URL até reload por uma falha transitória (timeout/
// 502 de um instante virava "tipo desconhecido" p/ sempre).
const probeCache = new Map<string, string>();
async function probeCastContentType(url: string): Promise<string | null> {
  const cached = probeCache.get(url);
  if (cached !== undefined) return cached;
  let result: string | null = null;
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { Range: 'bytes=0-1023' } });
      if (!res.ok) {
        // Erro HTTP não prova tipo nenhum (página de erro com
        // content-type de mídia não vira mídia): corta o corpo e
        // devolve null sem cachear — a próxima tentativa sonda de novo.
        try { void res.body?.cancel().catch(() => {}); } catch { /* já encerrado */ }
        return null;
      }
      // Leitura com teto via reader + cancel: upstream que ignora o
      // Range não baixa o stream inteiro p/ a RAM até o timeout.
      const body = await readCastProbeBodyStart(res, 1024);
      result = classifyCastProbe(res.headers.get('content-type'), body);
    } finally {
      window.clearTimeout(timer);
    }
  } catch {
    result = null;
  }
  if (result) {
    if (probeCache.size > 64) probeCache.clear();
    probeCache.set(url, result);
  }
  return result;
}

/** Valida (e sonda se preciso) a URL que vai pro receiver. */
async function resolveValidatedCastUrl(
  url: string,
  isLive: boolean,
): Promise<{ ok: true; contentType: string } | { ok: false; reason: string }> {
  const validation = validateCastMediaUrl(url, isLive);
  if (validation.ok === true) return validation;
  if (validation.ok === false && validation.reason === 'unknown-type') {
    const probed = await probeCastContentType(url);
    if (probed) return { ok: true, contentType: probed };
  }
  return { ok: false, reason: validation.ok === false ? validation.reason : 'unknown-type' };
}

function subtitleWarningFor(input: {
  transport: CastTransport;
  subtitleUrl?: string | null;
  subtitleWanted?: boolean;
}): string | null {
  if (!input.subtitleWanted && !input.subtitleUrl) return null;
  if (input.transport === 'external') {
    return 'O app externo recebe só o vídeo: a legenda externa não vai junto para a TV.';
  }
  if (Capacitor.isNativePlatform()) {
    // O plugin instalado não expõe tracks no loadMedia (createMediaInfo
    // ignora tracks/customData): legenda externa não tem como ir.
    return 'A legenda externa não vai para a TV pelo Chromecast do aplicativo. Para assistir legendado na TV, use o Código QR e abra o título no navegador da TV.';
  }
  if (!isUsableCastSubtitleUrl(input.subtitleUrl)) {
    return 'A legenda externa não foi para a TV porque não há um endereço de legenda acessível para ela buscar.';
  }
  return null;
}

/**
 * Recarrega a mídia da sessão ativa (zap de canal, troca de servidor,
 * resolução kids trocando servidores): sem isto a TV seguia no canal/
 * servidor anterior enquanto o celular já tinha trocado. Retorna
 * false quando não há sessão nossa p/ recarregar (nada fingido).
 * Serializado + só-o-mais-recente: zap rápido não marca canal velho
 * como atual e fechar durante o load não ressuscita a sessão.
 */
export async function reloadCastMedia(input: {
  url: string;
  title?: string;
  isLive: boolean;
  startTimeSec?: number;
  /** false = pausa intencional: TV carrega pausada, sem autoplay. */
  autoplay?: boolean;
  subtitleUrl?: string | null;
  subtitleLanguage?: string;
  subtitleWanted?: boolean;
  /** Recarrega mesmo se a URL for a mesma (recuperação/controles). */
  force?: boolean;
}): Promise<boolean> {
  if (!castSessionState.active || castSessionState.transport !== 'chromecast' || !input.url) return false;
  if (!input.force && castSessionState.url === input.url && castSessionState.isLive === input.isLive) return true;
  const token = reloadGate.begin();
  const gen = castSessionGen;
  const markSeqAtStart = castMarkSeq;
  const run = async (): Promise<boolean> => {
    // Superado por zap mais novo: quem manda na TV é o pedido novo;
    // retornar true evita o chamador encerrar a sessão nova por engano.
    if (!reloadGate.isCurrent(token)) return true;
    if (gen !== castSessionGen || !castSessionState.active) return false;
    const validated = await resolveValidatedCastUrl(input.url, input.isLive);
    if (!validated.ok) return false;
    if (!reloadGate.isCurrent(token)) return true;
    if (gen !== castSessionGen || !castSessionState.active) return false;
    try {
      if (Capacitor.isNativePlatform()) {
        const anyCast = Chromecast as any;
        if (typeof anyCast.loadMedia !== 'function') return false;
        const startTime = resolveCastStartTime({
          isLive: input.isLive,
          explicitStartSec: typeof input.startTimeSec === 'number' ? input.startTimeSec : null,
        });
        await anyCast.loadMedia({
          contentId: input.url,
          contentType: validated.contentType,
          streamType: input.isLive ? 'live' : 'buffered',
          autoPlay: input.autoplay !== false,
          ...(startTime > 0 ? { currentTime: startTime } : {}),
          metadata: { title: input.title || 'Play Infinity' },
        });
      } else {
        const CastContext = (window as any)?.cast?.framework?.CastContext;
        const session = CastContext?.getInstance?.()?.getCurrentSession?.();
        if (!session || typeof session.loadMedia !== 'function') return false;
        await session.loadMedia(buildWebCastLoadRequest({
          url: input.url,
          isLive: input.isLive,
          title: input.title,
          startTimeSec: input.startTimeSec,
          autoplay: input.autoplay,
          subtitleUrl: input.subtitleUrl,
          subtitleLanguage: input.subtitleLanguage,
          contentType: validated.contentType,
        }));
        bindWebCastMedia(session);
      }
    } catch {
      return false;
    }
    if (gen !== castSessionGen) {
      // Encerrou enquanto carregava: não ressuscita. Se nenhuma
      // sessão nova entrou no lugar, para o que acabou de carregar.
      if (castMarkSeq === markSeqAtStart) void endCastSession();
      return false;
    }
    if (!reloadGate.isCurrent(token)) return true;
    markCastStarted({
      url: input.url,
      title: input.title,
      isLive: input.isLive,
      autoplay: input.autoplay,
      currentTimeSec: parseCastReceiverTimeSec(input.startTimeSec),
      subtitleWarning: subtitleWarningFor({
        transport: 'chromecast',
        subtitleUrl: input.subtitleUrl,
        subtitleWanted: input.subtitleWanted,
      }),
    });
    return true;
  };
  const result = reloadChain.then(run, run);
  reloadChain = result.catch(() => undefined);
  return result;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      window.setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]);
}

/**
 * Encerra a sessão de cast ativa (fechar player, logout, revogação,
 * vencimento/kids — item 3): sem isto a TV seguia tocando o canal/
 * título da conta anterior.
 * - Nativo: sessionStop() é o @PluginMethod real do plugin
 *   (endCurrentSession(true) = para o receiver); sessionLeave()
 *   (endCurrentSession(false)) é o fallback. endSession/stop NÃO
 *   existem no plugin — era o item 2. Só chama com sessão nossa
 *   ativa: sem sessão o plugin nunca resolve o callback.
 * - Web: endSession(true) na sessão corrente.
 * - Externo (WVC/Remote/Presentation): o app externo é dono da
 *   sessão e não há API p/ encerrar daqui — o estado local encerra
 *   (libera lease/tela) e o retorno é false, sem fingir parada.
 * Retorna true só quando uma API de encerramento aceitou o pedido.
 * Falha de encerramento mantém o estado ativo com erro (lease não
 * libera com a TV tocando) p/ o chamador poder tentar de novo.
 */
export async function endCastSession(): Promise<boolean> {
  castSessionGen += 1;
  reloadGate.invalidate();
  clearRecoveryTimer();
  const gen = castSessionGen;
  const markSeqAtStart = castMarkSeq;
  const wasActive = castSessionState.active;
  const transport = castSessionState.transport;
  if (!wasActive) return false;
  if (transport === 'external') {
    publishCastEnded();
    return false;
  }
  try {
    if (Capacitor.isNativePlatform()) {
      const anyCast = Chromecast as any;
      let lastError: unknown = null;
      for (const method of ['sessionStop', 'sessionLeave']) {
        try {
          if (typeof anyCast[method] !== 'function') continue;
          await withTimeout(Promise.resolve(anyCast[method]()), 5000);
          if (gen === castSessionGen && castMarkSeq === markSeqAtStart) publishCastEnded();
          return true;
        } catch (err) {
          lastError = err;
        }
      }
      if (lastError && gen === castSessionGen && castMarkSeq === markSeqAtStart && castSessionState.active) {
        publishCastSession({
          ...castSessionState,
          error: 'Não foi possível encerrar a transmissão na TV. Feche pelo controle da TV ou tente de novo.',
        });
      }
      return false;
    }
    const CastContext = (window as any)?.cast?.framework?.CastContext;
    const session = CastContext?.getInstance?.()?.getCurrentSession?.();
    if (!session || typeof session.endSession !== 'function') {
      // Sessão não existe mais neste sender (desconexão externa):
      // estado inativo é a verdade, mas nada foi encerrado por nós.
      if (gen === castSessionGen && castMarkSeq === markSeqAtStart) publishCastEnded();
      return false;
    }
    session.endSession(true);
    if (gen === castSessionGen && castMarkSeq === markSeqAtStart) publishCastEnded();
    return true;
  } catch {
    return false;
  }
}

/**
 * Controle real da mídia NA TV (item 6): play/pause/seek/stop agem
 * no receiver, não no player local pausado. Retorna true só com
 * aceite do receiver.
 * - Web: Media.play/pause/seek/stop do Cast Framework.
 * - Nativo: o plugin não expõe mediaPlay/mediaPause como
 *   @PluginMethod (são métodos Cordova mortos no bridge Capacitor);
 *   o controle real disponível é loadMedia na mesma URL/posição
 *   com autoPlay ligado/desligado.
 * - Externo: sem API de controle daqui — false, sem fingir.
 */
export async function controlCastMedia(
  action: 'play' | 'pause' | 'seek' | 'stop',
  opts?: { seekToSec?: number },
): Promise<boolean> {
  const state = castSessionState;
  if (!state.active || !state.url || state.transport !== 'chromecast') return false;
  if (action === 'stop') return endCastSession();
  if (state.isLive && action === 'seek') return false;
  if (Capacitor.isNativePlatform()) {
    const position = action === 'seek'
      ? Math.max(0, opts?.seekToSec ?? 0)
      : (state.isLive ? 0 : (state.currentTimeSec ?? 0));
    const ok = await reloadCastMedia({
      url: state.url,
      title: state.title || undefined,
      isLive: state.isLive,
      startTimeSec: position,
      autoplay: action !== 'pause',
      force: true,
    });
    if (ok && castSessionState.active) {
      publishCastSession({
        ...castSessionState,
        playerState: action === 'pause' ? 'PAUSED' : 'PLAYING',
        currentTimeSec: position,
      });
    }
    return ok;
  }
  try {
    const CastContext = (window as any)?.cast?.framework?.CastContext;
    const session = CastContext?.getInstance?.()?.getCurrentSession?.();
    const media = typeof session?.getMediaSession === 'function' ? session.getMediaSession() : null;
    const chromeAny = (window as any).chrome;
    if (!media || !chromeAny?.cast?.media) return false;
    await new Promise<void>((resolve, reject) => {
      const onOk = () => resolve();
      const onErr = (err: any) => reject(err || new Error('cast control'));
      if (action === 'pause') media.pause(new chromeAny.cast.media.PauseRequest(), onOk, onErr);
      else if (action === 'play') media.play(new chromeAny.cast.media.PlayRequest(), onOk, onErr);
      else {
        const request = new chromeAny.cast.media.SeekRequest();
        request.currentTime = Math.max(0, opts?.seekToSec ?? 0);
        media.seek(request, onOk, onErr);
      }
    });
    if (castSessionState.active) {
      publishCastSession({
        ...castSessionState,
        playerState: action === 'pause' ? 'PAUSED' : 'PLAYING',
        ...(action === 'seek' ? { currentTimeSec: Math.max(0, opts?.seekToSec ?? 0) } : {}),
      });
    }
    return true;
  } catch {
    return false;
  }
}

interface CastModalProps {
  onClose: () => void;
  streamUrl?: string;
  title?: string;
  mediaDetails?: CastMediaDetails;
  isLive?: boolean;
  videoElement?: HTMLVideoElement | null;
  /** Posição explícita p/ TV (0 = do início); ausente = atual/salva. */
  startTimeSec?: number;
  /** Legenda externa ativa (VTT) p/ ir junto ao receiver quando possível. */
  subtitleUrl?: string | null;
  subtitleLanguage?: string;
  /** Há legenda externa em uso mesmo sem URL utilizável (avisar, não silenciar). */
  subtitleWanted?: boolean;
  /** Canal Live p/ o QR levar ao canal, não à home. */
  liveChannelId?: string;
  /** loadMedia confirmado na TV: quem chama pausa o player local. */
  onCastStarted?: (info: { url: string; title?: string; isLive: boolean; transport: CastTransport; subtitleWarning: string | null }) => void;
}

export const CastModal: React.FC<CastModalProps> = ({ onClose: onCloseProp, streamUrl, title, mediaDetails, isLive = false, videoElement, startTimeSec, subtitleUrl, subtitleLanguage, subtitleWanted, liveChannelId, onCastStarted }) => {
  // Diálogo de verdade: foco inicial dentro, Tab/setas restritos ao
  // modal (antes vazavam p/ página/player atrás), Escape/Voltar fecha
  // só o Cast — o trap registra o interceptor de voltar (LIFO).
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [isClosing, setIsClosing] = useState(false);
  const [showQR, setShowQR] = useState(false);
  const [copied, setCopied] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [qrFailed, setQrFailed] = useState(false);
  // Anti-duplo-clique: dois toques abriam dois seletores/intents.
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Timer de fechar/copiar não pode agir depois de desmontar —
      // reabrir o Cast em <1,5s fazia o timer velho fechar o novo.
      timersRef.current.forEach((t) => window.clearTimeout(t));
      timersRef.current = [];
    };
  }, []);

  const later = (fn: () => void, ms: number) => {
    const t = window.setTimeout(() => { if (mountedRef.current) fn(); }, ms);
    timersRef.current.push(t);
  };

  const onClose = () => {
    if (isClosing) return;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      onCloseProp();
      return;
    }
    setIsClosing(true);
    later(() => onCloseProp(), 180);
  };
  useFocusTrap(dialogRef, { active: true, onEscape: onClose });

  // Link p/ TV (QR/copiar) levando ao CONTEÚDO (item 7): a navegação
  // é pushState sem mudar a URL, então location.href abria a home na
  // TV. Com título/canal conhecidos, o QR carrega o deep link que o
  // App lê (parseCastDeepLink) e roteia pelos gates de plano/kids.
  // Sem conteúdo conhecido, cai p/ a URL pública atual (no nativo o
  // href é capacitor://localhost/... e não abre em TV nenhuma).
  const pageUrl = typeof window !== 'undefined'
    ? (getApiBaseUrl()
      ? `${getApiBaseUrl()}${window.location.pathname}${window.location.search}${window.location.hash}`
      : window.location.href)
    : '';
  const currentUrl = typeof window !== 'undefined' && (mediaDetails || isLive)
    ? buildCastQrUrl(castBaseOrigin(), mediaDetails
      ? {
          kind: mediaDetails.mediaType,
          tmdbId: mediaDetails.tmdbId,
          season: mediaDetails.season,
          episode: mediaDetails.episode,
          title,
        }
      : { kind: 'live', liveChannelId, title })
    : pageUrl;

  const absoluteSubtitleUrl = subtitleUrl
    ? (() => { try { return new URL(subtitleUrl, castBaseOrigin()).href; } catch { return subtitleUrl; } })()
    : null;

  // Fluxo cancelado por fora (fechar player/logout/revogação chamou
  // endCastSession, ou o modal desmontou) não pode confirmar cast
  // depois: seria TV tocando sem lease (itens 3/4).
  const flowStillValid = (gen: number) => mountedRef.current && gen === castSessionGen;
  const abortStaleFlow = (markSeqAtStart: number) => {
    if (castMarkSeq === markSeqAtStart && castSessionState.active) void endCastSession();
  };

  const handleCopyLink = async () => {
    // Clipboard API só existe em contexto seguro; em TV/http o clique
    // antes não fazia nada, em silêncio. Fallback clássico + erro visível.
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(currentUrl);
      } else {
        const ta = document.createElement('textarea');
        ta.value = currentUrl;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (!ok) throw new Error('copy falhou');
      }
      if (!mountedRef.current) return;
      setCopied(true);
      later(() => setCopied(false), 2500);
    } catch {
      if (mountedRef.current) {
        setStatusMsg('Não foi possível copiar automaticamente. Copie o endereço da barra do navegador.');
      }
    }
  };



  const runExclusive = async (fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await fn();
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  // Fetch com teto: sem timeout, rede pendurada deixava o modal em
  // "Buscando link..." para sempre (botões mortos, sem erro).
  const fetchWithTimeout = async (url: string, ms = 15000): Promise<Response> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), ms);
    try {
      return await fetch(url, { signal: controller.signal });
    } finally {
      window.clearTimeout(timer);
    }
  };

  // Resolução do link DIRETO do vídeo (a TV e o Web Video Caster não tocam o
  // player embedado — precisam da URL final do stream). Compartilhada pelo
  // App Externo de Transmissão e pela transmissão web do Google Cast.
  const resolveCastStreamUrl = async (): Promise<string> => {
    let finalUrl = streamUrl || pageUrl;
    // Link já direto (byse-stream/saimo-stream/streamberry-hls/mp4/m3u8)
    // vai como está. Wrapper HTML/embed de QUALQUER servidor primário
    // (watchplayer/myembed/md-stream, página WatchPlay etc.) a TV não
    // toca: resolve o link direto sempre que o finalUrl não for direto
    // — antes só o WatchPlay resolvia e os demais caíam na rejeição de
    // isDirectCastUrl sem nenhuma tentativa. Live nunca resolve: a URL
    // do canal não pode ser trocada por fonte VOD do título.
    const needsDirectResolution = !isLive && !!mediaDetails && !isDirectCastUrl(finalUrl);

    // Se temos os detalhes da mídia e a URL não é direta, buscamos a melhor fonte disponível
    if (mediaDetails && needsDirectResolution) {
        let mixdropFileId: string | null = null;

        if (mediaDetails.mediaType === 'series' && mediaDetails.season && mediaDetails.episode) {
          const res = await findEpisode(mediaDetails.tmdbId, mediaDetails.season, mediaDetails.episode, false, title || undefined);
          mixdropFileId = res?.mixdrop || null;
        } else {
          const res = await findMovieByTmdbId(mediaDetails.tmdbId, false, title || undefined);
          mixdropFileId = res?.mixdrop || null;
        }

        const baseMixdrop = mixdropFileId 
          ? buildMixdropStreamUrl(mixdropFileId)
          : `/api/md-stream?url=${encodeURIComponent(`https://mxdrop.top/e/${mediaDetails.imdbId || mediaDetails.tmdbId}`)}`;

        let gotMixdrop = false;
        if (baseMixdrop) {
          try {
            // baseMixdrop é relativo (/api/md-stream?...): no nativo
            // fetch relativo bate no bundle local e morre.
            const jsonRes = await fetchWithTimeout(`${getApiBaseUrl()}${baseMixdrop}&format=json`);
            if (jsonRes.ok) {
              const data = await jsonRes.json();
              if (data.videoUrl && isDirectCastUrl(data.videoUrl)) {
                finalUrl = data.videoUrl;
                gotMixdrop = true;
              }
            }
          } catch (e) {
            console.warn("Falha ao buscar MixDrop", e);
          }
        }

        // Se MixDrop falhar, usa a API automática para testar WatchPlayer e VIP Player e pegar o que estiver online
        if (!gotMixdrop) {
          try {
            const qs = `tmdbId=${mediaDetails.tmdbId}&imdbId=${mediaDetails.imdbId || ''}&mediaType=${mediaDetails.mediaType}&season=${mediaDetails.season || ''}&episode=${mediaDetails.episode || ''}&name=${encodeURIComponent(title || '')}`;
            const serverRes = await fetchWithTimeout(`${getApiBaseUrl()}/api/find-cast-source?${qs}`, 25000);
            if (serverRes.ok) {
              const data = await serverRes.json();
              if (data.success && data.url && isDirectCastUrl(data.url)) {
                finalUrl = data.url;
              }
            }
          } catch (e) {
            console.warn("Falha no Auto-Router de Cast", e);
          }
        }
    }

    return finalUrl;
  };

  // Posição p/ TV: explícita > elemento tocando agora > salva no
  // histórico do episódio/título exato. Concluído recomeça do zero.
  const resolveStartTimeSec = async (): Promise<number> => {
    if (isLive) return 0;
    if (typeof startTimeSec === 'number') {
      return resolveCastStartTime({ explicitStartSec: startTimeSec });
    }
    if (videoElement && Number.isFinite(videoElement.currentTime)) {
      return resolveCastStartTime({
        currentTimeSec: videoElement.currentTime,
        durationSec: Number.isFinite(videoElement.duration) ? videoElement.duration : null,
      });
    }
    if (mediaDetails) {
      try {
        const { getItemPlayback } = await import('../services/playbackHistory');
        const entry = getItemPlayback(
          mediaDetails.tmdbId,
          mediaDetails.mediaType,
          mediaDetails.season,
          mediaDetails.episode,
        );
        if (entry) {
          // Pointer de outro episódio não empresta posição p/ este.
          if (mediaDetails.mediaType === 'series' && mediaDetails.season && mediaDetails.episode &&
              (Number(entry.season) !== mediaDetails.season || Number(entry.episode) !== mediaDetails.episode)) {
            return 0;
          }
          return resolveCastStartTime({
            currentTimeSec: entry.currentTime,
            durationSec: entry.duration,
          });
        }
      } catch { /* sem histórico legível: TV começa do início */ }
    }
    return 0;
  };

  // TV/app externo assumiu: registra a sessão observável (segura o
  // lease/tela), pausa o local (celular e TV tocando juntos era o
  // bug) e avisa quem abriu o modal. Retorna o aviso de legenda
  // perdida, se houver — quem chama mostra em vez de fechar calado.
  const confirmCastStarted = (
    url: string,
    transport: CastTransport = 'chromecast',
    startAtSec?: number,
  ): string | null => {
    const warning = subtitleWarningFor({
      transport,
      subtitleUrl: absoluteSubtitleUrl,
      subtitleWanted,
    });
    markCastStarted({
      url, title, isLive, transport,
      subtitleWarning: warning,
      autoplay: !(videoElement && videoElement.paused),
      currentTimeSec: parseCastReceiverTimeSec(startAtSec),
    });
    try { videoElement?.pause(); } catch { /* elemento já saiu do DOM */ }
    try { onCastStarted?.({ url, title, isLive, transport, subtitleWarning: warning }); } catch { /* callback do pai */ }
    return warning;
  };

  const finishWithWarningOrClose = (warning: string | null) => {
    if (warning) {
      setStatusMsg(`${warning} A transmissão já começou na TV.`);
    } else {
      onClose();
    }
  };

  const handleExternalPlayerInner = async () => {
    const gen = castSessionGen;
    const markSeqAtStart = castMarkSeq;
    setStatusMsg("Buscando link direto do vídeo...");
    try {
      const finalUrl = await resolveCastStreamUrl();
      const absoluteUrl = new URL(finalUrl, castBaseOrigin()).href;

      // Sem link direto (resolução falhou e sobrou a página embed), o
      // app externo só mostraria erro na TV. Erro honesto aqui. Live
      // também valida: HTML/tipo desconhecido não vai pro app externo
      // como se fosse stream (item 23).
      const validated = await resolveValidatedCastUrl(absoluteUrl, isLive);
      if (!validated.ok) {
        setStatusMsg(isLive
          ? "Este canal não tem um endereço de vídeo que o app externo consiga reproduzir agora. Tente outro servidor do canal ou use o Código QR para abrir na TV."
          : "Não foi possível obter um link direto deste título para a TV agora — sem ele, nem o Chromecast nem o App Externo conseguem reproduzir. Tente de novo em instantes ou use o Código QR para abrir na TV.");
        return;
      }
      // Encerrou por fora enquanto resolvia (logout/vencimento/fechar):
      // não abre app externo por cima do corte.
      if (!flowStillValid(gen)) return;

      setStatusMsg("Abrindo Web Video Caster...");
      const intentUrl = buildWebVideoCasterIntent(absoluteUrl);

      if (Capacitor.isNativePlatform()) {
        await RokuDiscovery.openIntent({ url: intentUrl });
      } else {
        const isAndroid = /android/i.test(navigator.userAgent || navigator.vendor || (window as any).opera);
        if (isAndroid) {
          window.location.href = intentUrl;
        } else {
          window.open(absoluteUrl, '_blank', 'noopener,noreferrer');
        }
      }

      if (!flowStillValid(gen)) { abortStaleFlow(markSeqAtStart); return; }
      // WVC assumiu (item 7): pausa o local e segura a sessão/lease
      // como qualquer cast — antes o celular seguia tocando e a tela
      // era liberada com a TV no conteúdo. O app externo é dono da
      // sessão: encerrar daqui não para o WVC (endCastSession=false).
      const warning = confirmCastStarted(absoluteUrl, 'external');
      if (warning) {
        finishWithWarningOrClose(warning);
      } else {
        later(() => {
          onClose();
        }, 1500);
      }
    } catch (e: any) {
      console.error(e);
      if (mountedRef.current) setStatusMsg("Erro: " + (e.message || "Não foi possível abrir."));
    }
  };

  // Transmissão web via Google Cast Framework SDK (Chrome/Edge desktop e
  // Chrome Android): o seletor nativo do navegador lista as TVs da rede e a
  // TV busca o stream direto da URL — não depende do player do navegador
  // (contorna o bloqueio do Remote Playback com MSE/hls.js no Chrome).
  // Retorna true quando este fluxo assumiu (sucesso, cancel ou erro já
  // reportado); false quando o SDK não carregou (segue para AirPlay etc.).
  const handleWebCastFramework = async (): Promise<boolean> => {
    const gen = castSessionGen;
    const markSeqAtStart = castMarkSeq;
    let ctx: any;
    try {
      ctx = await loadCastFramework();
    } catch (sdkErr: any) {
      console.warn("SDK do Cast indisponível neste navegador", sdkErr);
      return false;
    }

    setStatusMsg("Buscando o melhor link do vídeo...");
    const directUrl = await resolveCastStreamUrl();
    // directUrl vem da resolução externa: inválido não pode estourar
    // fora de try (modal morto sem mensagem) — cai no erro honesto abaixo.
    let absoluteDirectUrl = "";
    try { absoluteDirectUrl = new URL(directUrl, castBaseOrigin()).href; } catch { absoluteDirectUrl = ""; }
    if (!absoluteDirectUrl || (!isLive && !isDirectCastUrl(absoluteDirectUrl))) {
      setStatusMsg("Não foi possível obter um link direto deste título para a TV agora — sem ele, nem o Chromecast nem o App Externo conseguem reproduzir. Tente de novo em instantes ou use o Código QR para abrir na TV.");
      return true;
    }
    // Live/VOD: contentType real e HTML recusado antes do seletor
    // (item 23) — canal .mp4/.ts não vai rotulado como HLS.
    const validated = await resolveValidatedCastUrl(absoluteDirectUrl, isLive);
    if (!validated.ok) {
      setStatusMsg(isLive
        ? "Este canal não tem um endereço de vídeo que a TV consiga reproduzir agora. Tente outro servidor do canal ou use o App Externo de Transmissão."
        : "Não foi possível obter um link direto deste título para a TV agora — sem ele, nem o Chromecast nem o App Externo conseguem reproduzir. Tente de novo em instantes ou use o Código QR para abrir na TV.");
      return true;
    }
    if (!flowStillValid(gen)) return true;

    setStatusMsg("Escolha a TV na janela que vai abrir...");
    try {
      await ctx.requestSession();
    } catch (sessionErr: any) {
      if (isCastUserCancel(sessionErr)) {
        setStatusMsg(null);
        return true;
      }
      console.error("Cast requestSession (web)", sessionErr);
      setStatusMsg("Não foi possível conectar na TV. Verifique se a TV e este aparelho estão na mesma rede Wi-Fi e se a TV tem Chromecast embutido.");
      return true;
    }

    const session = ctx.getCurrentSession();
    if (!session) {
      // Janela fechada sem escolher TV — não é erro.
      setStatusMsg(null);
      return true;
    }
    if (!flowStillValid(gen)) {
      // Fechou/encerrou enquanto o seletor estava aberto: não carrega
      // mídia por cima do corte (cast ressuscitado sem lease).
      abortStaleFlow(markSeqAtStart);
      try { session.endSession(true); } catch { /* sessão já caiu */ }
      return true;
    }

    setStatusMsg("Iniciando transmissão na TV...");
    try {
      const absoluteUrl = new URL(directUrl, castBaseOrigin()).href;
      const startAt = await resolveStartTimeSec();
      const loadRequest = buildWebCastLoadRequest({ url: absoluteUrl, isLive, title, autoplay: !(videoElement && videoElement.paused), subtitleUrl: absoluteSubtitleUrl, subtitleLanguage, contentType: validated.contentType });
      if (startAt > 0) loadRequest.currentTime = startAt;
      await session.loadMedia(loadRequest);
      if (!flowStillValid(gen)) {
        abortStaleFlow(markSeqAtStart);
        try { session.endSession(true); } catch { /* sessão já caiu */ }
        return true;
      }
      bindWebCastMedia(session);
      finishWithWarningOrClose(confirmCastStarted(absoluteUrl, 'chromecast', startAt));
    } catch (mediaErr: any) {
      console.error("Cast loadMedia (web)", mediaErr);
      setStatusMsg("A TV não conseguiu reproduzir este conteúdo. Tente outro servidor do canal ou use o App Externo de Transmissão.");
    }
    return true;
  };

  const handleNativeCastInner = async () => {
    const gen = castSessionGen;
    const markSeqAtStart = castMarkSeq;
    setStatusMsg(null);
    try {
      if (Capacitor.isNativePlatform()) {
        // App Android nativo: plugin @caprockapps/capacitor-chromecast.
        // ⚠️ O initialize nativo lê a chave "appId" (pluginCall.getString("appId")),
        // NÃO "receiverApplicationId" (essa é só do SDK web do Chrome). CC1AD845 é
        // o Default Media Receiver, que o strings.xml do app impõe ao manifest.
        // VOD: resolve e valida o link direto ANTES do seletor — antes o
        // usuário escolhia a TV e só então descobria que não havia link
        // (ou a página embed era enviada como se fosse vídeo).
        let preResolvedUrl: string | null = null;
        let preValidatedContentType: string | null = null;
        {
          // VOD e Live validam ANTES do seletor: link direto, HTML
          // recusado e contentType real (item 23) — antes Live ia
          // sempre como HLS, mesmo canal .mp4/.ts/HTML.
          setStatusMsg(isLive ? "Preparando canal para a TV..." : "Preparando vídeo para a TV...");
          const directUrl = isLive ? (streamUrl || '') : await resolveCastStreamUrl();
          preResolvedUrl = directUrl ? new URL(directUrl, castBaseOrigin()).href : null;
          const validated = preResolvedUrl
            ? await resolveValidatedCastUrl(preResolvedUrl, isLive)
            : { ok: false as const, reason: 'empty' };
          if (!preResolvedUrl || !validated.ok) {
            setStatusMsg(isLive
              ? "Este canal não tem um endereço de vídeo que a TV consiga reproduzir agora. Tente outro servidor do canal ou use o App Externo de Transmissão."
              : "Não foi possível obter um link direto deste título para a TV agora — sem ele, nem o Chromecast nem o App Externo conseguem reproduzir. Tente de novo em instantes ou use o Código QR para abrir na TV.");
            return;
          }
          preValidatedContentType = validated.contentType;
        }
        if (!flowStillValid(gen)) return;
        // Ouvintes dos eventos reais ANTES de initialize/requestSession:
        // SESSION_ENDED/MEDIA_UPDATE de desconexão externa não se perdem.
        bindNativeCastDisconnect();
        setStatusMsg("Iniciando Chromecast...");
        try {
          await Chromecast.initialize({ appId: 'CC1AD845' });
        } catch (initErr: any) {
          console.error("Chromecast initialize falhou", initErr);
          setStatusMsg("Não foi possível iniciar o Chromecast neste dispositivo. Verifique se ele tem Google Play Services atualizado.");
          return;
        }

        setStatusMsg("Escolha a TV na lista que vai abrir...");
        const anyCast = Chromecast as any;
        try {
          await Chromecast.requestSession();
        } catch (sessionErr: any) {
          const reason = String(sessionErr?.message || sessionErr || '');
          if (reason.includes('cancel')) {
            // Usuário fechou o seletor — não é erro.
            setStatusMsg(null);
            return;
          }
          console.error("Chromecast session error", sessionErr);
          setStatusMsg("Não foi possível conectar na TV. Verifique se a TV e o celular estão na mesma rede Wi-Fi e se a TV tem Chromecast embutido.");
          return;
        }

        if (!flowStillValid(gen)) {
          // Fechou/encerrou com o seletor aberto: encerra a sessão
          // recém-aberta em vez de carregar mídia sem lease.
          if (castMarkSeq === markSeqAtStart) {
            try { await anyCast.sessionStop(); } catch { /* sem sessão p/ parar */ }
          }
          return;
        }
        let subtitleWarning: string | null = null;
        if (isLive) {
          // loadMedia é @PluginMethod nativo (Chromecast.java) — o proxy do
          // Capacitor encaminha qualquer método ao bridge. Assinatura nativa:
          // contentId, customData, contentType, duration, streamType
          // (buffered|live), autoPlay, currentTime, metadata, textTrackStyle.
          setStatusMsg("Iniciando transmissão na TV...");
          try {
            await anyCast.loadMedia({
              contentId: preResolvedUrl,
              contentType: preValidatedContentType,
              streamType: 'live',
              autoPlay: !(videoElement && videoElement.paused),
              metadata: { title: title || 'TV ao vivo' }
            });
            if (!flowStillValid(gen)) { abortStaleFlow(markSeqAtStart); return; }
            if (preResolvedUrl) subtitleWarning = confirmCastStarted(preResolvedUrl);
          } catch (mediaErr: any) {
            console.error("Chromecast loadMedia error", mediaErr);
            setStatusMsg("A TV não conseguiu reproduzir este canal. Tente outro servidor do canal ou use o App Externo de Transmissão.");
            return;
          }
        } else {
          const absoluteUrl = preResolvedUrl as string;
          setStatusMsg("Iniciando transmissão na TV...");
          try {
            const startAt = await resolveStartTimeSec();
            await anyCast.loadMedia({
              contentId: absoluteUrl,
              contentType: preValidatedContentType,
              streamType: 'buffered',
              autoPlay: !(videoElement && videoElement.paused),
              ...(startAt > 0 ? { currentTime: startAt } : {}),
              metadata: { title: title || 'Play Infinity' }
            });
            if (!flowStillValid(gen)) { abortStaleFlow(markSeqAtStart); return; }
            subtitleWarning = confirmCastStarted(absoluteUrl, 'chromecast', startAt);
          } catch (mediaErr: any) {
            console.error("Chromecast VOD loadMedia error", mediaErr);
            setStatusMsg("A TV não conseguiu reproduzir este conteúdo. Tente outro servidor ou use o App Externo de Transmissão.");
            return;
          }
        }

        finishWithWarningOrClose(subtitleWarning);
        return;
      }

      // Navegador (web): sem plugin nativo.
      // 1. Google Cast Framework SDK (Chrome/Edge desktop e Chrome Android):
      //    seletor nativo do navegador; a TV busca o stream direto da URL.
      if (isChromiumBrowser()) {
        const handled = await handleWebCastFramework();
        if (handled) return;
      }

      // 2. Remote Playback API (Chrome Android / iOS Safari AirPlay)
      const videos = videoElement ? [videoElement] : document.querySelectorAll('video');
      for (let i = 0; i < videos.length; i++) {
        const video = videos[i] as any;
        if (video.remote && typeof video.remote.prompt === 'function') {
          try {
            await video.remote.prompt();
            // Dispositivo aceitou: sessão externa observável pausa o
            // local e segura a tela/lease (mesma regra do WVC).
            finishWithWarningOrClose(confirmCastStarted(streamUrl || pageUrl, 'external'));
            return;
          } catch (err: any) {
            // Abort = usuário cancelou o seletor (silêncio). NotFound =
            // nenhum dispositivo: segue p/ AirPlay/Presentation e, se
            // nada houver, a mensagem final explica (antes era silêncio).
            if (err?.name === 'AbortError') return;
          }
        }
        if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
          video.webkitShowPlaybackTargetPicker();
          onClose();
          return;
        }
      }

      // 3. Presentation API do navegador (Chrome / Edge / TVs)
      if ((navigator as any).presentation && (navigator as any).presentation.defaultRequest) {
        try {
          await (navigator as any).presentation.defaultRequest.start();
          finishWithWarningOrClose(confirmCastStarted(streamUrl || pageUrl, 'external'));
          return;
        } catch (err: any) {
          if (err?.name === 'AbortError') return;
        }
      }

      setStatusMsg("Nenhum dispositivo de transmissão encontrado pelo navegador. Use o App Externo de Transmissão ou o Código QR.");
    } catch (e) {
      setStatusMsg("Dispositivo de transmissão não localizado. Conecte na mesma rede Wi-Fi da Smart TV.");
    }
  };

  const handleExternalPlayer = () => { void runExclusive(handleExternalPlayerInner); };
  const handleNativeCast = () => { void runExclusive(handleNativeCastInner); };

  return (
    <div
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      className={`fixed inset-0 z-[9999] bg-black/80 backdrop-blur-md flex items-center justify-center p-4 [padding-top:max(1rem,env(safe-area-inset-top))] [padding-bottom:max(1rem,env(safe-area-inset-bottom))] [padding-left:max(1rem,env(safe-area-inset-left))] [padding-right:max(1rem,env(safe-area-inset-right))] overflow-y-auto ${isClosing ? "pi-site-backdrop-out" : "animate-in fade-in duration-200"} pointer-events-auto motion-reduce:animate-none`}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cast-modal-title"
        aria-busy={busy}
        onClick={(e) => e.stopPropagation()}
        className={`w-full max-w-sm max-h-full overflow-y-auto bg-[#161616]/95 border border-neutral-800 rounded-2xl p-5 sm:p-6 shadow-2xl text-white space-y-4 text-center ${isClosing ? "pi-site-modal-out" : "animate-in zoom-in-95 duration-200"} motion-reduce:animate-none`}
      >
        <div className="w-12 h-12 rounded-full bg-orange-500/10 border border-orange-500/20 flex items-center justify-center mx-auto text-orange-500">
          <Cast className="w-6 h-6 stroke-[1.8]" />
        </div>

        <div>
          <h3 id="cast-modal-title" className="text-base font-bold text-white">Assistir na Smart TV</h3>
          <p className="text-xs text-neutral-400 mt-1 px-2">
            Escolha como prefere transmitir ou abrir na sua TV:
          </p>
        </div>

        {statusMsg && (
          <div role="status" aria-live="polite" className="p-2.5 bg-amber-500/15 border border-amber-500/30 rounded-xl text-left text-amber-200 text-xs">
            {statusMsg}
          </div>
        )}

        {!showQR ? (
          <div className="space-y-2 mt-3 text-left">
            <button
              type="button"
              disabled={busy}
              onClick={handleNativeCast}
              className="w-full flex items-center gap-3 p-3 rounded-xl bg-neutral-800/80 hover:bg-neutral-700/80 border border-neutral-700 transition-colors cursor-pointer group disabled:opacity-60 disabled:cursor-wait focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
            >
              <div className="w-8 h-8 rounded-lg bg-orange-500/15 flex items-center justify-center shrink-0">
                <MonitorUp className="w-4 h-4 text-orange-400 group-hover:scale-110 transition-transform" />
              </div>
              <div className="flex-1">
                <div className="text-sm font-semibold text-neutral-200">
                  {Capacitor.isNativePlatform() ? 'Transmitir (Chromecast / Google Cast)' : 'Transmitir para a TV'}
                </div>
                <div className="text-[10px] text-neutral-400">
                  {Capacitor.isNativePlatform() ? 'Busca TVs na mesma rede Wi-Fi' : 'Chromecast no Chrome/Edge · AirPlay no Safari'}
                </div>
              </div>
            </button>
            
            <button
              type="button"
              disabled={busy}
              onClick={handleExternalPlayer}
              className="w-full flex items-center gap-3 p-3 rounded-xl bg-neutral-800/80 hover:bg-neutral-700/80 border border-neutral-700 transition-colors cursor-pointer group disabled:opacity-60 disabled:cursor-wait focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
            >
              <div className="w-8 h-8 rounded-lg bg-purple-500/15 flex items-center justify-center shrink-0">
                <Tv className="w-4 h-4 text-purple-400 group-hover:scale-110 transition-transform" />
              </div>
              <div className="flex-1">
                <div className="text-sm font-semibold text-neutral-200">App Externo de Transmissão</div>
                <div className="text-[10px] text-neutral-400">Recomendado: Web Video Caster</div>
              </div>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setStatusMsg(null);
                setShowQR(true);
              }}
              className="w-full flex items-center gap-3 p-3 rounded-xl bg-neutral-800/80 hover:bg-neutral-700/80 border border-neutral-700 transition-colors cursor-pointer group disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
            >
              <div className="w-8 h-8 rounded-lg bg-emerald-500/15 flex items-center justify-center shrink-0">
                <QrCode className="w-4 h-4 text-emerald-400 group-hover:scale-110 transition-transform" />
              </div>
              <div className="flex-1">
                <div className="text-sm font-semibold text-neutral-200">Código QR & Link Direto</div>
                <div className="text-[10px] text-neutral-400">Abra instantaneamente no navegador da TV</div>
              </div>
            </button>

            <div className="w-full flex flex-col items-center gap-1.5 p-3 rounded-xl bg-neutral-800/40 border border-neutral-800 pointer-events-none opacity-85 text-center mt-1">
              <div className="w-8 h-8 rounded-lg bg-blue-500/15 flex items-center justify-center">
                <MonitorSmartphone className="w-4 h-4 text-blue-400" />
              </div>
              <div>
                <div className="text-sm font-semibold text-neutral-300">AirPlay (iPhone) / Smart View</div>
                <div className="text-[10px] text-neutral-400">Arraste a central de atalhos do seu celular</div>
              </div>
            </div>

            <div className="mt-4 text-center px-1">
              <p className="text-[10px] leading-tight text-neutral-400 font-medium">
                Dica: Arraste a barra do seu celular e use a Smart View ou Transmitir Tela.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3 mt-2">
            <div className="bg-white p-3.5 rounded-xl mx-auto w-fit flex flex-col items-center shadow-lg">
              {!qrFailed ? (
                <img
                  src={`https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(currentUrl)}`}
                  alt="Código QR com o endereço desta página para abrir na TV"
                  onError={() => setQrFailed(true)}
                  className="w-36 h-36 rounded-lg"
                />
              ) : (
                // QR é de serviço externo: sem rede ele quebrava em ícone
                // vazio. O endereço em texto resolve do mesmo jeito.
                <p className="w-36 min-h-36 flex items-center text-black text-[11px] font-bold text-center break-all">
                  {currentUrl}
                </p>
              )}
              <p className="text-black text-[10px] font-bold mt-2 text-center max-w-[160px]">
                Aponte a câmera do celular ou da TV
              </p>
            </div>

            <button
              type="button"
              onClick={handleCopyLink}
              className="w-full min-h-[44px] py-2 px-3 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 text-xs rounded-xl flex items-center justify-center gap-2 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-neutral-400" />}
              <span>{copied ? "Link Copiado!" : "Copiar Link para o Navegador da TV"}</span>
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={() => {
            if (showQR) {
              setShowQR(false);
            } else {
              onClose();
            }
          }}
          className="w-full min-h-[44px] py-2.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-white font-semibold text-xs sm:text-sm transition-colors cursor-pointer flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
        >
          {showQR ? <ChevronLeft className="w-4 h-4" /> : null}
          {showQR ? 'Voltar' : 'Fechar'}
        </button>
      </div>
    </div>
  );
};
