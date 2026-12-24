/**
 * hqCollections.ts — aliases de busca pt/EN + guias/coleções de leitura.
 *
 * Preparação The Boys (2026-12-24): a série principal (HQ Now id 2927,
 * 72 capítulos) e Herogasm (id 349, 6) têm fonte legível; Highland
 * Laddie (6), Butcher, Baker, Candlestickmaker (6) e Dear Becky (8)
 * NÃO existem no HQ Now/Jon/MangaLivre nem em leitor pt-BR viável —
 * só arquivo pra download, que não entra. Então:
 *
 *  - Busca: variantes pt/EN do mesmo título expandem a query
 *    (expandHqSearchQueries) pra achar a fonte pelo nome que ela tiver
 *    no dia em que existir, e o dedupe é canônico
 *    (canonicalHqTitleKey): "Querida Becky" e "Dear Becky" são o
 *    mesmo item, nunca dois cards.
 *  - Coleção/guia: ordem de leitura ligando os ids reais que têm
 *    fonte e NOMEANDO os spin-offs sem fonte sem card falso — sem
 *    capa, sem id, sem link inventado (sourceStatus "no-source").
 *    Encaixes na principal: Herogasm após o #30, Highland Laddie
 *    após o #47, Butcher, Baker, Candlestickmaker após o #59 e
 *    Dear Becky como epílogo — nunca Highland/Butcher antes de
 *    Herogasm.
 *
 * Módulo puro de dados + montagem; quem busca série de verdade é a
 * rota (hqRoutes), reusando a vitrine pública e o gate HQ_DISABLED.
 * Leitura continua gated pelo ticket, como todo o resto.
 */
import type { HqId, HqItem, HqProviderId, HqSeries } from "./hqNow";

/** Normaliza pra comparar título/query: sem acento/caixa/pontuação,
 *  sem ano, edição, "#n" nem sufixo de site ("ler online"/"download"). */
