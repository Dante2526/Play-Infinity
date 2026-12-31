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

export interface SmartTvDeviceSignals {
  userAgent?: string;
  platform?: string;
  screenWidth?: number;
  screenHeight?: number;
  hasTouch?: boolean;
  /** matchMedia('(pointer: fine)') — mouse/trackpad de desktop. */
  pointerFine?: boolean;
  /** matchMedia('(hover: hover)') — desktop com mouse. */
  hoverHover?: boolean;
}

const SMART_TV_UA =
  /smarttv|smart-tv|tizen|webos|web0s|bravia|android tv|googletv|fire ?tv|vidaa|hisense|philips|panasonic|roku|crkey|appletv|boxee|kylo|netcast|viera|dtv|tcl|browsehere|vizio|aosp/i;

/**
 * Modelo Fire TV no UA: token AFT<modelo> em maiúsculas (AFTMM, AFTKA,
 * AFTK, modelos futuros idem) — a lista fixa de sufixos perdia Stick 4K
 * Max e qualquer modelo novo. Case-sensitive e com fronteira de token
 * de propósito: "after"/"aft" em texto de UA de celular/desktop não
 * classifica ninguém como TV; modelo Amazon no UA é sempre maiúsculo.
 * Fonte única: os irmãos (App, modal, cast, prewarm, sessão) importam
 * isSmartTvUserAgent/isFireTvUserAgent daqui; só o script inline do
 * index.html repete o padrão (não pode importar) — manter em sincronia.
 */
const FIRE_TV_UA = /(?:^|[^A-Za-z0-9])AFT[A-Z0-9]+(?=$|[^A-Za-z0-9])/;

export function isFireTvUserAgent(userAgent?: string | null): boolean {
  return FIRE_TV_UA.test(userAgent || "");
}

/** UA de Smart TV (incl. Fire TV genérico)? Sem heurística de tela. */
export function isSmartTvUserAgent(userAgent?: string | null): boolean {
  const ua = userAgent || "";
  return SMART_TV_UA.test(ua) || isFireTvUserAgent(ua);
}

/**
 * É Smart TV de verdade? UA/plataforma de TV decide sozinho. A heurística
 * de tela grande SEM touch classificava praticamente todo desktop
 * (≥1280×720, sem touch) como TV: setas paravam de rolar a página, o
 * overscan entrava nos controles e o gate de push era desligado no
 * desktop (enabled={!isSmartTV}). Tela grande só conta como TV sem
 * touch E sem ponteiro fino/hover (controle remoto não tem mouse).
 */
export function isSmartTvDevice(signals: SmartTvDeviceSignals): boolean {
  if (isSmartTvUserAgent(signals.userAgent || "")) return true;
  if ((signals.platform || "").toLowerCase().includes("tv")) return true;
  const largeScreen =
    (signals.screenWidth ?? 0) >= 1280 && (signals.screenHeight ?? 0) >= 720;
  return largeScreen && !signals.hasTouch && !signals.pointerFine && !signals.hoverHover;
}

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
  /**
   * Foco na opção Esquerda/Direita do controle virtual: setas/Enter/
   * Voltar são dela (troca de lado, clique nativo, fecha o controle),
   * nunca da navegação espacial da página atrás.
   */
  focusInVirtualRemoteSide?: boolean;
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
  if (ctx.focusInVirtualRemoteSide) {
    return { handle: "ignore", reason: "virtual-remote-side" };
  }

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

/**
 * Runtime é Smart TV? UA de TV ou classe is-smart-tv que o useSmartTV
 * põe no body (heurística de tela sem touch/ponteiro). Gate do
 * microfone proativo: em TV ninguém pede mic sem o botão de voz —
 * o prompt nativo na abertura/login/paywall trava a navegação por
 * controle. Sinais injetáveis p/ teste.
 */
