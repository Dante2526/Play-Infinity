/**
 * smartDownloadLogic.ts — lógica PURA dos itens 5/7/8 (sem imports,
 * sem rede/disco): download inteligente, modo viagem e audiência de
 * episódio novo. O motor com efeitos vive em smartDownloads.ts.
 * Funções puras = testes determinísticos sem bun/esbuild
 * (tests/smart-downloads-travel-push.test.cjs via _prod-extract).
 *
 * Retrocompatibilidade: toda preferência é opcional; documento/estado
 * antigo sem os campos cai nos defaults abaixo e continua válido.
 */

export interface OfflinePrefs {
  /** (5) Baixar o próximo episódio automaticamente (só Wi-Fi). */
  smartNextEpisode: boolean;
  /** (5) Apagar o download depois de assistido. Default desligado:
   *  apagar é destrutivo, só com opt-in explícito. */
  deleteWatchedDownloads: boolean;
  /** (8) Push de episódio novo só de séries que assiste/favorita.
   *  Default ligado = comportamento histórico (quem já recebia
   *  continua recebendo); a preferência serve para desligar. */
  newEpisodePush: boolean;
  /** (7) Validade padrão de um item do modo viagem, em dias. */
  travelValidityDays: number;
}

export const DEFAULT_OFFLINE_PREFS: OfflinePrefs = {
  smartNextEpisode: true,
  deleteWatchedDownloads: false,
  newEpisodePush: true,
  travelValidityDays: 30,
};

export const TRAVEL_WARN_BEFORE_MS = 3 * 24 * 60 * 60 * 1000;
export const SMART_ATTEMPT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_EPISODE_BYTES = 800 * 1024 * 1024;
export const STORAGE_RESERVE_BYTES = 500 * 1024 * 1024;

/** Normaliza preferências vindas de storage/nuvem (qualquer formato
 *  antigo/parcial) para o formato atual, sem perder o que já existe. */
export function normalizeOfflinePrefs(raw: unknown): OfflinePrefs {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const days = Number(src.travelValidityDays);
  return {
    smartNextEpisode:
      typeof src.smartNextEpisode === "boolean"
        ? src.smartNextEpisode
        : DEFAULT_OFFLINE_PREFS.smartNextEpisode,
    deleteWatchedDownloads:
      typeof src.deleteWatchedDownloads === "boolean"
        ? src.deleteWatchedDownloads
        : DEFAULT_OFFLINE_PREFS.deleteWatchedDownloads,
    newEpisodePush:
      typeof src.newEpisodePush === "boolean"
        ? src.newEpisodePush
        : DEFAULT_OFFLINE_PREFS.newEpisodePush,
    travelValidityDays:
      Number.isFinite(days) && days >= 1 && days <= 90
        ? Math.floor(days)
        : DEFAULT_OFFLINE_PREFS.travelValidityDays,
  };
}

export interface AutoDownloadGateInput {
  online: boolean;
  /** navigator.connection.type: "wifi" | "ethernet" | "cellular" | ... */
  connectionType?: string | null;
  effectiveType?: string | null;
  saveData?: boolean;
  /** Download automático de blob offline só existe no app nativo;
   *  na web o download é arquivo do SO e nunca dispara sozinho. */
  isNative: boolean;
  /** Bytes livres estimados; null/undefined = desconhecido. */
  storageFreeBytes?: number | null;
  estimatedBytes?: number | null;
  /** Já existe um download em andamento (um por vez). */
  downloadInProgress?: boolean;
}

export type AutoDownloadBlockReason =
  | "ok"
  | "offline"
  | "not-native"
  | "save-data"
  | "not-wifi"
  | "slow-connection"
  | "no-space"
  | "busy";

/**
 * Portão do download automático (5) e da renovação automática (7):
 * só Wi-Fi/ethernet comprovado — tipo desconhecido NÃO conta como
 * Wi-Fi (4G rápido continua sendo rede móvel e não pode gastar o
 * plano do cliente). saveData sempre bloqueia. Espaço: exige o
 * tamanho estimado do episódio + reserva; estimativa desconhecida
 * não bloqueia (o download existente já falha sem quebrar nada).
 */
