// Focus-trap reutilizável para modais + regra única de "elemento focável
// de verdade" (usada também pela navegação SmartTV).
//
// O bug clássico: controles do player somem com opacity-0 no CONTAINER, mas
// os botões filhos continuam focáveis — a navegação espacial pousava em
// botão invisível. Por isso a visibilidade é checada na cadeia de ancestrais
// inteira (display/visibility/opacity/aria-hidden/inert/data-tv-hidden),
// não só no próprio elemento.

export interface StyleSnapshot {
  display?: string;
  visibility?: string;
  opacity?: string;
}

export interface AttrSnapshot {
  ariaHidden?: boolean;
  inert?: boolean;
  hidden?: boolean;
  /** data-tv-hidden="true" ou data-no-tv-focus="true" em algum ancestral. */
  tvHidden?: boolean;
}

/**
 * Regra pura: dada a cadeia de estilos/atributos do elemento até a raiz,
 * ele está oculto para fins de foco? Opacity só conta quando é ~0
 * (transição de fade no meio do caminho continua focável).
 */
export function isHiddenByChain(
  styles: ReadonlyArray<StyleSnapshot>,
  attrs: ReadonlyArray<AttrSnapshot> = [],
): boolean {
  for (const s of styles) {
    if (s.display === "none") return true;
    if (s.visibility === "hidden" || s.visibility === "collapse") return true;
    if (s.opacity !== undefined && s.opacity !== "") {
      const opacity = Number.parseFloat(s.opacity);
      if (!Number.isNaN(opacity) && opacity <= 0.01) return true;
    }
  }
  for (const a of attrs) {
    if (a.ariaHidden || a.inert || a.hidden || a.tvHidden) return true;
  }
  return false;
}

/**
 * Classe utilitária esconde de verdade p/ foco? Puro.
 * `hidden` NUNCA conta sozinho: `hidden lg:flex` está visível na TV e
 * display:none real já cai no rect 0. `opacity-0`/`invisible` só contam
 * sem variante que revele (lg:opacity-100, group-hover/focus:opacity-100,
 * lg:visible) — senão seta do hero/header some da navegação na TV antiga.
 */
export function classHidesForFocus(classes: Iterable<string>): boolean {
  const list = Array.from(classes);
  const revealsOpacity = list.some(
    (c) => c.includes(":opacity-") && !c.endsWith(":opacity-0"),
  );
  const revealsVisibility = list.some((c) => c.endsWith(":visible"));
  if (list.includes("opacity-0") && !revealsOpacity) return true;
  if (list.includes("invisible") && !revealsVisibility) return true;
  return false;
}

/** Próximo índice dentro do trap para Tab/Shift+Tab (com wrap). Puro. */
export function resolveTrapIndex(
  currentIndex: number,
  count: number,
  shiftKey: boolean,
): number {
  if (count <= 0) return -1;
  if (currentIndex < 0) return shiftKey ? count - 1 : 0;
  return (currentIndex + (shiftKey ? -1 : 1) + count) % count;
}

export const FOCUSABLE_SELECTOR =
  'button, a[href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"]), [role="button"], [data-tv-focusable="true"]';

/** Elemento visível de verdade (ele + ancestrais) e habilitado. */
export function isFocusableVisible(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return false;
  if (el.getAttribute("tabindex") === "-1") return false;

  // Atalho nativo quando existe (Chrome/Tizen recentes): já considera
  // ancestrais para display/visibility/opacity.
  const checkVisibility = (el as unknown as {
    checkVisibility?: (opts: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean;
  }).checkVisibility;
  if (typeof checkVisibility === "function") {
    try {
      if (!checkVisibility.call(el, { checkOpacity: true, checkVisibilityCSS: true })) return false;
      // checkVisibility já provou display/visibility/opacity da cadeia.
      // Só faltam os atributos que ele não conhece — closest() resolve
      // sem getComputedStyle por ancestral. Sem este atalho, cada seta
      // do controle varria o documento inteiro com computed style em
      // cadeia (o gargalo de navegação no navegador da TV).
      if (
        el.closest(
          '[aria-hidden="true"], [inert], [hidden], [data-tv-hidden="true"], [data-no-tv-focus="true"]',
        )
      ) {
        return false;
      }
      const fastRect = el.getBoundingClientRect();
      return fastRect.width >= 8 && fastRect.height >= 8;
    } catch {
      // cai para a checagem manual abaixo
    }
  }

  // Fallback TV antiga (sem checkVisibility): NADA de getComputedStyle em
  // cadeia — eram milhares de resolucoes por seta. Rect 0 pega display:none;
  // opacity/visibility do app vem de classe utilitaria ou estilo inline,
  // checados andando os ancestrais (barato, sem forcar recalculo de estilo).
  const rect = el.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return false;
  if (
    el.closest(
      '[aria-hidden="true"], [inert], [hidden], [data-tv-hidden="true"], [data-no-tv-focus="true"]',
    )
  ) {
    return false;
  }
  let node: HTMLElement | null = el;
  while (node && node !== document.body) {
    const cls = node.classList;
    if (cls && classHidesForFocus(cls)) {
      return false;
    }
    const inline = node.style;
    if (inline) {
      if (inline.display === "none" || inline.visibility === "hidden" || inline.visibility === "collapse") return false;
      if (inline.opacity !== "" && Number.parseFloat(inline.opacity) <= 0.01) return false;
    }
    node = node.parentElement;
  }
  return true;
}

/** Focáveis visíveis dentro de um container (ou do documento). */
export function getFocusableElements(
  container: ParentNode = document,
  options: { minSize?: number } = {},
): HTMLElement[] {
  const minSize = options.minSize ?? 8;
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.closest(".virtual-remote-container")) return false;
    if (!isFocusableVisible(el)) return false;
    if (minSize > 8) {
      const rect = el.getBoundingClientRect();
      if (rect.width < minSize || rect.height < minSize) return false;
    }
    return true;
  });
}

