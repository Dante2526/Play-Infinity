import { useEffect, useRef, type RefObject } from "react";
import { createFocusTrap, type FocusTrapOptions } from "../utils/focusTrap";
import { registerBackInterceptor } from "../utils/playerShellState";

/**
 * Liga um focus-trap ao container do modal enquanto `active`:
 * foco inicial dentro, Tab/Shift+Tab circulando, Escape via onEscape e
 * restauração do foco anterior ao fechar/desmontar.
 *
 * Uso:
 *   const modalRef = useRef<HTMLDivElement>(null);
 *   useFocusTrap(modalRef, { active: isOpen, onEscape: onClose });
 *   <div ref={modalRef} role="dialog" aria-modal="true">…</div>
 *
 * O role/aria-modal também faz a navegação SmartTV restringir as setas
 * a este container (ver useSmartTV/findActiveTrapContainer).
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  options: FocusTrapOptions & { active?: boolean } = {},
) {
  const { active = true, onEscape, initialFocus, restoreFocus } = options;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!active || !containerRef.current) return;
    // Marca o container: useSmartTV reconhece o trap gerenciado e não
    // disputa Escape/Tab com ele (dono único por tecla).
    containerRef.current.setAttribute("data-focus-trap-managed", "true");
    const trap = createFocusTrap(containerRef.current, {
      initialFocus,
      restoreFocus,
      onEscape: () => onEscapeRef.current?.(),
    });
    trap.activate();
    // Capture: o Tab/Escape do trap vence handlers bubble da skin/modal.
    const handler = (e: KeyboardEvent) => trap.handleKeyDown(e);
    window.addEventListener("keydown", handler, { capture: true });
    // Voltar Android/TV (evento, não tecla): fecha SÓ este overlay,
    // nunca o player/fullscreen atrás dele — mesmo dono do Escape.
    const unregisterBack = onEscapeRef.current
      ? registerBackInterceptor(() => {
          onEscapeRef.current?.();
          return true;
        })
      : () => {};
    return () => {
      unregisterBack();
      window.removeEventListener("keydown", handler, { capture: true });
      containerRef.current?.removeAttribute("data-focus-trap-managed");
      trap.deactivate();
    };
    // initialFocus/restoreFocus são lidos na ativação; trocar não reativa.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, containerRef]);
}
