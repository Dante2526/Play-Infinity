// Preferências de acessibilidade (item 10): contraste alto opcional e
// narração do menu da TV via speechSynthesis do próprio aparelho (sem
// custo, sem rede, sem dado pessoal saindo do dispositivo).
// A legenda grande configurável mora em utils/subtitleAppearance
// (tamanhos P/M/G/GG/GGG + fundo), exposta também nas configurações.
// Tudo desligado por padrão; preferência é do aparelho, não da conta.

export interface AccessibilityPrefs {
  /** Contraste alto: textos/bordas/foco reforçados (classe no <html>). */
  highContrast: boolean;
  /** Narra o item focado na navegação de TV (speechSynthesis local). */
  tvNarration: boolean;
}

export const ACCESSIBILITY_STORAGE_KEY = "playinfinity_accessibility_v1";
export const ACCESSIBILITY_EVENT = "playinfinity:accessibility";
export const HIGH_CONTRAST_CLASS = "pi-high-contrast";

export const DEFAULT_ACCESSIBILITY_PREFS: AccessibilityPrefs = {
  highContrast: false,
  tvNarration: false,
};

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Aceita qualquer lixo (storage antigo/editado) e devolve prefs válidas. */
export function sanitizeAccessibilityPrefs(raw: unknown): AccessibilityPrefs {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    highContrast: obj.highContrast === true,
    tvNarration: obj.tvNarration === true,
  };
}

export function loadAccessibilityPrefs(
  storage: StorageLike | null = defaultStorage(),
): AccessibilityPrefs {
  try {
    const raw = storage?.getItem(ACCESSIBILITY_STORAGE_KEY);
    return sanitizeAccessibilityPrefs(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_ACCESSIBILITY_PREFS };
  }
}

export function saveAccessibilityPrefs(
  prefs: AccessibilityPrefs,
  storage: StorageLike | null = defaultStorage(),
): AccessibilityPrefs {
  const clean = sanitizeAccessibilityPrefs(prefs);
  try {
    storage?.setItem(ACCESSIBILITY_STORAGE_KEY, JSON.stringify(clean));
  } catch { /* TV sem storage: preferência só não persiste */ }
  applyAccessibilityPrefs(clean);
  try {
    window.dispatchEvent(
      new CustomEvent<AccessibilityPrefs>(ACCESSIBILITY_EVENT, { detail: clean }),
    );
  } catch {}
  if (!clean.tvNarration) stopNarration();
  return clean;
}

export function updateAccessibilityPrefs(
  patch: Partial<AccessibilityPrefs>,
  storage: StorageLike | null = defaultStorage(),
): AccessibilityPrefs {
  return saveAccessibilityPrefs({ ...loadAccessibilityPrefs(storage), ...patch }, storage);
}

/** Aplica o contraste alto no documento (idempotente, sem layout novo). */
export function applyAccessibilityPrefs(
  prefs: AccessibilityPrefs,
  root?: { classList: { toggle: (name: string, force?: boolean) => void } } | null,
): void {
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  try {
    target?.classList.toggle(HIGH_CONTRAST_CLASS, sanitizeAccessibilityPrefs(prefs).highContrast);
  } catch {}
}

// ---------------------------------------------------------------------------
// Narração do menu TV (speechSynthesis local, pt-BR)
// ---------------------------------------------------------------------------

export interface SpeechLike {
  cancel: () => void;
  speak: (utterance: any) => void;
  getVoices?: () => Array<{ lang?: string }>;
}

function defaultSpeech(): SpeechLike | null {
  try {
    return typeof window !== "undefined" && "speechSynthesis" in window
      ? (window.speechSynthesis as unknown as SpeechLike)
      : null;
  } catch {
    return null;
  }
}

export function isNarrationSupported(speech: SpeechLike | null = defaultSpeech()): boolean {
  return !!speech && typeof speech.speak === "function";
}

/** Texto narrável de um elemento focado: aria-label > title > texto. */
export function narrationTextForElement(el: {
  getAttribute?: (name: string) => string | null;
  textContent?: string | null;
} | null | undefined): string {
  if (!el) return "";
  const label =
    el.getAttribute?.("aria-label") ||
    el.getAttribute?.("title") ||
    el.textContent ||
    "";
  return label.replace(/\s+/g, " ").trim().slice(0, 140);
}

const narrationState: { lastText: string; timer: ReturnType<typeof setTimeout> | null } = {
  lastText: "",
  timer: null,
};

/**
 * Narra um texto curto, cancelando a fala anterior (navegar rápido não
 * enfileira falas velhas). Debounce curto para só falar onde o foco
 * parou. Sem speechSynthesis (TV antiga), é no-op silencioso.
 */
export function narrateText(
  text: string,
  opts: { speech?: SpeechLike | null; immediate?: boolean } = {},
): boolean {
  const clean = (text || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!clean) return false;
  const speech = opts.speech !== undefined ? opts.speech : defaultSpeech();
  if (!isNarrationSupported(speech)) return false;
  if (narrationState.timer) clearTimeout(narrationState.timer);
  const speak = () => {
    narrationState.timer = null;
    if (clean === narrationState.lastText) return;
    narrationState.lastText = clean;
    try {
      speech!.cancel();
      const Utterance: any =
        typeof SpeechSynthesisUtterance !== "undefined"
          ? SpeechSynthesisUtterance
          : class {
              lang = "";
              rate = 1;
              text: string;
              constructor(text: string) { this.text = text; }
            };
      const utterance: any = new Utterance(clean);
      utterance.lang = "pt-BR";
      utterance.rate = 1.05;
      speech!.speak(utterance);
      // O dedupe é p/ navegação rápida, não p/ sempre: refocar o mesmo
      // item depois (ex.: fechar modal e o foco voltar) narra de novo.
      setTimeout(() => {
        if (narrationState.lastText === clean) narrationState.lastText = "";
      }, 4000);
    } catch { /* voz indisponível: narração é opcional, nunca quebra a navegação */ }
  };
  if (opts.immediate) speak();
  else narrationState.timer = setTimeout(speak, 180);
  return true;
}

export function stopNarration(speech: SpeechLike | null = defaultSpeech()): void {
  if (narrationState.timer) {
    clearTimeout(narrationState.timer);
    narrationState.timer = null;
  }
  narrationState.lastText = "";
  try {
    speech?.cancel();
  } catch {}
}
