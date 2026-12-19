import availableTmdbIdsData from "../../data/available-tmdb-ids.json";
import { getApiBaseUrl } from "./apiBaseUrl";
import {
  CamEvidence,
  classifySourceQuality,
  classifyTmdbReleaseEvidence,
  isCamCandidate,
  resolveCamEvidence,
} from "./camQuality";
import {
  AudioHint,
  BATCH_NEGATIVE_TTL_MS,
  BATCH_POSITIVE_TTL_MS,
  MediaKind,
  RuntimeSnapshot,
  hintKey,
  lookupResponseHasSource,
  normalizeAudioHint,
  parsePlayableBatch,
  parseRuntimeSnapshot,
  runtimeAvailability,
} from "../services/availabilityHints";

export type { AudioHint };

export type CatalogItem = {
  id: number;
  tmdbId?: number;
  imdbId?: string;
  title: string;
  imageUrl: string;
  posterUrl?: string;
  backdropUrl?: string;
  type: 'movie' | 'series';
  genres: string[];
  synopsis?: string;
  year?: number;
  rating?: string;
  duration?: string;
  match?: number;
  playerUrl?: string;
  quality?: 'CAM' | 'TS' | 'HD' | '4K' | 'FULL HD';
  /** Evidência CAM resolvida (fonte/TMDB); normal vence rótulo velho. */
  camEvidence?: CamEvidence;
  provider?: string;
  isAnime?: boolean;
  isDorama?: boolean;
  isLgbt?: boolean;
  /** Classificação indicativa TMDB quando conhecida (perfil criança). */
  certification?: string;
  adult?: boolean;
  original_language?: string;
  /** Ids de gênero TMDB crus: o filtro kids não pode depender só do nome
   * traduzido (mapper que corta a lista de nomes cegava o filtro). */
  genre_ids?: number[];
  /** Título original TMDB (busca/relevância: "Spirited Away" acha "A Viagem de Chihiro"). */
  originalTitle?: string;
  /** Data de estreia TMDB (YYYY-MM-DD): selo/CTA de título futuro. */
  releaseDate?: string;
  /** Selo de áudio confirmado pelo backend; ausente/null = desconhecido, sem selo. */
  audioHint?: AudioHint | null;
  /** Carimbo do hint embutido: sem ele/vencido, o selo expira. */
  audioHintAt?: number;
  /** Título estilizado do hero (fallback visual, sem logo oficial). */
  logoText?: string;
};

// Set O(1) de todos os tmdb_ids disponíveis no catálogo encontrei (movies + episodes).
// Carregado uma única vez no module load a partir de data/available-tmdb-ids.json (61KB).
// Gerado por scripts/extract-available-tmdb-ids.cjs (roda antes do vite build).
// Se o arquivo estiver vazio/ausente, availableTmdbIds.size === 0 e o filtro
// deixa tudo passar (comportamento antigo, degradação graciosa).
const availableTmdbIds: Set<number> = new Set(
  Array.isArray((availableTmdbIdsData as any)?.ids)
    ? (availableTmdbIdsData as any).ids
    : []
);
// Snapshot tipado (gerado por scripts/extract-available-tmdb-ids.cjs):
// filme e série compartilham o espaço numérico do TMDB, então o conjunto
// legado sem tipo confirmava a série errada quando só o filme de mesmo id
// tinha fonte (e vice-versa). Com as listas tipadas presentes, a consulta
// tipada usa só o lado certo; o legado só vale para consulta sem tipo ou
// snapshot antigo sem as listas (build regenera antes do vite).
const embeddedMovieIds: Set<number> = new Set(
  Array.isArray((availableTmdbIdsData as any)?.movieIds)
    ? (availableTmdbIdsData as any).movieIds
    : []
);
const embeddedSeriesIds: Set<number> = new Set(
  Array.isArray((availableTmdbIdsData as any)?.seriesIds)
    ? (availableTmdbIdsData as any).seriesIds
    : []
);
const hasTypedEmbedded = embeddedMovieIds.size > 0 || embeddedSeriesIds.size > 0;

export function embeddedAvailability(kind: MediaKind | null, id: number): boolean {
  if (!id) return false;
  if (hasTypedEmbedded && kind) {
    return kind === 'movie' ? embeddedMovieIds.has(id) : embeddedSeriesIds.has(id);
  }
  return availableTmdbIds.has(id);
}

// ============================================================================
// SNAPSHOT RUNTIME (/api/available-tmdb-ids)
// O embutido envelhece a cada build; o runtime traz títulos novos e os mortos
// confirmados (dead*Ids) sem esperar release. Sem spinner e sem bloquear a
// home: aplica o cache local na hora, busca em background e avisa assinantes
// só quando algo muda. Falha/offline = segue no embutido (degradação graciosa).
// Semântica de união: runtime adiciona e mata; omissão no runtime nunca
// esconde título que o embutido confirmava.
// ============================================================================
const RUNTIME_SNAPSHOT_KEY = "playinfinity:available-tmdb-ids:v1";
const RUNTIME_SNAPSHOT_TTL_MS = 60 * 60 * 1000; // fresco por 1h
const RUNTIME_SNAPSHOT_MAX_STALE_MS = 24 * 60 * 60 * 1000; // cache velho ainda serve offline

let runtimeSnapshot: RuntimeSnapshot | null = null;
let runtimeSnapshotVersion = 0;
let runtimeSnapshotFetchedAt = 0;
let runtimeSnapshotInflight: Promise<void> | null = null;
const runtimeSnapshotListeners = new Set<() => void>();