export function evaluateAutoDownloadGate(
  input: AutoDownloadGateInput,
): { allowed: boolean; reason: AutoDownloadBlockReason } {
  if (!input.isNative) return { allowed: false, reason: "not-native" };
  if (!input.online) return { allowed: false, reason: "offline" };
  if (input.saveData) return { allowed: false, reason: "save-data" };
  const type = String(input.connectionType || "").toLowerCase();
  if (type !== "wifi" && type !== "ethernet") {
    return { allowed: false, reason: "not-wifi" };
  }
  const effective = String(input.effectiveType || "").toLowerCase();
  if (effective === "slow-2g" || effective === "2g") {
    return { allowed: false, reason: "slow-connection" };
  }
  if (input.downloadInProgress) return { allowed: false, reason: "busy" };
  const free = input.storageFreeBytes;
  if (typeof free === "number" && Number.isFinite(free) && free >= 0) {
    const needed =
      (typeof input.estimatedBytes === "number" && input.estimatedBytes > 0
        ? input.estimatedBytes
        : DEFAULT_EPISODE_BYTES) + STORAGE_RESERVE_BYTES;
    if (free < needed) return { allowed: false, reason: "no-space" };
  }
  return { allowed: true, reason: "ok" };
}

/** Candidatos a "próximo episódio": mesmo temporada +1 e, se a
 *  temporada acabou (sem fonte), a estreia da próxima. A existência
 *  real é provada pela checagem de disponibilidade existente —
 *  nunca se baixa no escuro. */
export function nextEpisodeCandidates(
  season: number,
  episode: number,
): Array<{ season: number; episode: number }> {
  const s = Math.floor(Number(season));
  const e = Math.floor(Number(episode));
  if (!Number.isFinite(s) || !Number.isFinite(e) || s <= 0 || e <= 0) return [];
  return [
    { season: s, episode: e + 1 },
    { season: s + 1, episode: 1 },
  ];
}

export interface SmartDownloadSeed {
  profileId?: string;
  tmdbId: number;
  title: string;
  season: number;
  episode: number;
  posterUrl?: string;
  backdropUrl?: string;
  quality?: string;
  blobSize?: number;
  isAnime?: boolean;
  audio?: "dub" | "leg" | "unknown";
  certification?: string;
  adult?: boolean;
}

export interface SmartPlanDownloadItem {
  profileId?: string;
  id: string;
  tmdbId: number;
  title: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
  hasOfflineBlob?: boolean;
  blobSize?: number;
  posterUrl?: string;
  backdropUrl?: string;
  quality?: string;
  isAnime?: boolean;
  audio?: "dub" | "leg" | "unknown";
  certification?: string;
  adult?: boolean;
  /** Quando o download foi pedido (apagar-assistido só apaga conclusão
   *  POSTERIOR ao download: re-baixar p/ reassistir não some na hora). */
  timestamp?: number;
}

export interface SmartQueueEntry extends SmartDownloadSeed {
  /** Ordem de tentativa: E+1 da mesma temporada, depois S+1E1. */
  candidates: Array<{ season: number; episode: number }>;
}

export interface SmartPlan {
  /** Séries cujo próximo episódio deve ser tentado agora. */
  queue: SmartQueueEntry[];
  /** Downloads assistidos para apagar (só com a preferência ligada). */
  deleteIds: string[];
  /** Sementes atualizadas (sobrevivem ao apagar-assistido). */
  seeds: Record<string, SmartDownloadSeed>;
}

