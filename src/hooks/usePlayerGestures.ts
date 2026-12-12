import { useState, useRef, type Dispatch, type SetStateAction } from "react";
import type React from "react";

// Gestos touch verticais da skin (esquerda = brilho, direita = volume),
// com HUD transitório e reancoragem sem zona morta nos limites.
// Extraído de NetflixPlayerSkin.tsx (Fase 2 da refatoração, sem mudança de
// comportamento). O volume sai via onVolumeChange (sendCommand + status
// otimista ficam na skin, donos do protocolo postMessage).

interface UsePlayerGesturesOptions {
  isLocked: boolean;
  isRotated: boolean;
  brightness: number;
  setBrightness: Dispatch<SetStateAction<number>>;
  onBrightnessChange?: (brightness: number) => void;
  volume: number;
  onVolumeChange: (volume: number) => void;
}

export function usePlayerGestures({
  isLocked,
  isRotated,
  brightness,
  setBrightness,
  onBrightnessChange,
  volume,
  onVolumeChange,
}: UsePlayerGesturesOptions) {
  // Gestos Touch Mobile Verticais (Esquerda = Brilho, Direita = Volume)
  const touchStartYRef = useRef<number | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const touchModeRef = useRef<"brightness" | "volume" | null>(null);
  const initialBrightnessRef = useRef<number>(1.0);
  const initialVolumeRef = useRef<number>(1.0);
  const [touchHud, setTouchHud] = useState<{ type: "brightness" | "volume"; value: number } | null>(null);
  const touchHudTimerRef = useRef<NodeJS.Timeout | null>(null);

  const handleScreenTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1 || isLocked) return;
    const t = e.touches[0];
    touchStartXRef.current = t.clientX;
    touchStartYRef.current = t.clientY;
    initialBrightnessRef.current = brightness;
    initialVolumeRef.current = volume;

    // Detecta o lado esquerdo visual da tela:
    // Se isRotated = true, o lado esquerdo visual do vídeo corresponde à metade superior do celular físico
    const isBrightnessZone = isRotated
      ? t.clientY < (window.innerHeight || 600) / 2
      : t.clientX < (window.innerWidth || 600) / 2;

    touchModeRef.current = isBrightnessZone ? "brightness" : "volume";
  };

  const handleScreenTouchMove = (e: React.TouchEvent) => {
    if (!touchModeRef.current || touchStartYRef.current === null || isLocked) return;
    if (e.cancelable) e.preventDefault();
    const t = e.touches[0];

    // Deslocamento vertical físico: positivo = dedo movendo PARA CIMA na tela do celular
    const dy = touchStartYRef.current - t.clientY;
    // Deslocamento horizontal físico: positivo = dedo movendo PARA A DIREITA na tela do celular
    const dx = t.clientX - (touchStartXRef.current ?? t.clientX);

    let delta = 0;
    if (isRotated) {
      // Quando o vídeo está rotacionado por software em 90°:
      // Se o usuário estiver segurando o aparelho na horizontal virado na mão, o movimento principal é em X:
      if (Math.abs(dx) > Math.abs(dy)) {
        delta = dx;
      } else {
        // Se estiver segurando o celular na vertical física normal, mover para cima é no eixo Y:
        delta = dy;
      }
    } else {
      // Orientação normal (seja celular em pé ou deitado nativamente em paisagem):
      // Mover o dedo PARA CIMA na tela física SEMPRE tem dy > 0 e AUMENTA o brilho
      delta = dy;
    }

    if (Math.abs(delta) < 4) return; // Sensibilidade ágil (limiar mínimo de 4px)

    const screenDimension = isRotated ? (window.innerWidth || 600) : (window.innerHeight || 400);
    const effectiveSpan = Math.max(220, screenDimension * 0.45);
    const deltaRatio = delta / effectiveSpan;

    if (touchHudTimerRef.current) clearTimeout(touchHudTimerRef.current);

    if (touchModeRef.current === "brightness") {
      const rawB = initialBrightnessRef.current + deltaRatio * 1.0;
      const newB = Math.max(0.2, Math.min(1.2, rawB));
      setBrightness(newB);
      if (onBrightnessChange) onBrightnessChange(newB);
      const pct = Math.round(Math.max(0, Math.min(1, (newB - 0.2) / 1.0)) * 100);
      setTouchHud({ type: "brightness", value: pct });

      // Ancoragem dinâmica sem zona morta: ao atingir 0% ou 100%, reancora
      // para que qualquer movimento na direção oposta responda imediatamente
      if (rawB > 1.2) {
        initialBrightnessRef.current = 1.2;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      } else if (rawB < 0.2) {
        initialBrightnessRef.current = 0.2;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      }
    } else if (touchModeRef.current === "volume") {
      const rawV = initialVolumeRef.current + deltaRatio;
      const newV = Math.max(0, Math.min(1, rawV));
      onVolumeChange(newV);
      const pct = Math.round(newV * 100);
      setTouchHud({ type: "volume", value: pct });

      if (rawV > 1) {
        initialVolumeRef.current = 1;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      } else if (rawV < 0) {
        initialVolumeRef.current = 0;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      }
    }
  };

  const handleScreenTouchEnd = () => {
    touchStartYRef.current = null;
    touchStartXRef.current = null;
    touchModeRef.current = null;
    if (touchHudTimerRef.current) clearTimeout(touchHudTimerRef.current);
    touchHudTimerRef.current = setTimeout(() => {
      setTouchHud(null);
    }, 1200);
  };

  return { touchHud, handleScreenTouchStart, handleScreenTouchMove, handleScreenTouchEnd };
}
