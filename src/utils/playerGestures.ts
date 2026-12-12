// Núcleo puro dos gestos do player (sem React/DOM): zonas, conversão
// deslocamento→valor com reancoragem e acumulador de duplo toque ±10s.
// O hook usePlayerGestures só liga eventos a estas funções; tudo aqui é
// testável em Node (tests/player-gestures.test.cjs).

export type GestureMode = "brightness" | "volume";
export type TapSide = "left" | "right";

export const BRIGHTNESS_MIN = 0.2;
export const BRIGHTNESS_MAX = 1.2;
export const VOLUME_MIN = 0;
export const VOLUME_MAX = 1;
/** Deslocamento mínimo (px) para o arrasto vertical "pegar". */
export const DRAG_ACTIVATION_PX = 12;
/** Movimento máximo (px) para ainda contar como toque. */
export const TAP_MAX_MOVE_PX = 10;
/** Duração máxima (ms) para ainda contar como toque. */
export const TAP_MAX_DURATION_MS = 300;
/** Janela (ms) para o 2º toque contar como duplo toque. */
export const DOUBLE_TAP_WINDOW_MS = 300;
/** Passo de seek do duplo toque (s). */
export const DOUBLE_TAP_SEEK_SECONDS = 10;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Lado visual do toque: esquerda = brilho, direita = volume.
 * Com o vídeo rotacionado por software (isRotated), o lado esquerdo visual
 * corresponde à metade superior física da tela.
 * `x`/`y` relativos ao retângulo do player; `width`/`height` dele.
 */
export function resolveGestureMode(
  x: number,
  y: number,
  width: number,
  height: number,
  isRotated: boolean,
): GestureMode {
  if (isRotated) return y < height / 2 ? "brightness" : "volume";
  return x < width / 2 ? "brightness" : "volume";
}

export function resolveTapSide(x: number, width: number): TapSide {
  return x < width / 2 ? "left" : "right";
}

/**
 * Trecho de arrasto (px) que percorre a faixa inteira do valor.
 * 45% da dimensão relevante, com piso de 220px (sensibilidade histórica).
 */
export function gestureSpan(dimensionPx: number): number {
  return Math.max(220, dimensionPx * 0.45);
}

export interface GestureValueResult {
  /** Valor já limitado à faixa do modo. */
  value: number;
  /** Percentual 0–100 para o HUD. */
  percent: number;
  /**
   * true quando o valor bruto estourou a faixa: o chamador deve reancorar
   * (initial = value, origem = ponto atual) para não criar zona morta ao
   * inverter a direção do dedo.
   */
  saturated: boolean;
}

/**
 * Converte o deslocamento acumulado desde a âncora em valor.
 * deltaPx positivo = dedo para cima (aumenta brilho/volume).
 */
export function computeGestureValue(
  mode: GestureMode,
  initialValue: number,
  deltaPx: number,
  spanPx: number,
): GestureValueResult {
  const ratio = spanPx > 0 ? deltaPx / spanPx : 0;
  if (mode === "brightness") {
    const raw = initialValue + ratio * (BRIGHTNESS_MAX - BRIGHTNESS_MIN);
    const value = clamp(raw, BRIGHTNESS_MIN, BRIGHTNESS_MAX);
    return {
      value,
      percent: Math.round(((value - BRIGHTNESS_MIN) / (BRIGHTNESS_MAX - BRIGHTNESS_MIN)) * 100),
      saturated: raw !== value,
    };
  }
  const raw = initialValue + ratio;
  const value = clamp(raw, VOLUME_MIN, VOLUME_MAX);
  return { value, percent: Math.round(value * 100), saturated: raw !== value };
}

/**
 * Deslocamento útil do arrasto a partir do movimento físico do dedo.
 * Normal: subir o dedo (dy>0) aumenta. Rotacionado: vale o eixo dominante
 * (segurando o aparelho deitado, o movimento principal é em X).
 * dx positivo = dedo para a direita; dy positivo = dedo para cima.
 */
