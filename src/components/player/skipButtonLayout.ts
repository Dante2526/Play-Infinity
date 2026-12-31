// Posição do botão flutuante "Pular abertura/recap": dentro da área
// REAL do vídeo, nunca sobre a barra preta (pillarbox/letterbox).
//
// A skin é um overlay do tamanho da tela/modal; o vídeo dentro do
// iframe é "contain", então em tela ultrawide (celular 19.5:9) um
// episódio 16:9 ganha barras laterais e ancorar o botão na borda da
// tela faz ele invadir a parte preta. Com as dimensões reais do vídeo
// (videoWidth/videoHeight vindos no WATCHPLAY_STATUS) calculamos a
// barra exata; sem elas, assumimos conteúdo 16:9 — o caso comum —
// que já tira o botão da barra em telas mais largas que 16:9.

export interface SkipButtonInsets {
  rightPx: number;
  bottomPx: number;
}

/** Modo de proporção da skin (fonte única do tipo). */
export type AspectRatioMode = "contain" | "cover" | "stretch";

export interface SkipButtonLayoutInput {
  containerWidth: number;
  containerHeight: number;
  /** Dimensões intrínsecas do vídeo; 0/ausente = desconhecidas. */
  videoWidth?: number;
  videoHeight?: number;
  /** Modo de proporção da skin: cover/stretch preenchem a tela (sem barra). */
  aspectRatio?: AspectRatioMode;
}

const FALLBACK_VIDEO_ASPECT = 16 / 9;

function positive(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Insets (right/bottom em px) do botão a partir da borda do container,
 * já somando a barra preta daquele lado + a margem interna padrão.
 * Safe-area é somada no CSS (env()) por cima destes valores.
 */
/**
 * Alinha o botão à barra de progresso real (pedido do Near): borda
 * direita no fim da barra e base logo acima da timeline. O fallback
 * (barra preta pillarbox/letterbox) continua vencendo quando exige
 * inset maior, pra o botão nunca invadir a parte preta do vídeo.
 */
export function alignSkipButtonToProgressBar(
  fallback: SkipButtonInsets,
  progress: { rightInsetPx: number; bottomInsetPx: number } | null,
): SkipButtonInsets {
  if (!progress || !(progress.rightInsetPx >= 0) || !(progress.bottomInsetPx >= 0)) return fallback;
  return {
    rightPx: Math.max(fallback.rightPx, Math.round(progress.rightInsetPx)),
    bottomPx: Math.max(fallback.bottomPx, Math.round(progress.bottomInsetPx)),
  };
}

export function skipButtonInsets(input: SkipButtonLayoutInput): SkipButtonInsets {
  const width = positive(input.containerWidth);
  const height = positive(input.containerHeight);
  // Margens históricas do botão (right-4/sm:right-8, bottom-28/sm:bottom-32).
  const baseRight = width >= 640 ? 32 : 16;
  const baseBottom = width >= 640 ? 128 : 112;
  if (!width || !height || input.aspectRatio === "cover" || input.aspectRatio === "stretch") {
    return { rightPx: baseRight, bottomPx: baseBottom };
  }

  const videoWidth = positive(input.videoWidth);
  const videoHeight = positive(input.videoHeight);
  const videoAspect =
    videoWidth && videoHeight ? videoWidth / videoHeight : FALLBACK_VIDEO_ASPECT;
  const containerAspect = width / height;

  // Pillarbox: container mais largo que o vídeo -> barras laterais.
  // Letterbox: container mais alto -> barras em cima/embaixo; o botão
  // sobe o suficiente pra ficar dentro do vídeo (acima da barra
  // inferior + margem), sem descer sobre os controles.
  const pillarPx =
    containerAspect > videoAspect ? (width - height * videoAspect) / 2 : 0;
  const letterboxPx =
    containerAspect < videoAspect ? (height - width / videoAspect) / 2 : 0;

  return {
    rightPx: Math.round(pillarPx + baseRight),
    bottomPx: Math.round(Math.max(baseBottom, letterboxPx + 16)),
  };
}