/**
 * Plano do download inteligente (5), puro e determinístico, POR DONO:
 * - semente = episódio baixado mais avançado de cada série EM CADA
 *   perfil (chave `${profileId}:${tmdbId}`; semente legada chaveada só
 *   pelo tmdb migra p/ o dono carimbado nela, ou principal);
 * - assistido/concluído é consultado no perfil DONO do download/
 *   semente — criança assistindo não apaga nem avança download do
 *   adulto e vice-versa (antes tudo era o perfil ativo);
 * - só enfileira o próximo se a semente foi assistida/concluída pelo
 *   dono, o próximo ainda não está baixado nem assistido por ele e a
 *   última tentativa não está em cooldown;
 * - apagar-assistido só com preferência ligada e só conclusão
 *   posterior ao download (timestamp conhecido dos dois lados):
 *   filme concluído sai do histórico com tombstone, então a conclusão
 *   dele chega via completedKeys `movie:{id}` derivado do tombstone.
 */
export function planSmartDownloads(input: {
  prefs: OfflinePrefs;
  downloads: SmartPlanDownloadItem[];
  /** Chaves assistidas do perfil ativo (compat; ver watchedByProfile). */
  watchedKeys: string[];
  /** Chaves concluídas do perfil ativo (compat). */
  completedKeys?: string[];
  /** Assistidos por perfil dono: profileId -> chaves. Quando presente,
   *  manda sobre watchedKeys p/ downloads/sementes daquele perfil. */
  watchedByProfile?: Record<string, string[]>;
  completedByProfile?: Record<string, string[]>;
  /** Quando cada chave foi concluída/assistida, por perfil:
   *  profileId -> chave -> timestamp. Sem timestamp, comportamento
   *  histórico (conclusão vale independente da idade do download). */
  completedAtByProfile?: Record<string, Record<string, number>>;
  seeds?: Record<string, SmartDownloadSeed>;
  /** id do próximo episódio -> timestamp da última tentativa. */
  attempts?: Record<string, number>;
  /** ids apagados manualmente pelo usuário: o automático nunca rebaixa. */
  excludedIds?: string[];
  now: number;
  /** Perfil ativo (dono das chaves legadas watchedKeys/completedKeys). */
  activeProfileId?: string;
}): SmartPlan {
  const ownerOf = (profileId?: string | null) =>
    typeof profileId === "string" && profileId.trim() ? profileId.trim() : "principal";
  const activeOwner = ownerOf(input.activeProfileId);
  const watchedFor = (owner: string): Set<string> => {
    const byProfile = input.watchedByProfile?.[owner];
    const completedByProfile = input.completedByProfile?.[owner];
    if (byProfile || completedByProfile) {
      return new Set([...(byProfile || []), ...(completedByProfile || [])]);
    }
    // Sem mapa por perfil: só o dono ativo enxerga as chaves legadas;
    // download de outro perfil nunca é julgado pelo assistido alheio.
    return owner === activeOwner
      ? new Set([...(input.watchedKeys || []), ...(input.completedKeys || [])])
      : new Set<string>();
  };
  const completedKeysFor = (owner: string): Set<string> => {
    const byProfile = input.completedByProfile?.[owner];
    if (byProfile) return new Set(byProfile);
    return owner === activeOwner ? new Set(input.completedKeys || []) : new Set<string>();
  };
  const keyOf = (tmdbId: number, season: number, episode: number) =>
    `${tmdbId}_s${season}_e${episode}`;
  const downloadIdOf = (tmdbId: number, season: number, episode: number) =>
    `tv:${tmdbId}:${season}:${episode}`;

  // Sementes legadas (chave = tmdb) migram p/ chave do dono.
  const seeds: Record<string, SmartDownloadSeed> = {};
  for (const [key, seed] of Object.entries(input.seeds || {})) {
    if (!seed || !Number.isFinite(Number(seed.tmdbId))) continue;
    const owner = ownerOf(seed.profileId);
    const scopedKey = key.includes(":") ? key : `${owner}:${seed.tmdbId}`;
    const prev = seeds[scopedKey];
    if (!prev || seed.season > prev.season ||
        (seed.season === prev.season && seed.episode > prev.episode)) {
      seeds[scopedKey] = { ...seed, profileId: owner };
    }
  }
  const downloadedIds = new Set((input.downloads || []).map((d) => d.id));
  const excludedIds = new Set(input.excludedIds || []);

  for (const item of input.downloads || []) {
    if (item.type !== "series" || !item.season || !item.episode) continue;
    const owner = ownerOf(item.profileId);
    const k = `${owner}:${item.tmdbId}`;
    const prev = seeds[k];
    const isFurther =
      !prev ||
      item.season > prev.season ||
      (item.season === prev.season && item.episode > prev.episode);
    if (isFurther) {
      seeds[k] = {
        profileId: owner,
        tmdbId: item.tmdbId,
        title: item.title,
        season: item.season,
        episode: item.episode,
        posterUrl: item.posterUrl,
        backdropUrl: item.backdropUrl,
        quality: item.quality,
        blobSize: item.blobSize,
        isAnime: item.isAnime,
        audio: item.audio,
        certification: item.certification,
        adult: item.adult,
      };
    }
  }

  const queue: SmartQueueEntry[] = [];
  if (input.prefs.smartNextEpisode) {
    for (const seed of Object.values(seeds)) {
      const owner = ownerOf(seed.profileId);
      const watched = watchedFor(owner);
      if (!watched.has(keyOf(seed.tmdbId, seed.season, seed.episode))) continue;
      const allCandidates = nextEpisodeCandidates(seed.season, seed.episode);
      // Próximo episódio apagado manualmente: não rebaixa ele nem pula
      // para a estreia da temporada seguinte por cima da decisão.
      if (allCandidates[0] && excludedIds.has(downloadIdOf(seed.tmdbId, allCandidates[0].season, allCandidates[0].episode))) continue;
      const candidates = allCandidates.filter(
        (c) =>
          !downloadedIds.has(downloadIdOf(seed.tmdbId, c.season, c.episode)) &&
          !excludedIds.has(downloadIdOf(seed.tmdbId, c.season, c.episode)) &&
          !watched.has(keyOf(seed.tmdbId, c.season, c.episode)),
      );
      if (candidates.length === 0) continue;
      const next = candidates[0];
      const attemptKey = downloadIdOf(seed.tmdbId, next.season, next.episode);
      const lastAttempt = Number(input.attempts?.[attemptKey] || 0);
      if (lastAttempt > 0 && input.now - lastAttempt < SMART_ATTEMPT_COOLDOWN_MS) {
        continue;
      }
      queue.push({ ...seed, profileId: owner, season: next.season, episode: next.episode, candidates });
    }
  }

  const deleteIds: string[] = [];
  if (input.prefs.deleteWatchedDownloads) {
    for (const item of input.downloads || []) {
      const owner = ownerOf(item.profileId);
      const watched = watchedFor(owner);
      const completedAt = input.completedAtByProfile?.[owner] || {};
      const concludedAfterDownload = (key: string) => {
        const at = Number(completedAt[key] || 0);
        const downloadedAt = Number(item.timestamp || 0);
        // Re-baixado depois de concluir (reassistir offline): fica.
        return !(at > 0 && downloadedAt > 0 && downloadedAt > at);
      };
      if (item.type === "series" && item.season && item.episode) {
        const key = keyOf(item.tmdbId, item.season, item.episode);
        if (watched.has(key) && concludedAfterDownload(key)) {
          deleteIds.push(item.id);
        }
      } else if (item.type === "movie") {
        const key = `movie:${item.tmdbId}`;
        if (completedKeysFor(owner).has(key) && concludedAfterDownload(key)) {
          deleteIds.push(item.id);
        }
      }
    }
  }

  return { queue, deleteIds, seeds };
}

