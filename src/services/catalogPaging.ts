// Paginação das grades de catálogo (Filmes/Séries/Provider).
//
// O TMDB devolve 20 títulos por página, mas os filtros locais
// (arte, fonte confirmada, classificação kids) derrubam parte deles.
// O modelo anterior consumia um bloco fixo de 3 páginas do TMDB por
// página da UI, filtrava e CORTAVA em 20 visíveis: o excedente
// filtrado era descartado e a página seguinte começava 3 páginas
// depois — título confirmado simplesmente pulava da grade. Na união
// provider+network (séries do Provider) o mesmo título ainda
// reaparecia em páginas diferentes da UI, porque cada consulta o
// posicionava numa página distinta.
//
// Modelo atual: cursor com sobra. O pager consome páginas do TMDB
// em ordem (lotes paralelos de 3, anexados na ordem da página),
// deduplica contra TUDO que já entrou no buffer e serve páginas da
// UI de 20 a partir do buffer. O que sobra de um lote fica para a
// próxima página — nada pula, nada duplica entre páginas. Página
// vazia/429 no meio do lote não descarta as vizinhas: o cursor
// avança e continua buscando até encher a página ou esgotar.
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

/**
 * Junta os blocos já filtrados e deduplica por chave, SEM cortar:
 * cortar aqui era o que fazia título confirmado pular de página.
 * Quem pagina é o CatalogPager (cursor com sobra).
 */