// Hints de áudio confirmados (batch/lookup). Desconhecido = ausente.
// Com TTL: selo confirmado uma vez não pode viver a sessão inteira —
// a fonte pode trocar de áudio e o selo velho mentiria no card.
const AUDIO_HINT_TTL_MS = BATCH_POSITIVE_TTL_MS;
const confirmedAudioHints = new Map<string, { hint: AudioHint; expiresAt: number }>();

let audioHintVersion = 0;
const audioHintListeners = new Set<() => void>();

export function rememberAudioHint(type: MediaKind, id: number, hint: AudioHint | null | undefined): void {
  if (!hint || !id) return;
  const key = hintKey(type, id);
  const previous = confirmedAudioHints.get(key);
  const fresh = previous && previous.expiresAt > Date.now() ? previous.hint : null;
  // Reconfrmação do mesmo hint só renova o TTL, sem re-render à toa.
  if (confirmedAudioHints.size >= 2000 && !previous) {
    confirmedAudioHints.delete(confirmedAudioHints.keys().next().value!);
  }
  confirmedAudioHints.set(key, { hint, expiresAt: Date.now() + AUDIO_HINT_TTL_MS });
  if (fresh === hint) return;
  // Selo lê este mapa global: sem aviso, o memo do card segurava o selo
  // ausente/velho mesmo depois da confirmação chegar.
  audioHintVersion += 1;
  for (const listener of [...audioHintListeners]) {
    try { listener(); } catch { /* assinante quebrado não derruba os demais */ }
  }
}

export function subscribeAudioHints(listener: () => void): () => void {
  audioHintListeners.add(listener);
  return () => { audioHintListeners.delete(listener); };
}

export function getAudioHintVersion(): number {
  return audioHintVersion;
}

/** Selo só de hint confirmado; sem confirmação retorna null (sem selo). */
export function getAudioHint(id: number, type?: string | null): AudioHint | null {
  if (!id) return null;
  const kind: MediaKind | null = type === 'movie' ? 'movie'
    : (type === 'tv' || type === 'series') ? 'tv' : null;
  if (kind) {
    const key = hintKey(kind, id);
    const remembered = confirmedAudioHints.get(key);
    if (remembered) {
      if (remembered.expiresAt > Date.now()) return remembered.hint;
      confirmedAudioHints.delete(key); // vencido: volta a desconhecido
    }
    return runtimeSnapshot?.audio.get(key) ?? null;
  }
  // Sem tipo não há como atribuir o hint: o id pode ser do filme homônimo
  // numérico da série. Selo errado é pior que selo nenhum.
  return null;
}

function snapshotSignature(snapshot: RuntimeSnapshot): string {
  // Checksum barato dos conjuntos: mesmo tamanho com ids trocados também muda.
  let hash = 0;
  const mix = (set: Set<number>, salt: number) => {
    for (const id of set) hash = (Math.imul(hash ^ (id + salt), 2654435761) >>> 0);
  };
  mix(snapshot.movieIds, 1);
  mix(snapshot.seriesIds, 2);
  mix(snapshot.deadMovieIds, 3);
  mix(snapshot.deadSeriesIds, 4);
  // Áudio entra no hash, não só no tamanho: mesmo nº de hints com
  // títulos/áudios trocados é snapshot novo e o selo tem que reagir.
  for (const [key, hint] of snapshot.audio) {
    let keyHash = hint === 'dub' ? 11 : 17;
    for (let i = 0; i < key.length; i++) keyHash = (Math.imul(keyHash ^ key.charCodeAt(i), 2654435761) >>> 0);
    hash = (Math.imul(hash ^ keyHash, 2654435761) >>> 0);
  }
  return [
    snapshot.version ?? '',
    snapshot.updatedAt ?? '',
    snapshot.movieIds.size,
    snapshot.seriesIds.size,
    snapshot.deadMovieIds.size,
    snapshot.deadSeriesIds.size,
    snapshot.audio.size,
    hash,
  ].join('|');
}

function applyRuntimeSnapshot(snapshot: RuntimeSnapshot): boolean {
  if (runtimeSnapshot && snapshotSignature(runtimeSnapshot) === snapshotSignature(snapshot)) {
    // Mesma assinatura: troca o objeto (ids podem ter mudado com mesmo tamanho
    // só se version/updatedAt também forem iguais — aí é o mesmo snapshot).
    runtimeSnapshot = snapshot;
    return false;
  }
  runtimeSnapshot = snapshot;
  runtimeSnapshotVersion += 1;
  for (const listener of [...runtimeSnapshotListeners]) {
    try { listener(); } catch { /* assinante quebrado não derruba os demais */ }
  }
  return true;
}

export function getAvailabilitySnapshotVersion(): number {
  return runtimeSnapshotVersion;
}

/** Assina mudanças do snapshot runtime (re-render das fileiras). */
export function subscribeAvailabilitySnapshot(listener: () => void): () => void {
  runtimeSnapshotListeners.add(listener);
  return () => { runtimeSnapshotListeners.delete(listener); };
}

function readCachedRuntimeSnapshot(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(RUNTIME_SNAPSHOT_KEY);
    if (!raw) return;
    const cached = JSON.parse(raw);
    if (!cached || typeof cached.savedAt !== 'number') return;
    if (Date.now() - cached.savedAt > RUNTIME_SNAPSHOT_MAX_STALE_MS) return;
    const snapshot = parseRuntimeSnapshot(cached.data);
    if (!snapshot) return;
    runtimeSnapshotFetchedAt = cached.savedAt;
    applyRuntimeSnapshot(snapshot);
  } catch { /* storage indisponível: segue no embutido */ }
}

/**
 * Garante o snapshot runtime: cache local imediato + refresh em background
 * quando vencido. Nunca rejeita e nunca bloqueia a renderização.
 */
