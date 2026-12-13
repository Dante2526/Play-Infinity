// Safe-area imersiva estilo HBO Max.
//
// No app Android edge-to-edge, o conteúdo desenha por trás da status bar
// transparente e env(safe-area-inset-top) do WebView não reflete a altura
// da barra — quem informa é o nativo (StatusBarPlugin.getInsets / evento
// piInsetsChanged), em dp. Aqui isso vira a CSS var --pi-native-top, que o
// index.css combina com env() em --pi-safe-top. Header/logo/botões usam
// --pi-safe-top e descem abaixo do relógio/ícones; a capa fica infinita.
//
// Na web/PWA/iOS, env(safe-area-inset-*) já resolve (viewport-fit=cover +
// black-translucent) e esta função nem é chamada.

export interface NativeInsets {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

type StyleTarget = {
  style: { setProperty(name: string, value: string): void };
};

const clampInset = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Teto de sanidade: status bar real fica ~24–64dp; valor absurdo é bug
  // de medição e não pode empurrar o header pra fora da tela.
  return Math.min(Math.round(n), 120);
};

/** Aplica os insets nativos (dp) como CSS vars no <html>. Retorna o topo. */
export function applyNativeInsets(
  target: StyleTarget | null | undefined,
  insets: NativeInsets | null | undefined,
): number {
  const top = clampInset(insets?.top);
  if (!target) return top;
  target.style.setProperty("--pi-native-top", `${top}px`);
  target.style.setProperty("--pi-native-left", `${clampInset(insets?.left)}px`);
  target.style.setProperty("--pi-native-right", `${clampInset(insets?.right)}px`);
  // bottom NÃO entra: a nav bar já vira padding nativo no Android;
  // somar aqui dobraria o espaço embaixo da navegação inferior.
  return top;
}
