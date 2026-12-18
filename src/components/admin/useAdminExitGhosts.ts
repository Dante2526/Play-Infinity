import React from "react";
import {
  ADMIN_EXIT_MS,
  adminRemovedIds,
  shouldGhostAdminExit,
} from "../../utils/adminAnimations";

/**
 * Mantém por ~560ms um "fantasma" dos itens que acabaram de sair da
 * lista (revogar/excluir), pra animação de saída rodar inteira mesmo
 * que os dados já tenham removido o item. A ação real já aconteceu;
 * nada aqui segura clique nem salvamento. Troca grande de lista
 * (filtro/busca) não gera fantasma.
 */
export function useAdminExitGhosts<T extends { id: string }>(items: readonly T[]) {
  const [ghosts, setGhosts] = React.useState<Array<{ item: T; index: number }>>([]);
  const prevRef = React.useRef<readonly T[]>(items);
  const timersRef = React.useRef<number[]>([]);

  React.useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = items;
    if (prev === items) return;
    const removed = adminRemovedIds(
      prev.map((i) => i.id),
      items.map((i) => i.id),
    );
    if (!shouldGhostAdminExit(removed.length, prev.length)) return;
    const removedItems = prev
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => removed.includes(item.id));
    if (removedItems.length === 0) return;
    setGhosts((current) => {
      const known = new Set(current.map((g) => g.item.id));
      return [...current, ...removedItems.filter(({ item }) => !known.has(item.id))];
    });
    const timer = window.setTimeout(() => {
      setGhosts((current) => current.filter((g) => !removed.includes(g.item.id)));
    }, ADMIN_EXIT_MS);
    timersRef.current.push(timer);
  }, [items]);

  React.useEffect(
    () => () => {
      timersRef.current.forEach((t) => window.clearTimeout(t));
    },
    [],
  );

  const ghostIds = React.useMemo(() => new Set(ghosts.map((g) => g.item.id)), [ghosts]);
  return { ghosts, ghostIds };
}