export function ensureRuntimeSnapshot(force = false): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (!runtimeSnapshot && !runtimeSnapshotFetchedAt) readCachedRuntimeSnapshot();
  const fresh = runtimeSnapshot && Date.now() - runtimeSnapshotFetchedAt < RUNTIME_SNAPSHOT_TTL_MS;
  if (fresh && !force) return Promise.resolve();
  if (runtimeSnapshotInflight) return runtimeSnapshotInflight;
  runtimeSnapshotInflight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(`${getApiBaseUrl()}/api/available-tmdb-ids`, { signal: controller.signal })
        .finally(() => clearTimeout(timer));
      if (!res.ok) return;
      const data = await res.json();
      const snapshot = parseRuntimeSnapshot(data);
      if (!snapshot) return; // resposta inutilizável: mantém embutido/cache
      runtimeSnapshotFetchedAt = Date.now();
      try {
        localStorage.setItem(RUNTIME_SNAPSHOT_KEY, JSON.stringify({ savedAt: runtimeSnapshotFetchedAt, data }));
      } catch { /* quota/privacidade */ }
      applyRuntimeSnapshot(snapshot);
    } catch { /* offline/timeout: fallback embutido */ }
    finally { runtimeSnapshotInflight = null; }
  })();
  return runtimeSnapshotInflight;
}

// Boot preguiçoso no navegador: cache local síncrono já vale para o primeiro
// filtro; a rede roda em background sem travar o primeiro paint.
if (typeof window !== 'undefined') {
  readCachedRuntimeSnapshot();
  const kick = () => { void ensureRuntimeSnapshot(); };
  if (typeof (window as any).requestIdleCallback === 'function') {
    (window as any).requestIdleCallback(kick, { timeout: 2500 });
  } else {
    setTimeout(kick, 1200);
  }
}

const itemMediaKind = (item: { type?: string; media_type?: string; mediaType?: string }): MediaKind | null => {
  const t = String(item.type ?? item.media_type ?? item.mediaType ?? '').toLowerCase();
  if (t === 'movie') return 'movie';
  if (t === 'tv' || t === 'series') return 'tv';
  return null;
};

/** Extrai o nome de um gênero de forma segura (lidando com string ou objeto {id, name}) */
export function getGenreName(g: any): string {
  if (!g) return "";
  if (typeof g === "string") return g;
  if (typeof g === "object" && typeof g.name === "string") return g.name;
  return "";
}

/** Normaliza lista de gêneros para array de strings limpas */
export function normalizeGenres(genres: any): string[] {
  if (!Array.isArray(genres)) return [];
  return genres.map(getGenreName).filter(Boolean);
}

// ============================================================================
// EVIDÊNCIA CAM (imagem de cinema) — mesma régua em capa/detalhes/modal.
// Registro global por tipo:id alimentado pelos detalhes TMDB
// (release_dates + watch/providers) e pela verificação preguiçosa de
// candidatos (marcado CAM ou filme recente). Normal (digital/streaming)
// vence rótulo CAM velho; transitório não apaga nem inventa; desconhecido
// = sem tag. Sem hardcode por título (Homem-Aranha ficava CAM pra sempre).
// ============================================================================
export type { CamEvidence };
const CAM_EVIDENCE_CACHE_KEY = "playinfinity:cam-evidence:v1";
const CAM_EVIDENCE_TTL_MS = 12 * 60 * 60 * 1000;
const camEvidenceByKey = new Map<string, { evidence: CamEvidence; expiresAt: number }>();
const camEvidenceInflight = new Set<string>();
const camEvidenceListeners = new Set<() => void>();
let camEvidenceVersion = 0;

export function subscribeCamEvidence(listener: () => void): () => void {
  camEvidenceListeners.add(listener);
  return () => { camEvidenceListeners.delete(listener); };
}

export function getCamEvidenceVersion(): number { return camEvidenceVersion; }
let camEvidenceCacheLoaded = false;

function loadCamEvidenceCache(): void {
  if (camEvidenceCacheLoaded) return;
  camEvidenceCacheLoaded = true;
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(CAM_EVIDENCE_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    for (const [key, value] of Object.entries(parsed as Record<string, any>)) {
      const evidence = value?.evidence;
      const expiresAt = Number(value?.expiresAt);
      if ((evidence === 'cam' || evidence === 'normal') && expiresAt > Date.now()) {
        camEvidenceByKey.set(key, { evidence, expiresAt });
      }
    }
  } catch { /* cache ilegível: segue sem evidência */ }
}

function persistCamEvidenceCache(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const out: Record<string, { evidence: CamEvidence; expiresAt: number }> = {};
    for (const [key, value] of camEvidenceByKey) {
      if (value.expiresAt > Date.now()) out[key] = value;
    }
    localStorage.setItem(CAM_EVIDENCE_CACHE_KEY, JSON.stringify(out));
  } catch { /* quota/privacidade */ }
}

function notifyBadgeListeners(): void {
  camEvidenceVersion += 1;
  for (const listener of [...camEvidenceListeners]) {
    try { listener(); } catch { /* assinante quebrado não derruba os demais */ }
  }
  audioHintVersion += 1;
  for (const listener of [...audioHintListeners]) {
    try { listener(); } catch { /* assinante quebrado não derruba os demais */ }
  }
}

