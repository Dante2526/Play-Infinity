/**
 * Sync automático dos catálogos Encontrei/Vizer + snapshot runtime de IDs.
 *
 * Limitação honesta do upstream: nem encontrei.me nem Vizer expõem um
 * endpoint de catálogo completo viável (o snapshot em disco veio de scrape
 * offline). O melhor esforço em runtime é o refresh INCREMENTAL que os
 * resolvers já fazem: varrer as listagens recentes (página 1 de
 * /series/online/ e /filmes/online/, teto de 12 candidatos novos por
 * tipo/fonte, cache de listagem de 10min) e mapear tmdb_id dos itens que
 * ainda não estão no snapshot. Este serviço agenda esse refresh a cada
 * 6–12h (padrão 8h, só instância primária do PM2, com jitter), verifica
 * cada título novo com 1 lookup leve (playerData do ep. 1x1 / filme —
 * nunca baixa mídia), persiste o descoberto num OVERLAY runtime
 * (data/catalog-overlay.json, escrita atômica) e regenera o snapshot de
 * IDs disponíveis (data/available-tmdb-ids.runtime.json, fora do bundle)
 * servido por GET /api/available-tmdb-ids.
 *
 * Validação/rollback: overlay só cresce por união (nunca encolhe) e o
 * snapshot candidato é rejeitado se o total cair >10% vs. o anterior ou
 * ficar abaixo do piso — nesses casos o arquivo anterior é mantido.
 * Falha de rede/parse nunca sobrescreve o que já está em disco.
 *
 * Instâncias secundárias não sincronizam, mas aplicam o overlay em disco
 * (mtime) para enxergar o que a primária descobriu.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import {
  loadCatalogs,
  getEncontreiMovieIndex,
  getEncontreiEpisodeIndex,
  getEncontreiSeriesSeasonsIndex,
  getVizerMovieIndex,
  getVizerEpisodeIndex,
  getVizerSeriesSeasonsIndex,
  tmdbToSerieIdMap,
} from "./catalogueStore";
import { ensureEncontreiFreshContent, resolveEncontreiEpisode, resolveEncontreiMovie } from "./encontreiResolver";
import { ensureVizerFreshContent, resolveVizerEpisode, resolveVizerMovie, _tmdbToVizerMovieIdMap } from "./vizerResolver";
import { getSaimoStore } from "./saimoSqliteStore";
import { getAnidigitalStore } from "./anidigitalSqliteStore";
import { getMeusAnimesStore } from "./meusanimesSqliteStore";

// ---------------------------------------------------------------------------
// Caminhos runtime (fora do bundle; data/ já é o dir de estado na VPS)
// ---------------------------------------------------------------------------

export function catalogRuntimeDir(): string {
  return process.env.CATALOG_RUNTIME_DIR?.trim() || path.join(process.cwd(), "data");
}
export const overlayFilePath = () => path.join(catalogRuntimeDir(), "catalog-overlay.json");
export const runtimeSnapshotPath = () => path.join(catalogRuntimeDir(), "available-tmdb-ids.runtime.json");
export const deadSourceIdsPath = () => path.join(catalogRuntimeDir(), "dead-source-ids.json");
const committedSnapshotPaths = () => [
  path.join(process.cwd(), "data", "available-tmdb-ids.json"),
  path.join(process.cwd(), "public", "data", "available-tmdb-ids.json"),
];

// ---------------------------------------------------------------------------
// Tipos do overlay / snapshot
// ---------------------------------------------------------------------------

export interface OverlayMovie {
  tmdb_id: number;
  video_id?: number;
  title?: string;
  audio?: string;
  servers?: Record<string, string>;
  server_audio?: Record<string, string>;
  verified: boolean;
  discoveredAt: string;
}
export interface OverlaySeries {
  tmdb_id: number;
  serie_id: number;
  verified: boolean;
  discoveredAt: string;
}
export interface OverlayEpisode {
  tmdb_id: number;
  serie_id?: number;
  season: number;
  episode: number;
  audio?: string;
  servers?: Record<string, string>;
  server_audio?: Record<string, string>;
  discoveredAt: string;
}
export interface CatalogOverlay {
  version: 1;
  updatedAt: string;
  movies: OverlayMovie[];
  series: OverlaySeries[];
  episodes: OverlayEpisode[];
}

export interface AvailableIdsSnapshot {
  movieIds: number[];
  seriesIds: number[];
  /** Selo de áudio confirmado por título (`movie:123`/`tv:123`). */
  audioHints?: Record<string, "dub" | "sub">;
  updatedAt: string;
  version: string;
}

