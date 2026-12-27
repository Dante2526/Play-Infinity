// Animação de expandir/recolher e abertura do player (skin Netflix).
//
// Técnica de mercado: FLIP (First, Last, Invert, Play) animando SOMENTE
// transform/opacity via Web Animations API — propriedades de compositor,
// sem layout/paint por frame sobre o iframe de vídeo. Nada de animar
// width/height/top/left/padding (era o `transition-all` do card, que
// forçava layout+paint a cada frame e causava a trava).
//
// O transform é aplicado no container do palco, nunca no iframe: o
// iframe não remonta nem recarrega durante a animação.

export const PLAYER_EXPAND_DURATION_MS = 320;
export const PLAYER_ENTRANCE_DURATION_MS = 260;
export const PLAYER_EXIT_DURATION_MS = 160;
// ease-out expo suave (padrão Material/Apple para expansão de mídia).
export const PLAYER_EXPAND_EASING = "cubic-bezier(0.2, 0, 0, 1)";

export interface FlipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Transform inverso do FLIP: faz o elemento já no layout final (Last)
 * parecer estar no rect anterior (First), com transform-origin top-left.
 * Retorna null quando não há o que animar (rect degenerado ou idêntico).
 */
export function computeFlipInverseTransform(first: FlipRect, last: FlipRect): string | null {
  if (!first.width || !first.height || !last.width || !last.height) return null;
  const dx = first.left - last.left;
  const dy = first.top - last.top;
  const sx = first.width / last.width;
  const sy = first.height / last.height;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.001 && Math.abs(sy - 1) < 0.001) {
    return null;
  }
  return `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function cleanupAnimationStyles(element: HTMLElement): void {
  element.style.willChange = "";
  element.style.transformOrigin = "";
}

/**
 * Anima o elemento do rect anterior até o layout atual (já aplicado).
 * Retorna a Animation ou null (reduced-motion, sem suporte, sem delta).
 * will-change só existe durante a animação; finish/cancel limpam tudo,
 * sem transform residual (fill none + identidade no fim).
 */
export function animateFlipFrom(
  element: HTMLElement,
  first: FlipRect,
  durationMs: number = PLAYER_EXPAND_DURATION_MS,
): Animation | null {
  if (prefersReducedMotion() || typeof element.animate !== "function") return null;
  const last = element.getBoundingClientRect();
  const inverse = computeFlipInverseTransform(first, last);
  if (!inverse) return null;
  element.style.transformOrigin = "top left";
  element.style.willChange = "transform";
  const animation = element.animate(
    [{ transform: inverse }, { transform: "none" }],
    { duration: Math.max(80, durationMs), easing: PLAYER_EXPAND_EASING, fill: "none" },
  );
  const done = () => cleanupAnimationStyles(element);
  animation.addEventListener("finish", done, { once: true });
  animation.addEventListener("cancel", done, { once: true });
  return animation;
}

/** Entrada do modal: scale 0.96 -> 1 + opacity, só compositor. */
export function animatePlayerEntrance(element: HTMLElement): Animation | null {
  if (prefersReducedMotion() || typeof element.animate !== "function") return null;
  element.style.willChange = "transform, opacity";
  const animation = element.animate(
    [
      { transform: "scale(0.96)", opacity: 0 },
      { transform: "none", opacity: 1 },
    ],
    { duration: PLAYER_ENTRANCE_DURATION_MS, easing: PLAYER_EXPAND_EASING, fill: "none" },
  );
  const done = () => {
    element.style.willChange = "";
  };
  animation.addEventListener("finish", done, { once: true });
  animation.addEventListener("cancel", done, { once: true });
  return animation;
}

/** Saída rápida do player: scale 1 -> 0.96 + opacity 1 -> 0, só compositor. */
export function animatePlayerExit(element: HTMLElement): Animation | null {
  if (prefersReducedMotion() || typeof element.animate !== "function") return null;
  element.style.willChange = "transform, opacity";
  const animation = element.animate(
    [
      { transform: "none", opacity: 1 },
      { transform: "scale(0.96)", opacity: 0 },
    ],
    { duration: PLAYER_EXIT_DURATION_MS, easing: "ease-in", fill: "forwards" },
  );
  const done = () => {
    element.style.willChange = "";
  };
  animation.addEventListener("finish", done, { once: true });
  animation.addEventListener("cancel", done, { once: true });
  return animation;
}