export function rememberCamEvidence(
  type: MediaKind | 'series' | string | null | undefined,
  id: number | null | undefined,
  evidence: CamEvidence | null | undefined,
): void {
  if (!id || (evidence !== 'cam' && evidence !== 'normal')) return;
  const kind: MediaKind = type === 'tv' || type === 'series' ? 'tv' : 'movie';
  loadCamEvidenceCache();
  const key = hintKey(kind, Number(id));
  const previous = camEvidenceByKey.get(key);
  // Normal é fato de lançamento: não volta a CAM por rótulo velho.
  if (previous?.evidence === 'normal' && evidence === 'cam' && previous.expiresAt > Date.now()) return;
  camEvidenceByKey.set(key, { evidence, expiresAt: Date.now() + CAM_EVIDENCE_TTL_MS });
  persistCamEvidenceCache();
  if (previous?.evidence !== evidence) notifyBadgeListeners();
}

export function getCamEvidence(
  type: MediaKind | 'series' | string | null | undefined,
  id: number | null | undefined,
): CamEvidence {
  if (!id) return 'unknown';
  loadCamEvidenceCache();
  const kind: MediaKind = type === 'tv' || type === 'series' ? 'tv' : 'movie';
  const entry = camEvidenceByKey.get(hintKey(kind, Number(id)));
  if (!entry) return 'unknown';
  if (entry.expiresAt <= Date.now()) {
    camEvidenceByKey.delete(hintKey(kind, Number(id)));
    return 'unknown';
  }
  return entry.evidence;
}

/**
 * Verificação preguiçosa de candidato CAM/recente via TMDB (proxy do
 * servidor): release_dates + watch/providers decidem. Deduplicada,
 * cacheada 12h, falha de rede = desconhecido (mantém o estado atual,
 * sem inventar nem apagar). Nunca bloqueia renderização.
 */
export function ensureCamEvidence(item: {
  id?: number; tmdbId?: number; type?: string; title?: string; name?: string;
  quality?: string; releaseDate?: string; release_date?: string; year?: number;
}): void {
  if (typeof window === 'undefined') return;
  const id = Number(item.tmdbId || item.id || 0);
  if (!id) return;
  const kind: MediaKind = item.type === 'series' || item.type === 'tv' ? 'tv' : 'movie';
  if (getCamEvidence(kind, id) !== 'unknown') return;
  if (!isCamCandidate({
    type: kind, quality: item.quality, title: item.title || item.name,
    releaseDate: item.releaseDate || item.release_date, year: item.year,
  })) return;
  const key = hintKey(kind, id);
  if (camEvidenceInflight.has(key)) return;
  camEvidenceInflight.add(key);
  void (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const append = kind === 'movie' ? 'release_dates,watch/providers' : 'watch/providers';
      const res = await fetch(
        `${getApiBaseUrl()}/api/tmdb/${kind}/${id}?language=pt-BR&append_to_response=${append}`,
        { signal: controller.signal },
      ).finally(() => clearTimeout(timer));
      if (!res.ok) return; // transitório: desconhecido, tenta na próxima sessão
      const details = await res.json();
      if (!details || details.id !== id) return;
      const evidence = classifyTmdbReleaseEvidence(details);
      if (evidence !== 'unknown') rememberCamEvidence(kind, id, evidence);
    } catch { /* offline/timeout: sem tag inventada */ }
    finally { camEvidenceInflight.delete(key); }
  })();
}

export interface CamCheckContext {
  id?: number; tmdbId?: number; type?: string; mediaType?: string;
  releaseDate?: string; release_date?: string; year?: number;
  camEvidence?: CamEvidence | null;
}

/**
 * CAM só com evidência: fonte explícita ou cinema-sem-digital no TMDB.
 * Com contexto (id/tipo), a evidência registrada manda — digital/
 * streaming lançado remove tag/popup mesmo com quality CAM velho no
 * card/cache. Sem contexto, só marcador explícito de fonte conta.
 */
export function checkIsCam(title?: string, quality?: string, context?: CamCheckContext): boolean {
  const source = classifySourceQuality(quality, title);
  if (context) {
    const id = Number(context.tmdbId || context.id || 0);
    const kind = context.type || context.mediaType;
    const stored = resolveCamEvidence({
      stored: context.camEvidence,
      tmdb: id ? getCamEvidence(kind, id) : 'unknown',
    });
    if (stored === 'normal') return false;
    if (stored === 'cam') return true;
    if (id) ensureCamEvidence({ ...context, id, title, quality });
  }
  return source === 'cam';
}

/** Atalho por item: capa, detalhes, modal e seletor leem o mesmo veredito. */
export function isCamForItem(item: {
  id?: number; tmdbId?: number; type?: string; mediaType?: string;
  title?: string; name?: string; quality?: string;
  releaseDate?: string; release_date?: string; year?: number;
  camEvidence?: CamEvidence | null;
} | null | undefined): boolean {
  if (!item) return false;
  return checkIsCam(item.title || item.name, item.quality, item);
}

/** Qualidade exibida honesta: evidência normal apaga CAM velho do selo. */
export function effectiveQualityForItem(item: {
  id?: number; tmdbId?: number; type?: string; mediaType?: string;
  title?: string; name?: string; quality?: string;
  releaseDate?: string; release_date?: string; year?: number;
  camEvidence?: CamEvidence | null;
} | null | undefined): string | undefined {
  if (!item?.quality) return undefined;
  if (classifySourceQuality(item.quality) === 'cam' && !isCamForItem(item)) return 'HD';
  return item.quality;
}

/**
 * Rating tem dois significados históricos no catálogo: nota TMDB
 * (number, "6.9" ou "6.9 ★") e classificação curada ("L"/"12"/"16").
 * O hero gravava number e DetailsPage chamava .includes() como string,
 * derrubando a página inteira no ErrorBoundary. Normaliza na fronteira:
 * nota vira "6.9 ★"; classificação continua sem estrela.
 */