/** Rótulo -> selo, só explícito: qualquer rótulo não vira Legendado. */
export function audioHintFromLabel(label: unknown): "dub" | "sub" | null {
  const text = String(label || "").trim();
  if (/dublad/i.test(text)) return "dub"; // português/pt-br/nacional genérico não prova dublagem
  if (/legendad|^leg$|^sub$/i.test(text)) return "sub";
  return null;
}

/** Melhor selo entre evidências de uma entrada (dub vence; sub explícito). */
export function audioHintFromEntry(entry: any): "dub" | "sub" | null {
  const labels = [entry?.audio, ...Object.values(entry?.server_audio || {})];
  let sub = false;
  for (const label of labels) {
    const hint = audioHintFromLabel(label);
    if (hint === "dub") return "dub";
    if (hint === "sub") sub = true;
  }
  return sub ? "sub" : null;
}

const OVERLAY_CAP = 4000; // por lista; poda os mais antigos (descoberta é incremental)
const SNAPSHOT_MIN_TOTAL = 1000;
const SNAPSHOT_MAX_DROP_RATIO = 0.1; // queda >10% vs anterior = rejeita

// ---------------------------------------------------------------------------
// Funções puras (testáveis sem disco/rede)
// ---------------------------------------------------------------------------

/** Só a instância primária do cluster PM2 sincroniza (NODE_APP_INSTANCE 0/ausente). */
export function isPrimaryInstance(env: NodeJS.ProcessEnv = process.env): boolean {
  const instance = env.NODE_APP_INSTANCE;
  return instance === undefined || instance === "0";
}

/** Intervalo do cron: env CATALOG_SYNC_INTERVAL_HOURS clampado em 6–12h (padrão 8h). */
export function syncIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const hours = Number(env.CATALOG_SYNC_INTERVAL_HOURS);
  const clamped = Number.isFinite(hours) && hours > 0 ? Math.min(12, Math.max(6, hours)) : 8;
  return clamped * 60 * 60 * 1000;
}

/** Jitter determinístico-testável: base + [0, spread) via rng injetável. */
export function jitterDelayMs(baseMs: number, spreadMs: number, rng: () => number = Math.random): number {
  return Math.round(baseMs + Math.max(0, Math.min(1, rng())) * spreadMs);
}

const cleanIds = (values: unknown): number[] => {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
};

/** Versão do snapshot = hash curto do conteúdo (muda só quando os IDs mudam). */
export function buildSnapshotVersion(movieIds: number[], seriesIds: number[]): string {
  const hash = crypto.createHash("sha256").update(`${movieIds.join(",")}|${seriesIds.join(",")}`).digest("hex");
  return `ids-${hash.slice(0, 12)}`;
}

/**
 * Valida snapshot candidato contra o anterior: parse/contagem mínima e
 * queda brusca rejeitam (rollback = manter o anterior).
 */
export function validateIdSnapshot(
  candidate: { movieIds: number[]; seriesIds: number[] },
  previous: { movieIds: number[]; seriesIds: number[] } | null,
): { ok: boolean; reason?: string } {
  const total = candidate.movieIds.length + candidate.seriesIds.length;
  if (total < SNAPSHOT_MIN_TOTAL) return { ok: false, reason: `total ${total} abaixo do piso ${SNAPSHOT_MIN_TOTAL}` };
  if (previous) {
    const prevTotal = previous.movieIds.length + previous.seriesIds.length;
    if (prevTotal > 0 && total < prevTotal * (1 - SNAPSHOT_MAX_DROP_RATIO)) {
      return { ok: false, reason: `queda brusca ${prevTotal} -> ${total}` };
    }
    // Queda concentrada num tipo também é sinal de catálogo quebrado.
    for (const [label, now, before] of [
      ["filmes", candidate.movieIds.length, previous.movieIds.length],
      ["séries", candidate.seriesIds.length, previous.seriesIds.length],
    ] as const) {
      if (before >= 100 && now < before * (1 - SNAPSHOT_MAX_DROP_RATIO)) {
        return { ok: false, reason: `queda brusca em ${label}: ${before} -> ${now}` };
      }
    }
  }
  return { ok: true };
}

