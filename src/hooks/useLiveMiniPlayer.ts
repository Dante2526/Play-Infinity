import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type React from 'react';
import { Capacitor } from '@capacitor/core';
import { enterPiP, getPipOwner, reportPlaying, clearPlayingSource, claimMediaSession, isMediaSessionOwner, releaseMediaSession } from '../utils/pipPlugin';
import { decidePipRestore, setPlayerShellState, shouldHandlePipEvent, shouldPauseOnBackground } from '../utils/playerShellState';
import { ScreenOrientation } from '@capacitor/screen-orientation';
import { StatusBar } from '../utils/statusBar';

// Mini player flutuante + PiP nativo Android do player ao vivo: estado,
// arrastar/redimensionar, listeners de PiP, StatusBar e fechamento.
// O elemento <video> continua no LivePlayerModal (nunca remonta).
// Extraído de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

interface UseLiveMiniPlayerOptions {
  videoRef: MutableRefObject<HTMLVideoElement | null>;
  isPlaying: boolean;
  hasError: boolean;
  setIsPlaying: Dispatch<SetStateAction<boolean>>;
  setIsFullscreen: Dispatch<SetStateAction<boolean>>;
  /** Fullscreen REAL antes do PiP (restaurar só o que existia). */
  isFullscreen?: boolean;
  setShowChannelList: Dispatch<SetStateAction<boolean>>;
  onClose: () => void;
  /** Nome do canal p/ MediaSession (notificação/fone). */
  channelTitle?: string;
  /** Pausa/play explícitos fora do toggle (controles do PiP,
   * MediaSession, background): sincroniza a pausa intencional do
   * modal p/ recovery/online não darem play por cima dela. */
  onUserPausedChange?: (paused: boolean) => void;
  /** Troca de canal p/ MediaSession (nexttrack/seekforward do controle
   * Fire TV = próximo canal, mesmo contrato de FF/seta → do Live).
   * Ref porque handleNext/Prev do modal nascem depois deste hook. */
  channelNavRef?: MutableRefObject<{ next: () => void; previous: () => void } | null>;
}