export function normalizeCatalogRating(rating: unknown): string | undefined {
  if (typeof rating === 'number' && Number.isFinite(rating) && rating > 0) {
    return rating <= 10 ? `${rating.toFixed(1)} ★` : String(Math.round(rating));
  }
  if (typeof rating !== 'string') return undefined;
  const trimmed = rating.trim();
  if (!trimmed) return undefined;
  if (/^(L|LIVRE|\d{1,2})$/i.test(trimmed)) return trimmed.toUpperCase();
  const vote = trimmed.match(/^(\d+(?:[.,]\d+)?)\s*★?$/);
  if (vote) {
    const value = Number(vote[1].replace(',', '.'));
    return value > 0 && value <= 10 ? `${value.toFixed(1)} ★` : undefined;
  }
  return trimmed.includes('★') ? trimmed : undefined;
}

/**
 * Contrato único do item que abre detalhes. Superfícies antigas/cache
 * podem trazer rating number, year string e description/overview em vez
 * de synopsis; nenhum formato exibido pode derrubar DetailsPage.
 */
export function normalizeCatalogItem(item: any): CatalogItem {
  const source = item && typeof item === 'object' ? item : {};
  const rawType = String(source.type ?? source.media_type ?? source.mediaType ?? '').toLowerCase();
  const type = rawType === 'movie'
    ? 'movie' as const
    : rawType === 'tv' || rawType === 'series' || source.first_air_date
      ? 'series' as const
      : 'movie' as const;
  const parsedYear = Number.parseInt(String(source.year ?? source.release_date ?? source.first_air_date ?? '').slice(0, 4), 10);
  const synopsis = [source.synopsis, source.description, source.overview]
    .find((value) => typeof value === 'string' && value.trim()) || '';
  return {
    ...source,
    id: Number(source.id ?? source.tmdbId ?? 0),
    tmdbId: Number(source.tmdbId ?? source.id ?? 0) || undefined,
    title: String(source.title ?? source.name ?? ''),
    imageUrl: String(source.imageUrl ?? source.posterUrl ?? source.backdropUrl ?? ''),
    posterUrl: source.posterUrl ?? source.imageUrl,
    backdropUrl: source.backdropUrl,
    type,
    genres: normalizeGenres(source.genres),
    synopsis,
    year: Number.isInteger(parsedYear) && parsedYear > 1900 ? parsedYear : undefined,
    rating: normalizeCatalogRating(source.rating),
  } as CatalogItem;
}

export const WATCHPLAY_ANIME_IDS = [
  31911, 37216, 21262, 100583, 114410, 46260, 42381, 108399, 129656, 126938,
  114472, 237149, 196860, 115036, 122176, 121023, 203901, 195726, 252994,
  87108, 94605, 129215, 122557, 121406, 127532, 121545, 137435, 128913, 118465,
  138018, 125139, 218706, 211021, 236054, 250162, 134149, 137256, 129654,
  216315, 211025, 239086, 222037, 218001, 213340, 204550, 195937, 135760, 
  128268, 127918, 124376, 236248, 239077, 238386, 236261, 233145, 222129,
  221941, 122241, 119859, 118742, 116278, 114881, 114532, 100913, 91599, 90848,
  88034, 85937, 83121, 80004, 73750, 45857, 133276, 61550, 60625, 30983,
  46006, 60841, 129856, 132646, 255280, 252271
];

export const WATCHPLAY_DORAMA_IDS = [
  93405,  // Round 6
  127529, // Cães de Caça (Bloodhounds)
  122530, // Nosso Destino
  218055, // A Criatura de Gyeongseong
  210963, // Zumbiverso
  200547, // A Esposa do Meu Marido
  114408, // Desgraça ao Seu Dispor
  115201, // Pousando no Amor
  118182, // Vincenzo
  203499, // Sorriso Real
  112888, // Tudo Bem Não Ser Normal
  238865, // O Jogo da Morte
  99966,  // All of Us Are Dead
  96462,  // Sweet Home
  117376, // Alice in Borderland
  218320, // Rainha das Lágrimas
  154825, // Alquimia das Almas
  223326, // My Demon
  212879, // Celebridade
  114461, // Beleza Verdadeira (True Beauty)
  157143, // Uma Advogada Extraordinária
  138120, // Pretendente Surpresa
  138501, // Vinte e Cinco, Vinte e Um
  155254, // Money Heist: Korea
  128330, // Profecia do Inferno
  106651  // Pousando no Amor (alternativo)
];

export const UNAVAILABLE_TITLES_OR_IDS = [
  939243,  // A Ilha Esquecida
  1059955, // The Last Photograph
  65733,   // Doraemon: O Gato do Futuro
  57911,   // Doraemon (1979)
  299627,  // Doraemon Specials
  45857,   // REBORN!
  30983,   // Detetive Conan
  241002,  // Modaete yo, Adam-kun
  233643,  // Secret Mission
  70998,   // Uma Noite Pecaminosa
  232938,  // Futaribeya
  154829,  // O Mito de Sísifo
  68369,   // One Piece (Seasons com problemas de metadados em alguns providers)
];

export const UNAVAILABLE_SEASONS: Record<number, number[]> = {
  // map de ids para seasons indisponíveis ou banidas
};

/** Morto confirmado (blacklist/doraemon/dead*Ids): exclui em qualquer fileira. */
export const isMediaConfirmedDead = (item: {
  id?: number; tmdbId?: number; title?: string; name?: string;
  type?: string; media_type?: string; mediaType?: string;
}): boolean => {
  const id = Number(item.tmdbId || item.id || 0);
  if (id && UNAVAILABLE_TITLES_OR_IDS.includes(id)) return true;
  if ((item.title || item.name || "").toLowerCase().includes("doraemon")) return true;
  return runtimeAvailability(runtimeSnapshot, itemMediaKind(item), id) === false;
};

