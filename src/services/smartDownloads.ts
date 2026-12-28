/**
 * smartDownloads.ts — motor dos itens 5/7/8 sobre o sistema de
 * downloads existente (downloadService/offlineStorage):
 *
 * (5) Download inteligente: próximo episódio automático só no app
 *     nativo, só Wi-Fi/ethernet comprovado, respeitando saveData,
 *     conexão lenta e espaço livre; apagar assistido só com opt-in.
 *     Semente = série que o usuário já baixou (nunca baixa série
 *     que ele nunca pediu).
 * (7) Modo viagem: fila offline com validade; avisa até 3 dias
 *     antes de expirar, expira apagando o blob (metadado fica) e
 *     renova quando online (expirando: só confere disponibilidade
 *     e estende; expirado: baixa de novo, Wi-Fi no automático).
 * (8) Audiência do push de episódio novo: grava `seriesAssistindo`
 *     + preferência `notifNovoEpisodio` no doc do usuário para o
 *     catalogWatcher direcionar (sem broadcast, sem custo novo).
 *
 * Tudo em background, sem spinner/tela preta: listeners de eventos
 * já existentes (watched/history/downloads/online) + varredura
 * periódica espaçada. Telemetria só contadores agregados locais.
 */

import { Capacitor } from "@capacitor/core";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { auth, db } from "./firebase";
import { resolveUserDocRef } from "./userDocCloudFetch";
import { safeLocalStorage } from "../utils/safeStorage";
import {
  checkEpisodeDownloadAvailability,
  checkMovieDownloadAvailability,
  clearDownloadExclusion,
  getActiveDownloads,
  getDownloadExclusions,
  getDownloadHistory,
  isDownloadExcluded,
  removeDownloadFromHistory,
  triggerDirectDownload,
  DownloadHistoryItem,
} from "./downloadService";
import { getStorageEstimate } from "./offlineStorage";
import { canAutoDownloadWithCachedPlan } from "./downloadPlanGate";
import { isAdminEmail, readCachedSubscription } from "../utils/subscriptionStatus";
import { getAllWatchedEpisodesForProfile, getWatchedAtForProfile } from "./watchedEpisodes";
import {
  completedMovieTombstones,
  getDeletedHistoryForProfile,
  getPlaybackHistoryForProfile,
} from "./playbackHistory";
import { DEFAULT_PROFILE_ID, PROFILES_STORAGE_KEY, readActiveProfileId, sanitizeProfileId } from "./profileScope";
import {
  bumpAggregateCounter,
  evaluateAutoDownloadGate,
  normalizeOfflinePrefs,
  normalizeTravelQueue,
  OfflinePrefs,
  OfflineTelemetryEvent,
  planSmartDownloads,
  planTravelQueue,
  seriesIdsFromWatching,
  SmartDownloadSeed,
  travelExpiryFrom,
  travelItemStatus,
  TravelItemStatus,
  TravelQueueItem,
} from "./smartDownloadLogic";

export type { OfflinePrefs, TravelQueueItem, TravelItemStatus };
export { travelItemStatus };

const PREFS_KEY = "playinfinity_offline_prefs";
const STATE_KEY = "playinfinity_smart_downloads_state";
const TRAVEL_KEY = "playinfinity_travel_queue";

interface SmartState {
  seeds: Record<string, SmartDownloadSeed>;
  attempts: Record<string, number>;
  travelAttempts: Record<string, number>;
  telemetry: Record<string, number>;
  lastBlockedTelemetryAt?: number;
  smartPending?: string[];
  syncedSeriesHash?: string;
  syncedSeriesUid?: string;
  prefsFetchedUid?: string;
}

// ---------------------------------------------------------------------------
// Preferências (5/7/8)
// ---------------------------------------------------------------------------

export function getOfflinePrefs(): OfflinePrefs {
  try {
    const raw = safeLocalStorage.getItem(PREFS_KEY);
    return normalizeOfflinePrefs(raw ? JSON.parse(raw) : null);
  } catch {
    return normalizeOfflinePrefs(null);
  }
}

let prefsSyncTimer: ReturnType<typeof setTimeout> | null = null;

/** Troca de conta/logout: timer de prefs pendente não vaza p/ próxima. */
export function clearLocalSmartDownloadsState(): void {
  if (prefsSyncTimer) { clearTimeout(prefsSyncTimer); prefsSyncTimer = null; }
}