export function normalizeHqSearchText(raw: unknown): string {
  return String(raw ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\(\d{4}\)/g, " ")
    .replace(/#\s*\d+(?:\.\d+)?/g, " ")
    .replace(/\b(volume|vol|capitulo|edicao)\s*\d+(?:\.\d+)?/g, " ")
    .replace(/\b(ler online|leitura online|download)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface HqSearchAliasGroup {
  /** Chave canônica estável do título (dedupe). */
  key: string;
  /** Título canônico (EN, como a fonte costuma listar). */
  canonicalTitle: string;
  /** Variantes pt/EN pesquisáveis, incluindo o canônico sem prefixo. */
  variants: string[];
  /** Coleção/guia a que o título pertence, se houver. */
  collectionSlug: string | null;
}

export const HQ_SEARCH_ALIAS_GROUPS: HqSearchAliasGroup[] = [
  {
    key: "the-boys",
    canonicalTitle: "The Boys",
    variants: ["The Boys"],
    collectionSlug: "the-boys",
  },
  {
    key: "the-boys-herogasm",
    canonicalTitle: "The Boys: Herogasm",
    variants: ["Herogasm", "The Boys: Herogasm"],
    collectionSlug: "the-boys",
  },
  {
    key: "the-boys-highland-laddie",
    canonicalTitle: "The Boys: Highland Laddie",
    variants: [
      "Highland Laddie",
      "The Boys: Highland Laddie",
      "Rapazinho das Montanhas",
      "O Rapaz Escocês",
      "Rapaz Escocês",
    ],
    collectionSlug: "the-boys",
  },
  {
    key: "the-boys-butcher-baker",
    canonicalTitle: "The Boys: Butcher, Baker, Candlestickmaker",
    // Ordem importa: expansão tem teto, pt entra antes de redundância EN.
    variants: [
      "Butcher, Baker, Candlestickmaker",
      "Pau pra Toda Obra",
      "Açougueiro Padeiro",
      "Butcher Baker",
      "Pau para Toda Obra",
      "Butcher Baker Candlestick Maker",
      "The Boys: Butcher, Baker, Candlestickmaker",
    ],
    collectionSlug: "the-boys",
  },
  {
    key: "the-boys-dear-becky",
    canonicalTitle: "The Boys: Dear Becky",
    variants: ["Dear Becky", "The Boys: Dear Becky", "Querida Becky"],
    collectionSlug: "the-boys",
  },
];

interface ScoredGroup {
  group: HqSearchAliasGroup;
  score: number;
  index: number;
}

/**
 * Grupos de alias que a query toca, do mais específico pro menos:
 * variante igual à query > query contendo a variante > variante
 * contendo a query (query curta tipo "becky"/"escocês"; mínimo 4
 * letras pra "pau" não arrastar o spin-off inteiro).
 */
export function matchHqSearchAliasGroups(query: string): HqSearchAliasGroup[] {
  const normalized = normalizeHqSearchText(query);
  if (!normalized) return [];
  const scored: ScoredGroup[] = [];
  HQ_SEARCH_ALIAS_GROUPS.forEach((group, index) => {
    let score = 0;
    for (const variant of group.variants) {
      const v = normalizeHqSearchText(variant);
      if (!v) continue;
      if (v === normalized) score = Math.max(score, 100 + v.length);
      else if (` ${normalized} `.includes(` ${v} `)) score = Math.max(score, 50 + v.length);
      else if (normalized.length >= 4 && ` ${v} `.includes(` ${normalized} `)) {
        score = Math.max(score, normalized.length);
      } else if (normalized.length >= 4 && v.includes(normalized)) {
        score = Math.max(score, normalized.length - 1);
      }
    }
    if (score > 0) scored.push({ group, score, index });
  });
  return scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.group);
}

/**
 * Expande a query nas variantes pt/EN dos grupos casados: original
 * primeiro, depois os títulos canônicos, depois as variantes — teto
 * de `limit` buscas por fonte (cache de busca absorve a repetição).
 * Query sem alias volta só ela mesma.
 */
export function expandHqSearchQueries(query: string, limit = 6): string[] {
  const original = String(query ?? "").trim();
  if (!original) return [];
  const groups = matchHqSearchAliasGroups(original);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string) => {
    const key = normalizeHqSearchText(candidate);
    if (!key || seen.has(key) || out.length >= limit) return;
    seen.add(key);
    out.push(candidate);
  };
  push(original);
  for (const group of groups) push(group.canonicalTitle);
  for (const group of groups) for (const variant of group.variants) push(variant);
  return out;
}

/**
 * Chave canônica de título pro dedupe entre fontes/variantes:
 * título conhecido (pt ou EN, com ou sem prefixo "The Boys:") vira
 * "alias:<key>" — mesmo item em qualquer nome/ano de edição.
 * Desconhecido mantém a chave normalizada (comportamento anterior),
 * então spin-off não catalogado nunca colide com a série principal.
 */
export function canonicalHqTitleKey(name: unknown): string {
  const normalized = normalizeHqSearchText(name);
  if (!normalized) return "";
  const candidates = new Set([normalized, normalized.replace(/^the boys /, "")]);
  for (const group of HQ_SEARCH_ALIAS_GROUPS) {
    for (const variant of group.variants) {
      const v = normalizeHqSearchText(variant);
      if (candidates.has(v) || candidates.has(v.replace(/^the boys /, ""))) {
        return `alias:${group.key}`;
      }
    }
  }
  return normalized;
}

export function isCanonicalAliasKey(key: string): boolean {
  return key.startsWith("alias:");
}

/** Coleções/guias que a query toca (pra busca apontar o guia mesmo
 *  quando o spin-off procurado ainda não tem fonte). */
export function collectionsForSearchQuery(
  query: string,
): { slug: string; title: string }[] {
  const slugs = new Set<string>();
  for (const group of matchHqSearchAliasGroups(query)) {
    if (group.collectionSlug) slugs.add(group.collectionSlug);
  }
  return HQ_COLLECTIONS.filter((collection) => slugs.has(collection.slug)).map(
    (collection) => ({ slug: collection.slug, title: collection.title }),
  );
}

// ---------------------------------------------------------------------
// Coleções / guias de ordem de leitura
// ---------------------------------------------------------------------

export interface HqCollectionEntryDef {
  key: string;
  title: string;
  /** Nome pt-BR conhecido, quando existe. */
  titlePt: string | null;
  aliases: string[];
  role: "principal" | "spin-off";
  /** Capítulos da obra completa (curadoria; o real vem da fonte). */
  expectedChapters: number;
  /** Id HQ Now com fonte legível; null = sem fonte, sem card falso. */
  seriesId: number | null;
  note: string;
}

export interface HqCollectionDef {
  slug: string;
  title: string;
  description: string;
  entries: HqCollectionEntryDef[];
}

export const HQ_COLLECTIONS: HqCollectionDef[] = [
  {
    slug: "the-boys",
    title: "The Boys",
    description:
      "Ordem de leitura do universo The Boys: leia a série principal pausando nos encaixes — " +
      "Herogasm depois do #30, Highland Laddie depois do #47 e Butcher, Baker, Candlestickmaker depois do #59 —, " +
      "termine a principal e feche com Dear Becky, o epílogo depois do fim. " +
      "Spin-off sem fonte de leitura aparece nomeado, sem card — nada de capa ou link inventado.",
    entries: [
      {
        key: "the-boys",
        title: "The Boys",
        titlePt: null,
        aliases: [],
        role: "principal",
        expectedChapters: 72,
        seriesId: 2927,
        note:
          "Série principal — comece por aqui e pause nos encaixes: Herogasm depois do #30, " +
          "Highland Laddie depois do #47 e Butcher, Baker, Candlestickmaker depois do #59. " +
          "Depois termine a principal antes de Dear Becky.",
      },
      {
        key: "the-boys-herogasm",
        title: "The Boys: Herogasm",
        titlePt: null,
        aliases: ["Herogasm"],
        role: "spin-off",
        expectedChapters: 6,
        seriesId: 349,
        note: "Encaixe na série principal: leia depois do capítulo #30 e volte pra principal.",
      },
      {
        key: "the-boys-highland-laddie",
        title: "The Boys: Highland Laddie",
        titlePt: "Rapazinho das Montanhas",
        aliases: ["O Rapaz Escocês"],
        role: "spin-off",
        expectedChapters: 6,
        seriesId: null,
        note:
          "Encaixe na série principal: leia depois do capítulo #47 e volte pra principal. " +
          "Ainda sem fonte de leitura aqui.",
      },
      {
        key: "the-boys-butcher-baker",
        title: "The Boys: Butcher, Baker, Candlestickmaker",
        titlePt: "Pau pra Toda Obra",
        aliases: ["Açougueiro Padeiro"],
        role: "spin-off",
        expectedChapters: 6,
        seriesId: null,
        note:
          "Encaixe na série principal: leia depois do capítulo #59 e volte pra principal. " +
          "Ainda sem fonte de leitura aqui.",
      },
      {
        key: "the-boys-dear-becky",
        title: "The Boys: Dear Becky",
        titlePt: "Querida Becky",
        aliases: [],
        role: "spin-off",
        expectedChapters: 8,
        seriesId: null,
        note:
          "Epílogo: leia depois de terminar a série principal. " +
          "Ainda sem fonte de leitura aqui.",
      },
    ],
  },
];

export function getHqCollectionDef(slug: string): HqCollectionDef | null {
  return HQ_COLLECTIONS.find((collection) => collection.slug === slug) || null;
}

/** Resumo pra listagem — sem bater na fonte, sem prometer disponibilidade ao vivo. */
export function listHqCollections(hasLocal?: (collectionKey: string) => boolean) {
  return HQ_COLLECTIONS.map((collection) => ({
    slug: collection.slug,
    title: collection.title,
    description: collection.description,
    totalEntries: collection.entries.length,
    linkedEntries: collection.entries.filter((entry) => entry.seriesId !== null || hasLocal?.(entry.key)).length,
    missingEntries: collection.entries.filter((entry) => entry.seriesId === null && !hasLocal?.(entry.key)).length,
  }));
}

export type HqCollectionEntryStatus = "available" | "no-source" | "unavailable";

export interface HqCollectionEntry {
  order: number;
  key: string;
  title: string;
  titlePt: string | null;
  aliases: string[];
  role: "principal" | "spin-off";
  expectedChapters: number;
  note: string;
  /** available = fonte respondeu com capítulos; no-source = sem fonte
   *  conhecida (sem card); unavailable = id conhecido, fonte fora. */
  sourceStatus: HqCollectionEntryStatus;
  available: boolean;
  seriesId: HqId | null;
  provider: HqProviderId | null;
  kind: "comics" | null;
  /** Capítulos reais na fonte; null quando não deu pra confirmar. */
  chapterCount: number | null;
  /** Card real da fonte; null sem fonte — nunca inventado. */
  item: HqItem | null;
}

export interface HqCollection {
  slug: string;
  title: string;
  description: string;
  entries: HqCollectionEntry[];
  totalEntries: number;
  availableEntries: number;
  missingEntries: number;
  stale?: boolean;
  degraded?: boolean;
}

type ResolveSeriesFn = (id: number) => Promise<{ series: HqSeries; stale: boolean }>;
export interface HqCollectionLocalSource {
  item: HqItem;
  chapterCount: number;
}
type ResolveLocalFn = (collectionKey: string) => HqCollectionLocalSource | null;

function itemSummary(series: HqSeries): HqItem {
  return {
    id: series.id,
    provider: series.provider,
    kind: series.kind,
    name: series.name,
    publisherId: series.publisherId,
    publisherName: series.publisherName,
    status: series.status,
    available: series.available,
    coverUrl: series.coverUrl,
  };
}

/**
 * Monta o guia resolvendo os ids com fonte na hora (nome/capa/contagem
 * reais da vitrine). Fonte fora não derruba o guia: a entrada fica
 * "unavailable" com o id conhecido, sem card, e degraded:true honesto.
 */
export async function buildHqCollection(
  slug: string,
  resolveSeries: ResolveSeriesFn,
  resolveLocal?: ResolveLocalFn,
): Promise<HqCollection | null> {
  const def = getHqCollectionDef(slug);
  if (!def) return null;
  let stale = false;
  let degraded = false;
  const entries = await Promise.all(
    def.entries.map(async (entry, index): Promise<HqCollectionEntry> => {
      const base = {
        order: index + 1,
        key: entry.key,
        title: entry.title,
        titlePt: entry.titlePt,
        aliases: entry.aliases,
        role: entry.role,
        expectedChapters: entry.expectedChapters,
        note: entry.note,
      };
      if (entry.seriesId === null) {
        const local = resolveLocal?.(entry.key);
        if (local && local.chapterCount > 0) {
          return {
            ...base,
            sourceStatus: "available",
            available: true,
            seriesId: local.item.id,
            provider: local.item.provider,
            kind: "comics",
            chapterCount: local.chapterCount,
            item: local.item,
          };
        }
        return {
          ...base,
          sourceStatus: "no-source",
          available: false,
          seriesId: null,
          provider: null,
          kind: null,
          chapterCount: null,
          item: null,
        };
      }
      try {
        const resolved = await resolveSeries(entry.seriesId);
        if (resolved.stale) stale = true;
        const chapterCount = resolved.series.chapters.length;
        const available = resolved.series.available && chapterCount > 0;
        if (!available) degraded = true;
        return {
          ...base,
          sourceStatus: available ? "available" : "unavailable",
          available,
          seriesId: entry.seriesId,
          provider: "hqnow",
          kind: "comics",
          chapterCount,
          item: itemSummary(resolved.series),
        };
      } catch {
        degraded = true;
        return {
          ...base,
          sourceStatus: "unavailable",
          available: false,
          seriesId: entry.seriesId,
          provider: "hqnow",
          kind: "comics",
          chapterCount: null,
          item: null,
        };
      }
    }),
  );
  return {
    slug: def.slug,
    title: def.title,
    description: def.description,
    entries,
    totalEntries: entries.length,
    availableEntries: entries.filter((entry) => entry.available).length,
    missingEntries: entries.filter((entry) => entry.sourceStatus === "no-source").length,
    ...(stale ? { stale: true } : {}),
    ...(degraded ? { degraded: true } : {}),
  };
}