/** Parse tolerante do snapshot (runtime novo ou legado {ids:[...]} do build). */
export function parseAvailableSnapshot(raw: unknown): AvailableIdsSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as any;
  const movieIds = cleanIds(data.movieIds);
  const seriesIds = cleanIds(data.seriesIds);
  if (movieIds.length || seriesIds.length) {
    return {
      movieIds,
      seriesIds,
      audioHints: parseAudioHints(data.audioHints),
      updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : typeof data.generated_at === "string" ? data.generated_at : "",
      version: typeof data.version === "string" && data.version ? data.version : buildSnapshotVersion(movieIds, seriesIds),
    };
  }
  const legacy = cleanIds(data.ids);
  if (legacy.length) {
    // Legado não separa filme/série: serve nos dois lados (disponibilidade
    // preservada; o batch tipado continua sendo a confirmação exata).
    return {
      movieIds: legacy,
      seriesIds: legacy,
      updatedAt: typeof data.generated_at === "string" ? data.generated_at : "",
      version: "legacy-build",
    };
  }
  return null;
}

/**
 * Parse tolerante de data/dead-source-ids.json (escrito por outra frente):
 * formato {movie:number[], series:number[], updatedAt}; qualquer desvio
 * vira listas vazias — nunca derruba a rota.
 */
export function parseDeadSourceIds(raw: unknown): { deadMovieIds: number[]; deadSeriesIds: number[] } {
  if (!raw || typeof raw !== "object") return { deadMovieIds: [], deadSeriesIds: [] };
  const data = raw as any;
  return { deadMovieIds: cleanIds(data.movie), deadSeriesIds: cleanIds(data.series) };
}

/** União monotônica de overlays: entrada verificada vence pendente; nada some. */
export function mergeOverlay(base: CatalogOverlay, incoming: Partial<CatalogOverlay>, nowIso: string): CatalogOverlay {
  const movies = new Map<number, OverlayMovie>();
  for (const m of [...base.movies, ...(incoming.movies || [])]) {
    if (!Number.isSafeInteger(m?.tmdb_id) || m.tmdb_id <= 0) continue;
    const prev = movies.get(m.tmdb_id);
    if (!prev || (m.verified && !prev.verified) || (m.verified === prev.verified && m.servers && !prev.servers)) {
      movies.set(m.tmdb_id, { ...prev, ...m });
    }
  }
  const series = new Map<number, OverlaySeries>();
  for (const s of [...base.series, ...(incoming.series || [])]) {
    if (!Number.isSafeInteger(s?.tmdb_id) || s.tmdb_id <= 0 || !Number.isSafeInteger(s?.serie_id)) continue;
    const prev = series.get(s.tmdb_id);
    if (!prev || (s.verified && !prev.verified)) series.set(s.tmdb_id, { ...prev, ...s });
  }
  const episodes = new Map<string, OverlayEpisode>();
  for (const ep of [...base.episodes, ...(incoming.episodes || [])]) {
    if (!Number.isSafeInteger(ep?.tmdb_id) || ep.tmdb_id <= 0 || !(ep.season >= 1) || !(ep.episode >= 1)) continue;
    episodes.set(`${ep.tmdb_id}:${ep.season}:${ep.episode}`, ep);
  }
  const cap = <T,>(list: T[]): T[] => (list.length > OVERLAY_CAP ? list.slice(list.length - OVERLAY_CAP) : list);
  return {
    version: 1,
    updatedAt: nowIso,
    movies: cap([...movies.values()]),
    series: cap([...series.values()]),
    episodes: cap([...episodes.values()]),
  };
}

