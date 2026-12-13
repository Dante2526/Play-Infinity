import { useEffect, useRef } from "react";
import { registerBackInterceptor } from "../utils/playerShellState";

/**
 * Dono temporário do botão voltar (Android/TV) enquanto `active`:
 * voltar fecha SÓ este sub-modal/painel, nunca o player atrás dele.
 * LIFO via registerBackInterceptor — o overlay aberto por último
 * consome primeiro. O callback mais recente é usado sem re-registrar
 * (re-registrar mudaria a ordem da pilha a cada render).
 */
export function useBackInterceptor(active: boolean, onBack: () => void) {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (!active) return;
    return registerBackInterceptor(() => {
      onBackRef.current();
      return true;
    });
  }, [active]);
}