// ---------------------------------------------------------------------------
// (7) Modo viagem: fila offline com validade
// ---------------------------------------------------------------------------

export type TravelItemStatus =
  | "queued"
  | "downloading"
  | "ready"
  | "expiring"
  | "expired";

export interface TravelQueueItem {
  /** Perfil dono (criança só vê a própria fila; legado sem dono = adulto). */
  profileId?: string;
  /** Mesmo id do download (`tv:{tmdb}:{s}:{e}` / `movie:{tmdb}`). */
  id: string;
  tmdbId: number;
  title: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
  posterUrl?: string;
  backdropUrl?: string;
  quality?: string;
  isAnime?: boolean;
  audio?: "dub" | "leg" | "unknown";
  certification?: string;
  adult?: boolean;
  addedAt: number;
  /** Validade em dias escolhida para este item. */
  validityDays: number;
  /** Quando o blob ficou pronto (a validade conta daqui). */
  readyAt?: number;
  expiresAt?: number;
  /** Último aviso de expiração mostrado (1x/dia no máximo). */
  warnedAt?: number;
  renewedAt?: number;
}

export function travelExpiryFrom(readyAt: number, validityDays: number): number {
  const days =
    Number.isFinite(validityDays) && validityDays >= 1
      ? Math.min(90, Math.floor(validityDays))
      : DEFAULT_OFFLINE_PREFS.travelValidityDays;
  return readyAt + days * 24 * 60 * 60 * 1000;
}

