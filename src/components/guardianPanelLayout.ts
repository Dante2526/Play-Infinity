// Layout do card expandido do Guardião (Byte) SEM rolagem (pedido do
// Near em 2026-12-26: "nn quero rolar, ajusta sem isso"). O card é
// largo no desktop (2 colunas) e enxuto no celular; se a altura natural
// passar do espaço livre, ele encolhe proporcionalmente até caber
// inteiro na tela — tudo visível de uma vez.
export function computeGuardianPanelLayout(input: {
  viewportWidth: number;
  viewportHeight: number;
  pos: { x: number; y: number } | null;
  asideWidth: number;
  asideHeight: number;
}): {
  openUpward: boolean;
  alignRight: boolean;
  panelWidth: number;
  offsetLeft: number;
  maxHeight: number;
} {
  const vw = Math.max(200, input.viewportWidth);
  const vh = Math.max(200, input.viewportHeight);
  const margin = 12;
  const gap = 56; // bottom-14/top-14 entre o botão e o card
  // Desktop largo pra telemetria e alertas lado a lado; celular usa a
  // largura toda menos as margens.
  const panelWidth = Math.min(vw >= 900 ? 640 : vw >= 640 ? 560 : 420, vw - margin * 2);
  const edge = vw >= 640 ? 24 : 12; // sm:bottom-6/right-6, senão bottom-3/right-3
  const asideWidth = input.asideWidth > 0 ? input.asideWidth : vw >= 640 ? 128 : 56;
  const asideHeight = input.asideHeight > 0 ? input.asideHeight : vw >= 640 ? 56 : 48;
  const anchorLeft = input.pos ? input.pos.x : vw - edge - asideWidth;
  const anchorTop = input.pos ? input.pos.y : vh - edge - asideHeight;
  const openUpward = !input.pos || anchorTop + asideHeight / 2 > vh / 2;
  const alignRight = !input.pos || anchorLeft + asideWidth / 2 > vw / 2;
  const desiredLeft = alignRight ? anchorLeft + asideWidth - panelWidth : anchorLeft;
  const panelLeft = Math.min(
    Math.max(margin, desiredLeft),
    Math.max(margin, vw - panelWidth - margin),
  );
  const availableHeight = openUpward
    ? anchorTop + asideHeight - gap - margin
    : vh - margin - (anchorTop + gap);
  const maxHeight = Math.min(
    Math.max(availableHeight, 120),
    Math.max(120, vh - margin * 2),
  );
  return { openUpward, alignRight, panelWidth, offsetLeft: panelLeft - anchorLeft, maxHeight };
}

// Escala pra caber sem rolar: 1 quando já cabe; menor que 1 reduz o
// card inteiro (fonte, paddings e botões juntos) até a altura natural
// caber no espaço livre. Sem piso: cortar conteúdo é pior que encolher.
export function computeGuardianPanelFit(naturalHeight: number, availableHeight: number): number {
  if (!naturalHeight || naturalHeight <= 0) return 1;
  if (!availableHeight || availableHeight <= 0) return 1;
  return Math.min(1, availableHeight / naturalHeight);
}
