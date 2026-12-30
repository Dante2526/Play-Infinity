// Fontes extras de marcador de segmento (intro/recap/créditos) via
// servidor — as que o cliente não pode consultar direto:
// - AniSkip (api.aniskip.com/v2/skip-times): sem chave, mas chaveado por
//   MAL id + nº do episódio NO MAL. O mapeamento TMDB->MAL vem do
//   dataset Fribb/anime-lists (anime-list-full.json, raw do GitHub),
//   baixado preguiçosamente na 1ª consulta, indexado em memória e com
//   cópia do ÍNDICE (não do dataset inteiro) em disco.
// - IntroHater (introhater.com/api/v1/segments/{imdb}:{s}:{e}): leitura
//   aberta sem chave, mas limite por IP (300/15min sem chave) — via
//   servidor o cache por episódio é compartilhado entre clientes e não
//   depende de CORS. É AGREGADOR (importa Anime-Skip/IntroDB e recebe
//   contribuição própria; a API pública não expõe a origem por
//   segmento): o cliente trata o voto como agregador p/ não contar
//   eco de fonte já consultada como concordância independente.
//   Dados sob ODbL v1.0 — atribuição ao IntroHater.
// - PublicMetaDB (publicmetadb.com/api/external/skips): exige API key
//   (Bearer) e não tem CORS — por isso saiu do cliente (401 + erro
//   vermelho no console). Aqui a chave fica só no servidor, via env
//   PUBLICMETADB_API_KEY; sem chave a fonte fica desligada em silêncio.
//
// Contrato das rotas (skipMarkerRoutes.ts): sempre 200 com
// {segments:[{type:'intro'|'recap'|'credits',startMs,endMs}],transient?} — sem
// match, sem rede, sem chave ou upstream fora = segments vazio. Marcador
// é enfeite de UX: nunca vira erro visível nem bloqueia playback. A
// sanidade final contra a duração real e o consenso entre fontes são do
// cliente (creditsMarker.ts); aqui só normaliza e descarta o impossível.

import fs from "node:fs";
import path from "node:path";
import { isPrivateOrLocalHost } from "../utils/helpers";
import { fetchWithValidatedRedirects, readJsonWithCap } from "../utils/httpSecurity";

export type SkipSegmentType = "intro" | "recap" | "credits" | "preview";

export interface NormalizedSkipSegment {
  type: SkipSegmentType;
  startMs: number;
  endMs: number;
}

export interface SkipMarkerQuery {
  tmdbId: number;
  season: number;
  episode: number;
  /** Duração real conhecida (s): AniSkip usa p/ casar o corte certo. */
  durationSec?: number | null;
}

export const ANIME_LISTS_DEFAULT_URL =
  "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";
export const PUBLICMETADB_DEFAULT_BASE_URL = "https://publicmetadb.com";
export const INTROHATER_DEFAULT_BASE_URL = "https://introhater.com";
export const INTRODB_DEFAULT_BASE_URL = "https://api.introdb.app";

const ANIME_LISTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ANIME_LISTS_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const ANIME_LISTS_TIMEOUT_MS = 15_000;
const ANIME_LISTS_MAX_BYTES = 32 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 4_000;
const RESULT_POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESULT_NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000;
const RESULT_TRANSIENT_TTL_MS = 60 * 1000;
const RESULT_CACHE_MAX = 1000;
/** Segmento maior que isso não é intro/recap/créditos, é dado torto. */
const MAX_SEGMENT_MS = 60 * 60 * 1000;

type FetchFn = typeof fetch;

export interface SkipMarkerSourcesDeps {
  fetchFn?: FetchFn;
  now?: () => number;
  env?: Record<string, string | undefined>;
  /** Arquivo do índice TMDB->MAL em disco; null desliga (testes). */
  animeListsCacheFile?: string | null;
}

function positiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function validSegment(type: SkipSegmentType, startMs: unknown, endMs: unknown): NormalizedSkipSegment | null {
  const start = Number(startMs);
  const end = Number(endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start || end - start > MAX_SEGMENT_MS) return null;
  return { type, startMs: Math.round(start), endMs: Math.round(end) };
}

