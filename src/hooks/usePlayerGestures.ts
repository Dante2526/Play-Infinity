import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type React from "react";
import {
  computeGestureValue,
  createDoubleTapAccumulator,
  gestureDeltaPx,
  gestureSpan,
  isTap,
  isVerticalDrag,
  resolveGestureMode,
  DOUBLE_TAP_WINDOW_MS,
  type GestureMode,
  type TapSide,
} from "../utils/playerGestures";

// Gestos da superfície do player, prontos para ligar na skin:
// - arrasto vertical: esquerda = brilho, direita = volume (com HUD);
// - duplo toque: ±10s acumulando (10, 20, 30…) com HUD de feedback;
// - toque simples distinguível (só dispara se não virar duplo toque).
//
// INTEGRAÇÃO (skin): espalhar `gestureHandlers` no overlay da superfície
// (a div que cobre o vídeo, atrás dos controles) e dar `touch-none`
// (touch-action:none) a ela, senão o navegador rouba o arrasto p/ scroll:
//   const { touchHud, seekHud, gestureHandlers } = usePlayerGestures({
//     isLocked, isRotated, brightness, setBrightness, onBrightnessChange,
//     volume: playerStatus.volume,
//     onVolumeChange: (v) => { sendCommand({type:"SET_VOLUME",volume:v}); ... },
//     onSeekRelative: handleSeekRelative,          // duplo toque ±10s
//     onSingleTap: () => setControlsVisible(v=>!v) // toque simples
//   });
//   <div {...gestureHandlers} className="absolute inset-0 touch-none" />
// Botões/controles dentro da área são ignorados automaticamente
// (button/a/input/[role=button]/[data-no-gesture]).
//
// Os handlers legados handleScreenTouch* continuam existindo (mesmo núcleo),
// mas NÃO ligar os dois conjuntos ao mesmo tempo (dispararia em dobro).

export interface TouchHudState {
  type: GestureMode;
  value: number; // 0–100
}

export interface SeekHudState {
  side: TapSide;
  /** Total acumulado da sequência, com sinal (ex.: +20, -30). */
  totalSeconds: number;
  /** Muda a cada toque — usar como key p/ reiniciar a animação do HUD. */
  nonce: number;
}

interface UsePlayerGesturesOptions {
  isLocked: boolean;
  isRotated: boolean;
  brightness: number;
  setBrightness: Dispatch<SetStateAction<number>>;
  onBrightnessChange?: (brightness: number) => void;
  volume: number;
  onVolumeChange: (volume: number) => void;
  /** Duplo toque: recebe o passo incremental (±10s) a cada toque. */
  onSeekRelative?: (seconds: number) => void;
  /** Toque simples confirmado (não virou duplo toque nem arrasto). */
  onSingleTap?: (side: TapSide) => void;
  /**
   * Atraso do toque simples para distinguir do duplo. Padrão: janela do
   * duplo toque (300ms) quando há onSeekRelative; 0 (imediato) sem ele.
   * 0 com onSeekRelative = simples dispara na hora E o duplo busca depois.
   */
  singleTapDelayMs?: number;
  /** Aceitar mouse além de touch/caneta (padrão: só touch/caneta). */
  allowMouse?: boolean;
}

interface ActiveGesture {
  pointerId: number;
  startX: number;
  startY: number;
  startAt: number;
  /** Retângulo cacheado no pointerdown — nada de getBoundingClientRect por evento. */
  rect: { left: number; top: number; width: number; height: number };
  mode: GestureMode;
  dragging: boolean;
  cancelled: boolean;
  anchorX: number;
  anchorY: number;
  initialBrightness: number;
  initialVolume: number;
  latestX: number;
  latestY: number;
}

const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, [role="button"], [data-no-gesture]';