export function emptyOverlay(nowIso = new Date(0).toISOString()): CatalogOverlay {
  return { version: 1, updatedAt: nowIso, movies: [], series: [], episodes: [] };
}

function parseAudioHints(raw: unknown): Record<string, "dub" | "sub"> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, "dub" | "sub"> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^(movie|tv):\d+$/.test(key)) continue;
    const hint = audioHintFromLabel(value);
    if (hint) out[key] = hint;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseOverlay(raw: unknown): CatalogOverlay | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as any;
  if (!Array.isArray(data.movies) || !Array.isArray(data.series) || !Array.isArray(data.episodes)) return null;
  return mergeOverlay(emptyOverlay(), data, typeof data.updatedAt === "string" ? data.updatedAt : new Date(0).toISOString());
}

/** Escrita atômica: tmp no mesmo dir + rename (leitor nunca vê parcial). */
export function atomicWriteJsonSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), "utf-8");
  fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Leitura com cache por mtime (overlay, snapshot runtime, dead ids)
// ---------------------------------------------------------------------------

interface MtimeCache<T> { mtimeMs: number; value: T }
let overlayCache: MtimeCache<CatalogOverlay> | null = null;
let snapshotCache: MtimeCache<AvailableIdsSnapshot | null> | null = null;
let deadCache: MtimeCache<{ deadMovieIds: number[]; deadSeriesIds: number[] }> | null = null;

function readJsonWithMtime(filePath: string): { mtimeMs: number; raw: unknown } | null {
  try {
    const stat = fs.statSync(filePath);
    return { mtimeMs: stat.mtimeMs, raw: JSON.parse(fs.readFileSync(filePath, "utf-8")) };
  } catch {
    return null;
  }
}

export function readCatalogOverlay(): CatalogOverlay {
  const file = overlayFilePath();
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* ausente */ }
  if (overlayCache && overlayCache.mtimeMs === mtimeMs) return overlayCache.value;
  const parsed = mtimeMs ? parseOverlay(readJsonWithMtime(file)?.raw) : null;
  const value = parsed || emptyOverlay();
  overlayCache = { mtimeMs, value };
  return value;
}

function readRuntimeSnapshot(): AvailableIdsSnapshot | null {
  const file = runtimeSnapshotPath();
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* ausente */ }
  if (snapshotCache && snapshotCache.mtimeMs === mtimeMs) return snapshotCache.value;
  const value = mtimeMs ? parseAvailableSnapshot(readJsonWithMtime(file)?.raw) : null;
  snapshotCache = { mtimeMs, value };
  return value;
}

function readCommittedSnapshot(): AvailableIdsSnapshot | null {
  for (const file of committedSnapshotPaths()) {
    const parsed = parseAvailableSnapshot(readJsonWithMtime(file)?.raw);
    if (parsed) return parsed;
  }
  return null;
}

export function readDeadSourceIds(): { deadMovieIds: number[]; deadSeriesIds: number[] } {
  const file = deadSourceIdsPath();
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* outra frente ainda não escreveu */ }
  if (deadCache && deadCache.mtimeMs === mtimeMs) return deadCache.value;
  const value = mtimeMs ? parseDeadSourceIds(readJsonWithMtime(file)?.raw) : { deadMovieIds: [], deadSeriesIds: [] };
  deadCache = { mtimeMs, value };
  return value;
}

// ---------------------------------------------------------------------------
// Coleta de IDs dos índices em memória (todas as fontes locais)
// ---------------------------------------------------------------------------

function indexIds(index: any): number[] {
  try {
    if (index instanceof Map) return cleanIds([...index.keys()]);
    if (typeof index?.allTmdbIds === "function") return cleanIds(index.allTmdbIds());
  } catch { /* fonte indisponível não derruba a coleta */ }
  return [];
}

