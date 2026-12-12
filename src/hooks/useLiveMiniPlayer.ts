import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type React from 'react';
import { Capacitor } from '@capacitor/core';
import { PiP } from '../utils/pipPlugin';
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
  setShowChannelList: Dispatch<SetStateAction<boolean>>;
  onClose: () => void;
}

export function useLiveMiniPlayer({
  videoRef,
  isPlaying,
  hasError,
  setIsPlaying,
  setIsFullscreen,
  setShowChannelList,
  onClose,
}: UseLiveMiniPlayerOptions) {
  const [isNativePiP, setIsNativePiP] = useState<boolean>(false);
  // Mini Player Flutuante (mesmo mecanismo de arrastar/redimensionar usado em filmes e séries)
  const [isMiniPlayer, setIsMiniPlayer] = useState<boolean>(false);
  const [miniPosition, setMiniPosition] = useState<{ x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const dragOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const cardDimensionsRef = useRef<{ width: number; height: number }>({ width: 300, height: 200 });
  const miniContainerRef = useRef<HTMLDivElement | null>(null);

  const pipRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Escuta Picture-in-Picture nativo do Android (mudança de modo + ações Play/Pause)
  useEffect(() => {
    const handlePiPChange = (e: any) => {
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
        setIsMiniPlayer(false);
        setIsFullscreen(false);
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        }
        if (Capacitor.isNativePlatform()) {
          ScreenOrientation.unlock().catch(() => {});
        }
      } else {
        if (isDismissed || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) {
          const video = videoRef.current;
          if (video && !video.paused) {
            video.pause();
            setIsPlaying(false);
          }
          return;
        }

        // Ao expandir de volta do PiP pelo botão de Tela Cheia, restaura paisagem widescreen + barra oculta
        setIsMiniPlayer(false);
        if (Capacitor.isNativePlatform()) {
          StatusBar.hide().catch(() => {});
          ScreenOrientation.lock({ orientation: 'landscape' }).catch(() => {});
          pipRestoreTimerRef.current = setTimeout(() => {
            pipRestoreTimerRef.current = null;
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
              const video = videoRef.current;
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
      const action = e?.detail?.action ?? e?.action;
      const video = videoRef.current;
      if (!video) return;
      if (action === 'pause') {
        video.pause();
        setIsPlaying(false);
      } else if (action === 'play') {
        video.play().then(() => setIsPlaying(true)).catch(() => {});
      } else if (action === 'toggle') {
        if (video.paused) {
          video.play().then(() => setIsPlaying(true)).catch(() => {});
        } else {
          video.pause();
          setIsPlaying(false);
        }
      }
    };

    window.addEventListener('pipModeChanged', handlePiPChange);
    window.addEventListener('pipControlAction', handlePiPControlAction);
    return () => {
      window.removeEventListener('pipModeChanged', handlePiPChange);
      window.removeEventListener('pipControlAction', handlePiPControlAction);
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
    PiP.setPlayingStatus({ isPlaying: Boolean(isPlaying && !hasError) }).catch(() => {});
  }, [isPlaying, hasError]);

  // Oculta as barras de sistema do Android em tela cheia e restaura no miniplayer / fechamento
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    if (isMiniPlayer) {
      StatusBar.show().catch(() => {});
    } else {
      StatusBar.hide().catch(() => {});
    }
    return () => {
      PiP.setPlayingStatus({ isPlaying: false }).catch(() => {});
      StatusBar.show().catch(() => {});
    };
  }, [isMiniPlayer]);

  const handleClose = () => {
    if (Capacitor.isNativePlatform()) {
      PiP.setPlayingStatus({ isPlaying: false }).catch(() => {});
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
        const width = miniContainerRef.current?.offsetWidth || 300;
        const height = miniContainerRef.current?.offsetHeight || 200;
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
      PiP.enter({ isPlaying: Boolean(isPlaying && !hasError) }).catch(() => {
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