export interface FocusTrapOptions {
  /** Elemento (ou seletor dentro do container) que recebe o foco inicial. */
  initialFocus?: HTMLElement | string;
  /** Chamado no Escape dentro do trap (fechar o modal). */
  onEscape?: () => void;
  /** Restaurar o foco anterior ao desativar (padrão: true). */
  restoreFocus?: boolean;
}

export interface FocusTrap {
  activate(): void;
  deactivate(): void;
  /** Handler para ligar no onKeyDown do modal ou em listener capture. */
  handleKeyDown(e: KeyboardEvent): boolean;
}

/**
 * Cria um trap para um modal: foco inicial dentro, Tab/Shift+Tab circulando,
 * Escape opcional e restauração do foco ao fechar.
 * Uso típico: const trap = createFocusTrap(ref.current, { onEscape: onClose });
 * useEffect(() => { trap.activate(); return () => trap.deactivate(); }, []);
 * + onKeyDown={trap.handleKeyDown} no container do modal.
 */
// Pilha de traps ativos: com dois modais empilhados, os dois handlers
// capture na window disparavam (Escape fechava os dois, Tab circulava
// nos dois). Só o trap do topo (mais recente) é dono da tecla.
const activeTrapStack: FocusTrap[] = [];

export function createFocusTrap(container: HTMLElement, options: FocusTrapOptions = {}): FocusTrap {
  let previouslyFocused: HTMLElement | null = null;
  let active = false;

  const focusInitial = () => {
    let target: HTMLElement | null = null;
    if (typeof options.initialFocus === "string") {
      target = container.querySelector<HTMLElement>(options.initialFocus);
    } else if (options.initialFocus) {
      target = options.initialFocus;
    }
    if (!target || !container.contains(target) || !isFocusableVisible(target)) {
      // Primário/selecionado só se visível de verdade (foco inicial em
      // elemento oculto = usuário de teclado/TV sem foco aparente).
      const preferred = container.querySelector<HTMLElement>(
        '[data-tv-primary="true"], [aria-checked="true"], [aria-current="true"]',
      );
      target =
        (preferred && isFocusableVisible(preferred) ? preferred : null) ??
        getFocusableElements(container)[0] ??
        null;
    }
    if (target) {
      target.focus({ preventScroll: true });
    } else {
      // Sem focáveis: foca o próprio container para o Escape/Tab funcionarem.
      if (!container.hasAttribute("tabindex")) container.setAttribute("tabindex", "-1");
      container.focus({ preventScroll: true });
    }
  };

  const trap: FocusTrap = {
    activate() {
      if (active) return;
      active = true;
      activeTrapStack.push(trap);
      previouslyFocused = document.activeElement as HTMLElement | null;
      focusInitial();
    },
    deactivate() {
      if (!active) return;
      active = false;
      const i = activeTrapStack.lastIndexOf(trap);
      if (i >= 0) activeTrapStack.splice(i, 1);
      if (
        options.restoreFocus !== false &&
        previouslyFocused &&
        document.contains(previouslyFocused) &&
        // Não restaurar p/ controle que sumiu (opacity-0): foco invisível.
        isFocusableVisible(previouslyFocused)
      ) {
        previouslyFocused.focus({ preventScroll: true });
      }
      previouslyFocused = null;
    },
    handleKeyDown(e: KeyboardEvent): boolean {
      if (!active) return false;
      // Só o trap do topo age (modais empilhados não fecham juntos).
      if (activeTrapStack[activeTrapStack.length - 1] !== trap) return false;
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      const target = e.target as HTMLElement | null;
      const editableTarget =
        !!target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" || target.isContentEditable);
      // Backspace só é "voltar" em contexto TV (mesma regra do
      // smartTvKeys); no desktop, Backspace num modal não fecha nada.
      const backspaceIsBack =
        e.key === "Backspace" && !editableTarget &&
        typeof document !== "undefined" &&
        document.body.classList.contains("is-smart-tv");
      if (
        (e.key === "Escape" || e.key === "BrowserBack" || e.key === "GoBack" || backspaceIsBack) &&
        options.onEscape
      ) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!e.repeat) options.onEscape();
        return true;
      }
      if (e.key !== "Tab") return false;
      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return true;
      }
      const currentIndex = focusables.indexOf(document.activeElement as HTMLElement);
      const next = focusables[resolveTrapIndex(currentIndex, focusables.length, e.shiftKey)];
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      next.focus({ preventScroll: true });
      return true;
    },
  };
  return trap;
}

/**
 * Container do modal aberto mais interno (para restringir a navegação
 * espacial/Tab a ele). Reconhece role=dialog aria-modal e data-focus-trap.
 */
export function findActiveTrapContainer(root: ParentNode = document): HTMLElement | null {
  const candidates = root.querySelectorAll<HTMLElement>(
    '[data-focus-trap="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
  );
  // O último no DOM tende a ser o modal mais interno/recente.
  for (let i = candidates.length - 1; i >= 0; i--) {
    const el = candidates[i];
    if (el.getAttribute("aria-hidden") === "true") continue;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const opacity = Number.parseFloat(style.opacity);
    if (!Number.isNaN(opacity) && opacity <= 0.01) continue;
    return el;
  }
  return null;
}