export const isMediaAvailable = (item: {
  id?: number; tmdbId?: number; title?: string; name?: string;
  type?: string; media_type?: string; mediaType?: string;
}): boolean => {
  const id = Number(item.tmdbId || item.id || 0);
  if (id && UNAVAILABLE_TITLES_OR_IDS.includes(id)) return false;
  const name = (item.title || item.name || "").toLowerCase();
  if (name.includes("doraemon")) return false;
  // Snapshot runtime quando carregado: dead*Ids exclui mesmo se o embutido
  // tinha o título; presença no runtime confirma título novo sem rebuild.
  const runtime = runtimeAvailability(runtimeSnapshot, itemMediaKind(item), id);
  if (runtime !== null) return runtime;
  // Filtro real por catálogo embutido: só deixa passar quem tem servidor de
  // vídeo pronto. Lista vazia (arquivo não gerado) deixa tudo passar pra não
  // quebrar o app (degradação graciosa).
  if (availableTmdbIds.size > 0 && id && !embeddedAvailability(itemMediaKind(item), id)) {
    return false;
  }
  return true;
};

// ============================================================================
// CHECK LIVE AVAILABILITY (Hybrid Mode)
// ============================================================================
// Para itens do hero/lançamentos fora dos snapshots, confirma em tempo real
// via POST /api/check-playable-batch (batch leve, qualquer servidor
// homologado confirma — Saimo/Vidara/Lulu/VIP/Watch/Ani incluídos, não só
// hosters). Fallback unitário /api/encontrei-lookup com concorrência 2.
// Cache: positivo 1h, negativo 10min (título novo não fica escondido 1h).
// Erro de rede/timeout NÃO vira negativo.
// ============================================================================

const liveCheckedAvailable = new Set<string>();
const liveCheckedUnavailable = new Set<string>();
const pendingLiveChecks = new Map<string, Promise<boolean>>();
// Expiração por chave (positivo e negativo têm TTLs diferentes)
const checkExpirations = new Map<string, number>();

function cleanupExpiredLiveChecks() {
  const now = Date.now();
  for (const [key, expires] of checkExpirations) {
    if (expires <= now) {
      liveCheckedAvailable.delete(key);
      liveCheckedUnavailable.delete(key);
      checkExpirations.delete(key);
    }
  }
}

function rememberLiveResult(type: MediaKind, id: number, available: boolean): void {
  const key = hintKey(type, id);
  if (checkExpirations.size >= 1000) cleanupExpiredLiveChecks();
  checkExpirations.set(key, Date.now() + (available ? BATCH_POSITIVE_TTL_MS : BATCH_NEGATIVE_TTL_MS));
  if (available) {
    liveCheckedAvailable.add(key);
    liveCheckedUnavailable.delete(key);
  } else {
    liveCheckedUnavailable.add(key);
    liveCheckedAvailable.delete(key);
  }
}

function liveCacheHit(type: MediaKind, id: number): boolean | null {
  const key = hintKey(type, id);
  const expires = checkExpirations.get(key);
  if (!expires || expires <= Date.now()) return null;
  if (liveCheckedAvailable.has(key)) return true;
  if (liveCheckedUnavailable.has(key)) return false;
  return null;
}

/**
 * Check live unitário (fallback do batch): qualquer servidor homologado com
 * fonte confirma. Snapshot/blacklist/morto respondem sem rede.
 */