export function mergeCatalogPage<T>(blocks: T[][], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const block of blocks) {
    for (const item of block) {
      const key = keyOf(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

export interface CatalogTmdbPage<T> {
  items: T[];
  totalPages?: number;
  totalResults?: number;
  /** Falha transitória (rede/429/TMDB fora): NÃO é ausência. O cursor
   *  não avança sobre ela e a próxima chamada tenta a mesma página. */
  failed?: boolean;
}

export interface CatalogPageSlice<T> {
  items: T[];
  /** Exato quando esgotado; estimativa (piso) enquanto há cursor. */
  totalPages: number;
  totalResults: number;
  exhausted: boolean;
  /** Buffer ainda não encheu a página pedida (falha ou teto de varredura). */
  incomplete: boolean;
  /** Páginas da UI já preenchidas pelo buffer (salto além volta pra cá). */
  filledPages: number;
}

/**
 * Totais de um lote de páginas: o melhor (maior) entre as páginas,
 * não o da primeira — página 1 vazia/429 com total 0 não pode
 * apagar o total real que as páginas 2-3 trouxeram.
 */
export function bestCatalogTotals<T>(
  pages: Array<CatalogTmdbPage<T> | null | undefined>,
): { totalPages: number; totalResults: number } {
  let totalPages = 0;
  let totalResults = 0;
  for (const page of pages) {
    if (!page) continue;
    totalPages = Math.max(totalPages, Math.floor(page.totalPages || 0));
    totalResults = Math.max(totalResults, Math.floor(page.totalResults || 0));
  }
  return { totalPages, totalResults };
}

export class CatalogPager<T> {
  buffer: T[] = [];
  seen = new Set<string>();
  nextTmdbPage = 1;
  tmdbTotalPages = 0;
  totalResults = 0;
  exhausted = false;
  /** Buffer anterior aguardando reconstrução ordenada (revalidate). */
  pendingRebuild: T[] | null = null;
  /** Chaves podadas pelo retain do revalidate: não voltam na re-varredura. */
  bannedKeys = new Set<string>();
  inflight: Promise<CatalogPageSlice<T>> | null = null;
  fetchTmdbPage: (page: number) => Promise<CatalogTmdbPage<T>>;
  keyOf: (item: T) => string;
  options: { pageSize?: number; batchPages?: number; maxPagesPerCall?: number };

  constructor(
    fetchTmdbPage: (page: number) => Promise<CatalogTmdbPage<T>>,
    keyOf: (item: T) => string,
    options: { pageSize?: number; batchPages?: number; maxPagesPerCall?: number } = {},
  ) {
    this.fetchTmdbPage = fetchTmdbPage;
    this.keyOf = keyOf;
    this.options = options;
  }

  /**
   * Snapshot de disponibilidade novo no MESMO recorte: poda o que
   * morreu e marca reconstrução ordenada. Antes o buffer antigo era
   * preservado e a re-varredura só ANEXAVA no fim: título
   * recém-confirmado (ex.: lançamento de hoje) caía na última página
   * em vez da posição da ordenação. Agora a próxima página re-varre
   * do início na ordem certa; o buffer antigo só volta como reserva
   * se a re-varredura falhar/não encher (página >1 não esvazia).
   */
  revalidate(
    fetchTmdbPage: (page: number) => Promise<CatalogTmdbPage<T>>,
    retain?: (item: T) => boolean,
  ): void {
    this.fetchTmdbPage = fetchTmdbPage;
    const base = this.pendingRebuild ?? this.buffer;
    this.bannedKeys = new Set(
      retain ? base.filter((item) => !retain(item)).map((item) => this.keyOf(item)) : [],
    );
    this.pendingRebuild = retain ? base.filter(retain) : [...base];
  }

  get pageSize(): number {
    return Math.max(1, this.options.pageSize || CATALOG_PAGE_SIZE);
  }

  /** Serializa chamadas: duas páginas pedidas juntas não duplicam fetch. */
  getPage(uiPage: number): Promise<CatalogPageSlice<T>> {
    const run = () => this.loadPage(uiPage);
    const result = this.inflight ? this.inflight.then(run, run) : run();
    this.inflight = result.catch(() => undefined as never);
    return result;
  }

  async loadPage(uiPage: number): Promise<CatalogPageSlice<T>> {
    const page = Math.max(1, Math.floor(uiPage) || 1);
    const need = page * this.pageSize;
    // Reconstrução pós-snapshot: buffer fresco na ordem da consulta;
    // o antigo fica de reserva p/ falha/teto de varredura (abaixo).
    const staleBuffer = this.pendingRebuild;
    if (staleBuffer) {
      this.pendingRebuild = null;
      this.buffer = [];
      this.seen = new Set();
      this.nextTmdbPage = 1;
      this.exhausted = false;
    }
    let sawFailure = false;
    const batchPages = Math.max(1, this.options.batchPages || TMDB_PAGES_PER_CATALOG_PAGE);
    // Teto de varredura por chamada: filtro pesado (kids) pode exigir
    // muitas páginas do TMDB p/ encher 20; sem teto a grade travaria
    // buscando. O cursor guarda a posição — a próxima página continua
    // de onde parou, sem pular nem repetir.
    // Salto de janela (página 1 -> 7) precisa varrer proporcional:
    // teto fixo de 9 devolvia página vazia sem estar esgotado.
    const maxScan = Math.max(
      batchPages,
      this.options.maxPagesPerCall || Math.min(60, Math.max(9, page * batchPages)),
    );
    let scanned = 0;

    while (this.buffer.length < need && !this.exhausted && scanned < maxScan) {
      const remaining = this.tmdbTotalPages > 0
        ? this.tmdbTotalPages - this.nextTmdbPage + 1
        : batchPages;
      if (remaining <= 0) {
        this.exhausted = true;
        break;
      }
      const batchSize = Math.min(batchPages, maxScan - scanned, remaining);
      const pageNumbers = Array.from({ length: batchSize }, (_, i) => this.nextTmdbPage + i);
      // Página que falha (429/rede) vira página vazia do lote, sem
      // derrubar as vizinhas boas nem travar o cursor nela.
      const results = await Promise.all(pageNumbers.map(async (pg) => {
        try {
          return await this.fetchTmdbPage(pg);
        } catch {
          return { items: [], failed: true } as CatalogTmdbPage<T>;
        }
      }));
      // Falha transitória não vira ausência nem pula título: só o
      // prefixo bom do lote entra e o cursor para NA página que
      // falhou (as vizinhas boas depois dela são re-buscadas na
      // próxima chamada, na ordem). Sem total conhecido, lote vazio
      // também não esgota — pode ser filtro local pesado.
      const firstFailed = results.findIndex((r) => r?.failed);
      const usable = firstFailed === -1 ? results : results.slice(0, firstFailed);
      const totals = bestCatalogTotals(usable);
      if (totals.totalPages > 0) {
        this.tmdbTotalPages = Math.max(this.tmdbTotalPages, Math.min(totals.totalPages, 500));
      }
      if (totals.totalResults > 0) {
        this.totalResults = Math.max(this.totalResults, totals.totalResults);
      }
      for (const result of usable) {
        for (const item of result?.items || []) {
          const key = this.keyOf(item);
          if (this.seen.has(key) || this.bannedKeys.has(key)) continue;
          this.seen.add(key);
          this.buffer.push(item);
        }
      }
      this.nextTmdbPage += usable.length;
      scanned += usable.length;
      if (this.tmdbTotalPages > 0 && this.nextTmdbPage > this.tmdbTotalPages) {
        this.exhausted = true;
      }
      if (firstFailed !== -1) {
        sawFailure = true;
        break; // tenta a mesma página na próxima chamada
      }
    }

    // Reserva da reconstrução: varredura fresca incompleta (falha ou
    // teto) não esvazia a grade — títulos antigos que a fresca ainda
    // não alcançou completam no fim. Esgotado é verdade fresca: nada
    // de reserva ressuscitando título que saiu da consulta.
    if (staleBuffer && !this.exhausted && this.buffer.length < need) {
      for (const item of staleBuffer) {
        const key = this.keyOf(item);
        if (this.seen.has(key) || this.bannedKeys.has(key)) continue;
        this.seen.add(key);
        this.buffer.push(item);
      }
      // Falha transitória: a próxima chamada reconstrói de novo p/
      // restaurar a ordem quando a consulta voltar (cursor sozinho
      // anexaria o que faltou no fim do buffer mesclado).
      if (sawFailure) this.pendingRebuild = [...this.buffer];
    }

    const start = (page - 1) * this.pageSize;
    const items = this.buffer.slice(start, start + this.pageSize);
    // Estimativa ceil(totalTMDB/3) supõe sobrevivência de 1/3: com
    // filtro leve (ou união séries+filmes, 40 crus/página) o real é
    // maior e o "Próxima" desabilitava na página estimada com
    // catálogo de sobra atrás — título inalcançável. Não esgotado e
    // página cheia = existe pelo menos mais uma página p/ tentar;
    // o total exibido é piso e cresce ao avançar.
    const totalPages = this.exhausted
      ? Math.max(1, Math.ceil(this.buffer.length / this.pageSize))
      : Math.max(
          page + (this.buffer.length >= need ? 1 : 0),
          catalogTotalPages(this.tmdbTotalPages),
          Math.ceil(this.buffer.length / this.pageSize),
        );
    return {
      items,
      totalPages,
      totalResults: this.totalResults,
      exhausted: this.exhausted,
      incomplete: !this.exhausted && this.buffer.length < need,
      filledPages: Math.floor(this.buffer.length / this.pageSize),
    };
  }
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
