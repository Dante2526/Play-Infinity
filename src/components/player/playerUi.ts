// Classes compartilhadas dos componentes do player (a11y/perf).
// - Foco visível só via teclado (focus-visible), anel laranja da marca.
// - Alvo tátil mínimo de 44x44px (WCAG 2.5.8 / diretrizes mobile).
// - Sem backdrop-blur sobre vídeo: caro em GPU fraca/TV; fundos sólidos
//   translúcidos (bg-black/85+) dão o mesmo contraste sem o blur.
export const PLAYER_FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black";
export const PLAYER_TOUCH_TARGET = "min-h-[44px] min-w-[44px]";
export const PLAYER_REDUCED_MOTION = "motion-reduce:animate-none motion-reduce:transition-none";
