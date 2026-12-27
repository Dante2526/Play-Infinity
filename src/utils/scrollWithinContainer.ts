// Rolar um item até a vista SEM rolar a página/player junto.
//
// `el.scrollIntoView()` rola TODOS os ancestrais roláveis, incluindo o
// documento. Dentro do player (fullscreen no documentElement), abrir o
// drawer de episódios com o episódio atual perto do fim da lista fazia
// o navegador rolar o documento pra "centrar" o botão — o palco subia
// e sobrava uma faixa preta embaixo dos controles (print do Near,
// 2026-12-26, Dexter E9). Aqui só o container rolável mais próximo do
// item se move; nenhum ancestral além dele é tocado.

export type ScrollAlign = "center" | "nearest" | "start" | "end";

export interface AxisScrollInput {
  /** Início do container no viewport (top ou left do rect). */
  containerStart: number;
  /** Tamanho visível do container no eixo (clientHeight/clientWidth). */
  containerSize: number;
  /** Início do item no viewport. */
  itemStart: number;
  /** Tamanho do item no eixo. */
  itemSize: number;
  align: ScrollAlign;
}

/**
 * Delta a somar no scrollTop/scrollLeft do container pra alinhar o
 * item. Puro/testável. "nearest" não move se o item já está inteiro
 * visível; item maior que o container alinha pelo início.
 */
export function containerScrollDelta({
  containerStart,
  containerSize,
  itemStart,
  itemSize,
  align,
}: AxisScrollInput): number {
  if (!(containerSize > 0) || !(itemSize >= 0)) return 0;
  const rel = itemStart - containerStart;
  switch (align) {
    case "start":
      return rel;
    case "end":
      return rel + itemSize - containerSize;
    case "center":
      return rel - (containerSize - itemSize) / 2;
    case "nearest":
    default:
      if (itemSize >= containerSize) return rel;
      if (rel < 0) return rel;
      if (rel + itemSize > containerSize) return rel + itemSize - containerSize;
      return 0;
  }
}

function isScrollableAxis(el: HTMLElement, axis: "y" | "x"): boolean {
  const style = window.getComputedStyle(el);
  const overflow = axis === "y" ? style.overflowY : style.overflowX;
  if (overflow !== "auto" && overflow !== "scroll") return false;
  return axis === "y"
    ? el.scrollHeight > el.clientHeight
    : el.scrollWidth > el.clientWidth;
}

/** Container rolável mais próximo (nunca o documento/html/body). */
export function findScrollContainer(
  el: HTMLElement,
  axis: "y" | "x",
): HTMLElement | null {
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    if (isScrollableAxis(node, axis)) return node;
    node = node.parentElement;
  }
  return null;
}

export interface ScrollWithinOptions {
  block?: ScrollAlign;
  inline?: ScrollAlign;
  behavior?: ScrollBehavior;
}

/**
 * Equivalente contido do scrollIntoView: move só o container rolável
 * mais próximo em cada eixo pedido. Sem container, não faz nada —
 * nunca rola a página/player por baixo de um overlay.
 */
export function scrollWithinContainer(
  el: HTMLElement | null | undefined,
  options: ScrollWithinOptions = {},
): boolean {
  if (!el || typeof window === "undefined") return false;
  const { block, inline, behavior } = options;
  let moved = false;
  const rect = el.getBoundingClientRect();

  if (block) {
    const container = findScrollContainer(el, "y");
    if (container) {
      const cRect = container.getBoundingClientRect();
      const delta = containerScrollDelta({
        containerStart: cRect.top,
        containerSize: container.clientHeight,
        itemStart: rect.top,
        itemSize: rect.height,
        align: block,
      });
      if (delta !== 0) {
        container.scrollTo({ top: container.scrollTop + delta, behavior });
        moved = true;
      }
    }
  }
  if (inline) {
    const container = findScrollContainer(el, "x");
    if (container) {
      const cRect = container.getBoundingClientRect();
      const delta = containerScrollDelta({
        containerStart: cRect.left,
        containerSize: container.clientWidth,
        itemStart: rect.left,
        itemSize: rect.width,
        align: inline,
      });
      if (delta !== 0) {
        container.scrollTo({ left: container.scrollLeft + delta, behavior });
        moved = true;
      }
    }
  }
  return moved;
}
