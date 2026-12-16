// Paginação das grades de catálogo (Filmes/Séries/Provider).
//
// O TMDB devolve 20 títulos por página, mas os filtros locais
// (arte, fonte confirmada) derrubam parte deles — a página chegava
// com 8 itens numa grade de 5 colunas e sobravam 2 buracos na
// segunda fileira. Cada página da UI consome um bloco fixo de
// páginas do TMDB, filtra, deduplica e corta em 20 visíveis:
// 20 fecha fileiras em todos os breakpoints (2/4/5 colunas).
export const CATALOG_PAGE_SIZE = 20;
export const TMDB_PAGES_PER_CATALOG_PAGE = 3;

export function tmdbPagesForCatalogPage(uiPage: number): number[] {
  const page = Math.max(1, Math.floor(uiPage) || 1);
  const start = (page - 1) * TMDB_PAGES_PER_CATALOG_PAGE + 1;
  return Array.from({ length: TMDB_PAGES_PER_CATALOG_PAGE }, (_, i) => start + i);
}

export function catalogTotalPages(tmdbTotalPages: number): number {
  const total = Math.max(0, Math.floor(tmdbTotalPages) || 0);
  if (total === 0) return 1;
  return Math.max(1, Math.ceil(Math.min(total, 500) / TMDB_PAGES_PER_CATALOG_PAGE));
}

/** Junta os blocos já filtrados, deduplica por chave e corta no tamanho da grade. */
export function mergeCatalogPage<T>(blocks: T[][], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const block of blocks) {
    for (const item of block) {
      const key = keyOf(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
      if (merged.length >= CATALOG_PAGE_SIZE) return merged;
    }
  }
  return merged;
}

/**
 * Janela de botões numerados da paginação: sempre contém a página atual,
 * sem duplicar nem sair do intervalo. A conta inline anterior sumia com a
 * página atual quando totalPages < 5 (3 de 3 mostrava só 1 e 2) e duplicava
 * botões no fim da grade do Provider (total-2/total-1/total repetidos).
 */
export function paginationWindow(currentPage: number, totalPages: number, size = 5): number[] {
  const total = Math.max(1, Math.floor(totalPages) || 1);
  const current = Math.min(total, Math.max(1, Math.floor(currentPage) || 1));
  const windowSize = Math.min(total, Math.max(1, Math.floor(size) || 1));
  const start = Math.min(
    Math.max(1, current - Math.floor(windowSize / 2)),
    total - windowSize + 1,
  );
  return Array.from({ length: windowSize }, (_, i) => start + i);
}

/** Intercala dois blocos (séries/filmes) antes do corte, sem um engolir o outro. */
export function interleaveCatalogBlocks<T>(a: T[], b: T[]): T[] {
  const out: T[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}
