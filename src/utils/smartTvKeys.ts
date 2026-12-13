// Decisões puras de teclado/controle remoto (SmartTV) — testáveis sem DOM.
// O hook useSmartTV coleta o contexto do documento e aplica a decisão;
// a regra de quem é dono de cada tecla mora aqui.
//
// Precedência (uma tecla, um dono):
// - Campo editável / slider focado: o campo é dono (setas, Backspace…).
// - Modal com focus-trap ativo: Escape é do trap.
// - Navegação espacial ativa (TV detectada, foco em controle ou foco TV
//   já estabelecido): setas/Enter são da navegação — e o hook faz
//   stopPropagation para a skin NÃO executar seek/play junto (ação dupla).
// - Fora disso (desktop, foco no player/body): setas/Enter são da skin
//   (seek ±10s, volume, play/pause) e o hook não toca no evento.
// - Voltar (Escape/Back físico): dispara o evento cancelável
//   playinfinity:tv_back uma única vez; history.back() só como fallback
//   explícito quando ninguém tratou (nunca os dois — era a duplicação).

export type RemoteAction = "left" | "up" | "right" | "down" | "enter" | "back" | null;

export interface RemoteKeyLike {
  key: string;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}

/** Classifica a tecla bruta (incl. keyCodes de Tizen/webOS/Android TV). */
export function classifyRemoteKey(e: RemoteKeyLike): RemoteAction {
  const key = e.key || "";
  const code = e.keyCode ?? 0;
  if (key === "ArrowLeft" || code === 37 || code === 21) return "left";
  if (key === "ArrowUp" || code === 38 || code === 19) return "up";
  if (key === "ArrowRight" || code === 39 || code === 22) return "right";
  if (key === "ArrowDown" || code === 40 || code === 20) return "down";
  if (key === "Enter" || code === 13 || code === 23) return "enter";
  if (
    key === "Escape" ||
    key === "GoBack" ||
    key === "Back" ||
    key === "BrowserBack" ||
    code === 10009 || // Tizen Return
    code === 461 || // webOS Back
    code === 4 // Android TV Back
  ) {
    return "back";
  }
  // Backspace como voltar só faz sentido em controle remoto; a decisão de
  // aceitá-lo (só em TV) fica em decideRemoteKey.
  if (key === "Backspace") return "back";
  return null;
}

export interface RemoteKeyContext {
  /** TV detectada por UA/plataforma (não por qualquer tecla apertada). */
  isSmartTV: boolean;
  /** Já existe foco de navegação TV estabelecido ([data-tv-focused]). */
  hasTvFocus: boolean;
  /** Foco atual está num controle focável (botão/link/slider/…). */
  focusOnControl: boolean;
  /** Foco em input/textarea/select/contentEditable. */
  isEditableTarget: boolean;
  /** Foco num input range (setas ajustam o slider nativamente). */
  isRangeTarget: boolean;
  /** Modal com focus-trap GERENCIADO (useFocusTrap) ativo: Escape é dele. */
  trapActive: boolean;
  /** Algum modal (dialog/trap) aberto: setas ficam restritas a ele. */
  trapPresent?: boolean;
  /**
   * Player aberto sem foco em controle: setas/Enter são da skin
   * (seek/volume/play), mesmo em TV. Com foco num controle ou modal
   * aberto, a navegação espacial volta a ser dona.
   */
  playerOpen?: boolean;
}

export type RemoteKeyDecision =
  | { handle: "spatial"; action: "left" | "up" | "right" | "down" | "enter" }
  | { handle: "back" }
  | { handle: "ignore"; reason: string };

/**
 * Decide o dono da tecla. "ignore" = não preventDefault/stopPropagation:
 * o evento segue para a skin/campo/trap, que é o dono legítimo.
 */
export function decideRemoteKey(
  e: RemoteKeyLike,
  ctx: RemoteKeyContext,
): RemoteKeyDecision {
  if (e.ctrlKey || e.metaKey || e.altKey) return { handle: "ignore", reason: "modifier" };
  const action = classifyRemoteKey(e);
  if (!action) return { handle: "ignore", reason: "not-remote-key" };
  if (ctx.isEditableTarget) return { handle: "ignore", reason: "editable-target" };

  if (action === "back") {
    if (e.repeat) return { handle: "ignore", reason: "repeat" };
    // Backspace só é "voltar" em TV; no desktop é tecla de edição.
    if (e.key === "Backspace" && !ctx.isSmartTV && !ctx.hasTvFocus) {
      return { handle: "ignore", reason: "backspace-desktop" };
    }
    // Voltar (Escape ou Back físico) dentro de modal com trap gerenciado:
    // o trap fecha SÓ o overlay (dono único) — disparar tv_back aqui
    // fechava o player inteiro atrás do modal Áudio/drawer/menu.
    if (ctx.trapActive) {
      return { handle: "ignore", reason: "trap-owns-escape" };
    }
    return { handle: "back" };
  }

  if (ctx.isRangeTarget) return { handle: "ignore", reason: "range-target" };

  // Navegação espacial ativa? Modal aberto, foco TV estabelecido, foco num
  // controle (usuário navegando a UI) ou TV fora do player. Dentro do
  // player sem foco em controle, a skin é dona das setas (seek/volume)
  // e do Enter (play/pause) — inclusive em TV.
  const spatialActive =
    !!ctx.trapPresent ||
    ctx.hasTvFocus ||
    ctx.focusOnControl ||
    (ctx.isSmartTV && !ctx.playerOpen);
  if (!spatialActive) return { handle: "ignore", reason: "skin-owns-key" };
  if (action === "enter" && e.repeat) return { handle: "ignore", reason: "repeat" };
  return { handle: "spatial", action };
}

/** Janela anti-duplicação do voltar (Escape+Back do mesmo aperto, etc.). */
export const BACK_DEDUPE_MS = 350;

export function shouldDedupeBack(lastBackAtMs: number, nowMs: number): boolean {
  return nowMs - lastBackAtMs < BACK_DEDUPE_MS;
}