export function collectAvailableIds(): {
  movieIds: number[];
  seriesIds: number[];
  audioHints: Record<string, "dub" | "sub">;
} {
  loadCatalogs();
  const overlay = readCatalogOverlay();
  const movieIds = new Set<number>([
    ...indexIds(getEncontreiMovieIndex()),
    ...indexIds(getVizerMovieIndex()),
  ]);
  const seriesIds = new Set<number>([
    ...indexIds(getEncontreiSeriesSeasonsIndex()),
    ...indexIds(getVizerSeriesSeasonsIndex()),
  ]);
  try {
    const saimo = getSaimoStore();
    if (saimo) {
      for (const id of indexIds(saimo.movieIndex)) movieIds.add(id);
      for (const id of indexIds(saimo.seriesSeasonsIndex)) seriesIds.add(id);
    }
  } catch { /* idem */ }
  try {
    const anidigital = getAnidigitalStore();
    if (anidigital) {
      for (const id of indexIds(anidigital.movieIndex)) movieIds.add(id);
      for (const id of indexIds(anidigital.seriesSeasonsIndex)) seriesIds.add(id);
    }
  } catch { /* idem */ }
  try {
    const meusanimes = getMeusAnimesStore();
    if (meusanimes) {
      for (const id of indexIds(meusanimes.movieIndex)) movieIds.add(id);
      for (const id of indexIds(meusanimes.seriesSeasonsIndex)) seriesIds.add(id);
    }
  } catch { /* idem */ }
  for (const m of overlay.movies) movieIds.add(m.tmdb_id);
  for (const s of overlay.series) seriesIds.add(s.tmdb_id);
  for (const ep of overlay.episodes) seriesIds.add(ep.tmdb_id);
  // Selo de áudio do snapshot: sem ele o card dependia só do batch
  // ao vivo e título confirmado do snapshot nascia sem selo.
  const audioHints: Record<string, "dub" | "sub"> = {};
  const noteHint = (kind: "movie" | "tv", id: number, entry: any) => {
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const hint = audioHintFromEntry(entry);
    if (!hint) return;
    const key = `${kind}:${id}`;
    if (audioHints[key] !== "dub") audioHints[key] = hint;
  };
  try {
    for (const index of [getEncontreiMovieIndex(), getVizerMovieIndex()]) {
      if (index instanceof Map) for (const [id, entry] of index) noteHint("movie", Number(id), entry);
    }
    for (const index of [getEncontreiEpisodeIndex(), getVizerEpisodeIndex()]) {
      if (index instanceof Map) {
        for (const entry of index.values()) noteHint("tv", Number((entry as any)?.tmdb_id), entry);
      }
    }
  } catch { /* índice indisponível: snapshot segue sem selo */ }
  for (const m of overlay.movies) noteHint("movie", m.tmdb_id, m);
  for (const ep of overlay.episodes) noteHint("tv", ep.tmdb_id, ep);
  return {
    movieIds: cleanIds([...movieIds]),
    seriesIds: cleanIds([...seriesIds]),
    audioHints,
  };
}

/**
 * Snapshot servido pela API: runtime (regenerado pelo sync) > coleta ao
 * vivo dos índices > snapshot commitado do build (fallback).
 */
export function getAvailableIdsSnapshot(): AvailableIdsSnapshot {
  const collected = collectAvailableIds();
  const runtime = readRuntimeSnapshot();
  if (runtime) {
    return runtime.audioHints && Object.keys(runtime.audioHints).length
      ? runtime
      : { ...runtime, audioHints: collected.audioHints };
  }
  if (collected.movieIds.length + collected.seriesIds.length >= SNAPSHOT_MIN_TOTAL) {
    return {
      ...collected,
      updatedAt: new Date().toISOString(),
      version: buildSnapshotVersion(collected.movieIds, collected.seriesIds),
    };
  }
  const committed = readCommittedSnapshot();
  if (committed) {
    return committed.audioHints && Object.keys(committed.audioHints).length
      ? committed
      : { ...committed, audioHints: collected.audioHints };
  }
  return { movieIds: [], seriesIds: [], updatedAt: "", version: "empty" };
}

