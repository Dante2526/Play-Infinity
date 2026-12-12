import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type React from "react";

// Auto-hide dos controles da skin: atividade do usuário (mouse/toque),
// prompt de desbloqueio e agendamento do hide conforme estado de reprodução.
// Extraído de NetflixPlayerSkin.tsx (Fase 1 da refatoração, sem mudança de comportamento).
// O estado controlsVisible continua na skin (handleLockScreen e o JSX usam);
// este hook é dono apenas da lógica de atividade/timers.

interface UseControlsVisibilityOptions {
  isLocked: boolean;
  setShowUnlockPrompt: Dispatch<SetStateAction<boolean>>;
  unlockPromptTimerRef: MutableRefObject<NodeJS.Timeout | null>;
  setControlsVisible: Dispatch<SetStateAction<boolean>>;
  hideTimerRef: MutableRefObject<NodeJS.Timeout | null>;
  paused: boolean;
  isEffectiveExternal: boolean;
  isScrubbing: boolean;
  isDraggingBrightness: boolean;
  isDraggingVolume: boolean;
  showSpeedMenu: boolean;
  showEpisodeDrawer: boolean;
  showAudioSubtitleModal: boolean;
  suppressControlsUntilRef: MutableRefObject<number>;
  playLockUntilRef: MutableRefObject<number>;
  pausedByWakeRef: MutableRefObject<boolean>;
  isTouchDevice: boolean;
}

export function useControlsVisibility({
  isLocked,
  setShowUnlockPrompt,
  unlockPromptTimerRef,
  setControlsVisible,
  hideTimerRef,
  paused,
  isEffectiveExternal,
  isScrubbing,
  isDraggingBrightness,
  isDraggingVolume,
  showSpeedMenu,
  showEpisodeDrawer,
  showAudioSubtitleModal,
  suppressControlsUntilRef,
  playLockUntilRef,
  pausedByWakeRef,
  isTouchDevice,
}: UseControlsVisibilityOptions) {
  // Reseta o timer de auto-hide ao mover o mouse ou tocar
  const handleUserActivity = useCallback(() => {
    if (isLocked) {
      // Quando bloqueado, toque mostra o prompt para desbloquear
      setShowUnlockPrompt(true);
      if (unlockPromptTimerRef.current) clearTimeout(unlockPromptTimerRef.current);
      unlockPromptTimerRef.current = setTimeout(() => {
        setShowUnlockPrompt(false);
      }, 3000);
      return;
    }

    setControlsVisible(true);
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
    }

    if (
      (!paused || isEffectiveExternal) &&
      !isScrubbing &&
      !isDraggingBrightness &&
      !isDraggingVolume &&
      !showSpeedMenu &&
      !showEpisodeDrawer &&
      !showAudioSubtitleModal
    ) {
      hideTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, isEffectiveExternal ? 3500 : 2800);
    }
  }, [
    isLocked,
    paused,
    isEffectiveExternal,
    isScrubbing,
    isDraggingBrightness,
    isDraggingVolume,
    showSpeedMenu,
    showEpisodeDrawer,
    showAudioSubtitleModal,
  ]);

  useEffect(() => {
    if (isEffectiveExternal) {
      handleUserActivity();
      return;
    }
    const now = Date.now();
    const isVoiceSilentCycle =
      now < suppressControlsUntilRef.current ||
      now < playLockUntilRef.current ||
      pausedByWakeRef.current;

    if (paused) {
      if (!isVoiceSilentCycle) {
        setControlsVisible(true);
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      }
    } else {
      // Quando o vídeo está em reprodução, agenda apenas o auto-hide dos controles
      // sem forçar setControlsVisible(true) ao recuperar AudioFocus do microfone no celular.
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      if (
        !isScrubbing &&
        !isDraggingBrightness &&
        !isDraggingVolume &&
        !showSpeedMenu &&
        !showEpisodeDrawer &&
        !showAudioSubtitleModal
      ) {
        hideTimerRef.current = setTimeout(() => {
          setControlsVisible(false);
        }, 2800);
      }
    }
  }, [
    paused,
    isEffectiveExternal,
    isScrubbing,
    isDraggingBrightness,
    isDraggingVolume,
    showSpeedMenu,
    showEpisodeDrawer,
    showAudioSubtitleModal,
  ]);

  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);
  const handleMouseMoveActivity = useCallback((e: MouseEvent | React.MouseEvent) => {
    if (isTouchDevice) return;
    const nativeEvt = (e as React.MouseEvent).nativeEvent || (e as MouseEvent);
    if ((nativeEvt as any)?.sourceCapabilities?.firesTouchEvents) return;
    const x = e.clientX;
    const y = e.clientY;
    if (lastMousePosRef.current) {
      const dx = Math.abs(x - lastMousePosRef.current.x);
      const dy = Math.abs(y - lastMousePosRef.current.y);
      if (dx < 3 && dy < 3) return;
    }
    lastMousePosRef.current = { x, y };
    handleUserActivity();
  }, [handleUserActivity]);

  useEffect(() => {
    const handleWindowTouch = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (touch) {
        const h = window.innerHeight || 500;
        // Se tocar perto do topo (header) ou da base, acorda os controles do skin
        if (touch.clientY < h * 0.25 || touch.clientY > h * 0.75) {
          handleUserActivity();
        }
      }
    };
    if (!isTouchDevice) {
      window.addEventListener("mousemove", handleMouseMoveActivity, { passive: true });
    }
    window.addEventListener("touchstart", handleWindowTouch, { passive: true });
    return () => {
      window.removeEventListener("mousemove", handleMouseMoveActivity);
      window.removeEventListener("touchstart", handleWindowTouch);
    };
  }, [handleUserActivity, handleMouseMoveActivity]);

  return { handleUserActivity, handleMouseMoveActivity };
}