/**
 * Um segmento por tipo: intro/recap o mais cedo (abertura/recap reais),
 * créditos o mais tardio (créditos finais) — mesma regra do parse do
 * cliente, p/ as fontes concordarem sobre QUAL segmento estão votando.
 */
function dedupeSegments(segments: NormalizedSkipSegment[]): NormalizedSkipSegment[] {
  const byType = new Map<SkipSegmentType, NormalizedSkipSegment>();
  for (const seg of segments) {
    const current = byType.get(seg.type);
    if (!current) {
      byType.set(seg.type, seg);
    } else if ((seg.type === "credits" || seg.type === "preview") ? seg.startMs > current.startMs : seg.startMs < current.startMs) {
      byType.set(seg.type, seg);
    }
  }
  return [...byType.values()].sort((a, b) => a.startMs - b.startMs);
}

// ── AniSkip ────────────────────────────────────────────────────────────────

const ANISKIP_TYPE_MAP: Record<string, SkipSegmentType> = {
  op: "intro",
  "mixed-op": "intro",
  recap: "recap",
  ed: "credits",
  "mixed-ed": "credits",
};

/** Parse da resposta do AniSkip v2 ({found,results:[{interval,skipType}]}). */
export function parseAniSkipSegments(data: any): NormalizedSkipSegment[] {
  if (!data || data.found === false || !Array.isArray(data.results)) return [];
  const segments: NormalizedSkipSegment[] = [];
  for (const result of data.results) {
    const type = ANISKIP_TYPE_MAP[String(result?.skipType || "").toLowerCase()];
    if (!type) continue;
    const interval = result?.interval || {};
    // AniSkip manda segundos (float); normaliza p/ ms.
    const seg = validSegment(type, Number(interval.startTime) * 1000, Number(interval.endTime) * 1000);
    if (seg) segments.push(seg);
  }
  return dedupeSegments(segments);
}

// ── PublicMetaDB ───────────────────────────────────────────────────────────

const PUBLICMETADB_FIELDS: Array<[SkipSegmentType, string, string]> = [
  ["intro", "intro_start_ms", "intro_end_ms"],
  ["recap", "recap_start_ms", "recap_end_ms"],
  ["credits", "credits_start_ms", "credits_end_ms"],
  ["preview", "preview_start_ms", "preview_end_ms"],
];

function publicMetaDbRecords(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of ["data", "items", "results", "skips"]) {
    if (Array.isArray(data[key])) return data[key];
  }
  // Objeto único com os campos *_start_ms direto na raiz.
  if (PUBLICMETADB_FIELDS.some(([, start]) => start in data)) return [data];
  return [];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Parse do PublicMetaDB: a resposta é paginada e pode trazer VÁRIOS
 * registros do mesmo episódio (um por contribuinte). Um voto só por
 * fonte no consenso do cliente: mediana dos registros por segmento
 * (resiste a um registro torto melhor que a média ou o primeiro).
 * Segmento não submetido vem null/null e é ignorado.
 */
export function parsePublicMetaDbSegments(data: any): NormalizedSkipSegment[] {
  const records = publicMetaDbRecords(data);
  const segments: NormalizedSkipSegment[] = [];
  for (const [type, startField, endField] of PUBLICMETADB_FIELDS) {
    const starts: number[] = [];
    const ends: number[] = [];
    for (const record of records) {
      const seg = validSegment(type, record?.[startField], record?.[endField]);
      if (seg) {
        starts.push(seg.startMs);
        ends.push(seg.endMs);
      }
    }
    if (!starts.length) continue;
    const seg = validSegment(type, median(starts), median(ends));
    if (seg) segments.push(seg);
  }
  return dedupeSegments(segments);
}

// ── IntroHater ─────────────────────────────────────────────────────────────

const INTROHATER_LABEL_MAP: Record<string, SkipSegmentType> = {
  intro: "intro",
  opening: "intro",
  recap: "recap",
  outro: "credits",
  credits: "credits",
  ending: "credits",
  preview: "preview",
  // "Post-Credits" e afins ficam fora: cena pós-créditos não é alvo de pulo.
};