// ---------------------------------------------------------------------------
// Aplicação do overlay nos índices (idempotente; nunca sobrescreve o base)
// ---------------------------------------------------------------------------

let appliedOverlayMtime = -1;

export function applyCatalogOverlay(force = false): void {
  const file = overlayFilePath();
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* sem overlay */ }
  if (!force && mtimeMs === appliedOverlayMtime) return;
  appliedOverlayMtime = mtimeMs;
  if (!mtimeMs) return;
  loadCatalogs();
  const overlay = readCatalogOverlay();
  for (const s of overlay.series) {
    if (!tmdbToSerieIdMap.has(s.tmdb_id)) tmdbToSerieIdMap.set(s.tmdb_id, s.serie_id);
  }
  for (const m of overlay.movies) {
    for (const index of [getEncontreiMovieIndex(), getVizerMovieIndex()]) {
      const existing: any = index.get(m.tmdb_id);
      const hasServers = existing?.servers && Object.values(existing.servers).some(Boolean);
      if (!existing || (!hasServers && m.servers)) {
        index.set(m.tmdb_id, {
          ...existing,
          tmdb_id: m.tmdb_id,
          video_id: m.video_id ?? existing?.video_id,
          title: m.title ?? existing?.title,
          audio: m.audio ?? existing?.audio,
          servers: { ...(existing?.servers || {}), ...(m.servers || {}) },
          server_audio: { ...(existing?.server_audio || {}), ...(m.server_audio || {}) },
          _fetchedAt: existing?._fetchedAt ?? Date.now(),
        });
      }
    }
  }
  for (const ep of overlay.episodes) {
    const key = `${ep.tmdb_id}:${ep.season}:${ep.episode}`;
    for (const [episodeIndex, seasonsIndex] of [
      [getEncontreiEpisodeIndex(), getEncontreiSeriesSeasonsIndex()],
      [getVizerEpisodeIndex(), getVizerSeriesSeasonsIndex()],
    ] as const) {
      if (!episodeIndex.has(key)) {
        episodeIndex.set(key, {
          serie_id: ep.serie_id,
          season: ep.season,
          episode: ep.episode,
          tmdb_id: ep.tmdb_id,
          audio: ep.audio,
          servers: ep.servers || {},
          server_audio: ep.server_audio || {},
          _fetchedAt: Date.now(),
        });
      }
      const seasons = seasonsIndex.get(ep.tmdb_id) || [];
      if (!seasons.includes(ep.season)) {
        seasonsIndex.set(ep.tmdb_id, [...seasons, ep.season].sort((a, b) => a - b));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Sync incremental (primária) + regeneração do snapshot
// ---------------------------------------------------------------------------

const MAX_VERIFY_PER_SYNC = 24;
const VERIFY_CONCURRENCY = 2;

async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await fn(item).catch(() => { /* verificação individual nunca derruba o sync */ });
    }
  }));
}

function serversFromEntry(entry: any): Record<string, string> | undefined {
  const servers: Record<string, string> = {};
  for (const [provider, fileId] of Object.entries(entry?.servers || {})) {
    if (typeof fileId === "string" && fileId) servers[provider] = fileId;
  }
  return Object.keys(servers).length ? servers : undefined;
}

export interface CatalogSyncResult {
  success: boolean;
  newMovies: number;
  newSeries: number;
  verified: number;
  snapshotUpdated: boolean;
  error?: string;
}

let syncInflight: Promise<CatalogSyncResult> | null = null;

export function syncCatalogsDeduped(): Promise<CatalogSyncResult> {
  if (syncInflight) return syncInflight;
  syncInflight = syncCatalogs().finally(() => { syncInflight = null; });
  return syncInflight;
}

