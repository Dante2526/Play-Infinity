import { useEffect, useState } from "react";
import {
  loadSubtitleAppearance,
  sanitizeSubtitleAppearance,
  SUBTITLE_APPEARANCE_EVENT,
  SUBTITLE_APPEARANCE_STORAGE_KEY,
  type SubtitleAppearance,
} from "../utils/subtitleAppearance";

/**
 * Prefs de aparência da legenda, vivas: relê quando o modal salva
 * (CustomEvent na mesma aba) ou outra aba altera o localStorage.
 * A skin usa isto + subtitleAppearanceStyle() no overlay do cue.
 */
export function useSubtitleAppearance(): SubtitleAppearance {
  const [prefs, setPrefs] = useState<SubtitleAppearance>(() => loadSubtitleAppearance());

  useEffect(() => {
    const onEvent = (e: Event) => {
      setPrefs(sanitizeSubtitleAppearance((e as CustomEvent).detail));
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === SUBTITLE_APPEARANCE_STORAGE_KEY) setPrefs(loadSubtitleAppearance());
    };
    window.addEventListener(SUBTITLE_APPEARANCE_EVENT, onEvent);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SUBTITLE_APPEARANCE_EVENT, onEvent);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return prefs;
}