/**
 * Parse do IntroHater: array [{label,start,end,votes,verified,...}],
 * tempos em SEGUNDOS. Segmento com voto líquido negativo é a comunidade
 * dizendo que está errado — fora. Um por tipo (dedupeSegments).
 */
export function parseIntroHaterSegments(data: any): NormalizedSkipSegment[] {
  if (!Array.isArray(data)) return [];
  const segments: NormalizedSkipSegment[] = [];
  for (const item of data) {
    const type = INTROHATER_LABEL_MAP[String(item?.label || "").trim().toLowerCase()];
    if (!type) continue;
    const votes = Number(item?.votes);
    if (Number.isFinite(votes) && votes < 0) continue;
    const seg = validSegment(type, Number(item?.start) * 1000, Number(item?.end) * 1000);
    if (seg) segments.push(seg);
  }
  return dedupeSegments(segments);
}

// ── IntroDB.app ────────────────────────────────────────────────────────────
// CORS só p/ origem introdb.app: cliente direto era bloqueado em toda
// abertura (console 2026-12-29). Via servidor, igual IntroHater.
export function parseIntroDbSegments(data: any): NormalizedSkipSegment[] {
  const items = Array.isArray(data) ? data : Array.isArray(data?.segments) ? data.segments : [];
  const segments: NormalizedSkipSegment[] = [];
  for (const item of items) {
    const type = INTROHATER_LABEL_MAP[String(item?.type || item?.label || "").trim().toLowerCase()];
    if (!type) continue;
    const toMs=(ms:any,sec:any,bare:any)=>{const v=ms??(sec!=null?Number(sec)*1000:bare!=null?(Number(bare)<10000?Number(bare)*1000:Number(bare)):null);return v==null?null:Number(v)};
    const seg=validSegment(type,toMs(item?.start_ms??item?.startMs,item?.start_sec??item?.startSec,item?.start),toMs(item?.end_ms??item?.endMs,item?.end_sec??item?.endSec,item?.end));
    if(seg)segments.push(seg);
  }
  // Shape {intro:{...},recap:{...},credits/outro:{...}}
  if(!items.length&&data&&typeof data==='object'){
    for(const [key,type] of [['intro','intro'],['recap','recap'],['credits','credits'],['outro','credits'],['preview','preview']] as const){
      const v=Array.isArray(data[key])?data[key][0]:data[key]; if(!v)continue;
      const seg=validSegment(type,Number(v.start_ms??v.startMs??(v.start_sec??v.startSec??v.start)*1000),Number(v.end_ms??v.endMs??(v.end_sec??v.endSec??v.end)*1000));
      if(seg)segments.push(seg);
    }
  }
  return dedupeSegments(segments);
}

// ── Mapeamento TMDB -> MAL (Fribb/anime-lists) ─────────────────────────────

export interface AnimeListEntry {
  malId: number;
  /** Somar ao episódio do TMDB p/ chegar no episódio do MAL/AniDB. */
  episodeOffset: number;
}

/**
 * Índice `${tmdbTvId}:${seasonTmdb}` -> MAL. Só entradas de TV com
 * mal_id: filme não tem episódio p/ AniSkip. `season.tmdb` ausente =
 * temporada 1 (convenção do dataset); temporada pedida sem entrada
 * exata NÃO cai pra outra temporada — cada temporada de anime costuma
 * ser um MAL id próprio, e chutar marcaria o episódio errado.
 */
