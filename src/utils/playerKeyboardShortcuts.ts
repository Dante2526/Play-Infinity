// Atalhos de teclado do player como função pura testável.
// A skin chama resolvePlayerShortcut(e, contexto) e executa a ação; quem
// decide precedência com a navegação SmartTV é o chamador (ver useSmartTV:
// seta interceptada pela navegação espacial nunca chega aqui porque o
// listener capture faz stopPropagation).
// Teclas de mídia (key + keyCode Android + repeat) vêm do resolvedor
// compartilhado com o Live (utils/smartTvKeys.resolveMediaKey).
import { resolveMediaKey, resolveVolumeKey } from "./smartTvKeys";

export type PlayerShortcutAction =
  | { type: "toggle-play" }
  | { type: "play" }
  | { type: "pause" }
  | { type: "seek-relative"; seconds: number }
  | { type: "seek-percent"; percent: number }
  | { type: "volume-delta"; delta: number; viaVolumeKey?: boolean }
  | { type: "toggle-mute"; viaVolumeKey?: boolean }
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
  /** keyCode Android/TV (85/126/127/90/89/87/88) quando key é "Unidentified". */
  keyCode?: number;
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

  // Tecla física de volume/mudo do controle da TV: viaVolumeKey
  // marca p/ a skin NÃO preventDefault — o ganho da TV continua
  // mandando, o elemento/slider só acompanha (e desmuta autoplay
  // mudo, que o rocker sozinho não desmuta). Antes caía em null:
  // só o slider lateral mexia no volume do elemento.
  const volumeKey = resolveVolumeKey(e);
  if (volumeKey === "volume-up") return { type: "volume-delta", delta: VOLUME_STEP, viaVolumeKey: true };
  if (volumeKey === "volume-down") return { type: "volume-delta", delta: -VOLUME_STEP, viaVolumeKey: true };
  if (volumeKey === "volume-mute") return { type: "toggle-mute", viaVolumeKey: true };

  // Teclas de mídia do controle (mesmo resolvedor do Live): play/pause
  // idempotentes, FF/RW = seek ±10s (repetem como as setas), track
  // next/previous = episódio seguinte/anterior (segurado NÃO pula
  // vários episódios). O gate por nome/código evita chamar o
  // resolvedor p/ tecla comum.
  if (
    key.startsWith("media") || key === "play" || key === "pause" ||
    [85, 87, 88, 89, 90, 126, 127].includes(e.keyCode ?? 0)
  ) {
    const media = resolveMediaKey(e);
    if (!media) return null;
    switch (media) {
      case "toggle-play": return { type: "toggle-play" };
      case "play": return { type: "play" };
      case "pause": return { type: "pause" };
      case "fast-forward": return { type: "seek-relative", seconds: SEEK_STEP_SECONDS };
      case "rewind": return { type: "seek-relative", seconds: -SEEK_STEP_SECONDS };
      case "track-next":
        return !e.repeat && context.isSeries ? { type: "next-episode" } : null;
      case "track-previous":
        return !e.repeat && context.isSeries ? { type: "previous-episode" } : null;
    }
  }

  // Tecla SEGURADA (repeat): só ações contínuas repetem (seek/volume/
  // velocidade/quadro). Toggle segurado alternava play/pause/mudo/
  // fullscreen em loop e o estado final era loteria.
  if (
    e.repeat &&
    !["arrowleft", "arrowright", "arrowup", "arrowdown", "j", "l",
      "<", ">", ",", "."].includes(key)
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
      return { type: "toggle-play" };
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
