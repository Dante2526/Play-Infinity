import React, { useEffect, useRef, useState } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { Cast, Tv, Smartphone, QrCode, MonitorUp, X, MonitorSmartphone, ChevronLeft, Copy, Check, Play } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { Chromecast } from '@caprockapps/capacitor-chromecast';

import { registerPlugin } from '@capacitor/core';
const RokuDiscovery = registerPlugin<any>('RokuDiscovery');

import { findMovieByTmdbId, findEpisode, buildMixdropStreamUrl } from '../services/encontreiCatalog';
import { loadCastFramework, isChromiumBrowser, buildWebCastLoadRequest, isCastUserCancel, isDirectCastUrl, castContentType, resolveCastStartTime, isNativeCastEndEvent } from '../services/webCastSdk';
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

/**
 * Encerra a sessão de cast ativa (fechar player, logout, revogação):
 * sem isto a TV seguia tocando o canal/título da conta anterior.
 * - Web (Cast Framework): endSession(true) na sessão corrente, só se
 *   o SDK já carregou nesta página (carregar só p/ encerrar não faz
 *   sentido: sem SDK carregado não há sessão deste sender).
 * - Nativo (plugin Chromecast): tenta endSession e cai p/ stop
 *   (parar a mídia no receiver); método ausente no plugin rejeita e
 *   é engolido — retorna false p/ quem chama saber que não provou.
 * - AirPlay/Remote Playback/Presentation/app externo: o navegador/
 *   app externo é dono da sessão, não há API p/ encerrar daqui.
 * Retorna true só quando uma API de encerramento aceitou o pedido.
 */
export interface CastSessionState {
  active: boolean;
  isLive: boolean;
  url: string | null;
  title: string | null;
  startedAtMs: number | null;
}

let castSessionState: CastSessionState = { active: false, isLive: false, url: null, title: null, startedAtMs: null };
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
      publishCastSession({ active: false, isLive: false, url: null, title: null, startedAtMs: null });
    }
  });
}

// Fim/desconexão do cast NATIVO (Android/Capacitor): o plugin não
// tem contrato de evento documentado no repo, então escuta os nomes
// de fim conhecidos de forma defensiva — nome que o plugin não
// emite só nunca dispara, sem quebrar nada.
let nativeCastDisconnectBound = false;
function bindNativeCastDisconnect(): void {
  if (nativeCastDisconnectBound || !Capacitor.isNativePlatform()) return;
  const anyCast = Chromecast as any;
  if (typeof anyCast.addListener !== 'function') return;
  nativeCastDisconnectBound = true;
  const endIfActive = (eventName: string) => (payload: any) => {
    if (castSessionState.active && isNativeCastEndEvent(eventName, payload)) {
      publishCastSession({ active: false, isLive: false, url: null, title: null, startedAtMs: null });
    }
  };
  for (const eventName of [
    'sessionEnded', 'sessionEnding', 'sessionDisconnected',
    'castEnded', 'castDisconnected', 'disconnected',
    'sessionStateChanged', 'mediaStatusChanged', 'playerStateChanged',
  ]) {
    try {
      const handle = anyCast.addListener(eventName, endIfActive(eventName));
      if (handle && typeof handle.catch === 'function') handle.catch(() => {});
    } catch { /* plugin sem esse evento: segue sem ele */ }
  }
}

function markCastStarted(input: { url: string; title?: string; isLive: boolean }): void {
  bindWebCastDisconnect();
  bindNativeCastDisconnect();
  publishCastSession({
    active: true,
    isLive: input.isLive,
    url: input.url,
    title: input.title || null,
    startedAtMs: Date.now(),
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

/**
 * Recarrega a mídia da sessão ativa (zap de canal, troca de servidor,
 * resolução kids trocando servidores): sem isto a TV seguia no canal/
 * servidor anterior enquanto o celular já tinha trocado. Retorna
 * false quando não há sessão nossa p/ recarregar (nada fingido).
 */
export async function reloadCastMedia(input: {
  url: string;
  title?: string;
  isLive: boolean;
  startTimeSec?: number;
  /** false = pausa intencional: TV carrega pausada, sem autoplay. */
  autoplay?: boolean;
}): Promise<boolean> {
  if (!castSessionState.active || !input.url) return false;
  if (castSessionState.url === input.url && castSessionState.isLive === input.isLive) return true;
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
        contentType: castContentType(input.url, input.isLive),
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
      }));
    }
  } catch {
    return false;
  }
  markCastStarted(input);
  return true;
}

