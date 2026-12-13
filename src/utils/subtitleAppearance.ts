// Preferências de aparência da legenda (tamanho/fundo), persistentes.
// Fonte única: AudioSubtitleModal edita via SubtitleAppearanceControls;
// a skin lê com useSubtitleAppearance e aplica subtitleAppearanceStyle()
// no overlay do cue. Mudança avisa na hora via CustomEvent (mesma aba)
// e o evento "storage" cobre outras abas.
import type React from "react";

export type SubtitleFontSize = "small" | "medium" | "large" | "xlarge" | "xxlarge";
export type SubtitleBackground = "none" | "translucent" | "solid";

export interface SubtitleAppearance {
  fontSize: SubtitleFontSize;
  background: SubtitleBackground;
}

export const SUBTITLE_APPEARANCE_STORAGE_KEY = "playinfinity_subtitle_appearance";
export const SUBTITLE_APPEARANCE_EVENT = "playinfinity:subtitle-appearance";

export const DEFAULT_SUBTITLE_APPEARANCE: SubtitleAppearance = {
  fontSize: "medium",
  background: "none",
};

const FONT_SIZES: SubtitleFontSize[] = ["small", "medium", "large", "xlarge", "xxlarge"];
const BACKGROUNDS: SubtitleBackground[] = ["none", "translucent", "solid"];

/** Aceita qualquer lixo (storage antigo/editado) e devolve prefs válidas. */
export function sanitizeSubtitleAppearance(raw: unknown): SubtitleAppearance {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    fontSize: FONT_SIZES.includes(obj.fontSize as SubtitleFontSize)
      ? (obj.fontSize as SubtitleFontSize)
      : DEFAULT_SUBTITLE_APPEARANCE.fontSize,
    background: BACKGROUNDS.includes(obj.background as SubtitleBackground)
      ? (obj.background as SubtitleBackground)
      : DEFAULT_SUBTITLE_APPEARANCE.background,
  };
}

export function loadSubtitleAppearance(): SubtitleAppearance {
  try {
    const raw = localStorage.getItem(SUBTITLE_APPEARANCE_STORAGE_KEY);
    return sanitizeSubtitleAppearance(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_SUBTITLE_APPEARANCE };
  }
}

export function saveSubtitleAppearance(prefs: SubtitleAppearance): SubtitleAppearance {
  const clean = sanitizeSubtitleAppearance(prefs);
  try {
    localStorage.setItem(SUBTITLE_APPEARANCE_STORAGE_KEY, JSON.stringify(clean));
  } catch {}
  try {
    window.dispatchEvent(
      new CustomEvent<SubtitleAppearance>(SUBTITLE_APPEARANCE_EVENT, { detail: clean }),
    );
  } catch {}
  return clean;
}

const FONT_SIZE_CSS: Record<SubtitleFontSize, string> = {
  small: "clamp(14px, 2.2vw, 22px)",
  medium: "clamp(18px, 3vw, 32px)",
  large: "clamp(22px, 3.8vw, 42px)",
  xlarge: "clamp(26px, 4.6vw, 52px)",
  // Legenda bem grande (acessibilidade/baixa visão), configurável.
  xxlarge: "clamp(32px, 5.8vw, 68px)",
};

/**
 * Estilo do texto do cue. "medium"+"none" reproduz o visual histórico da
 * skin (transparente + sombra forte); com fundo, a sombra sai e entra
 * padding/raio para o bloco acompanhar o texto.
 */
export function subtitleAppearanceStyle(
  prefs: SubtitleAppearance,
): React.CSSProperties {
  const clean = sanitizeSubtitleAppearance(prefs);
  const background =
    clean.background === "solid"
      ? "rgba(0,0,0,0.92)"
      : clean.background === "translucent"
        ? "rgba(0,0,0,0.55)"
        : "transparent";
  return {
    display: "inline-block",
    background,
    color: "#fff",
    fontSize: FONT_SIZE_CSS[clean.fontSize],
    fontFamily: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontWeight: 700,
    padding: clean.background === "none" ? "0" : "0.12em 0.45em",
    borderRadius: clean.background === "none" ? 0 : "0.3em",
    lineHeight: 1.25,
    textShadow:
      clean.background === "none"
        ? "0px 0px 7px rgba(0,0,0,1), 0px 0px 5px rgba(0,0,0,1), -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000"
        : "none",
    whiteSpace: "pre-line",
  };
}
