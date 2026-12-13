// Atalhos de teclado do player como função pura testável.
// A skin chama resolvePlayerShortcut(e, contexto) e executa a ação; quem
// decide precedência com a navegação SmartTV é o chamador (ver useSmartTV:
// seta interceptada pela navegação espacial nunca chega aqui porque o
// listener capture faz stopPropagation).

export type PlayerShortcutAction =
  | { type: "toggle-play" }
  | { type: "play" }
  | { type: "pause" }
  | { type: "seek-relative"; seconds: number }
  | { type: "seek-percent"; percent: number }
  | { type: "volume-delta"; delta: number }
  | { type: "toggle-mute" }
  | { type: "toggle-fullscreen" }
  | { type: "toggle-subtitles" }
  | { type: "toggle-help" }
  | { type: "next-episode" }
  | { type: "previous-episode" }
  | { type: "skip-intro" }
  | { type: "speed-delta"; delta: number }
  | { type: "frame-step"; frames: number };

export interface ShortcutEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
}

export interface ShortcutContext {
  /** Foco em input/textarea/select/contentEditable: nunca sequestrar. */
  isEditableTarget?: boolean;
  isSeries?: boolean;
}

export const SEEK_STEP_SECONDS = 10;
export const SEEK_STEP_SHIFT_SECONDS = 30;
export const VOLUME_STEP = 0.1;

/**
 * Mapeia a tecla para uma ação do player, ou null se não for atalho.
 * Nunca sequestra Ctrl/Cmd/Alt (atalhos do navegador/sistema).
 * Shift só é aceito onde faz parte do atalho (?, <, >, setas ±30s).
 */
export function resolvePlayerShortcut(
  e: ShortcutEventLike,
  context: ShortcutContext = {},
): PlayerShortcutAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (context.isEditableTarget) return null;

  const key = (e.key || "").toLowerCase();

  // Tecla SEGURADA (repeat): só ações contínuas repetem (seek/volume/
  // velocidade/quadro). Toggle segurado alternava play/pause/mudo/
  // fullscreen em loop e o estado final era loteria.
  if (
    e.repeat &&
    !["arrowleft", "arrowright", "arrowup", "arrowdown", "j", "l",
      "mediafastforward", "mediarewind", "<", ">", ",", "."].includes(key)
  ) {
    return null;
  }

  // Números 0–9: saltar para 0%, 10%, …, 90% (padrão YouTube).
  if (/^[0-9]$/.test(key)) {
    return { type: "seek-percent", percent: Number(key) * 10 };
  }

  switch (key) {
    case " ":
    case "k":
    case "mediaplaypause":
      return { type: "toggle-play" };
    case "mediaplay":
    case "play":
      return { type: "play" };
    case "mediapause":
    case "pause":
      return { type: "pause" };
    case "arrowleft":
      return { type: "seek-relative", seconds: e.shiftKey ? -SEEK_STEP_SHIFT_SECONDS : -SEEK_STEP_SECONDS };
    case "arrowright":
      return { type: "seek-relative", seconds: e.shiftKey ? SEEK_STEP_SHIFT_SECONDS : SEEK_STEP_SECONDS };
    case "arrowup":
      return { type: "volume-delta", delta: VOLUME_STEP };
    case "arrowdown":
      return { type: "volume-delta", delta: -VOLUME_STEP };
    case "j":
      return { type: "seek-relative", seconds: -SEEK_STEP_SECONDS };
    case "l":
      return { type: "seek-relative", seconds: SEEK_STEP_SECONDS };
    case "mediafastforward":
      return { type: "seek-relative", seconds: SEEK_STEP_SECONDS };
    case "mediarewind":
      return { type: "seek-relative", seconds: -SEEK_STEP_SECONDS };
    case "m":
      return { type: "toggle-mute" };
    case "f":
      return { type: "toggle-fullscreen" };
    case "c":
      return { type: "toggle-subtitles" };
    case "?":
      return { type: "toggle-help" };
    case "n":
      return context.isSeries ? { type: "next-episode" } : null;
    case "p":
      return context.isSeries ? { type: "previous-episode" } : null;
    case "s":
      return { type: "skip-intro" };
    case "<":
    case ",":
      // "," sozinho é frame anterior no YouTube; com Shift vira "<" (velocidade).
      return e.shiftKey || key === "<"
        ? { type: "speed-delta", delta: -0.25 }
        : { type: "frame-step", frames: -1 };
    case ">":
    case ".":
      return e.shiftKey || key === ">"
        ? { type: "speed-delta", delta: 0.25 }
        : { type: "frame-step", frames: 1 };
    default:
      return null;
  }
}

/** true se o alvo do evento é campo editável (não sequestrar teclas). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = (el.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** Lista para o overlay de ajuda (tecla "?"). */
export const PLAYER_SHORTCUTS_HELP: ReadonlyArray<{ keys: string; label: string }> = [
  { keys: "Espaço / K", label: "Reproduzir / pausar" },
  { keys: "← / →", label: "Voltar / avançar 10s (Shift: 30s)" },
  { keys: "J / L", label: "Voltar / avançar 10s" },
  { keys: "↑ / ↓", label: "Volume" },
  { keys: "0–9", label: "Saltar para 0%–90% do vídeo" },
  { keys: "M", label: "Mudo" },
  { keys: "C", label: "Legendas" },
  { keys: "F", label: "Tela cheia" },
  { keys: "S", label: "Pular abertura" },
  { keys: "N / P", label: "Próximo / episódio anterior" },
  { keys: "< / >", label: "Velocidade de reprodução" },
  { keys: ", / .", label: "Quadro anterior / seguinte (pausado)" },
  { keys: "?", label: "Esta ajuda" },
];