export function isSmartTvRuntime(signals?: {
  userAgent?: string | null;
  bodyClassName?: string | null;
}): boolean {
  const userAgent = signals?.userAgent
    ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (isSmartTvUserAgent(userAgent)) return true;
  const bodyClassName = signals?.bodyClassName
    ?? (typeof document !== "undefined" ? document.body?.className : "");
  return typeof bodyClassName === "string" && bodyClassName.split(/\s+/).includes("is-smart-tv");
}

export type MediaKeyAction =
  | "toggle-play"
  | "play"
  | "pause"
  | "fast-forward"
  | "rewind"
  | "track-next"
  | "track-previous";

/**
 * Resolvedor ÚNICO de teclas de mídia (Live e VOD): e.key
 * (MediaPlayPause/MediaTrackNext/…) e keyCode Android
 * (85/126/127/90/89/87/88) p/ WebView que entrega "Unidentified".
 * Toggle segurado não repete (play/pause em loop); play/pause são
 * idempotentes e repetem; FF/RW/track repetem aqui e quem consome
 * decide (Live: zapping repete; VOD: seek repete, episódio não).
 */
export function resolveMediaKey(e: RemoteKeyLike): MediaKeyAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const key = (e.key || "").toLowerCase();
  const code = e.keyCode ?? 0;
  if (key === "mediaplaypause" || code === 85) {
    return e.repeat ? null : "toggle-play";
  }
  if (key === "mediaplay" || key === "play" || code === 126) return "play";
  if (key === "mediapause" || key === "pause" || code === 127) return "pause";
  if (key === "mediafastforward" || code === 90) return "fast-forward";
  if (key === "mediarewind" || code === 89) return "rewind";
  if (key === "mediatracknext" || code === 87) return "track-next";
  if (key === "mediatrackprevious" || code === 88) return "track-previous";
  return null;
}

export type VolumeKeyAction = "volume-up" | "volume-down" | "volume-mute";

/**
 * Tecla FÍSICA de volume/mudo do controle (não é seta): nomes
 * AudioVolume* (webOS/Android TV/Chromium), Volume* e keyCodes
 * Android (24/25/164), Tizen (447/448/449) e VK (175/174/173).
 * No navegador da LG a tecla costuma nem chegar à página (a TV
 * cuida do ganho dela) — quando chega, quem consome NÃO pode
 * preventDefault: o volume da TV tem que continuar mandando e o
 * elemento só acompanha (slider reflete). Segurar repete p/
 * subir/descer; mudo segurado não alterna em loop.
 */
export function resolveVolumeKey(e: RemoteKeyLike): VolumeKeyAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const key = (e.key || "").toLowerCase();
  const code = e.keyCode ?? 0;
  if (key === "audiovolumeup" || key === "volumeup" || key === "mediavolumeup" || [24, 447, 175].includes(code)) return "volume-up";
  if (key === "audiovolumedown" || key === "volumedown" || key === "mediavolumedown" || [25, 448, 174].includes(code)) return "volume-down";
  if (key === "audiovolumemute" || key === "volumemute" || key === "mediavolumemute" || [164, 449, 173].includes(code)) {
    return e.repeat ? null : "volume-mute";
  }
  return null;
}

export type LiveMediaKeyAction =
  | "toggle-play"
  | "play"
  | "pause"
  | "next-channel"
  | "previous-channel";

/**
 * Teclas de mídia no player ao vivo sobre o resolvedor compartilhado:
 * FF/RW e track next/previous = próximo/anterior canal (mesmo
 * contrato das setas ←/→ do Live; ao vivo não tem seek honesto).
 */
export function resolveLiveMediaKey(e: RemoteKeyLike): LiveMediaKeyAction | null {
  const media = resolveMediaKey(e);
  if (!media) return null;
  if (media === "fast-forward" || media === "track-next") return "next-channel";
  if (media === "rewind" || media === "track-previous") return "previous-channel";
  return media;
}
