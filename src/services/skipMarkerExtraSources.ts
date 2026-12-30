// Fontes extras de marcador via NOSSO servidor (AniSkip + PublicMetaDB),
// p/ plugar no consenso do creditsMarker.ts numa integração posterior:
// - AniSkip exige MAL id (mapeamento TMDB->MAL mora no servidor);
// - PublicMetaDB exige API key e não tem CORS (saiu do cliente por
//   401 + erro vermelho no console; a chave fica só no servidor).
//
// Este módulo NÃO é chamado por ninguém ainda de propósito: quem integra
// decide como os votos entram no consenso (MarkerSourceId é união
// fechada em creditsMarker.ts) e como o cache positivo/negativo/parcial
// trata estas fontes. O retorno já vem no formato do consenso:
// {source, segments: RawEpisodeSegments, failed} — `failed=true` é
// timeout/rede/HTTP ruim falando com o NOSSO servidor OU o servidor
// marcando transient=true (upstream fora/429/sem chave: transitório,
// não prova ausência); 200 vazio sem transient é ausência definitiva.

import type { RawEpisodeSegments, SegmentKind } from "./creditsMarker";

export type ExtraSkipSourceId = "aniskip" | "publicmetadb" | "introhater" | "introdb";

export interface ExtraSkipSourceResult {
  source: ExtraSkipSourceId;
  segments: RawEpisodeSegments;
  /** true = não deu p/ saber (timeout/rede); false = resposta definitiva. */
  failed: boolean;
}

export interface ExtraSkipSourcesQuery {
  tmdbId?: number | null;
  /** IntroHater é chaveado por IMDb (agregador: ver creditsMarker). */
  imdbId?: string | null;
  season: number;
  episode: number;
  /** Duração real conhecida (s): o servidor repassa ao AniSkip. */
  durationSec?: number;
}

export const EXTRA_SKIP_SOURCES_TIMEOUT_MS = 3_000;

const EMPTY: RawEpisodeSegments = { intro: null, recap: null, credits: null, preview: null };

function isKind(value: unknown): value is SegmentKind {
  return value === "intro" || value === "recap" || value === "credits" || value === "preview";
}

/** Parse tolerante de {segments:[{type,startMs,endMs}]} do servidor. */
export function parseExtraSkipSegments(data: any): RawEpisodeSegments {
  const segments: RawEpisodeSegments = { ...EMPTY };
  if (!data || !Array.isArray(data.segments)) return segments;
  for (const item of data.segments) {
    if (!isKind(item?.type) || segments[item.type]) continue;
    const startMs = Number(item.startMs);
    const endMs = Number(item.endMs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    if (startMs < 0 || endMs <= startMs) continue;
    segments[item.type] = { startSec: startMs / 1000, endSec: endMs / 1000 };
  }
  return segments;
}

/**
 * Busca as duas rotas em paralelo, timeout curto por fonte, falha
 * silenciosa por fonte. Sem tmdbId válido devolve [] (nenhuma fonte
 * consultável — as duas são chaveadas por TMDB). Nunca lança.
 */
export async function fetchExtraSkipSources(
  query: ExtraSkipSourcesQuery,
  opts: { fetcher?: typeof fetch; timeoutMs?: number; baseUrl?: string } = {},
): Promise<ExtraSkipSourceResult[]> {
  const tmdbId =
    query.tmdbId && Number.isInteger(query.tmdbId) && query.tmdbId > 0 ? query.tmdbId : null;
  const imdbId = query.imdbId && /^tt\d+$/.test(query.imdbId.trim()) ? query.imdbId.trim() : null;
  if (!tmdbId && !imdbId) return [];
  if (!Number.isInteger(query.season) || query.season < 1) return [];
  if (!Number.isInteger(query.episode) || query.episode < 1) return [];

  const params = new URLSearchParams({
    season: String(query.season),
    episode: String(query.episode),
  });
  if (tmdbId) params.set("tmdbId", String(tmdbId));
  if (imdbId) params.set("imdbId", imdbId);
  if (query.durationSec && Number.isFinite(query.durationSec) && query.durationSec > 0) {
    params.set("durationSec", String(Math.round(query.durationSec)));
  }
  const base = (opts.baseUrl || "").replace(/\/+$/, "");
  const fetcher = opts.fetcher ?? fetch;
  const timeoutMs = opts.timeoutMs ?? EXTRA_SKIP_SOURCES_TIMEOUT_MS;

  const fetchSource = async (source: ExtraSkipSourceId): Promise<ExtraSkipSourceResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetcher(`${base}/api/skip-markers/${source}?${params.toString()}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return { source, segments: { ...EMPTY }, failed: true };
      const data = await res.json().catch(() => undefined);
      if (data === undefined) return { source, segments: { ...EMPTY }, failed: true };
      return { source, segments: parseExtraSkipSegments(data), failed: data?.transient === true };
    } catch {
      return { source, segments: { ...EMPTY }, failed: true };
    } finally {
      clearTimeout(timer);
    }
  };

  const wanted: ExtraSkipSourceId[] = [];
  if (tmdbId) wanted.push("aniskip", "publicmetadb");
  if (imdbId) wanted.push("introhater", "introdb");
  return Promise.all(wanted.map(fetchSource));
}