export async function endCastSession(): Promise<boolean> {
  const wasActive = castSessionState.active;
  if (wasActive) {
    publishCastSession({ active: false, isLive: false, url: null, title: null, startedAtMs: null });
  }
  try {
    if (Capacitor.isNativePlatform()) {
      const anyCast = Chromecast as any;
      for (const method of ['endSession', 'stop']) {
        try {
          if (typeof anyCast[method] === 'function') {
            await anyCast[method]();
            return true;
          }
        } catch { /* método ausente/recusado: tenta o próximo */ }
      }
      return false;
    }
    const CastContext = (window as any)?.cast?.framework?.CastContext;
    const session = CastContext?.getInstance?.()?.getCurrentSession?.();
    if (!session || typeof session.endSession !== 'function') return false;
    session.endSession(true);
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
  /** loadMedia confirmado na TV: quem chama pausa o player local. */
  onCastStarted?: (info: { url: string; title?: string; isLive: boolean }) => void;
}

export const CastModal: React.FC<CastModalProps> = ({ onClose, streamUrl, title, mediaDetails, isLive = false, videoElement, startTimeSec, onCastStarted }) => {
  // Diálogo de verdade: foco inicial dentro, Tab/setas restritos ao
  // modal (antes vazavam p/ página/player atrás), Escape/Voltar fecha
  // só o Cast — o trap registra o interceptor de voltar (LIFO).
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, { active: true, onEscape: onClose });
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

  // Link p/ TV (QR/copiar): no nativo local o href é
  // capacitor://localhost/... e não abre em TV nenhuma — troca a
  // origem pela base pública mantendo caminho/query/hash.
  const currentUrl = typeof window !== 'undefined'
    ? (getApiBaseUrl()
      ? `${getApiBaseUrl()}${window.location.pathname}${window.location.search}${window.location.hash}`
      : window.location.href)
    : '';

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
    let finalUrl = streamUrl || currentUrl;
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
          const res = await findEpisode(mediaDetails.tmdbId, mediaDetails.season, mediaDetails.episode);
          mixdropFileId = res?.mixdrop || null;
        } else {
          const res = await findMovieByTmdbId(mediaDetails.tmdbId);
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

  // TV assumiu: registra a sessão observável, pausa o local (celular
  // e TV tocando juntos era o bug) e avisa quem abriu o modal.
  const confirmCastStarted = (url: string) => {
    markCastStarted({ url, title, isLive });
    try { videoElement?.pause(); } catch { /* elemento já saiu do DOM */ }
    try { onCastStarted?.({ url, title, isLive }); } catch { /* callback do pai */ }
  };

  const handleExternalPlayerInner = async () => {
    setStatusMsg("Buscando link direto do vídeo...");
    try {
      const finalUrl = await resolveCastStreamUrl();
      const absoluteUrl = new URL(finalUrl, castBaseOrigin()).href;

      // Sem link direto (resolução falhou e sobrou a página embed), o
      // app externo só mostraria erro na TV. Erro honesto aqui.
      if (!isLive && !isDirectCastUrl(absoluteUrl)) {
        setStatusMsg("Não foi possível obter um link direto deste título para a TV agora — sem ele, nem o Chromecast nem o App Externo conseguem reproduzir. Tente de novo em instantes ou use o Código QR para abrir na TV.");
        return;
      }

      setStatusMsg("Abrindo Web Video Caster...");
      const castPackage = 'com.instantbits.cast.webvideo';
      const fallbackUrl = `https://play.google.com/store/apps/details?id=${castPackage}`;
      const parsed = new URL(absoluteUrl);
      const intentPath = absoluteUrl.replace(/^https?:\/\//, '');
      // scheme real da URL: forçar https quebrava stream http-only.
      const scheme = parsed.protocol.replace(':', '');
      const intentUrl = `intent://${intentPath}#Intent;package=${castPackage};scheme=${scheme};action=android.intent.action.VIEW;type=video/*;S.browser_fallback_url=${encodeURIComponent(fallbackUrl)};end;`;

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

      later(() => {
        onClose();
      }, 1500);
    } catch (e: any) {
      console.error(e);
      setStatusMsg("Erro: " + (e.message || "Não foi possível abrir."));
    }
  };

  // Transmissão web via Google Cast Framework SDK (Chrome/Edge desktop e
  // Chrome Android): o seletor nativo do navegador lista as TVs da rede e a
  // TV busca o stream direto da URL — não depende do player do navegador
  // (contorna o bloqueio do Remote Playback com MSE/hls.js no Chrome).
  // Retorna true quando este fluxo assumiu (sucesso, cancel ou erro já
  // reportado); false quando o SDK não carregou (segue para AirPlay etc.).
  const handleWebCastFramework = async (): Promise<boolean> => {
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

    setStatusMsg("Iniciando transmissão na TV...");
    try {
      const absoluteUrl = new URL(directUrl, castBaseOrigin()).href;
      const startAt = await resolveStartTimeSec();
      const loadRequest = buildWebCastLoadRequest({ url: absoluteUrl, isLive, title, autoplay: !(videoElement && videoElement.paused) });
      if (startAt > 0) loadRequest.currentTime = startAt;
      await session.loadMedia(loadRequest);
      confirmCastStarted(absoluteUrl);
      onClose();
    } catch (mediaErr: any) {
      console.error("Cast loadMedia (web)", mediaErr);
      setStatusMsg("A TV não conseguiu reproduzir este conteúdo. Tente outro servidor do canal ou use o App Externo de Transmissão.");
    }
    return true;
  };

  const handleNativeCastInner = async () => {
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
        if (!isLive) {
          setStatusMsg("Preparando vídeo para a TV...");
          const directUrl = await resolveCastStreamUrl();
          preResolvedUrl = directUrl ? new URL(directUrl, castBaseOrigin()).href : null;
          if (!preResolvedUrl || !isDirectCastUrl(preResolvedUrl)) {
            setStatusMsg("Não foi possível obter um link direto deste título para a TV agora — sem ele, nem o Chromecast nem o App Externo conseguem reproduzir. Tente de novo em instantes ou use o Código QR para abrir na TV.");
            return;
          }
        }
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

        if (isLive) {
          // loadMedia é @PluginMethod nativo (Chromecast.java) — o proxy do
          // Capacitor encaminha qualquer método ao bridge. Assinatura nativa:
          // contentId, customData, contentType, duration, streamType
          // (buffered|live), autoPlay, currentTime, metadata, textTrackStyle.
          setStatusMsg("Iniciando transmissão na TV...");
          try {
            await anyCast.loadMedia({
              contentId: streamUrl,
              contentType: 'application/x-mpegURL',
              streamType: 'live',
              autoPlay: !(videoElement && videoElement.paused),
              metadata: { title: title || 'TV ao vivo' }
            });
            if (streamUrl) confirmCastStarted(streamUrl);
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
              contentType: castContentType(absoluteUrl, false),
              streamType: 'buffered',
              autoPlay: !(videoElement && videoElement.paused),
              ...(startAt > 0 ? { currentTime: startAt } : {}),
              metadata: { title: title || 'Play Infinity' }
            });
            confirmCastStarted(absoluteUrl);
          } catch (mediaErr: any) {
            console.error("Chromecast VOD loadMedia error", mediaErr);
            setStatusMsg("A TV não conseguiu reproduzir este conteúdo. Tente outro servidor ou use o App Externo de Transmissão.");
            return;
          }
        }

        onClose();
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
            onClose();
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
          onClose();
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
      className="fixed inset-0 z-[9999] bg-black/80 backdrop-blur-md flex items-center justify-center p-4 [padding-top:max(1rem,env(safe-area-inset-top))] [padding-bottom:max(1rem,env(safe-area-inset-bottom))] [padding-left:max(1rem,env(safe-area-inset-left))] [padding-right:max(1rem,env(safe-area-inset-right))] overflow-y-auto animate-in fade-in duration-200 pointer-events-auto motion-reduce:animate-none"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cast-modal-title"
        aria-busy={busy}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm max-h-full overflow-y-auto bg-[#161616]/95 border border-neutral-800 rounded-2xl p-5 sm:p-6 shadow-2xl text-white space-y-4 text-center animate-in zoom-in-95 duration-200 motion-reduce:animate-none"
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
