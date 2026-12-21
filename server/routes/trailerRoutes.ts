import { Router } from "express";
import { readJsonWithCap } from "../utils/httpSecurity";
import {
  fetchOfficialPortugueseTrailers,
  OfficialPortugueseTrailer,
  YoutubeTrailerIdentity,
} from "../services/youtubeTrailer";

const router = Router();

/**
 * Reserva PT-BR/PT-PT de trailer quando o TMDB só tem inglês.
 *
 * A identidade da obra (título localizado/original/alternativos,
 * provedor/empresa/rede) vem do TMDB no servidor — o cliente só manda
 * id+tipo, então ninguém usa a rota como buscador genérico do YouTube.
 * Cache: positivo 7 dias, ausência confirmada 1h, falha transitória
 * 60s (transitório nunca vira ausência longa).
 */
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 60 * 60 * 1000;
const TRANSIENT_TTL_MS = 60 * 1000;
const CACHE_MAX = 500;

interface CacheEntry {
  results: OfficialPortugueseTrailer[];
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<CacheEntry>>();

function setCache(key: string, entry: CacheEntry): void {
  if (cache.size >= CACHE_MAX && !cache.has(key)) {
    cache.delete(cache.keys().next().value!);
  }
  cache.set(key, entry);
}

async function fetchTmdbIdentity(
  id: number,
  type: "movie" | "tv"
): Promise<{ identity: YoutubeTrailerIdentity | null; status: number }> {
  const apiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY || "";
  const query = new URLSearchParams({
    language: "pt-BR",
    append_to_response: "watch/providers,alternative_titles",
    api_key: apiKey,
  });
  const response = await fetch(`https://api.themoviedb.org/3/${type}/${id}?${query.toString()}`, {
    signal: AbortSignal.timeout(10000),
    headers: { accept: "application/json" },
  });
  const data = await readJsonWithCap(response, 2 * 1024 * 1024);
  if (!response.ok || !data || Number(data.id) !== id) {
    return { identity: null, status: response.status };
  }

  const officialNames = new Set<string>();
  const providersByCountry = data["watch/providers"]?.results || {};
  for (const country of ["BR", "PT"]) {
    const groups = providersByCountry[country] || {};
    for (const group of ["flatrate", "free", "ads", "rent", "buy"]) {
      for (const provider of groups[group] || []) {
        if (provider?.provider_name) officialNames.add(String(provider.provider_name));
      }
    }
  }
  for (const company of data.production_companies || []) {
    if (company?.name) officialNames.add(String(company.name));
  }
  for (const network of data.networks || []) {
    if (network?.name) officialNames.add(String(network.name));
  }

  const alternativeRaw = data.alternative_titles?.titles || data.alternative_titles?.results || [];
  const alternativeTitles = (Array.isArray(alternativeRaw) ? alternativeRaw : [])
    .filter((entry: any) => ["BR", "PT", "US", "GB"].includes(String(entry?.iso_3166_1 || "").toUpperCase()))
    .sort((a: any, b: any) =>
      ["BR", "PT", "US", "GB"].indexOf(String(a?.iso_3166_1 || "").toUpperCase()) -
      ["BR", "PT", "US", "GB"].indexOf(String(b?.iso_3166_1 || "").toUpperCase()))
    .map((entry: any) => String(entry?.title || "").trim())
    .filter(Boolean)
    .slice(0, 8);

  const date = String(data.release_date || data.first_air_date || "");
  const year = /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : undefined;

  return {
    status: response.status,
    identity: {
      type,
      localizedTitle: String(data.title || data.name || "").trim(),
      originalTitle: String(data.original_title || data.original_name || "").trim() || undefined,
      alternativeTitles,
      year,
      originalLanguage: typeof data.original_language === "string" ? data.original_language : undefined,
      originCountries: Array.isArray(data.origin_country) ? data.origin_country.map(String) : undefined,
      officialNames: [...officialNames],
    },
  };
}

router.get("/api/trailer-youtube-pt", async (req, res) => {
  const id = Number(req.query.id);
  const type = req.query.type === "tv" ? "tv" : req.query.type === "movie" ? "movie" : null;
  if (!Number.isInteger(id) || id <= 0 || !type) {
    return res.status(400).json({ results: [], error: "id/tipo inválidos." });
  }

  const cacheKey = `${type}:${id}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.json({ results: cached.results, source: "youtube-official", cached: true });
  }
  if (cached) cache.delete(cacheKey);

  let promise = inflight.get(cacheKey);
  if (!promise) {
    promise = (async (): Promise<CacheEntry> => {
      try {
        const { identity, status } = await fetchTmdbIdentity(id, type);
        if (!identity || !identity.localizedTitle) {
          const ttl = status === 404 ? NEGATIVE_TTL_MS : TRANSIENT_TTL_MS;
          return { results: [], expiresAt: Date.now() + ttl };
        }
        const { results, transientFailure } = await fetchOfficialPortugueseTrailers(identity);
        const ttl = results.length > 0
          ? POSITIVE_TTL_MS
          : transientFailure
            ? TRANSIENT_TTL_MS
            : NEGATIVE_TTL_MS;
        return { results, expiresAt: Date.now() + ttl };
      } catch {
        return { results: [], expiresAt: Date.now() + TRANSIENT_TTL_MS };
      }
    })();
    inflight.set(cacheKey, promise);
  }

  try {
    const entry = await promise;
    setCache(cacheKey, entry);
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.json({ results: entry.results, source: "youtube-official" });
  } finally {
    if (inflight.get(cacheKey) === promise) inflight.delete(cacheKey);
  }
});

export default router;
