// Lado do botão/painel do Controle Smart TV (pedido do Near,
// 2026-12-31): na TV arrastar é difícil, então o modalzinho do
// controle oferece Esquerda/Direita e a escolha persiste. Arrastar
// continua valendo — ao soltar, o lado passa a ser o da metade da
// tela onde o painel ficou. Regras puras, testáveis sem DOM.

export type VirtualRemoteSide = "left" | "right";

export const VIRTUAL_REMOTE_SIDE_STORAGE_KEY =
  "playinfinity_virtual_remote_side_v1";

/** Valor salvo inválido/ausente = direita (comportamento histórico). */
export function parseVirtualRemoteSide(
  value: string | null | undefined,
): VirtualRemoteSide {
  return value === "left" ? "left" : "right";
}

/** Lado pela metade da tela onde o centro do painel foi solto. */
export function virtualRemoteSideFromCenter(
  centerX: number,
  viewportWidth: number,
): VirtualRemoteSide {
  return centerX < viewportWidth / 2 ? "left" : "right";
}

export interface ContinueRowRectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface ContinueAvoidanceInput {
  side: VirtualRemoteSide;
  viewportWidth: number;
  viewportHeight: number;
  /** Distância da borda lateral (px). */
  sideMarginPx: number;
  /** Largura do botão/painel ancorado (px). */
  anchorWidthPx: number;
  /** Altura do botão/painel ancorado (px). */
  anchorHeightPx: number;
  /** Offset `bottom` base do ancorado, sem desvio (px). */
  baseBottomPx: number;
  /** Fileira Continue Assistindo visível; null = sem fileira na página. */
  continueRect: ContinueRowRectLike | null;
}

/**
 * Desvio vertical (px, somado ao `bottom` base) para o botão/painel
 * ancorado NÃO ficar em cima do Continue Assistindo ao rolar a home.
 * Sem sobreposição = 0. Sobrepondo, sobe até ficar logo acima da
 * fileira; se não couber acima (fileira alta na tela), desce para
 * logo abaixo dela sem invadir a barra inferior; se nem isso couber,
 * sobe o máximo que der sem passar do cabeçalho.
 */
export function computeContinueAvoidanceLift(
  input: ContinueAvoidanceInput,
): number {
  const rect = input.continueRect;
  if (!rect) return 0;
  const gapPx = 12;
  const headerClearancePx = 76;
  const minBottomPx = 16;

  const anchorLeft =
    input.side === "left"
      ? input.sideMarginPx
      : input.viewportWidth - input.sideMarginPx - input.anchorWidthPx;
  const anchorRight = anchorLeft + input.anchorWidthPx;
  const overlapsX = anchorLeft < rect.right && anchorRight > rect.left;
  if (!overlapsX) return 0;

  const anchorBottomY = input.viewportHeight - input.baseBottomPx;
  const anchorTopY = anchorBottomY - input.anchorHeightPx;
  const overlapsY = anchorTopY < rect.bottom && anchorBottomY > rect.top;
  if (!overlapsY) return 0;

  // Subir: base do ancorado logo acima do topo da fileira.
  const liftAbove = anchorBottomY - rect.top + gapPx;
  const maxLift = anchorTopY - headerClearancePx;
  if (liftAbove <= maxLift) return liftAbove;

  // Descer: topo do ancorado logo abaixo da base da fileira.
  const bottomBelow =
    input.viewportHeight - (rect.bottom + gapPx + input.anchorHeightPx);
  if (bottomBelow >= minBottomPx) return bottomBelow - input.baseBottomPx;

  // Nem acima nem abaixo: sobe o que der (nunca negativo aqui, pois
  // liftAbove > maxLift e liftAbove > 0 pela sobreposição).
  return Math.max(0, maxLift);
}