export function gestureDeltaPx(dx: number, dy: number, isRotated: boolean): number {
  if (!isRotated) return dy;
  return Math.abs(dx) > Math.abs(dy) ? dx : dy;
}

/** O movimento já é arrasto vertical (e não toque nem scrub horizontal)? */
export function isVerticalDrag(dx: number, dy: number, isRotated: boolean): boolean {
  const main = Math.abs(gestureDeltaPx(dx, dy, isRotated));
  const cross = isRotated ? Math.min(Math.abs(dx), Math.abs(dy)) : Math.abs(dx);
  return main >= DRAG_ACTIVATION_PX && main >= cross;
}

export function isTap(movePx: number, durationMs: number): boolean {
  return movePx <= TAP_MAX_MOVE_PX && durationMs <= TAP_MAX_DURATION_MS;
}

// ---------------------------------------------------------------------------
// Duplo toque ±10s com acumulação (padrão YouTube): toques repetidos do mesmo
// lado dentro da janela somam (10, 20, 30…); lado oposto reinicia a conta
// naquele lado. O seek é aplicado a cada toque (incremental, responsivo) e o
// feedback mostra o total acumulado.
// ---------------------------------------------------------------------------

export interface DoubleTapResult {
  kind: "pending-single" | "seek";
  side: TapSide;
  /** Passo a aplicar agora (s, com sinal). 0 quando kind=pending-single. */
  stepSeconds: number;
  /** Total acumulado da sequência (s, com sinal) — é o que o HUD mostra. */
  totalSeconds: number;
}

export interface DoubleTapAccumulator {
  /**
   * Registra um toque. O 1º toque retorna pending-single (o chamador agenda
   * o toque simples para daqui a `windowMs`; se vier o 2º, cancela).
   * Do 2º em diante retorna seek com o passo e o total acumulado.
   */
  tap(side: TapSide, nowMs: number): DoubleTapResult;
  /** true se há sequência de seek viva (dentro da janela) em nowMs. */
  isAccumulating(nowMs: number): boolean;
  reset(): void;
}

export function createDoubleTapAccumulator(
  options: { windowMs?: number; stepSeconds?: number } = {},
): DoubleTapAccumulator {
  const windowMs = options.windowMs ?? DOUBLE_TAP_WINDOW_MS;
  const step = options.stepSeconds ?? DOUBLE_TAP_SEEK_SECONDS;
  let lastTapAt = -Infinity;
  let lastSide: TapSide | null = null;
  let total = 0;
  let seeking = false;

  return {
    tap(side, nowMs) {
      const within = nowMs - lastTapAt <= windowMs;
      lastTapAt = nowMs;
      if (!within || lastSide === null) {
        // Toque isolado (ou início de sequência): pode virar simples ou duplo.
        lastSide = side;
        total = 0;
        seeking = false;
        return { kind: "pending-single", side, stepSeconds: 0, totalSeconds: 0 };
      }
      if (side !== lastSide && !seeking) {
        // Lados diferentes sem seek em curso não formam duplo toque:
        // reinicia como toque pendente do novo lado.
        lastSide = side;
        total = 0;
        return { kind: "pending-single", side, stepSeconds: 0, totalSeconds: 0 };
      }
      // Mesmo lado acumula; lado oposto durante a sequência desconta
      // (ex.: -20 acumulado + toque à direita = passo +10, total -10).
      const stepSeconds = side === "right" ? step : -step;
      lastSide = side;
      total = seeking ? total + stepSeconds : stepSeconds;
      seeking = true;
      return { kind: "seek", side, stepSeconds, totalSeconds: total };
    },
    isAccumulating(nowMs) {
      return seeking && nowMs - lastTapAt <= windowMs;
    },
    reset() {
      lastTapAt = -Infinity;
      lastSide = null;
      total = 0;
      seeking = false;
    },
  };
}