export async function checkLiveAvailability(
  tmdbId: number,
  type: 'tv' | 'movie' = 'tv',
  season: number = 1,
  episode: number = 1,
  name?: string
): Promise<boolean> {
  if (!tmdbId) return false;
  if (UNAVAILABLE_TITLES_OR_IDS.includes(tmdbId)) return false;
  const runtime = runtimeAvailability(runtimeSnapshot, type, tmdbId);
  if (runtime !== null) return runtime;
  if (embeddedAvailability(type, tmdbId)) return true;

  const cached = liveCacheHit(type, tmdbId);
  if (cached !== null) return cached;
  const key = hintKey(type, tmdbId);
  const pending = pendingLiveChecks.get(key);
  if (pending) return pending;

  const promise = (async () => {
    try {
      const params = new URLSearchParams({ tmdb_id: String(tmdbId), type });
      if (name) params.set('name', name);
      if (type === 'tv') {
        params.set('season', String(season || 1));
        params.set('episode', String(episode || 1));
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(`${getApiBaseUrl()}/api/encontrei-lookup?${params.toString()}`, { signal: controller.signal })
        .finally(() => clearTimeout(timeout));
      if (!res.ok) return false; // sem veredito: não cacheia negativo
      const data = await res.json();
      if (data?.error) return false;
      const available = lookupResponseHasSource(data);
      rememberLiveResult(type, tmdbId, available);
      if (available) rememberAudioHint(type, tmdbId, normalizeAudioHint(data?.audio ?? data?.audioHint));
      return available;
    } catch {
      return false; // timeout/rede: próxima tentativa decide
    } finally {
      pendingLiveChecks.delete(key);
    }
  })();

  pendingLiveChecks.set(key, promise);
  return promise;
}

/**
 * Confirmação unificada em lote (hero/lançamentos): 1 POST leve, qualquer
 * servidor confirma, audio confirmado vira hint de selo. Respeita blacklist,
 * snapshots (runtime/embutido) e cache positivo/negativo. Batch fora do ar
 * cai para checks unitários com concorrência limitada a 2.
 */
export async function checkLiveAvailabilityBatch(
  items: Array<{ id: number; type: 'tv' | 'movie'; season?: number; episode?: number; name?: string }>
): Promise<Set<string>> {
  // Chaves tipadas `movie:123`/`tv:123`: retornar só o número fazia o
  // filme confirmado confirmar a série de mesmo id no chamador.
  const confirmed = new Set<string>();
  if (!Array.isArray(items) || items.length === 0) return confirmed;
  if (checkExpirations.size > 100) cleanupExpiredLiveChecks();

  const toFetch: Array<{ id: number; type: 'tv' | 'movie'; season?: number; episode?: number; name?: string }> = [];
  const seen = new Set<string>();
  for (const item of items) {
    const id = Number(item.id);
    const key = hintKey(item.type, id);
    if (!id || seen.has(key)) continue;
    seen.add(key);
    if (UNAVAILABLE_TITLES_OR_IDS.includes(id)) continue;
    const runtime = runtimeAvailability(runtimeSnapshot, item.type, id);
    if (runtime === false) continue; // morto confirmado nunca entra
    if (runtime === true || embeddedAvailability(item.type, id)) {
      confirmed.add(key);
      continue;
    }
    const cached = liveCacheHit(item.type, id);
    if (cached === true) { confirmed.add(key); continue; }
    if (cached === false) continue;
    toFetch.push({ ...item, id });
  }
  if (toFetch.length === 0) return confirmed;

  // Fatia em blocos de 25: o servidor sonda no máximo 25 não
  // confirmados por requisição — mandar 40 cacheava negativo dos 15
  // que nem foram sondados (título com fonte escondido por 10min).
  const unprobed: typeof toFetch = [];
  for (let start = 0; start < toFetch.length; start += 25) {
    const chunk = toFetch.slice(start, start + 25);
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(`${getApiBaseUrl()}/api/check-playable-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: chunk }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
      if (!res.ok) { unprobed.push(...chunk); continue; }
      const data = await res.json();
      const parsed = parsePlayableBatch(data, chunk);
      for (const reqItem of chunk) {
        const result = parsed.get(hintKey(reqItem.type, reqItem.id));
        const playable = !!result?.playable;
        rememberLiveResult(reqItem.type, reqItem.id, playable);
        if (playable) {
          confirmed.add(hintKey(reqItem.type, reqItem.id));
          rememberAudioHint(reqItem.type, reqItem.id, result?.audio);
        }
      }
    } catch {
      unprobed.push(...chunk);
    }
  }
  if (unprobed.length === 0) return confirmed;
  // Só quem o batch não respondeu cai p/ lookup unitário (sem
  // cachear negativo de rede).
  toFetch.length = 0;
  toFetch.push(...unprobed);

  let cursor = 0;
  await Promise.all([0, 1].map(async () => {
    while (cursor < toFetch.length) {
      const reqItem = toFetch[cursor++];
      const ok = await checkLiveAvailability(
        reqItem.id, reqItem.type, reqItem.season || 1, reqItem.episode || 1, reqItem.name,
      ).catch(() => false);
      if (ok) confirmed.add(hintKey(reqItem.type, reqItem.id));
    }
  }));
  return confirmed;
}

/**
 * Versão síncrona do check (não faz live lookup).
 *  - 'available': snapshot runtime/embutido ou cache live positivo
 *  - 'unavailable': blacklist, doraemon ou morto confirmado (dead*Ids)
 *  - 'unknown': fora dos snapshots, precisa de confirmação live
 */
export function quickAvailabilityCheck(item: {
  id?: number; tmdbId?: number; title?: string; name?: string;
  type?: string; media_type?: string; mediaType?: string;
}): 'available' | 'unavailable' | 'unknown' {
  const id = Number(item.tmdbId || item.id || 0);
  if (id && UNAVAILABLE_TITLES_OR_IDS.includes(id)) return 'unavailable';
  const name = (item.title || item.name || "").toLowerCase();
  if (name.includes("doraemon")) return 'unavailable';
  const runtime = runtimeAvailability(runtimeSnapshot, itemMediaKind(item), id);
  if (runtime === false) return 'unavailable';
  if (runtime === true) return 'available';
  if (availableTmdbIds.size === 0) return 'available'; // degradação graciosa
  const kind = itemMediaKind(item);
  if (embeddedAvailability(kind, id)) return 'available';
  const kinds: MediaKind[] = kind ? [kind] : ['movie', 'tv'];
  let sawNegative = false;
  for (const k of kinds) {
    const cached = liveCacheHit(k, id);
    if (cached === true) return 'available';
    if (cached === false) sawNegative = true;
  }
  if (sawNegative) return 'unavailable';
  return 'unknown';
}

// Compara títulos ignorando acentos, pontuação e caixa. Score simétrico
// por tokens (palavra inteira, nunca substring crua): interseção / maior
// conjunto. Substring NÃO vale 1 — "Harry Potter" contido em "Harry
// Potter e a Câmara Secreta" é outra obra (score 0,5), e "Avatar" em
// "Avatar: O Caminho da Água" idem. Número de sequência é token que
// conta ("Avatar 2" != "Avatar 3"); artigo/preposição curta não conta.
export const titleSimilarity = (wanted: string, candidate: string): number => {
  const norm = (s: string) =>
    (s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const a = norm(wanted);
  const b = norm(candidate);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokens = (value: string) =>
    value.split(" ").filter((t) => t.length > 2 || /^\d+$/.test(t));
  const aTokens = tokens(a);
  const bTokens = tokens(b);
  if (!aTokens.length || !bTokens.length) return 0;
  const remaining = new Map<string, number>();
  for (const t of bTokens) remaining.set(t, (remaining.get(t) || 0) + 1);
  let matched = 0;
  for (const t of aTokens) {
    const left = remaining.get(t) || 0;
    if (left > 0) {
      matched += 1;
      remaining.set(t, left - 1);
    }
  }
  return matched / Math.max(aTokens.length, bTokens.length);
};

// Usado para confirmar que um item realmente corresponde ao id consultado antes
// de adotar metadados (evita casar obras diferentes que compartilham o mesmo id).
// Limiar alto: com 0,5 a correção de identidade trocava a obra por uma
// sequência/franquia vizinha que compartilha metade dos tokens.
export const titlesLookLikeSame = (a: string, b: string, threshold = 0.8): boolean =>
  titleSimilarity(a, b) >= threshold;

/**
 * Critério único anime/dorama (busca, similares, detalhes): animação
 * (gênero 16) em japonês, chinês (donghua) ou coreano é anime; série
 * coreana live-action é dorama. Antes só `ja` contava e donghua/animação
 * coreana caíam fora do filtro Animes, e dorama nunca era gravado na
 * busca/similares.
 */
export function classifyAnimeDorama(input: {
  type?: string;
  genre_ids?: number[] | null;
  genres?: Array<{ id?: number; name?: string } | string> | null;
  original_language?: string | null;
  origin_country?: string[] | null;
}): { isAnime: boolean; isDorama: boolean } {
  const genreIds = new Set<number>(input.genre_ids || []);
  for (const genre of input.genres || []) {
    if (genre && typeof genre === "object" && typeof genre.id === "number") genreIds.add(genre.id);
  }
  const lang = (input.original_language || "").toLowerCase();
  const countries = (input.origin_country || []).map((c) => String(c).toUpperCase());
  const isAnimation = genreIds.has(16);
  const isAnime = isAnimation && (lang === "ja" || lang === "zh" || lang === "ko");
  const isSeries = input.type === "series" || input.type === "tv";
  const isDorama = isSeries && !isAnimation && (lang === "ko" || countries.includes("KR"));
  return { isAnime, isDorama };
}

// Palavras-chave estritamente proibidas na Área Kids (Animações adultas, sátiras e animes japoneses)
const ADULT_ANIMATION_BLOCKLIST = [
  'simpson', 'family guy', 'família da pesada', 'familia da pesada', 
  'american dad', 'south park', 'rick and morty', 'rick & morty', 
  'big mouth', 'bojack', 'invincible', 'invencivel', 'hazbin', 'helluva', 
  'arcane', 'futurama', 'sausage party', 'festa da salsicha', 'f is for family', 
  'paradise pd', 'desencanto', 'disenchantment', 'robot chicken', 'frango robo', 
  'archer', 'solar opposites', 'castlevania', 'spawn', 'berserk', 'jujutsu', 
  'attack on titan', 'shingeki', 'naruto', 'dragon ball', 'bleach', 'death note', 
  'tokyo ghoul', 'demon slayer', 'kimetsu', 'hunter x hunter', 'evangelion', 
  'hellsing', 'chainsaw man', 'deadpool', 'glitch', 'glit', 'velma', 'sausage', 
  'clone high', 'harley quinn', 'arlequina', 'pantheon', 'the boys', 'smiling friends', 
  'drawn together', 'mr. pickles', 'primal', 'vox machina', 'cyberpunk', 'chainsaw',
  'terminator zero', 'blue eye samurai', 'samurai de olhos azuis', 'scavengers reign',
  'blood of zeus', 'sangue de zeus', 'hit-monkey', 'supersex', 'hentai', 'ecchi', 
  'seinen', 'yaoi', 'yuri', 'dota', 'diablo', 'castlevania', 'tomb raider',
  'resident evil', 'devil may cry', 'love, death & robots', 'love death & robots',
  'love death and robots', 'bad travelling', 'trese', 'godzilla', 'ultraman', 'baki',
  'kengan', 'record of ragnarok', 'shuumatsu', 'gantz', 'hell’s paradise', 'hells paradise',
  'dandadan', 'solo leveling', 'kaiju', 'frieren', 'mushoku', 'rezero', 'overlord',
  'tuca & bertie', 'tuca e bertie', 'captain fall', 'human resources', 'recursos humanos',
  'hoops', 'king of the hill', 'o rei do pedaço', 'beavis and butt-head', 'beavis e butt-head',
  'daria', 'brickleberry', 'inside job', 'midnight gospel', 'undone'
];

/**
 * Validação rigorosa para a Área Kids:
 * Bloqueia qualquer animação voltada para público adulto, terror, violência explícita ou anime japonês.
 */
export function isKidsSafe(item: { 
  id?: number; 
  tmdbId?: number;
  title?: string; 
  name?: string; 
  genres?: Array<string | { name?: string }> | number[];
  genre_ids?: number[]; 
  original_language?: string;
  isAnime?: boolean;
  isDorama?: boolean;
}): boolean {
  if (item.isAnime || item.isDorama) return false;
  
  // Bloqueia idiomas asiáticos originais de animes
  const origLang = (item.original_language || '').toLowerCase();
  if (origLang === 'ja' || origLang === 'ko' || origLang === 'zh') return false;
  
  const title = (item.title || item.name || '').toLowerCase();
  
  // Verifica termos bloqueados no título
  for (const term of ADULT_ANIMATION_BLOCKLIST) {
    if (title.includes(term)) return false;
  }

  // Bloqueia IDs de animes da lista
  const id = Number(item.tmdbId || item.id || 0);
  if (id && WATCHPLAY_ANIME_IDS.includes(id)) return false;

  return true;
}