export function buildAnimeListIndex(data: unknown): Map<string, AnimeListEntry> {
  const index = new Map<string, AnimeListEntry>();
  if (!Array.isArray(data)) return index;
  for (const item of data) {
    const malId = positiveInt(item?.mal_id);
    if (!malId) continue;
    // Filme não tem episódio p/ AniSkip e o id dele mora em outro
    // namespace do TMDB: indexar como TV colidia com série de mesmo
    // id numérico. Especial/OVA sem temporada explícita também não
    // pode virar "temporada 1" por default.
    const type = String(item?.type || "").trim().toUpperCase();
    if (type === "MOVIE") continue;
    const tmdbRaw = item?.themoviedb_id;
    const tmdbTvId =
      tmdbRaw && typeof tmdbRaw === "object" ? positiveInt(tmdbRaw.tv) : positiveInt(tmdbRaw);
    if (!tmdbTvId) continue;
    // Número simples (formato antigo) só é TV se o tipo confirmar:
    // sem isso, filme/OVA antigo entrava no namespace de TV.
    if (!(tmdbRaw && typeof tmdbRaw === "object") && type && type !== "TV" && type !== "ONA") continue;
    // season.tmdb=0 é especial/OVA no dataset: positiveInt(0)=null e
    // o ?? 1 sequestrava a T1 (primeira entrada vence). Temporada
    // explícita inválida descarta; ausente só vale p/ TV/ONA/sem tipo.
    const rawSeason = item?.season?.tmdb;
    if (rawSeason != null && !positiveInt(rawSeason)) continue;
    if (rawSeason == null && type && type !== "TV" && type !== "ONA") continue;
    const season = positiveInt(rawSeason) ?? 1;
    const offsetRaw = Number(item?.episode_offset?.tmdb);
    const episodeOffset = Number.isInteger(offsetRaw) ? offsetRaw : 0;
    const key = `${tmdbTvId}:${season}`;
    // Duplicata no dataset: a primeira vence (determinístico).
    if (!index.has(key)) index.set(key, { malId, episodeOffset });
  }
  return index;
}

interface ResultCacheEntry {
  segments: NormalizedSkipSegment[];
  expiresAt: number;
  transient: boolean;
}

export interface SkipMarkerResult {
  segments: NormalizedSkipSegment[];
  /** true = falha transitória: NÃO é ausência definitiva. */
  transient: boolean;
}

/** Nome da auditoria v1.5.160 p/ o mesmo resultado {segments,transient}. */
export type SkipMarkerFetchResult = SkipMarkerResult;

function defaultPersistentAnimeListsCachePath(cwd: string = process.cwd()): string {
  // Em produção na VPS Oracle (cwd = /home/ubuntu/play-infinity/releases/<sha>),
  // persiste o índice (~350 KB) em shared-data fora da release para não rebaixar
  // nem re-parsear 22 MB de anime-list-full.json a cada deploy.
  const deployRoot = path.resolve(cwd, "..", "..");
  try {
    if (path.basename(path.resolve(cwd, "..")) === "releases" && fs.existsSync(deployRoot)) {
      return path.join(deployRoot, "shared-data", "anime-lists-index.json");
    }
  } catch {
    // Fallback local abaixo.
  }
  return path.join(cwd, "data", "anime-lists-index.json");
}

/** Corpo de erro/404 não lido prende o socket keep-alive: cancela. */
async function cancelBody(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* já fechado */ }
}