export function useLiveMiniPlayer({
  videoRef,
  isPlaying,
  hasError,
  setIsPlaying,
  setIsFullscreen,
  isFullscreen = false,
  setShowChannelList,
  onClose,
  channelTitle,
  onUserPausedChange,
  channelNavRef,
}: UseLiveMiniPlayerOptions) {
  const onUserPausedChangeRef = useRef(onUserPausedChange);
  onUserPausedChangeRef.current = onUserPausedChange;
  const [isNativePiP, setIsNativePiP] = useState<boolean>(false);
  // Mini Player Flutuante (mesmo mecanismo de arrastar/redimensionar usado em filmes e séries)
  const [isMiniPlayer, setIsMiniPlayer] = useState<boolean>(false);
  const [miniPosition, setMiniPosition] = useState<{ x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const dragOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const cardDimensionsRef = useRef<{ width: number; height: number }>({ width: 300, height: 200 });
  const miniContainerRef = useRef<HTMLDivElement | null>(null);

  const pipRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasMiniBeforePiPRef = useRef<boolean>(false);
  const wasFullscreenBeforePiPRef = useRef<boolean>(false);
  const isFullscreenRef = useRef<boolean>(false);
  isFullscreenRef.current = isFullscreen;
  const isMiniPlayerRef = useRef<boolean>(false);
  isMiniPlayerRef.current = isMiniPlayer;

  // Escuta Picture-in-Picture nativo do Android (mudança de modo + ações Play/Pause)
  useEffect(() => {
    const handlePiPChange = (e: any) => {
      // PiP do VOD não mexe no Live (mini/rotação/status bar dele).
      if (!shouldHandlePipEvent({ self: 'live', owner: getPipOwner(), eventSource: e?.detail?.source ?? e?.source })) return;
      let isPiP = false;
      if (e?.detail?.isPiP !== undefined) {
        isPiP = Boolean(e.detail.isPiP);
      } else if (e?.isPiP !== undefined) {
        isPiP = Boolean(e.isPiP);
      }
      const isDismissed = Boolean(e?.detail?.dismissed ?? e?.dismissed);

      if (pipRestoreTimerRef.current) {
        clearTimeout(pipRestoreTimerRef.current);
        pipRestoreTimerRef.current = null;
      }

      setIsNativePiP(isPiP);
      if (isPiP) {
        wasMiniBeforePiPRef.current = isMiniPlayerRef.current;
        wasFullscreenBeforePiPRef.current = isFullscreenRef.current || !!document.fullscreenElement;
        setIsMiniPlayer(false);
        setIsFullscreen(false);
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        }
        if (Capacitor.isNativePlatform()) {
          ScreenOrientation.unlock().catch(() => {});
        }
      } else {
        const restoreMode = decidePipRestore({
          dismissed: isDismissed,
          documentHidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
          wasExpanded: wasFullscreenBeforePiPRef.current,
          wasMini: wasMiniBeforePiPRef.current,
        });
        if (restoreMode === 'pause-dismissed') {
          const video = videoRef.current;
          onUserPausedChangeRef.current?.(true);
          if (video && !video.paused) {
            video.pause();
            setIsPlaying(false);
          }
          // Sem isto, reabrir o app mostrava live pausado em retrato
          // com status bar escondida (estado vazado do PiP).
          if (Capacitor.isNativePlatform()) {
            StatusBar.show().catch(() => {});
            ScreenOrientation.unlock().catch(() => {});
          }
          return;
        }
        if (restoreMode === 'mini') {
          setIsMiniPlayer(true);
          if (Capacitor.isNativePlatform()) {
            StatusBar.show().catch(() => {});
            ScreenOrientation.unlock().catch(() => {});
          }
          return;
        }

        if (restoreMode === 'card') {
          // Não estava fullscreen antes do PiP: volta como estava
          // (retrato/card), sem forçar paisagem/fullscreen.
          setIsMiniPlayer(false);
          setIsFullscreen(false);
          if (Capacitor.isNativePlatform()) {
            StatusBar.show().catch(() => {});
            ScreenOrientation.unlock().catch(() => {});
          }
          return;
        }
        // Ao expandir de volta do PiP pelo botão de Tela Cheia, restaura paisagem widescreen + barra oculta.
        // Estado fullscreen também volta: sem ele o voltar fechava o
        // player direto (interceptor de sair do fullscreen não
        // registrava) e o ícone mostrava "entrar" já em tela cheia.
        setIsMiniPlayer(false);
        setIsFullscreen(true);
        if (Capacitor.isNativePlatform()) {
          StatusBar.hide().catch(() => {});
          ScreenOrientation.lock({ orientation: 'landscape' }).catch(() => {});
          pipRestoreTimerRef.current = setTimeout(() => {
            pipRestoreTimerRef.current = null;
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
              const video = videoRef.current;
              onUserPausedChangeRef.current?.(true);
              if (video && !video.paused) {
                video.pause();
                setIsPlaying(false);
              }
              ScreenOrientation.unlock().catch(() => {});
              return;
            }
            StatusBar.hide().catch(() => {});
            ScreenOrientation.lock({ orientation: 'landscape' }).catch(() => {});
          }, 180);
        }
      }
    };

    const handlePiPControlAction = (e: any) => {
      if (!shouldHandlePipEvent({ self: 'live', owner: getPipOwner(), eventSource: e?.detail?.source ?? e?.source })) return;
      const action = e?.detail?.action ?? e?.action;
      const video = videoRef.current;
      if (!video) return;
      if (action === 'pause') {
        onUserPausedChangeRef.current?.(true);
        video.pause();
        setIsPlaying(false);
      } else if (action === 'play') {
        onUserPausedChangeRef.current?.(false);
        video.play().then(() => setIsPlaying(true)).catch(() => {});
      } else if (action === 'toggle') {
        if (video.paused) {
          onUserPausedChangeRef.current?.(false);
          video.play().then(() => setIsPlaying(true)).catch(() => {});
        } else {
          onUserPausedChangeRef.current?.(true);
          video.pause();
          setIsPlaying(false);
        }
      }
    };

    // Background sem PiP (bloqueio/Home sem PiP) e fone desconectado:
    // pausa o ao vivo em vez de áudio descontrolado sem controles.
    const pauseForBackground = (e: Event) => {
      const video = videoRef.current;
      if (!video) return;
      const inPip = Boolean((e as any)?.detail?.isPiP ?? (e as any)?.isPiP);
      if (!shouldPauseOnBackground({ playing: !video.paused, inPip })) return;
      // Recovery/online em background não pode retomar o áudio.
      onUserPausedChangeRef.current?.(true);
      video.pause();
      setIsPlaying(false);
    };
    window.addEventListener('pipModeChanged', handlePiPChange);
    window.addEventListener('pipControlAction', handlePiPControlAction);
    window.addEventListener('playinfinity:app_stopped', pauseForBackground);
    window.addEventListener('playinfinity:audio_noisy', pauseForBackground);
    return () => {
      window.removeEventListener('pipModeChanged', handlePiPChange);
      window.removeEventListener('pipControlAction', handlePiPControlAction);
      window.removeEventListener('playinfinity:app_stopped', pauseForBackground);
      window.removeEventListener('playinfinity:audio_noisy', pauseForBackground);
      if (pipRestoreTimerRef.current) {
        clearTimeout(pipRestoreTimerRef.current);
        pipRestoreTimerRef.current = null;
      }
    };
  }, []);

  // Mantém o mini player contido na tela se a janela for redimensionada
  useEffect(() => {
    if (!isMiniPlayer || !miniPosition || !miniContainerRef.current) return;

    const handleResize = () => {
      const rect = miniContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const maxX = Math.max(8, window.innerWidth - rect.width - 8);
      const maxY = Math.max(8, window.innerHeight - rect.height - 8);

      setMiniPosition((prev) => {
        if (!prev) return null;
        const clampedX = Math.max(8, Math.min(maxX, prev.x));
        const clampedY = Math.max(8, Math.min(maxY, prev.y));
        if (clampedX === prev.x && clampedY === prev.y) return prev;
        return { x: clampedX, y: clampedY };
      });
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [isMiniPlayer, !miniPosition]);

  const handleMiniHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Apenas botão principal (esquerdo) ou toque
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if ((e.target as HTMLElement).closest('button')) return;
    if (!miniContainerRef.current) return;

    const rect = miniContainerRef.current.getBoundingClientRect();
    dragOffsetRef.current = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    cardDimensionsRef.current = {
      width: rect.width,
      height: rect.height,
    };

    // Fixa a posição atual em pixels imediatamente para início de arraste suave sem pulos
    setMiniPosition({ x: rect.left, y: rect.top });
    setIsDragging(true);

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch(_){console.warn("Silenced error:", _);}
  };

  const handleMiniHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;

    const { width, height } = cardDimensionsRef.current;
    const minX = 8;
    const maxX = Math.max(minX, window.innerWidth - width - 8);
    const minY = 8;
    const maxY = Math.max(minY, window.innerHeight - height - 8);

    const rawX = e.clientX - dragOffsetRef.current.x;
    const rawY = e.clientY - dragOffsetRef.current.y;

    const clampedX = Math.max(minX, Math.min(maxX, rawX));
    const clampedY = Math.max(minY, Math.min(maxY, rawY));

    setMiniPosition({ x: clampedX, y: clampedY });
  };

  const handleMiniHeaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDragging) {
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch(_){console.warn("Silenced error:", _);}
      setIsDragging(false);
    }
  };

  // Sincroniza status de reprodução com o plugin nativo Android PiP (para auto-PiP no botão Home)
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    reportPlaying('live', Boolean(isPlaying && !hasError));
  }, [isPlaying, hasError]);

  useEffect(() => {
    setPlayerShellState({ liveMini: isMiniPlayer && !isNativePiP });
    return () => setPlayerShellState({ liveMini: false });
  }, [isMiniPlayer, isNativePiP]);

  // MediaSession do ao vivo: play/pause por fone/notificação + título.
  useEffect(() => {
    try {
      if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) return;
      const ms = navigator.mediaSession;
      claimMediaSession('live');
      ms.metadata = new MediaMetadata({ title: channelTitle || 'TV ao vivo', artist: 'Play Infinity' });
      ms.playbackState = isPlaying && !hasError ? 'playing' : 'paused';
      ms.setActionHandler('play', () => {
        onUserPausedChangeRef.current?.(false);
        const video = videoRef.current;
        if (video) {
          // Com <video> o comando é direto e único: despachar também
          // o pipControlAction fazia o listener do PiP repetir o play.
          video.play().then(() => setIsPlaying(true)).catch(() => {});
        } else {
          // Embed não tem <video>: o modal ouve o pipControlAction
          // etiquetado e remonta o iframe suspenso (fone/notificação).
          window.dispatchEvent(new CustomEvent('pipControlAction', { detail: { action: 'play', source: 'live' } }));
        }
      });
      ms.setActionHandler('pause', () => {
        onUserPausedChangeRef.current?.(true);
        const video = videoRef.current;
        if (video) {
          video.pause();
          setIsPlaying(false);
        } else {
          window.dispatchEvent(new CustomEvent('pipControlAction', { detail: { action: 'pause', source: 'live' } }));
        }
      });
      // Controle de TV/fone: FF/next = próximo canal, RW/previous =
      // anterior (ao vivo não tem seek; setas ←/→ já trocam de canal).
      const nextChannel = () => channelNavRef?.current?.next();
      const previousChannel = () => channelNavRef?.current?.previous();
      ms.setActionHandler('nexttrack', nextChannel);
      ms.setActionHandler('seekforward', nextChannel);
      ms.setActionHandler('previoustrack', previousChannel);
      ms.setActionHandler('seekbackward', previousChannel);
    } catch {}
  }, [channelTitle, isPlaying, hasError, setIsPlaying, videoRef]);
  useEffect(() => () => {
    try {
      // Só limpa se ainda for o dono (não apaga handlers do VOD).
      if (isMediaSessionOwner('live') && typeof navigator !== 'undefined' && 'mediaSession' in navigator && navigator.mediaSession) {
        releaseMediaSession('live');
        navigator.mediaSession.playbackState = 'none';
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('nexttrack', null);
        navigator.mediaSession.setActionHandler('seekforward', null);
        navigator.mediaSession.setActionHandler('previoustrack', null);
        navigator.mediaSession.setActionHandler('seekbackward', null);
      }
    } catch {}
  }, []);

  // Oculta as barras de sistema do Android em tela cheia e restaura no miniplayer / fechamento
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    if (isMiniPlayer) {
      StatusBar.show().catch(() => {});
    } else {
      StatusBar.hide().catch(() => {});
    }
    // Cleanup SEM clearPlayingSource: ele roda a cada toggle de mini
    // e matava o auto-PiP com o ao vivo tocando (nada re-reportava).
    return () => {
      StatusBar.show().catch(() => {});
    };
  }, [isMiniPlayer]);

  useEffect(() => () => {
    if (Capacitor.isNativePlatform()) clearPlayingSource('live');
  }, []);

  const handleClose = () => {
    if (Capacitor.isNativePlatform()) {
      clearPlayingSource('live');
      StatusBar.show().catch(() => {});
      ScreenOrientation.unlock().catch(() => {});
    }
    onClose();
  };

  const toggleInAppMiniPlayer = () => {
    if (isMiniPlayer) {
      if (Capacitor.isNativePlatform()) {
        StatusBar.hide().catch(() => {});
        ScreenOrientation.lock({ orientation: 'landscape' }).catch(() => {});
      }
      setIsMiniPlayer(false);
    } else {
      if (Capacitor.isNativePlatform()) {
        StatusBar.show().catch(() => {});
        ScreenOrientation.unlock().catch(() => {});
      }
      // Some da tela cheia nativa antes de encolher, senão o navegador mantém o vídeo preso em tela cheia
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      setShowChannelList(false);
      if (miniPosition) {
        // Idem VOD: container em tela cheia clampava o mini p/ (8,8).
        const width = cardDimensionsRef.current.width || 300;
        const height = cardDimensionsRef.current.height || 200;
        const maxX = Math.max(8, window.innerWidth - width - 8);
        const maxY = Math.max(8, window.innerHeight - height - 8);
        setMiniPosition({
          x: Math.max(8, Math.min(maxX, miniPosition.x)),
          y: Math.max(8, Math.min(maxY, miniPosition.y)),
        });
      }
      setIsMiniPlayer(true);
    }
  };

  const handleToggleMiniPlayer = () => {
    if (isMiniPlayer) {
      toggleInAppMiniPlayer();
      return;
    }
    if (Capacitor.isNativePlatform()) {
      enterPiP('live', Boolean(isPlaying && !hasError)).catch(() => {
        toggleInAppMiniPlayer();
      });
      return;
    }
    toggleInAppMiniPlayer();
  };

  return {
    isNativePiP,
    isMiniPlayer,
    miniPosition,
    isDragging,
    miniContainerRef,
    handleMiniHeaderPointerDown,
    handleMiniHeaderPointerMove,
    handleMiniHeaderPointerUp,
    handleClose,
    toggleInAppMiniPlayer,
    handleToggleMiniPlayer,
  };
}
