import React, { useState } from 'react';
import { useBackInterceptor } from '../hooks/useBackInterceptor';
import { Cast, Tv, Smartphone, QrCode, MonitorUp, X, MonitorSmartphone, ChevronLeft, Copy, Check, Play } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { Chromecast } from '@caprockapps/capacitor-chromecast';

import { registerPlugin } from '@capacitor/core';
const RokuDiscovery = registerPlugin<any>('RokuDiscovery');

import { findMovieByTmdbId, findEpisode, buildMixdropStreamUrl } from '../services/encontreiCatalog';
import { loadCastFramework, isChromiumBrowser, buildWebCastLoadRequest, isCastUserCancel } from '../services/webCastSdk';
import { getApiBaseUrl } from '../utils/apiBaseUrl';

export interface CastMediaDetails {
  mediaType: 'movie' | 'series';
  tmdbId: number;
  imdbId?: string;
  season?: number;
  episode?: number;
}

interface CastModalProps {
  onClose: () => void;
  streamUrl?: string;
  title?: string;
  mediaDetails?: CastMediaDetails;
  isLive?: boolean;
  videoElement?: HTMLVideoElement | null;
}

export const CastModal: React.FC<CastModalProps> = ({ onClose, streamUrl, title, mediaDetails, isLive = false, videoElement }) => {
  // Voltar fecha só o Cast, não o player atrás.
  useBackInterceptor(true, onClose);
  const [showQR, setShowQR] = useState(false);
  const [copied, setCopied] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  
  const currentUrl = typeof window !== 'undefined' ? window.location.href : '';

  const handleCopyLink = () => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(currentUrl).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2500);
      }).catch(() => {});
    }
  };



  // Resolução do link DIRETO do vídeo (a TV e o Web Video Caster não tocam o
  // player embedado — precisam da URL final do stream). Compartilhada pelo
  // App Externo de Transmissão e pela transmissão web do Google Cast.
  const resolveCastStreamUrl = async (): Promise<string> => {
    let finalUrl = streamUrl || currentUrl;
    const isDefaultWatchplay = finalUrl.includes("watchplay.shop") || !streamUrl;

    // Se temos os detalhes da mídia e estamos no player padrão, buscamos a melhor fonte disponível
    if (mediaDetails && isDefaultWatchplay) {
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
            const jsonRes = await fetch(`${baseMixdrop}&format=json`);
            if (jsonRes.ok) {
              const data = await jsonRes.json();
              if (data.videoUrl) {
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
            const qs = `tmdbId=${mediaDetails.tmdbId}&imdbId=${mediaDetails.imdbId || ''}&mediaType=${mediaDetails.mediaType}&season=${mediaDetails.season || ''}&episode=${mediaDetails.episode || ''}`;
            const serverRes = await fetch(`/api/find-cast-source?${qs}`);
            if (serverRes.ok) {
              const data = await serverRes.json();
              if (data.success && data.url) {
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

  const handleExternalPlayer = async () => {
    setStatusMsg("Buscando link direto do vídeo...");
    try {
      const finalUrl = await resolveCastStreamUrl();

      setStatusMsg("Abrindo Web Video Caster...");
      const absoluteUrl = new URL(finalUrl, window.location.origin).href;
      
      const castPackage = 'com.instantbits.cast.webvideo';
      const fallbackUrl = `https://play.google.com/store/apps/details?id=${castPackage}`;
      const intentPath = absoluteUrl.replace(/^https?:\/\//, '');
      const intentUrl = `intent://${intentPath}#Intent;package=${castPackage};scheme=https;action=android.intent.action.VIEW;type=video/*;S.browser_fallback_url=${encodeURIComponent(fallbackUrl)};end;`;

      if (Capacitor.isNativePlatform()) {
        await RokuDiscovery.openIntent({ url: intentUrl });
      } else {
        const isAndroid = /android/i.test(navigator.userAgent || navigator.vendor || (window as any).opera);
        if (isAndroid) {
          window.location.href = intentUrl;
        } else {
          window.open(absoluteUrl, '_blank');
        }
      }
      
      setTimeout(() => {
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
      const absoluteUrl = new URL(directUrl, window.location.origin).href;
      await session.loadMedia(buildWebCastLoadRequest({ url: absoluteUrl, isLive, title }));
      onClose();
    } catch (mediaErr: any) {
      console.error("Cast loadMedia (web)", mediaErr);
      setStatusMsg("A TV não conseguiu reproduzir este conteúdo. Tente outro servidor do canal ou use o App Externo de Transmissão.");
    }
    return true;
  };

  const handleNativeCast = async () => {
    setStatusMsg(null);
    try {
      if (Capacitor.isNativePlatform()) {
        // App Android nativo: plugin @caprockapps/capacitor-chromecast.
        // ⚠️ O initialize nativo lê a chave "appId" (pluginCall.getString("appId")),
        // NÃO "receiverApplicationId" (essa é só do SDK web do Chrome). CC1AD845 é
        // o Default Media Receiver, que o strings.xml do app impõe ao manifest.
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
              autoPlay: true,
              metadata: { title: title || 'TV ao vivo' }
            });
          } catch (mediaErr: any) {
            console.error("Chromecast loadMedia error", mediaErr);
            setStatusMsg("A TV não conseguiu reproduzir este canal. Tente outro servidor do canal ou use o App Externo de Transmissão.");
            return;
          }
        } else {
          setStatusMsg("Preparando vídeo para a TV...");
          const directUrl = await resolveCastStreamUrl();
          if (!directUrl) {
            setStatusMsg("Não foi possível obter o link direto de transmissão para este título.");
            return;
          }
          const baseOrigin = getApiBaseUrl() || window.location.origin;
          const absoluteUrl = new URL(directUrl, baseOrigin).href;
          const isHls = /\.m3u8(\?|#|$)/i.test(absoluteUrl);
          setStatusMsg("Iniciando transmissão na TV...");
          try {
            await anyCast.loadMedia({
              contentId: absoluteUrl,
              contentType: isHls ? 'application/x-mpegURL' : 'video/mp4',
              streamType: 'buffered',
              autoPlay: true,
              metadata: { title: title || 'Play Infinity' }
            });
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
            if (err?.name === 'NotFoundError' || err?.name === 'AbortError') return;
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
          if (err?.name === 'NotFoundError' || err?.name === 'AbortError') return;
        }
      }

      setStatusMsg("Nenhum dispositivo de transmissão encontrado pelo navegador. Use o App Externo de Transmissão ou o Código QR.");
    } catch (e) {
      setStatusMsg("Dispositivo de transmissão não localizado. Conecte na mesma rede Wi-Fi da Smart TV.");
    }
  };

  return (
    <div
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      className="fixed inset-0 z-[9999] bg-black/80 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-200 pointer-events-auto"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm bg-[#161616]/95 border border-neutral-800 rounded-2xl p-5 sm:p-6 shadow-2xl text-white space-y-4 text-center animate-in zoom-in-95 duration-200"
      >
        <div className="w-12 h-12 rounded-full bg-orange-500/10 border border-orange-500/20 flex items-center justify-center mx-auto text-orange-500">
          <Cast className="w-6 h-6 stroke-[1.8]" />
        </div>

        <div>
          <h3 className="text-base font-bold text-white">Assistir na Smart TV</h3>
          <p className="text-xs text-neutral-400 mt-1 px-2">
            Escolha como prefere transmitir ou abrir na sua TV:
          </p>
        </div>

        {statusMsg && (
          <div className="p-2.5 bg-amber-500/15 border border-amber-500/30 rounded-xl text-left text-amber-200 text-xs">
            {statusMsg}
          </div>
        )}

        {!showQR ? (
          <div className="space-y-2 mt-3 text-left">
            <button
              onClick={handleNativeCast}
              className="w-full flex items-center gap-3 p-3 rounded-xl bg-neutral-800/80 hover:bg-neutral-700/80 border border-neutral-700 transition-colors cursor-pointer group"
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
              onClick={handleExternalPlayer}
              className="w-full flex items-center gap-3 p-3 rounded-xl bg-neutral-800/80 hover:bg-neutral-700/80 border border-neutral-700 transition-colors cursor-pointer group"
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
              onClick={() => {
                setStatusMsg(null);
                setShowQR(true);
              }}
              className="w-full flex items-center gap-3 p-3 rounded-xl bg-neutral-800/80 hover:bg-neutral-700/80 border border-neutral-700 transition-colors cursor-pointer group"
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
                <div className="text-[10px] text-neutral-500">Arraste a central de atalhos do seu celular</div>
              </div>
            </div>

            <div className="mt-4 text-center px-1">
              <p className="text-[10px] leading-tight text-neutral-500 font-medium">
                Dica: Arraste a barra do seu celular e use a Smart View ou Transmitir Tela.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3 mt-2">
            <div className="bg-white p-3.5 rounded-xl mx-auto w-fit flex flex-col items-center shadow-lg">
              <img 
                src={`https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(currentUrl)}`} 
                alt="QR Code" 
                className="w-36 h-36 rounded-lg"
              />
              <p className="text-black text-[10px] font-bold mt-2 text-center max-w-[160px]">
                Aponte a câmera do celular ou da TV
              </p>
            </div>

            <button
              onClick={handleCopyLink}
              className="w-full py-2 px-3 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 text-xs rounded-xl flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-neutral-400" />}
              <span>{copied ? "Link Copiado!" : "Copiar Link para o Navegador da TV"}</span>
            </button>
          </div>
        )}

        <button
          onClick={() => {
            if (showQR) {
              setShowQR(false);
            } else {
              onClose();
            }
          }}
          className="w-full py-2.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 text-white font-semibold text-xs sm:text-sm transition-colors cursor-pointer flex items-center justify-center gap-2"
        >
          {showQR ? <ChevronLeft className="w-4 h-4" /> : null}
          {showQR ? 'Voltar' : 'Fechar'}
        </button>
      </div>
    </div>
  );
};