export function createSkipMarkerSources(deps: SkipMarkerSourcesDeps = {}) {
  const customFetch = deps.fetchFn;
  // Anti-SSRF da auditoria v1.5.160: redirect validado salto a salto,
  // host privado/local barrado, só https. Fetch injetado (teste) segue
  // recebendo signal+headers como antes.
  const safeFetch = async (url: string, init: { timeoutMs: number; headers: Record<string, string> }): Promise<Response> => {
    if (customFetch) {
      return customFetch(url, {
        signal: AbortSignal.timeout(init.timeoutMs),
        headers: init.headers,
      });
    }
    return fetchWithValidatedRedirects(url, {
      headers: init.headers,
      timeoutMs: init.timeoutMs,
      maxRedirects: 3,
      checkPrivateHost: isPrivateOrLocalHost,
      validateUrl: (u) => u.protocol === "https:",
    });
  };
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  const cacheFile =
    deps.animeListsCacheFile === undefined
      ? env.SKIP_MARKER_ANIME_LISTS_CACHE?.trim() || defaultPersistentAnimeListsCachePath()
      : deps.animeListsCacheFile;

  let animeIndex: Map<string, AnimeListEntry> | null = null;
  let animeIndexFetchedAt = 0;
  let animeIndexInflight: Promise<Map<string, AnimeListEntry> | null> | null = null;
  let animeIndexRetryAfter = 0;

  const resultCache = new Map<string, ResultCacheEntry>();
  const resultInflight = new Map<string, Promise<SkipMarkerResult>>();

  function readDiskIndex(): { index: Map<string, AnimeListEntry>; fetchedAt: number } | null {
    if (!cacheFile) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      // version 2: índice gravado antes do filtro season=0/filme pode
      // ter MAL errado na T1 — não serve, baixa de novo.
      if (!parsed || parsed.version !== 2 || !Array.isArray(parsed.entries) || !Number.isFinite(parsed.fetchedAt)) return null;
      const index = new Map<string, AnimeListEntry>();
      for (const [key, malId, episodeOffset] of parsed.entries) {
        if (typeof key === "string" && positiveInt(malId)) {
          index.set(key, { malId, episodeOffset: Number.isInteger(episodeOffset) ? episodeOffset : 0 });
        }
      }
      return index.size ? { index, fetchedAt: parsed.fetchedAt } : null;
    } catch {
      return null; // sem arquivo/corrompido = baixa de novo, sem drama
    }
  }

  function writeDiskIndex(index: Map<string, AnimeListEntry>, fetchedAt: number): void {
    if (!cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.tmp-${process.pid}`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({
          version: 2,
          fetchedAt,
          entries: [...index.entries()].map(([key, e]) => [key, e.malId, e.episodeOffset]),
        }),
      );
      fs.renameSync(tmp, cacheFile);
    } catch {
      // Disco cheio/sem permissão: segue só em memória.
    }
  }

  /**
   * Índice vigente ou null (sem rede e sem cópia). Stale-if-error: cópia
   * vencida continua valendo se o refresh falhar — mapeamento velho é
   * melhor que nenhum, e falha de rede nunca vira "anime sem marcador"
   * definitivo. Refresh falho entra em cooldown p/ não martelar o GitHub
   * a cada episódio.
   */
  async function loadAnimeIndex(): Promise<Map<string, AnimeListEntry> | null> {
    const t = now();
    if (animeIndex && t - animeIndexFetchedAt < ANIME_LISTS_TTL_MS) return animeIndex;
    if (!animeIndex) {
      const disk = readDiskIndex();
      if (disk) {
        animeIndex = disk.index;
        animeIndexFetchedAt = disk.fetchedAt;
        if (t - animeIndexFetchedAt < ANIME_LISTS_TTL_MS) return animeIndex;
      }
    }
    if (t < animeIndexRetryAfter) return animeIndex;
    if (!animeIndexInflight) {
      animeIndexInflight = (async () => {
        try {
          const url = env.SKIP_MARKER_ANIME_LISTS_URL?.trim() || ANIME_LISTS_DEFAULT_URL;
          const res = await safeFetch(url, {
            timeoutMs: ANIME_LISTS_TIMEOUT_MS,
            headers: { accept: "application/json" },
          });
          if (!res.ok) await cancelBody(res);
          const data = res.ok ? await readJsonWithCap(res, ANIME_LISTS_MAX_BYTES) : null;
          const index = buildAnimeListIndex(data);
          if (!index.size) throw new Error("anime-lists vazio/ilegível");
          animeIndex = index;
          animeIndexFetchedAt = now();
          writeDiskIndex(index, animeIndexFetchedAt);
          return index;
        } catch {
          animeIndexRetryAfter = now() + ANIME_LISTS_RETRY_COOLDOWN_MS;
          return animeIndex; // stale ou null
        } finally {
          animeIndexInflight = null;
        }
      })();
    }
    return animeIndexInflight;
  }

  /** Cache de resultado por fonte+episódio, com dedup de inflight. */
  async function cachedResult(
    key: string,
    load: () => Promise<{ segments: NormalizedSkipSegment[]; definitive: boolean }>,
  ): Promise<SkipMarkerResult> {
    const hit = resultCache.get(key);
    if (hit && hit.expiresAt > now()) return { segments: hit.segments, transient: hit.transient };
    if (hit) resultCache.delete(key);
    let promise = resultInflight.get(key);
    if (!promise) {
      promise = (async (): Promise<SkipMarkerResult> => {
        let segments: NormalizedSkipSegment[] = [];
        let transient = true;
        let ttl = RESULT_TRANSIENT_TTL_MS;
        try {
          const result = await load();
          segments = result.segments;
          transient = !result.definitive && segments.length === 0;
          ttl = segments.length
            ? RESULT_POSITIVE_TTL_MS
            : result.definitive
              ? RESULT_NEGATIVE_TTL_MS
              : RESULT_TRANSIENT_TTL_MS;
        } catch {
          segments = [];
          transient = true;
        }
        if (resultCache.size >= RESULT_CACHE_MAX && !resultCache.has(key)) {
          resultCache.delete(resultCache.keys().next().value!);
        }
        resultCache.set(key, { segments, expiresAt: now() + ttl, transient });
        return { segments, transient };
      })();
      resultInflight.set(key, promise);
    }
    try {
      return await promise;
    } finally {
      if (resultInflight.get(key) === promise) resultInflight.delete(key);
    }
  }

  async function fetchAniSkipSegments(query: SkipMarkerQuery): Promise<SkipMarkerResult> {
    const durationKey =
      query.durationSec && Number.isFinite(query.durationSec) && query.durationSec > 0
        ? Math.round(query.durationSec)
        : 0;
    return cachedResult(
      `aniskip:${query.tmdbId}:${query.season}:${query.episode}:${durationKey}`,
      async () => {
        const index = await loadAnimeIndex();
        const entry = index?.get(`${query.tmdbId}:${query.season}`);
        // Sem mapeamento: definitivo p/ este dataset (não é anime ou a
        // temporada não está mapeada) — negativo longo, sem martelar.
        if (!entry) return { segments: [], definitive: Boolean(index) };
        const malEpisode = query.episode + entry.episodeOffset;
        if (malEpisode < 1) return { segments: [], definitive: true };
        const params = new URLSearchParams();
        for (const type of ["op", "ed", "mixed-op", "mixed-ed", "recap"]) {
          params.append("types[]", type);
        }
        params.set("episodeLength", String(durationKey));
        const res = await safeFetch(
          `https://api.aniskip.com/v2/skip-times/${entry.malId}/${malEpisode}?${params.toString()}`,
          { timeoutMs: UPSTREAM_TIMEOUT_MS, headers: { accept: "application/json" } },
        );
        // 404 = ninguém marcou este episódio: ausência definitiva.
        if (res.status === 404) { await cancelBody(res); return { segments: [], definitive: true }; }
        if (!res.ok) { await cancelBody(res); return { segments: [], definitive: false }; }
        const data = await readJsonWithCap(res, 1024 * 1024);
        if (!data) return { segments: [], definitive: false };
        return { segments: parseAniSkipSegments(data), definitive: true };
      },
    );
  }

  async function fetchPublicMetaDbSegments(query: SkipMarkerQuery): Promise<SkipMarkerResult> {
    const apiKey = env.PUBLICMETADB_API_KEY?.trim();
    // Sem chave: fonte desligada, sem fetch e sem erro (o cliente já
    // sofreu com o 401+CORS quando isto era consultado do navegador).
    // Sem chave é configuração, não ausência do episódio: transitório
    // p/ ativar a chave depois não ficar preso no negativo de 7d.
    if (!apiKey) return { segments: [], transient: true };
    return cachedResult(
      `publicmetadb:${query.tmdbId}:${query.season}:${query.episode}`,
      async () => {
        const base = (env.PUBLICMETADB_BASE_URL?.trim() || PUBLICMETADB_DEFAULT_BASE_URL).replace(/\/+$/, "");
        const params = new URLSearchParams({
          tmdb_id: String(query.tmdbId),
          media_type: "tv",
          season: String(query.season),
          episode: String(query.episode),
          perPage: "30",
        });
        const res = await safeFetch(`${base}/api/external/skips?${params.toString()}`, {
          timeoutMs: UPSTREAM_TIMEOUT_MS,
          headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
        });
        if (res.status === 404) { await cancelBody(res); return { segments: [], definitive: true }; }
        // 401/403 (chave inválida) e 429: transitório — se a chave for
        // corrigida no env, volta a contribuir sem esperar o negativo.
        if (!res.ok) { await cancelBody(res); return { segments: [], definitive: false }; }
        const data = await readJsonWithCap(res, 1024 * 1024);
        if (!data) return { segments: [], definitive: false };
        return { segments: parsePublicMetaDbSegments(data), definitive: true };
      },
    );
  }

  async function fetchIntroHaterSegments(query: {
    imdbId: string;
    season: number;
    episode: number;
  }): Promise<SkipMarkerResult> {
    const imdbId = String(query.imdbId || "").trim();
    if (!/^tt\d+$/.test(imdbId)) return { segments: [], transient: false };
    return cachedResult(
      `introhater:${imdbId}:${query.season}:${query.episode}`,
      async () => {
        const base = (env.INTROHATER_BASE_URL?.trim() || INTROHATER_DEFAULT_BASE_URL).replace(/\/+$/, "");
        const headers: Record<string, string> = { accept: "application/json" };
        // Chave opcional (grátis no console deles) só sobe o limite de
        // leitura; sem chave a leitura aberta já funciona.
        const apiKey = env.INTROHATER_API_KEY?.trim();
        if (apiKey) headers["x-api-key"] = apiKey;
        const res = await safeFetch(
          `${base}/api/v1/segments/${imdbId}:${query.season}:${query.episode}`,
          { timeoutMs: UPSTREAM_TIMEOUT_MS, headers },
        );
        if (res.status === 404) { await cancelBody(res); return { segments: [], definitive: true }; }
        // 429 (limite por IP) e 5xx: transitório, negativo curto.
        if (!res.ok) { await cancelBody(res); return { segments: [], definitive: false }; }
        const data = await readJsonWithCap(res, 1024 * 1024);
        if (!data) return { segments: [], definitive: false };
        return { segments: parseIntroHaterSegments(data), definitive: true };
      },
    );
  }

  async function fetchIntroDbSegments(query:{imdbId:string;season:number;episode:number}):Promise<SkipMarkerResult>{
    const imdbId=String(query.imdbId||"").trim();
    if(!/^tt\d+$/.test(imdbId))return{segments:[],transient:false};
    return cachedResult(`introdb:${imdbId}:${query.season}:${query.episode}`,async()=>{
      const base=(env.INTRODB_BASE_URL?.trim()||INTRODB_DEFAULT_BASE_URL).replace(/\/+$/,"");
      const params=new URLSearchParams({imdb_id:imdbId,season:String(query.season),episode:String(query.episode)});
      const res=await safeFetch(`${base}/segments?${params.toString()}`,{timeoutMs:UPSTREAM_TIMEOUT_MS,headers:{accept:"application/json"}});
      if(res.status===404){await cancelBody(res);return{segments:[],definitive:true};}
      if(!res.ok){await cancelBody(res);return{segments:[],definitive:false};}
      const data=await readJsonWithCap(res,1024*1024);
      if(!data)return{segments:[],definitive:false};
      return{segments:parseIntroDbSegments(data),definitive:true};
    });
  }
  return {
    fetchAniSkipSegments,
    fetchPublicMetaDbSegments,
    fetchIntroHaterSegments,
    fetchIntroDbSegments,
    // Aliases *Result da auditoria v1.5.160: mesmo {segments,transient}.
    fetchAniSkipResult: fetchAniSkipSegments,
    fetchPublicMetaDbResult: fetchPublicMetaDbSegments,
    fetchIntroHaterResult: fetchIntroHaterSegments,
    loadAnimeIndex,
  };
}

export type SkipMarkerSources = ReturnType<typeof createSkipMarkerSources>;

/** Instância do processo (rotas). Preguiçosa: nada baixa no boot. */
export const skipMarkerSources: SkipMarkerSources = createSkipMarkerSources();