export function setOfflinePrefs(partial: Partial<OfflinePrefs>): OfflinePrefs {
  const next = normalizeOfflinePrefs({ ...getOfflinePrefs(), ...partial });
  try {
    safeLocalStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {}
  dispatch("playinfinity:offline_prefs_updated", next);
  // Espelha na nuvem: o servidor precisa da preferência de episódio
  // novo (8); o restante vai junto p/ outro aparelho do mesmo dono.
  if (prefsSyncTimer) clearTimeout(prefsSyncTimer);
  // Conta capturada: troca rápida não grava prefs da anterior na nova.
  const capturedUid = auth?.currentUser?.uid;
  prefsSyncTimer = setTimeout(async () => {
    prefsSyncTimer = null;
    const user = auth?.currentUser;
    if (!user || user.uid !== capturedUid) return;
    const userRef = await resolveUserDocRef(user.uid).catch(() => null);
    if (!userRef || auth?.currentUser?.uid !== capturedUid) return;
    setDoc(
      userRef,
      { notifNovoEpisodio: next.newEpisodePush, offlinePrefs: next },
      { merge: true },
    ).catch(() => {});
  }, 1500);
  scheduleScan("prefs");
  return next;
}

let prefsFetchInFlightUid: string | null = null;

/** prefsFetchedUid só persiste DEPOIS da leitura concluir: marcar
 *  antes da rede fazia uma falha transitória na 1ª abertura matar a
 *  busca da preferência da nuvem pra sempre neste aparelho
 *  (auditoria v1.5.170). Recarrega o estado p/ não atropelar o scan. */
function markPrefsFetched(uid: string): void {
  if (auth?.currentUser?.uid !== uid) return;
  const fresh = loadState();
  fresh.prefsFetchedUid = uid;
  saveState(fresh);
}

/** Adota a preferência da nuvem só se este aparelho nunca definiu
 *  (retrocompatível: sem campo na nuvem, nada muda). */
async function fetchOfflinePrefsFromCloud(uid: string): Promise<void> {
  if (prefsFetchInFlightUid === uid) return;
  if (safeLocalStorage.getItem(PREFS_KEY)) {
    markPrefsFetched(uid);
    return;
  }
  prefsFetchInFlightUid = uid;
  try {
    const userRef = await resolveUserDocRef(uid);
    if (!userRef) return;
    const snap = await getDoc(userRef);
    if (!snap.exists()) return;
    // Troca de conta durante a leitura: prefs da anterior não entram.
    if (auth?.currentUser?.uid !== uid) return;
    const data = snap.data() as Record<string, unknown>;
    const cloudPrefs = normalizeOfflinePrefs({
      ...(data.offlinePrefs && typeof data.offlinePrefs === "object"
        ? (data.offlinePrefs as Record<string, unknown>)
        : {}),
      ...(typeof data.notifNovoEpisodio === "boolean"
        ? { newEpisodePush: data.notifNovoEpisodio }
        : {}),
    });
    safeLocalStorage.setItem(PREFS_KEY, JSON.stringify(cloudPrefs));
    dispatch("playinfinity:offline_prefs_updated", cloudPrefs);
    markPrefsFetched(uid);
  } catch {
    // Falha transitória: prefsFetchedUid NÃO marca; próximo scan tenta.
  } finally {
    if (prefsFetchInFlightUid === uid) prefsFetchInFlightUid = null;
  }
}

// ---------------------------------------------------------------------------
// Estado local (sementes/tentativas/telemetria agregada)
// ---------------------------------------------------------------------------

function loadState(): SmartState {
  try {
    const raw = safeLocalStorage.getItem(STATE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      seeds: parsed.seeds && typeof parsed.seeds === "object" ? parsed.seeds : {},
      attempts: parsed.attempts && typeof parsed.attempts === "object" ? parsed.attempts : {},
      travelAttempts:
        parsed.travelAttempts && typeof parsed.travelAttempts === "object"
          ? parsed.travelAttempts
          : {},
      telemetry:
        parsed.telemetry && typeof parsed.telemetry === "object" ? parsed.telemetry : {},
      smartPending: Array.isArray(parsed.smartPending) ? parsed.smartPending.filter((x: unknown) => typeof x === "string") : [],
      lastBlockedTelemetryAt: Number(parsed.lastBlockedTelemetryAt) || undefined,
      syncedSeriesHash: typeof parsed.syncedSeriesHash === "string" ? parsed.syncedSeriesHash : undefined,
      syncedSeriesUid: typeof parsed.syncedSeriesUid === "string" ? parsed.syncedSeriesUid : undefined,
      prefsFetchedUid: typeof parsed.prefsFetchedUid === "string" ? parsed.prefsFetchedUid : undefined,
    };
  } catch {
    return { seeds: {}, attempts: {}, travelAttempts: {}, telemetry: {} };
  }
}

function saveState(state: SmartState): void {
  try {
    safeLocalStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {}
}

function recordTelemetry(state: SmartState, event: OfflineTelemetryEvent): void {
  state.telemetry = bumpAggregateCounter(state.telemetry, event);
}

/** Contadores agregados locais (sem dado pessoal, sem rede). */
export function getOfflineTelemetry(): Record<string, number> {
  return { ...loadState().telemetry };
}

function dispatch(name: string, detail?: unknown): void {
  try {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  } catch {}
}

// ---------------------------------------------------------------------------
// Modo viagem (7): fila persistida
// ---------------------------------------------------------------------------

export function getTravelQueue(): TravelQueueItem[] {
  try {
    const raw = safeLocalStorage.getItem(TRAVEL_KEY);
    return normalizeTravelQueue(raw ? JSON.parse(raw) : []);
  } catch {
    return [];
  }
}

function saveTravelQueue(items: TravelQueueItem[]): void {
  try {
    safeLocalStorage.setItem(TRAVEL_KEY, JSON.stringify(items.slice(0, 100)));
  } catch {}
  dispatch("playinfinity:travel_queue_updated", items);
}

export function isInTravelQueue(id: string): boolean {
  return getTravelQueue().some((item) => item.id === id);
}

/** Adiciona à fila de viagem. Se já está baixado, a validade começa
 *  agora; se não, entra na fila e baixa quando o portão abrir
 *  (Wi-Fi) ou pelo "baixar agora" manual. */
export function addToTravelQueue(input: {
  tmdbId: number;
  title: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
  posterUrl?: string;
  backdropUrl?: string;
  quality?: string;
  profileId?: string;
  isAnime?: boolean;
  audio?: "dub" | "leg" | "unknown";
  certification?: string;
  adult?: boolean;
  validityDays?: number;
}): TravelQueueItem {
  const id =
    input.type === "movie"
      ? `movie:${input.tmdbId}`
      : `tv:${input.tmdbId}:${input.season || 1}:${input.episode || 1}`;
  // Pedir viagem é decisão explícita: desfaz exclusão manual anterior.
  clearDownloadExclusion(id);
  const prefs = getOfflinePrefs();
  const now = Date.now();
  const downloaded = getDownloadHistory().find((d) => d.id === id);
  const validityDays = input.validityDays || prefs.travelValidityDays;
  const item: TravelQueueItem = {
    profileId: input.profileId || downloaded?.profileId || readActiveProfileId(),
    id,
    tmdbId: input.tmdbId,
    title: input.title,
    type: input.type,
    season: input.season,
    episode: input.episode,
    posterUrl: input.posterUrl,
    backdropUrl: input.backdropUrl,
    quality: input.quality,
    isAnime: input.isAnime ?? downloaded?.isAnime,
    audio: input.audio ?? downloaded?.audio,
    certification: input.certification ?? downloaded?.certification,
    adult: input.adult ?? downloaded?.adult,
    addedAt: now,
    validityDays,
    ...(downloaded?.hasOfflineBlob
      ? { readyAt: now, expiresAt: travelExpiryFrom(now, validityDays) }
      : {}),
  };
  saveTravelQueue([item, ...getTravelQueue().filter((q) => q.id !== id)]);
  const state = loadState();
  recordTelemetry(state, "travel_added");
  if (item.expiresAt) recordTelemetry(state, "travel_ready");
  saveState(state);
  scheduleScan("travel-added");
  return item;
}

export function removeFromTravelQueue(id: string): void {
  saveTravelQueue(getTravelQueue().filter((item) => item.id !== id));
}

/** Itens vencendo/expirados para o aviso na interface. */
export function getTravelWarnings(now = Date.now()): Array<{
  item: TravelQueueItem;
  status: TravelItemStatus;
}> {
  const downloads = new Map(getDownloadHistory().map((d) => [d.id, d]));
  const activeIds = activeDownloadIds();
  return getTravelQueue()
    .map((item) => ({
      item,
      status: travelItemStatus(
        item,
        now,
        !!downloads.get(item.id)?.hasOfflineBlob,
        activeIds.has(item.id),
      ),
    }))
    .filter(({ status }) => status === "expiring" || status === "expired");
}

// ---------------------------------------------------------------------------
// Rede/espaço
// ---------------------------------------------------------------------------

function connectionSnapshot() {
  const nav = typeof navigator !== "undefined" ? (navigator as any) : null;
  const conn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
  return {
    online: nav ? nav.onLine !== false : false,
    connectionType: typeof conn?.type === "string" ? conn.type : null,
    effectiveType: typeof conn?.effectiveType === "string" ? conn.effectiveType : null,
    saveData: conn?.saveData === true,
    isNative: Capacitor.isNativePlatform(),
  };
}

async function storageFreeBytes(): Promise<number | null> {
  try {
    const { usage, quota } = await getStorageEstimate();
    if (quota > 0) return Math.max(0, quota - usage);
  } catch {}
  return null;
}

function downloadInProgress(): boolean {
  return getActiveDownloads().some(
    (active) => active.status === "queued" || active.status === "retrying" || active.status === "starting" || active.status === "downloading",
  );
}

function activeDownloadIds(): Set<string> {
  return new Set(getActiveDownloads().map((active) => active.id));
}

/** Perfis conhecidos neste aparelho (ativo + lista salva + donos de
 *  downloads): plano/audiência enxergam todos, não só o ativo. */
function knownProfileIds(downloads: DownloadHistoryItem[] = []): string[] {
  const ids = new Set<string>([DEFAULT_PROFILE_ID, readActiveProfileId()]);
  try {
    const raw = safeLocalStorage.getItem(PROFILES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    for (const profile of Array.isArray(parsed?.profiles) ? parsed.profiles : []) {
      if (profile?.id) ids.add(sanitizeProfileId(profile.id));
    }
  } catch {}
  for (const item of downloads) {
    if (item.profileId) ids.add(sanitizeProfileId(item.profileId));
  }
  for (const item of getTravelQueue()) {
    if (item.profileId) ids.add(sanitizeProfileId(item.profileId));
  }
  return [...ids];
}

// ---------------------------------------------------------------------------
// Download de um item (reaproveita disponibilidade + trigger existentes)
// ---------------------------------------------------------------------------

/**
 * Trava por plano no motor: download (automático ou manual via fila)
 * só p/ Plus ativo/vitalício, pelo cache síncrono da assinatura.
 * Sem cache/plano base/legado/trial: dormente — preferência e fila
 * ficam salvas, nada baixa sozinho. Admin = vitalício.
 */
function planAllowsDownload(): boolean {
  if (isAdminEmail(auth?.currentUser?.email)) return true;
  const cached = readCachedSubscription();
  if (!cached) return false;
  // Cache amarrado ao dono: sem sessão resolvida ou cache de outra
  // conta, o automático fica dormente (snapshot regrava o cache do
  // dono e a próxima varredura libera). Cache legado sem uid só vale
  // com sessão presente — o useSubscription o regrava com uid.
  const uid = auth?.currentUser?.uid;
  if (!uid) return false;
  if (cached.uid && cached.uid !== uid) return false;
  return canAutoDownloadWithCachedPlan(cached);
}

async function startDownloadFor(input: {
  tmdbId: number;
  title: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
  posterUrl?: string;
  backdropUrl?: string;
  quality?: string;
  profileId?: string;
  isAnime?: boolean;
  audio?: "dub" | "leg" | "unknown";
  certification?: string | null;
  adult?: boolean;
}, options?: { manual?: boolean }): Promise<boolean> {
  if (!planAllowsDownload()) return false;
  const info =
    input.type === "movie"
      ? await checkMovieDownloadAvailability(input.tmdbId, input.title, {
          audio: input.audio, quality: input.quality,
        })
      : await checkEpisodeDownloadAvailability(
          input.tmdbId,
          input.season || 1,
          input.episode || 1,
          input.title,
          { audio: input.audio, quality: input.quality },
        );
  if (!info.available || !info.directDownloadUrl) return false;
  triggerDirectDownload(info.directDownloadUrl, info.fileName, {
    tmdbId: input.tmdbId,
    title: input.title,
    type: input.type,
    season: input.season,
    episode: input.episode,
    posterUrl: input.posterUrl,
    backdropUrl: input.backdropUrl,
    quality: input.quality,
    profileId: input.profileId,
    isAnime: input.isAnime,
    audio: info.audio ?? input.audio,
    certification: input.certification,
    adult: input.adult,
    downloadUrls: info.downloadUrls,
    downloadCandidateAudios: info.downloadCandidateAudios,
    // Item 39: automático negado pelo servidor (plano revogado/
    // vencido depois do cache local) fica dormente em silêncio —
    // card do Plus só nasce de clique ("baixar agora"/renovar manual).
    automatic: options?.manual !== true,
  });
  return true;
}

/**
 * Renova um item de viagem (7). Expirando com blob: confere a
 * disponibilidade (consulta leve existente) e estende a validade
 * sem baixar de novo. Expirado/sem blob: baixa de novo e a validade
 * recomeça quando o blob ficar pronto.
 */
export async function renewTravelItem(
  id: string,
  options?: { manual?: boolean },
): Promise<boolean> {
  const queue = getTravelQueue();
  const item = queue.find((q) => q.id === id);
  if (!item) return false;
  const now = Date.now();
  const downloaded = getDownloadHistory().find((d) => d.id === id);
  const hasBlob = !!downloaded?.hasOfflineBlob && !(item.expiresAt && now >= item.expiresAt);

  if (hasBlob) {
    const info =
      item.type === "movie"
        ? await checkMovieDownloadAvailability(item.tmdbId, item.title, {
            audio: item.audio, quality: item.quality,
          })
        : await checkEpisodeDownloadAvailability(
            item.tmdbId,
            item.season || 1,
            item.episode || 1,
            item.title,
            { audio: item.audio, quality: item.quality },
          );
    if (!info.available && !options?.manual) return false;
    // Reler a fila: durante o await o usuário pode ter mexido nela;
    // gravar o snapshot antigo apagava a mudança (lost update).
    saveTravelQueue(
      getTravelQueue().map((q) =>
        q.id === id
          ? {
              ...q,
              readyAt: now,
              expiresAt: travelExpiryFrom(now, q.validityDays),
              renewedAt: now,
              warnedAt: undefined,
            }
          : q,
      ),
    );
    const state = loadState();
    recordTelemetry(state, "travel_renewed");
    saveState(state);
    return true;
  }

  // Sem blob válido: re-baixa (manual ignora o portão de Wi-Fi,
  // automático já passou por ele antes de chamar).
  const started = await startDownloadFor(item, { manual: options?.manual === true });
  if (started) {
    saveTravelQueue(
      getTravelQueue().map((q) =>
        q.id === id
          ? { ...q, readyAt: undefined, expiresAt: undefined, warnedAt: undefined, renewedAt: now }
          : q,
      ),
    );
    const state = loadState();
    recordTelemetry(state, "travel_renewed");
    saveState(state);
  }
  return started;
}

/** "Baixar agora" manual da fila de viagem: decisão explícita do
 *  usuário, ignora o portão de Wi-Fi (mas não inventa fonte). */
export async function downloadTravelItemNow(id: string): Promise<boolean> {
  const item = getTravelQueue().find((q) => q.id === id);
  if (!item) return false;
  if (getDownloadHistory().find((d) => d.id === id)?.hasOfflineBlob) {
    return renewTravelItem(id, { manual: true });
  }
  return startDownloadFor(item, { manual: true });
}

// ---------------------------------------------------------------------------
// Audiência do episódio novo (8): seriesAssistindo no doc do usuário
// ---------------------------------------------------------------------------

async function syncSeriesAssistindo(state: SmartState): Promise<void> {
  const user = auth?.currentUser;
  if (!user) return;
  // União de TODOS os perfis: gravar só o ativo apagava a audiência
  // dos outros perfis a cada troca (push de episódio novo sumia p/
  // quem assiste no perfil criança/outro adulto).
  const historyItems = knownProfileIds(getDownloadHistory())
    .flatMap((pid) => getPlaybackHistoryForProfile(pid));
  const watchedKeys = knownProfileIds(getDownloadHistory())
    .flatMap((pid) => Object.keys(getAllWatchedEpisodesForProfile(pid)));
  const ids = seriesIdsFromWatching({ historyItems, watchedKeys });
  const hash = ids.join(",");
  if (state.syncedSeriesHash === hash && state.syncedSeriesUid === user.uid) return;
  try {
    const userRef = await resolveUserDocRef(user.uid);
    if (!userRef || auth?.currentUser?.uid !== user.uid) return;
    await setDoc(userRef, { seriesAssistindo: ids }, { merge: true });
    state.syncedSeriesHash = hash;
    state.syncedSeriesUid = user.uid;
    // Persiste o hash: o scan dispara isto sem await e já gravou o
    // estado antes da rede voltar — sem saveState aqui, o hash morria
    // em memória e TODO scan repetia o setDoc (auditoria v1.5.170).
    // Recarrega o estado atual p/ não sobrescrever seeds/telemetry
    // que o scan gravou nesse meio-tempo.
    if (auth?.currentUser?.uid === user.uid) {
      const fresh = loadState();
      fresh.syncedSeriesHash = hash;
      fresh.syncedSeriesUid = user.uid;
      saveState(fresh);
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Varredura principal
// ---------------------------------------------------------------------------

let scanning = false;
let scanTimer: ReturnType<typeof setTimeout> | null = null;
let rescanPending = false;

export function scheduleScan(_reason?: string): void {
  // Evento durante a varredura não se perde: marca para reagendar ao
  // fim (antes o timer disparava no meio do scan e o evento sumia).
  if (scanning) {
    rescanPending = true;
    return;
  }
  if (scanTimer) return;
  scanTimer = setTimeout(() => {
    scanTimer = null;
    void runSmartDownloadScan();
  }, 1500);
}

export async function runSmartDownloadScan(): Promise<void> {
  if (typeof window === "undefined") return;
  if (scanning) {
    rescanPending = true;
    return;
  }
  scanning = true;
  try {
    const now = Date.now();
    const prefs = getOfflinePrefs();
    const state = loadState();
    const downloads = getDownloadHistory();
    const downloadsById = new Map(downloads.map((d) => [d.id, d]));
    const conn = connectionSnapshot();

    // (8) preferência da nuvem (1x por conta) + audiência direcionada.
    const user = auth?.currentUser;
    if (user && state.prefsFetchedUid !== user.uid) {
      // Não marcar antes da rede: quem marca é o fetch, após concluir
      // (ou já, se este aparelho já tem preferência local definida —
      // aí o saveState deste scan preserva a marca).
      if (safeLocalStorage.getItem(PREFS_KEY)) {
        state.prefsFetchedUid = user.uid;
      } else {
        void fetchOfflinePrefsFromCloud(user.uid);
      }
    }
    void syncSeriesAssistindo(state);

    // ---- (7) reconcilia fila de viagem -------------------------------
    let queue = getTravelQueue();
    let queueChanged = false;
    queue = queue.map((item) => {
      const downloaded = downloadsById.get(item.id);
      if (downloaded?.hasOfflineBlob && !item.expiresAt) {
        queueChanged = true;
        recordTelemetry(state, "travel_ready");
        return {
          ...item,
          readyAt: now,
          expiresAt: travelExpiryFrom(now, item.validityDays),
          warnedAt: undefined,
        };
      }
      return item;
    });

    const offlineReady: Record<string, boolean> = {};
    for (const item of queue) {
      offlineReady[item.id] = !!downloadsById.get(item.id)?.hasOfflineBlob;
    }
    const travelPlan = planTravelQueue({
      items: queue,
      offlineReady,
      downloadingIds: activeDownloadIds(),
      now,
    });

    // Expirado: apaga o blob, mantém o metadado para renovar. Tocando
    // agora, a remoção adia p/ a próxima varredura (sem telemetria de
    // expirado nem readyAt limpo enquanto o arquivo segue em uso).
    const expiredRemoved = travelPlan.expireIds.filter((id) =>
      removeDownloadFromHistory(id, { manual: false }),
    );
    for (const _id of expiredRemoved) recordTelemetry(state, "travel_expired");
    if (expiredRemoved.length > 0) {
      const expired = new Set(expiredRemoved);
      queue = queue.map((item) =>
        expired.has(item.id)
          ? { ...item, readyAt: undefined, expiresAt: item.expiresAt }
          : item,
      );
      queueChanged = true;
    }
    // Aviso antes de expirar (1x/dia por item): evento p/ a UI.
    if (travelPlan.warnIds.length > 0) {
      const warn = new Set(travelPlan.warnIds);
      queue = queue.map((item) =>
        warn.has(item.id) ? { ...item, warnedAt: now } : item,
      );
      queueChanged = true;
      recordTelemetry(state, "travel_warned");
      dispatch("playinfinity:travel_expiring", { ids: travelPlan.warnIds });
    }
    if (queueChanged) saveTravelQueue(queue);

    // Download inteligente que concluiu: contador agregado.
    if (state.smartPending && state.smartPending.length > 0) {
      const stillPending: string[] = [];
      for (const id of state.smartPending) {
        if (downloadsById.get(id)?.hasOfflineBlob) {
          recordTelemetry(state, "smart_downloaded");
        } else if (downloadsById.has(id)) {
          stillPending.push(id);
        }
      }
      state.smartPending = stillPending;
    }

    // ---- (5) plano inteligente + apagar assistido --------------------
    // Por DONO: assistido/concluído de cada perfil julga só os
    // downloads/sementes dele. Filme concluído some do histórico e
    // vira tombstone — a conclusão vem dele (deleteWatched de filme
    // finalmente funciona), com o instante p/ não apagar re-download
    // pedido depois de concluir.
    const activeProfileId = readActiveProfileId();
    const watchedByProfile: Record<string, string[]> = {};
    const completedByProfile: Record<string, string[]> = {};
    const completedAtByProfile: Record<string, Record<string, number>> = {};
    for (const pid of knownProfileIds(downloads as DownloadHistoryItem[])) {
      const watched = getAllWatchedEpisodesForProfile(pid);
      watchedByProfile[pid] = Object.keys(watched);
      const completed = new Set<string>();
      const completedAt: Record<string, number> = {};
      for (const [key, at] of Object.entries(getWatchedAtForProfile(pid))) {
        completedAt[key] = at;
      }
      for (const item of getPlaybackHistoryForProfile(pid)) {
        if (!item.completed) continue;
        const type = String(item.type || item.mediaType || "").toLowerCase();
        if ((type === "series" || type === "tv") && item.season && item.episode) {
          const key = `${Number(item.tmdbId ?? item.id)}_s${item.season}_e${item.episode}`;
          completed.add(key);
          if (item.updatedAt) completedAt[key] = Math.max(completedAt[key] || 0, item.updatedAt);
        } else if (type === "movie") {
          const key = `movie:${Number(item.tmdbId ?? item.id)}`;
          completed.add(key);
          if (item.updatedAt) completedAt[key] = Math.max(completedAt[key] || 0, item.updatedAt);
        }
      }
      for (const [key, at] of Object.entries(
        completedMovieTombstones(getDeletedHistoryForProfile(pid)),
      )) {
        completed.add(key);
        completedAt[key] = Math.max(completedAt[key] || 0, at);
      }
      completedByProfile[pid] = [...completed];
      completedAtByProfile[pid] = completedAt;
    }
    const plan = planSmartDownloads({
      prefs,
      downloads: downloads as DownloadHistoryItem[],
      watchedKeys: watchedByProfile[activeProfileId] || [],
      completedKeys: completedByProfile[activeProfileId] || [],
      watchedByProfile,
      completedByProfile,
      completedAtByProfile,
      activeProfileId,
      seeds: state.seeds,
      attempts: state.attempts,
      excludedIds: Object.keys(getDownloadExclusions()),
      now,
    });
    state.seeds = plan.seeds;

    const travelIds = new Set(queue.map((item) => item.id));
    for (const id of plan.deleteIds) {
      // Nunca apagar o que está baixando nem o que está na fila de
      // viagem (validade manda nele, não o apagar-assistido).
      if (activeDownloadIds().has(id) || travelIds.has(id)) continue;
      // Tocando agora (reassistindo o concluído): adia p/ próxima varredura.
      if (removeDownloadFromHistory(id, { manual: false })) {
        recordTelemetry(state, "watched_deleted");
      }
    }

    saveState(state);

    // ---- Um download automático por vez ------------------------------
    if (downloadInProgress()) return;
    const freeBytes = await storageFreeBytes();

    // Prioridade 1: renovação de viagem expirando (consulta leve,
    // qualquer rede online — "renovar quando online").
    const expiringRenew = travelPlan.renewIds
      .map((id) => queue.find((item) => item.id === id))
      .find(
        (item) =>
          item &&
          offlineReady[item.id] &&
          item.expiresAt &&
          now < item.expiresAt,
      );
    if (expiringRenew && conn.online && !conn.saveData) {
      await renewTravelItem(expiringRenew.id);
      return;
    }

    // Trava por plano: sem Plus/vitalício, nenhum download automático
    // (viagem pendente/expirada e próximo episódio ficam dormentes;
    // preferência/fila salvas, sem gravar tentativa/cooldown). A
    // renovação de validade com blob acima não baixa nada e segue.
    if (!planAllowsDownload()) return;

    // Prioridade 2: fila de viagem pendente/expirada (Wi-Fi no automático).
    const travelPending = [...travelPlan.pendingIds, ...travelPlan.renewIds]
      .map((id) => queue.find((item) => item.id === id))
      .filter((item): item is TravelQueueItem => {
        if (!item || offlineReady[item.id]) return false;
        // Apagado manualmente: viagem automática não rebaixa (o
        // "baixar agora"/renovar manual continua disponível).
        if (isDownloadExcluded(item.id)) return false;
        // Expirado há mais de 7 dias não renova sozinho (a viagem
        // provavelmente já passou): fica p/ renovação manual.
        if (item.expiresAt && now - item.expiresAt > 7 * 24 * 60 * 60 * 1000) return false;
        return true;
      });
    for (const item of travelPending) {
      const lastAttempt = Number(state.travelAttempts[item.id] || 0);
      if (lastAttempt && now - lastAttempt < 60 * 60 * 1000) continue;
      const gate = evaluateAutoDownloadGate({
        ...conn,
        storageFreeBytes: freeBytes,
        downloadInProgress: false,
      });
      if (!gate.allowed) {
        recordBlockedTelemetry(state, gate.reason, now);
        saveState(state);
        return;
      }
      state.travelAttempts[item.id] = now;
      saveState(state);
      const started = await startDownloadFor(item);
      if (started) return;
    }

    // Prioridade 3: próximo episódio inteligente (5).
    for (const entry of plan.queue) {
      const gate = evaluateAutoDownloadGate({
        ...conn,
        storageFreeBytes: freeBytes,
        estimatedBytes: entry.blobSize || null,
        downloadInProgress: false,
      });
      if (!gate.allowed) {
        recordBlockedTelemetry(state, gate.reason, now);
        saveState(state);
        return;
      }
      state.attempts[`tv:${entry.tmdbId}:${entry.season}:${entry.episode}`] = now;
      saveState(state);
      let started = false;
      let startedCandidate: { season: number; episode: number } | null = null;
      for (const candidate of entry.candidates) {
        started = await startDownloadFor({
          ...entry,
          type: "series",
          season: candidate.season,
          episode: candidate.episode,
        });
        if (started) {
          startedCandidate = candidate;
          break;
        }
      }
      if (started && startedCandidate) {
        const fresh = loadState();
        recordTelemetry(fresh, "smart_queued");
        fresh.smartPending = [
          ...(fresh.smartPending || []),
          `tv:${entry.tmdbId}:${startedCandidate.season}:${startedCandidate.episode}`,
        ];
        saveState(fresh);
        return;
      }
      // Sem fonte p/ nenhum candidato: cooldown já registrado na
      // tentativa; próxima varredura depois do cooldown tenta de novo
      // (episódio pode entrar no catálogo depois).
    }
  } catch (err) {
    console.warn("[SmartDownloads] Varredura falhou (sem impacto na reprodução):", err);
  } finally {
    scanning = false;
    if (rescanPending) {
      rescanPending = false;
      scheduleScan("rescan");
    }
  }
}

function recordBlockedTelemetry(
  state: SmartState,
  reason: string,
  now: number,
): void {
  // No máximo 1 registro/hora: contador agregado, não log de eventos.
  if (state.lastBlockedTelemetryAt && now - state.lastBlockedTelemetryAt < 60 * 60 * 1000) {
    return;
  }
  const event: OfflineTelemetryEvent | null =
    reason === "not-wifi"
      ? "smart_blocked_not_wifi"
      : reason === "save-data"
        ? "smart_blocked_save_data"
        : reason === "no-space"
          ? "smart_blocked_no_space"
          : null;
  if (!event) return;
  state.lastBlockedTelemetryAt = now;
  recordTelemetry(state, event);
}

// ---------------------------------------------------------------------------
// Inicialização (App): listeners existentes + período espaçado
// ---------------------------------------------------------------------------

/**
 * Logout/troca de conta (item 34): o downloadService cancela/apaga
 * downloads+blobs e avisa aqui — fila de viagem e estado smart
 * (sementes/tentativas da conta anterior) também não atravessam
 * p/ a conta seguinte. Preferências genéricas ficam.
 */
export function clearSmartDownloadsForAccountChange(): void {
  try { safeLocalStorage.removeItem(TRAVEL_KEY); } catch {}
  try { safeLocalStorage.removeItem(STATE_KEY); } catch {}
  dispatch("playinfinity:travel_queue_updated", []);
}

let accountClearListenerRegistered = false;
function registerAccountClearListener(): void {
  if (accountClearListenerRegistered || typeof window === "undefined") return;
  accountClearListenerRegistered = true;
  window.addEventListener(
    "playinfinity:downloads_account_cleared",
    clearSmartDownloadsForAccountChange,
  );
}
registerAccountClearListener();

let started = false;

export function startSmartDownloads(): () => void {
  if (started || typeof window === "undefined") return () => {};
  started = true;
  const onEvent = () => scheduleScan("event");
  const onVisible = () => {
    if (document.visibilityState === "visible") scheduleScan("visible");
  };
  window.addEventListener("online", onEvent);
  window.addEventListener("playinfinity:watched_updated", onEvent);
  window.addEventListener("playinfinity:history_updated", onEvent);
  window.addEventListener("playinfinity:downloads_updated", onEvent);
  document.addEventListener("visibilitychange", onVisible);
  // Validade/aviso de viagem não precisam de relógio apertado.
  const interval = setInterval(() => scheduleScan("interval"), 30 * 60 * 1000);
  // Primeira varredura atrasada: nunca competir com a abertura.
  const initial = setTimeout(() => scheduleScan("initial"), 4000);
  return () => {
    started = false;
    window.removeEventListener("online", onEvent);
    window.removeEventListener("playinfinity:watched_updated", onEvent);
    window.removeEventListener("playinfinity:history_updated", onEvent);
    window.removeEventListener("playinfinity:downloads_updated", onEvent);
    document.removeEventListener("visibilitychange", onVisible);
    clearInterval(interval);
    clearTimeout(initial);
  };
}