async function syncCatalogs(): Promise<CatalogSyncResult> {
  const result: CatalogSyncResult = { success: false, newMovies: 0, newSeries: 0, verified: 0, snapshotUpdated: false };
  try {
    loadCatalogs();
    applyCatalogOverlay();
    const beforeSeries = new Map(tmdbToSerieIdMap);
    const beforeMovies = new Set([...indexIds(getEncontreiMovieIndex()), ...indexIds(getVizerMovieIndex())]);
    const previousOverlay = readCatalogOverlay();
    const pendingMovies = previousOverlay.movies.filter((m) => !m.verified);
    const pendingSeries = previousOverlay.series.filter((s) => !s.verified);

    // Refresh incremental existente (listagens recentes, tetos internos de
    // 12 candidatos/tipo/fonte). Sequencial p/ não martelar o upstream.
    await ensureEncontreiFreshContent("series");
    await ensureEncontreiFreshContent("movies");
    await ensureVizerFreshContent("series");
    await ensureVizerFreshContent("movies");

    const nowIso = new Date().toISOString();
    const newSeriesIds: number[] = [];
    for (const [tmdbId] of tmdbToSerieIdMap) {
      if (!beforeSeries.has(tmdbId)) newSeriesIds.push(tmdbId);
    }
    const afterMovies = new Set([...indexIds(getEncontreiMovieIndex()), ...indexIds(getVizerMovieIndex())]);
    const newMovieIds = [...afterMovies].filter((id) => !beforeMovies.has(id));
    result.newSeries = newSeriesIds.length;
    result.newMovies = newMovieIds.length;

    // Verificação leve dos novos + pendentes de syncs anteriores: 1 lookup
    // de playerData (ep. 1x1 / filme), sem baixar mídia, concorrência 2.
    const incoming: Partial<CatalogOverlay> = { movies: [], series: [], episodes: [] };
    const seriesToVerify = [...new Set([...newSeriesIds, ...pendingSeries.map((s) => s.tmdb_id)])].slice(0, MAX_VERIFY_PER_SYNC);
    const moviesToVerify = [...new Set([...newMovieIds, ...pendingMovies.map((m) => m.tmdb_id)])]
      .slice(0, Math.max(0, MAX_VERIFY_PER_SYNC - seriesToVerify.length));

    await mapWithConcurrency(seriesToVerify, VERIFY_CONCURRENCY, async (tmdbId) => {
      const serieId = tmdbToSerieIdMap.get(tmdbId) ?? pendingSeries.find((s) => s.tmdb_id === tmdbId)?.serie_id;
      if (!serieId) return;
      if (!tmdbToSerieIdMap.has(tmdbId)) tmdbToSerieIdMap.set(tmdbId, serieId);
      const resolved = (await resolveEncontreiEpisode(tmdbId, 1, 1).catch(() => null))
        || (await resolveVizerEpisode(tmdbId, 1, 1).catch(() => null));
      const entry: any = getEncontreiEpisodeIndex().get(`${tmdbId}:1:1`) || getVizerEpisodeIndex().get(`${tmdbId}:1:1`);
      const servers = serversFromEntry(entry) || (resolved?.mixdrop ? { mixdrop: resolved.mixdrop } : undefined);
      const verified = Boolean(resolved && servers);
      if (verified) result.verified++;
      incoming.series!.push({ tmdb_id: tmdbId, serie_id: serieId, verified, discoveredAt: nowIso });
      if (verified) {
        incoming.episodes!.push({
          tmdb_id: tmdbId, serie_id: serieId, season: 1, episode: 1,
          audio: entry?.audio || resolved?.audio, servers,
          server_audio: entry?.server_audio, discoveredAt: nowIso,
        });
      }
    });

    await mapWithConcurrency(moviesToVerify, VERIFY_CONCURRENCY, async (tmdbId) => {
      const resolved = (await resolveEncontreiMovie(tmdbId).catch(() => null))
        || (await resolveVizerMovie(tmdbId).catch(() => null));
      const entry: any = getEncontreiMovieIndex().get(tmdbId) || getVizerMovieIndex().get(tmdbId);
      const servers = serversFromEntry(entry) || (resolved?.mixdrop ? { mixdrop: resolved.mixdrop } : undefined);
      const verified = Boolean(resolved && servers);
      if (verified) result.verified++;
      incoming.movies!.push({
        tmdb_id: tmdbId,
        video_id: entry?.video_id ?? _tmdbToVizerMovieIdMap.get(tmdbId),
        title: entry?.title,
        audio: entry?.audio || resolved?.audio,
        servers,
        server_audio: entry?.server_audio,
        verified,
        discoveredAt: nowIso,
      });
    });

    // Overlay: união monotônica + escrita atômica só se mudou algo.
    const merged = mergeOverlay(previousOverlay, incoming, nowIso);
    const overlayChanged = JSON.stringify({ ...merged, updatedAt: "" }) !== JSON.stringify({ ...previousOverlay, updatedAt: "" });
    if (overlayChanged) {
      atomicWriteJsonSync(overlayFilePath(), merged);
      overlayCache = null;
      applyCatalogOverlay(true);
    }

    // Snapshot runtime: valida contra o anterior; queda brusca mantém o velho.
    const collected = collectAvailableIds();
    const previousSnapshot = readRuntimeSnapshot() || readCommittedSnapshot();
    const validation = validateIdSnapshot(collected, previousSnapshot);
    if (!validation.ok) {
      console.warn(`[catalog-sync] Snapshot candidato rejeitado (${validation.reason}) — mantendo anterior.`);
    } else {
      const version = buildSnapshotVersion(collected.movieIds, collected.seriesIds);
      const stale = !previousSnapshot?.updatedAt
        || Date.now() - Date.parse(previousSnapshot.updatedAt) > syncIntervalMs();
      if (version !== previousSnapshot?.version || stale || !readRuntimeSnapshot()) {
        atomicWriteJsonSync(runtimeSnapshotPath(), {
          movieIds: collected.movieIds,
          seriesIds: collected.seriesIds,
          audioHints: collected.audioHints,
          updatedAt: nowIso,
          version,
        } satisfies AvailableIdsSnapshot);
        snapshotCache = null;
        result.snapshotUpdated = true;
      }
    }

    result.success = true;
    console.log(
      `[catalog-sync] OK: +${result.newMovies} filmes, +${result.newSeries} séries descobertos, ` +
      `${result.verified} verificados, snapshot ${result.snapshotUpdated ? "atualizado" : "sem mudança"} ` +
      `(${collected.movieIds.length} filmes/${collected.seriesIds.length} séries).`,
    );
    return result;
  } catch (err: any) {
    console.warn("[catalog-sync] Falha no sync (mantendo overlay/snapshot anteriores):", err?.message || err);
    return { ...result, error: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Cron (primária sincroniza; todas aplicam overlay em disco)
// ---------------------------------------------------------------------------

let cronStarted = false;

export function startCatalogSyncCron(): void {
  if (cronStarted) return;
  cronStarted = true;
  if (process.env.ENABLE_CATALOG_SYNC === "false") {
    console.log("[catalog-sync] Desativado via ENABLE_CATALOG_SYNC=false.");
    return;
  }
  // Todas as instâncias: aplicar overlay da primária quando o arquivo mudar.
  applyCatalogOverlay();
  setInterval(() => applyCatalogOverlay(), 5 * 60 * 1000).unref?.();

  if (!isPrimaryInstance()) {
    console.log("[catalog-sync] Instância secundária: sync desativado, só aplica overlay.");
    return;
  }
  const intervalMs = syncIntervalMs();
  // Boot: snapshot ausente/stale sincroniza logo (jitter 30–120s); senão
  // espera o primeiro tick. Ticks seguintes com jitter de até 30min.
  const runtime = readRuntimeSnapshot();
  const stale = !runtime?.updatedAt || Date.now() - Date.parse(runtime.updatedAt) > intervalMs;
  const initialDelay = stale ? jitterDelayMs(30_000, 90_000) : intervalMs;
  const schedule = (delay: number) => {
    setTimeout(() => {
      void syncCatalogsDeduped().finally(() => schedule(intervalMs + jitterDelayMs(0, 30 * 60 * 1000)));
    }, delay).unref?.();
  };
  schedule(initialDelay);
  console.log(`[catalog-sync] Cron iniciado (primária, intervalo ~${Math.round(intervalMs / 3600000)}h + jitter, primeiro em ${Math.round(initialDelay / 1000)}s).`);
}
