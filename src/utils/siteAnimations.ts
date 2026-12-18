// Lógica pura das animações do site: stagger com teto (fileira longa
// não vira cascata infinita) e fantasma de saída só em remoção pontual.
export const SITE_EXIT_MS = 340;
export function siteStaggerDelayMs(index: number, stepMs = 35, capMs = 280): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  return Math.min(Math.floor(index) * stepMs, capMs);
}
export function siteRemovedIds<T extends string | number>(before: T[], after: T[]): T[] {
  const keep = new Set(after);
  return before.filter((id) => !keep.has(id));
}
export function shouldGhostSiteExit(removedCount: number, beforeCount: number): boolean {
  return removedCount > 0 && removedCount <= 2 && beforeCount > removedCount;
}