export function travelItemStatus(
  item: TravelQueueItem,
  now: number,
  hasOfflineBlob: boolean,
  isDownloading: boolean,
): TravelItemStatus {
  if (isDownloading) return "downloading";
  if (!hasOfflineBlob || !item.expiresAt) {
    return item.expiresAt && now >= item.expiresAt ? "expired" : "queued";
  }
  if (now >= item.expiresAt) return "expired";
  if (item.expiresAt - now <= TRAVEL_WARN_BEFORE_MS) return "expiring";
  return "ready";
}

export interface TravelPlan {
  /** Expirados com blob: apagar o blob, manter o metadado p/ renovar. */
  expireIds: string[];
  /** Vencendo em <= 3 dias e ainda não avisados hoje. */
  warnIds: string[];
  /** Expirando/expirados elegíveis a renovação quando online. */
  renewIds: string[];
  /** Na fila aguardando download (sem blob, sem validade vencida). */
  pendingIds: string[];
}

export function planTravelQueue(input: {
  items: TravelQueueItem[];
  /** id -> tem blob offline pronto. */
  offlineReady: Record<string, boolean>;
  downloadingId?: string | null;
  /** TODOS os downloads ativos (2 slots): o 2º também é protegido. */
  downloadingIds?: ReadonlySet<string>;
  now: number;
}): TravelPlan {
  const plan: TravelPlan = { expireIds: [], warnIds: [], renewIds: [], pendingIds: [] };
  for (const item of input.items || []) {
    const hasBlob = !!input.offlineReady[item.id];
    const status = travelItemStatus(
      item,
      input.now,
      hasBlob,
      input.downloadingId === item.id || (input.downloadingIds?.has(item.id) ?? false),
    );
    if (status === "expired") {
      if (hasBlob) plan.expireIds.push(item.id);
      plan.renewIds.push(item.id);
    } else if (status === "expiring") {
      plan.renewIds.push(item.id);
      const warnedAt = Number(item.warnedAt || 0);
      if (!warnedAt || input.now - warnedAt >= 24 * 60 * 60 * 1000) {
        plan.warnIds.push(item.id);
      }
    } else if (status === "queued") {
      plan.pendingIds.push(item.id);
    }
  }
  return plan;
}

/** Normaliza a fila de viagem vinda do storage (retrocompatível:
 *  item antigo sem validade ganha o default; lixo é descartado). */
