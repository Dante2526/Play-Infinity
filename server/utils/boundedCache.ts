/**
 * Teto rígido para Maps de cache em memória (VPS 1GB, heap 384MB/worker).
 *
 * Vários caches chaveados por entrada do cliente (tmdbId, canal, fileId,
 * IP, host) só podavam expirados — ou nem isso. Sob enumeração (ou só
 * uso longo com títulos variados) o Map crescia sem limite até o OOM
 * matar o worker. Aqui o teto é de ENTRADAS e vale mesmo com tudo
 * fresco: ao inserir além do teto, sai a entrada mais antiga (ordem de
 * inserção do Map; reinserir uma chave renova a posição dela).
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  const cap = Math.max(1, Math.floor(maxEntries) || 1);
  if (map.has(key)) map.delete(key);
  while (map.size >= cap) {
    const oldest = map.keys().next().value as K;
    map.delete(oldest);
  }
  map.set(key, value);
}

/** Mesmo teto para Sets (ex.: chaves de refresh já vistas). */
export function addBoundedSetEntry<T>(set: Set<T>, value: T, maxEntries: number): void {
  const cap = Math.max(1, Math.floor(maxEntries) || 1);
  if (set.has(value)) set.delete(value);
  while (set.size >= cap) {
    set.delete(set.values().next().value as T);
  }
  set.add(value);
}