export function usePlayerGestures(options: UsePlayerGesturesOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [touchHud, setTouchHud] = useState<TouchHudState | null>(null);
  const [seekHud, setSeekHud] = useState<SeekHudState | null>(null);

  const gestureRef = useRef<ActiveGesture | null>(null);
  const rafRef = useRef<number | null>(null);
  const touchHudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekHudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const doubleTapRef = useRef(createDoubleTapAccumulator());
  const seekNonceRef = useRef(0);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (touchHudTimerRef.current) clearTimeout(touchHudTimerRef.current);
      if (seekHudTimerRef.current) clearTimeout(seekHudTimerRef.current);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    },
    [],
  );

  const scheduleHudFade = useCallback(() => {
    if (touchHudTimerRef.current) clearTimeout(touchHudTimerRef.current);
    touchHudTimerRef.current = setTimeout(() => setTouchHud(null), 1200);
  }, []);

  // Aplica o ponto mais recente (chamado no máximo 1x por frame via rAF).
  const applyMove = useCallback(() => {
    rafRef.current = null;
    const g = gestureRef.current;
    if (!g || g.cancelled) return;
    const { isLocked, isRotated, setBrightness, onBrightnessChange, onVolumeChange } = optionsRef.current;
    if (isLocked) return;

    const dx = g.latestX - g.startX;
    const dy = g.startY - g.latestY; // positivo = dedo subindo

    if (!g.dragging) {
      if (isVerticalDrag(dx, dy, isRotated)) {
        g.dragging = true;
        g.anchorX = g.latestX;
        g.anchorY = g.latestY;
        g.initialBrightness = optionsRef.current.brightness;
        g.initialVolume = optionsRef.current.volume;
      } else if (Math.max(Math.abs(dx), Math.abs(dy)) >= 24) {
        // Movimento dominante fora do eixo do gesto (ex.: scrub horizontal):
        // cancela para não brigar com quem for dono dele.
        g.cancelled = true;
        return;
      } else {
        return;
      }
    }

    const delta = gestureDeltaPx(g.latestX - g.anchorX, g.anchorY - g.latestY, isRotated);
    const span = gestureSpan(isRotated ? g.rect.width : g.rect.height);
    const initial = g.mode === "brightness" ? g.initialBrightness : g.initialVolume;
    const { value, percent, saturated } = computeGestureValue(g.mode, initial, delta, span);

    if (touchHudTimerRef.current) clearTimeout(touchHudTimerRef.current);
    if (g.mode === "brightness") {
      setBrightness(value);
      onBrightnessChange?.(value);
    } else {
      onVolumeChange(value);
    }
    setTouchHud({ type: g.mode, value: percent });

    if (saturated) {
      // Reancora nos limites: inverter o dedo responde sem zona morta.
      if (g.mode === "brightness") g.initialBrightness = value;
      else g.initialVolume = value;
      g.anchorX = g.latestX;
      g.anchorY = g.latestY;
    }
  }, []);

  const queueMove = useCallback(() => {
    if (rafRef.current === null) rafRef.current = requestAnimationFrame(applyMove);
  }, [applyMove]);

  const beginGesture = useCallback(
    (pointerId: number, clientX: number, clientY: number, rect: ActiveGesture["rect"]) => {
      const { isLocked, isRotated } = optionsRef.current;
      if (isLocked || gestureRef.current) return false;
      gestureRef.current = {
        pointerId,
        startX: clientX,
        startY: clientY,
        startAt: performance.now(),
        rect,
        mode: resolveGestureMode(clientX - rect.left, clientY - rect.top, rect.width, rect.height, isRotated),
        dragging: false,
        cancelled: false,
        anchorX: clientX,
        anchorY: clientY,
        initialBrightness: optionsRef.current.brightness,
        initialVolume: optionsRef.current.volume,
        latestX: clientX,
        latestY: clientY,
      };
      return true;
    },
    [],
  );

  const finishGesture = useCallback(
    (clientX: number, clientY: number, cancelled: boolean) => {
      const g = gestureRef.current;
      if (!g) return;
      gestureRef.current = null;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      const opts = optionsRef.current;
      if (cancelled || g.cancelled || opts.isLocked) {
        if (g.dragging) scheduleHudFade();
        return;
      }
      if (g.dragging) {
        // Aplica o ponto final que o rAF ainda não processou.
        g.latestX = clientX;
        g.latestY = clientY;
        gestureRef.current = g;
        applyMove();
        gestureRef.current = null;
        scheduleHudFade();
        return;
      }

      const movePx = Math.hypot(clientX - g.startX, clientY - g.startY);
      if (!isTap(movePx, performance.now() - g.startAt)) return;

      const side: TapSide = g.mode === "brightness" ? "left" : "right";
      const result = doubleTapRef.current.tap(side, performance.now());

      if (result.kind === "seek") {
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        opts.onSeekRelative?.(result.stepSeconds);
        seekNonceRef.current += 1;
        setSeekHud({ side: result.side, totalSeconds: result.totalSeconds, nonce: seekNonceRef.current });
        if (seekHudTimerRef.current) clearTimeout(seekHudTimerRef.current);
        seekHudTimerRef.current = setTimeout(() => setSeekHud(null), 700);
        return;
      }

      // Toque pendente: só confirma como simples se o duplo não vier.
      const delay = opts.singleTapDelayMs ?? (opts.onSeekRelative ? DOUBLE_TAP_WINDOW_MS : 0);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      if (delay <= 0) {
        opts.onSingleTap?.(side);
      } else {
        singleTapTimerRef.current = setTimeout(() => {
          singleTapTimerRef.current = null;
          optionsRef.current.onSingleTap?.(side);
        }, delay);
      }
    },
    [applyMove, scheduleHudFade],
  );

  // --- Handlers pointer (caminho recomendado: touch + caneta unificados) ---
  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!e.isPrimary) return;
      if (e.pointerType === "mouse" && !optionsRef.current.allowMouse) return;
      if ((e.target as Element).closest?.(INTERACTIVE_SELECTOR)) return;
      const r = e.currentTarget.getBoundingClientRect();
      if (beginGesture(e.pointerId, e.clientX, e.clientY, r)) {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // captura é otimização; sem ela o gesto segue pelos eventos normais
        }
      }
    },
    [beginGesture],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const g = gestureRef.current;
      if (!g || g.pointerId !== e.pointerId) return;
      g.latestX = e.clientX;
      g.latestY = e.clientY;
      queueMove();
    },
    [queueMove],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (gestureRef.current?.pointerId !== e.pointerId) return;
      finishGesture(e.clientX, e.clientY, false);
    },
    [finishGesture],
  );

  const onPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (gestureRef.current?.pointerId !== e.pointerId) return;
      finishGesture(e.clientX, e.clientY, true);
    },
    [finishGesture],
  );

  const gestureHandlers = { onPointerDown, onPointerMove, onPointerUp, onPointerCancel };

  // --- Handlers touch legados (compatibilidade; não ligar junto dos pointer) ---
  const handleScreenTouchStart = useCallback(
    (e: React.TouchEvent<HTMLElement>) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      const r = e.currentTarget.getBoundingClientRect();
      beginGesture(t.identifier, t.clientX, t.clientY, r);
    },
    [beginGesture],
  );

  const handleScreenTouchMove = useCallback(
    (e: React.TouchEvent<HTMLElement>) => {
      const g = gestureRef.current;
      if (!g || e.touches.length !== 1) return;
      if (e.cancelable) e.preventDefault();
      const t = e.touches[0];
      g.latestX = t.clientX;
      g.latestY = t.clientY;
      queueMove();
    },
    [queueMove],
  );

  const handleScreenTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLElement>) => {
      const t = e.changedTouches[0];
      if (!t) return;
      finishGesture(t.clientX, t.clientY, e.type === "touchcancel");
    },
    [finishGesture],
  );

  return {
    touchHud,
    seekHud,
    gestureHandlers,
    handleScreenTouchStart,
    handleScreenTouchMove,
    handleScreenTouchEnd,
  };
}
