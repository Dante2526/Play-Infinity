// Animações do painel admin: lógica pura compartilhada.
// A ação real nunca espera a animação — o "fantasma" é só o card
// encenando a saída depois que o item já saiu dos dados.

export const ADMIN_EXIT_MS = 560;
export const ADMIN_DELETE_EXIT_MS = 440;

/** Delay do stagger de entrada, com teto pra lista longa não arrastar. */
export function adminStaggerDelayMs(index: number): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  return Math.min(index, 10) * 45;
}

/** Ids que estavam na lista anterior e sumiram da nova (revogar/excluir). */
export function adminRemovedIds(prevIds: readonly string[], nextIds: readonly string[]): string[] {
  const next = new Set(nextIds);
  return prevIds.filter((id) => !next.has(id));
}

/**
 * Só encena saída quando a remoção é pequena (ação pontual do admin).
 * Filtro/busca trocando a lista inteira não vira cem fantasmas.
 */
export function shouldGhostAdminExit(removedCount: number, prevCount: number): boolean {
  if (removedCount <= 0) return false;
  if (removedCount <= 2) return true;
  return prevCount > 0 && removedCount / prevCount <= 0.25;
}
