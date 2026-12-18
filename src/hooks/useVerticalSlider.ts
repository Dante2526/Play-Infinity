import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type React from "react";

// Slider vertical (brilho/volume) da skin: arraste com coalescência via
// requestAnimationFrame e listeners globais enquanto arrasta. A conversão
// do ratio (0..1) para o valor final fica no chamador via applyRatio,
// preservando quantização/dedupe específicos de brilho e volume.
// Extraído de NetflixPlayerSkin.tsx (Fase 1 da refatoração, sem mudança de comportamento).

interface UseVerticalSliderOptions {
  trackRef: MutableRefObject<HTMLDivElement | null>;
  barRef: MutableRefObject<HTMLDivElement | null>;
  isDragging: boolean;
  setIsDragging: Dispatch<SetStateAction<boolean>>;
  applyRatio: (ratio: number) => void;
}

export function useVerticalSlider({ trackRef, barRef, isDragging, setIsDragging, applyRatio }: UseVerticalSliderOptions) {
  const rafRef = useRef<number | null>(null);
  const pendingPtRef = useRef<{ x: number; y: number } | null>(null);

  const updateFromPoint = useCallback(
    (clientX: number, clientY: number) => {
      const trackEl = trackRef.current || barRef.current;
      if (!trackEl) return;
      const rect = trackEl.getBoundingClientRect();
      let ratio: number;

      if (rect.width > rect.height) {
        // Barra orientada horizontalmente no ecrã (ex: quando o player está sob rotação de 90°)
        ratio = (clientX - rect.left) / Math.max(1, rect.width);
      } else {
        // Barra vertical padrão: rect.bottom é o mínimo (0%) e rect.top é o máximo (100%)
        ratio = (rect.bottom - clientY) / Math.max(1, rect.height);
      }

      applyRatio(ratio);
    },
    [trackRef, barRef, applyRatio]
  );

  const scheduleUpdate = useCallback((clientX: number, clientY: number) => {
    pendingPtRef.current = { x: clientX, y: clientY };
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const pt = pendingPtRef.current;
      if (pt) updateFromPoint(pt.x, pt.y);
    });
  }, [updateFromPoint]);

  const handleMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsDragging(true);
    updateFromPoint(e.clientX, e.clientY);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
    setIsDragging(true);
    if (e.touches[0]) {
      updateFromPoint(e.touches[0].clientX, e.touches[0].clientY);
    }
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isDragging) {
        scheduleUpdate(e.clientX, e.clientY);
      }
    };
    const handleTouchMove = (e: TouchEvent) => {
      if (isDragging && e.touches[0]) {
        if (e.cancelable) e.preventDefault();
        scheduleUpdate(e.touches[0].clientX, e.touches[0].clientY);
      }
    };
    const handleEnd = (e?: MouseEvent | TouchEvent) => {
      if (!isDragging) return;
      // Flush final: o último ponto coalescido no rAF é aplicado já
      // (cleanup cancelava o rAF e o valor final do arraste se perdia).
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      const endPt = e && "changedTouches" in e && e.changedTouches[0]
        ? { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY }
        : e && "clientX" in e
          ? { x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY }
          : pendingPtRef.current;
      pendingPtRef.current = null;
      if (endPt) updateFromPoint(endPt.x, endPt.y);
      setIsDragging(false);
    };
    if (isDragging) {
      window.addEventListener("mousemove", handleMouseMove);
      window.addEventListener("mouseup", handleEnd);
      window.addEventListener("touchmove", handleTouchMove, { passive: false });
      window.addEventListener("touchend", handleEnd);
      window.addEventListener("touchcancel", handleEnd);
    }
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleEnd);
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("touchend", handleEnd);
      window.removeEventListener("touchcancel", handleEnd);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [isDragging, scheduleUpdate, setIsDragging, updateFromPoint]);

  return { updateFromPoint, handleMouseDown, handleTouchStart };
}