export function normalizeTravelQueue(raw: unknown): TravelQueueItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TravelQueueItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : "";
    const tmdbId = Number(item.tmdbId);
    if (!id || !Number.isFinite(tmdbId) || tmdbId <= 0 || seen.has(id)) continue;
    seen.add(id);
    const validityDays = Number(item.validityDays);
    out.push({
      profileId: typeof item.profileId === "string" && item.profileId ? item.profileId : undefined,
      id,
      tmdbId,
      title: typeof item.title === "string" ? item.title : "",
      type: item.type === "series" ? "series" : "movie",
      season: Number(item.season) > 0 ? Number(item.season) : undefined,
      episode: Number(item.episode) > 0 ? Number(item.episode) : undefined,
      posterUrl: typeof item.posterUrl === "string" ? item.posterUrl : undefined,
      backdropUrl: typeof item.backdropUrl === "string" ? item.backdropUrl : undefined,
      quality: typeof item.quality === "string" ? item.quality : undefined,
      isAnime: item.isAnime === true ? true : undefined,
      audio: item.audio === "dub" || item.audio === "leg" ? item.audio : undefined,
      certification: typeof item.certification === "string" && item.certification ? item.certification : undefined,
      adult: item.adult === true ? true : undefined,
      addedAt: Number(item.addedAt) > 0 ? Number(item.addedAt) : 0,
      validityDays:
        Number.isFinite(validityDays) && validityDays >= 1
          ? Math.min(90, Math.floor(validityDays))
          : DEFAULT_OFFLINE_PREFS.travelValidityDays,
      readyAt: Number(item.readyAt) > 0 ? Number(item.readyAt) : undefined,
      expiresAt: Number(item.expiresAt) > 0 ? Number(item.expiresAt) : undefined,
      warnedAt: Number(item.warnedAt) > 0 ? Number(item.warnedAt) : undefined,
      renewedAt: Number(item.renewedAt) > 0 ? Number(item.renewedAt) : undefined,
    });
  }
  return out.slice(0, 100);
}

// ---------------------------------------------------------------------------
// (8) Séries que o usuário assiste (para audiência direcionada)
// ---------------------------------------------------------------------------

/**
 * IDs TMDB das séries em andamento/concluídas pelo histórico e pelos
 * episódios assistidos. Favoritos NÃO entram aqui: o servidor já
 * consulta o array `favoritos` existente, e favorito pode ser filme
 * com o mesmo TMDB id de uma série (push errado). Este conjunto é
 * gravado em `seriesAssistindo` no doc do usuário (campo novo,
 * opcional) para o catalogWatcher consultar por array-contains,
 * sem varrer a coleção e sem broadcast.
 */
export function seriesIdsFromWatching(input: {
  historyItems: Array<{ id?: unknown; tmdbId?: unknown; type?: unknown; mediaType?: unknown }>;
  watchedKeys: string[];
}): number[] {
  const ids = new Set<number>();
  for (const item of input.historyItems || []) {
    const type = String(item?.type || item?.mediaType || "").toLowerCase();
    if (type !== "series" && type !== "tv") continue;
    const id = Number(item.tmdbId ?? item.id);
    if (Number.isFinite(id) && id > 0) ids.add(Math.floor(id));
  }
  for (const key of input.watchedKeys || []) {
    const match = /^(\d+)_s\d+_e\d+$/.exec(String(key));
    if (match) ids.add(Number(match[1]));
  }
  return [...ids].sort((a, b) => a - b).slice(0, 500);
}

// ---------------------------------------------------------------------------
// Telemetria agregada (só contadores, nenhum dado pessoal)
// ---------------------------------------------------------------------------

export const OFFLINE_TELEMETRY_EVENTS = [
  "smart_queued",
  "smart_downloaded",
  "smart_blocked_not_wifi",
  "smart_blocked_save_data",
  "smart_blocked_no_space",
  "watched_deleted",
  "travel_added",
  "travel_ready",
  "travel_warned",
  "travel_expired",
  "travel_renewed",
] as const;

export type OfflineTelemetryEvent = (typeof OFFLINE_TELEMETRY_EVENTS)[number];

/** Incrementa contador agregado; evento fora da whitelist é ignorado
 *  (nunca grava título/id/usuário — só o nome do evento e o total). */
export function bumpAggregateCounter(
  counters: Record<string, number>,
  event: string,
): Record<string, number> {
  if (!(OFFLINE_TELEMETRY_EVENTS as readonly string[]).includes(event)) {
    return counters;
  }
  return { ...counters, [event]: (Number(counters[event]) || 0) + 1 };
}
