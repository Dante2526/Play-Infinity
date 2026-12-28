import { getFavoriteTimestamps, getScheduleForFavorites, fetchDynamicScheduleForFavorites, getStoredDynamicFavoritesMeta, scheduleCacheSignature, scheduleCacheMatches, SeriesScheduleEpisode } from "./favorites";
import { isEpisodeWatched } from "./watchedEpisodes";
import { isNotificationEligible, type EpisodeAudio } from "../utils/episodeSourceGate";
import { DEFAULT_PROFILE_ID, isAllowedForKids, readActiveProfileId, sanitizeProfileId, scopedStorageKey } from "./profileScope";
import { isKidsSafe, type CatalogItem } from "../utils/mediaUtils";
import { db, auth } from "./firebase";
import { fetchUserDocShared, resolveUserDocRef } from "./userDocCloudFetch";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { firestoreQuotaBackoffRemainingMs, noteFirestoreError, noteFirestoreSuccess } from "./firestoreQuotaBackoff";

export interface EpisodeNotification {
  id: string;
  seriesId: number;
  tmdbId?: number;
  imdbId?: string;
  seriesTitle: string;
  seriesPoster: string;
  seriesBackdrop?: string;
  seasonNumber: number;
  episodeNumber: number;
  episodeTitle: string;
  airDate: string; // YYYY-MM-DD
  airTime: string; // HH:mm
  playerUrl?: string;
  isNew: boolean; // Notificação não lida
  isToday: boolean;
  isWatched: boolean;
  releasedAgoText: string;
  // Áudio da fonte confirmada; null = desconhecido, nunca anunciar
  // dublagem sem fonte dublada provada.
  audio: EpisodeAudio;
  certification?: string;
  adult?: boolean;
  original_language?: string;
  genre_ids?: number[];
  isAnime?: boolean;
  isDorama?: boolean;
}

/**
 * Notificações visíveis no perfil criança: só série com classificação
 * conhecida até 12 (decisão do dono 2026-12-16). Fonte única do modal
 * E do badge do sino — antes o badge contava episódio escondido do
 * kids e o sino marcava número que a lista não mostrava.
 */
export function filterKidsVisibleNotifications(
  notifications: EpisodeNotification[],
  catalogItems: CatalogItem[],
): EpisodeNotification[] {
  // Catálogo estático + meta dinâmico do favorito + meta da agenda:
  // só título/id cegava o filtro (anime/adulto dinâmico passava e
  // série kids fora do estático sumia do sino).
  const dynamicMeta = Object.values(getStoredDynamicFavoritesMeta() || {});
  const pool = [...(catalogItems || []), ...dynamicMeta];
  return (notifications || []).filter((n) => {
    const targetId = n.tmdbId || n.seriesId;
    const catalog = pool.find(
      (item) => item.type === 'series' && (item.tmdbId === targetId || item.id === n.seriesId || item.id === targetId),
    );
    const candidate: any = {
      ...(catalog || {}),
      title: n.seriesTitle,
      tmdbId: targetId,
      certification: (catalog as any)?.certification || n.certification,
      adult: (catalog as any)?.adult ?? n.adult,
      original_language: (catalog as any)?.original_language || n.original_language,
      genre_ids: (catalog as any)?.genre_ids || n.genre_ids,
      genres: (catalog as any)?.genres,
      isAnime: Boolean((catalog as any)?.isAnime || n.isAnime),
      isDorama: Boolean((catalog as any)?.isDorama || n.isDorama),
    };
    const hasProof = Boolean(catalog) || Boolean(n.certification);
    return hasProof && isAllowedForKids(candidate) && isKidsSafe(candidate);
  });
}

const READ_NOTIFICATIONS_STORAGE_KEY = "playinfinity_read_notifications";
const SCHEDULE_CACHE_KEY = "playinfinity_schedule_cache_v3";

// Throttle POR ESCOPO (conta+perfil+favoritos): o throttle global
// bloqueava a sincronização do perfil/conta novo por 2min depois de
// sincronizar o anterior, e um sync em voo de outro escopo travava o
// atual. Cada assinatura tem seu relógio e seu voo.
const dynamicSyncInFlight = new Set<string>();
const dynamicSyncLastTime = new Map<string, number>();
const DYNAMIC_SYNC_THROTTLE = 2 * 60 * 1000; // 2 minutos

/**
 * Dispara uma sincronização em background do cronograma real de episódios do TMDB
 * para as séries seguidas pelo usuário, atualizando o cache e emitindo evento
 */
export const syncNotificationsInBackground = (favoriteIds: number[]) => {
  if (!favoriteIds || favoriteIds.length === 0) return;
  const scope = scheduleCacheSignature(favoriteIds);
  const now = Date.now();
  if (dynamicSyncInFlight.has(scope)) return;
  if (now - (dynamicSyncLastTime.get(scope) || 0) < DYNAMIC_SYNC_THROTTLE) return;

  dynamicSyncInFlight.add(scope);
  dynamicSyncLastTime.set(scope, now);
  // Poda do mapa de escopos (troca de perfil/favoritos gera assinatura
  // nova; sem teto o mapa crescia a sessão inteira).
  if (dynamicSyncLastTime.size > 20) {
    for (const [key, ts] of dynamicSyncLastTime) {
      if (now - ts >= DYNAMIC_SYNC_THROTTLE && !dynamicSyncInFlight.has(key)) {
        dynamicSyncLastTime.delete(key);
      }
    }
  }

  const scopeAtStart = scope;
  fetchDynamicScheduleForFavorites(favoriteIds)
    .then(episodes => {
      // Conta/perfil trocou durante a busca: não grava a agenda do
      // escopo anterior por cima do cache da conta/perfil novo.
      if (!scheduleCacheMatches({ signature: scopeAtStart, savedAt: Date.now(), episodes: [] }, favoriteIds)) return;
      try {
        // Mesmo formato do calendário (v3: validade + assinatura
        // conta+perfil+favoritos) e agenda vazia limpa a antiga, sem
        // episódio fantasma no sino.
        localStorage.setItem(SCHEDULE_CACHE_KEY, JSON.stringify({
          savedAt: Date.now(),
          signature: scheduleCacheSignature(favoriteIds),
          episodes: Array.isArray(episodes) ? episodes : [],
        }));
        window.dispatchEvent(new CustomEvent("playinfinity:notifications_updated"));
      } catch(e){console.warn("Silenced error:", e);}
    })
    .catch(() => {})
    .finally(() => {
      dynamicSyncInFlight.delete(scope);
    });
};

// Lidas POR PERFIL: principal usa chave/campo legados; demais perfis
// chave sufixada + `readNotificationsPorPerfil`. Antes era global:
// ler no perfil adulto apagava o badge do kids (e vice-versa).
export const getReadNotificationIds = (profileId: string = readActiveProfileId()): string[] => {
  try {
    const saved = localStorage.getItem(scopedStorageKey(READ_NOTIFICATIONS_STORAGE_KEY, profileId));
    if (saved) {
      const parsed = JSON.parse(saved);
      return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
    }
  } catch (e) {
    console.error("Erro ao obter notificações lidas:", e);
  }
  return [];
};

function saveReadNotificationIds(ids: string[], profileId: string) {
  localStorage.setItem(
    scopedStorageKey(READ_NOTIFICATIONS_STORAGE_KEY, profileId),
    JSON.stringify([...new Set(ids)]),
  );
}

const syncReadTimeouts = new Map<string, any>();

function syncReadNotificationsToCloud(ids: string[], profileId: string = readActiveProfileId()) {
  const pid = sanitizeProfileId(profileId);
  const existing = syncReadTimeouts.get(pid);
  if (existing) clearTimeout(existing);
  const capturedUid = auth.currentUser?.uid;

  const timer = setTimeout(async () => {
    syncReadTimeouts.delete(pid);
    const user = auth.currentUser;
    if (!user || user.uid !== capturedUid) return; // mesma conta do agendamento
    if (firestoreQuotaBackoffRemainingMs() > 0) return;

    try {
      const current = getReadNotificationIds(pid);
      const userRef = await resolveUserDocRef(user.uid);
      if (!userRef || auth.currentUser?.uid !== capturedUid) return;
      if (pid === DEFAULT_PROFILE_ID) {
        await setDoc(userRef, { readNotifications: current }, { merge: true });
      } else {
        await setDoc(userRef, { readNotificationsPorPerfil: { [pid]: current } }, { merge: true });
      }
      noteFirestoreSuccess();
    } catch (e) {
      noteFirestoreError(e);
      console.warn("[Firestore Sync] Falha ao sincronizar notificações lidas:", e);
    }
  }, 5000);
  syncReadTimeouts.set(pid, timer);
}

/**
 * Aplica lidas vindas da nuvem (fetch ou snapshot do App) por perfil:
 * união local+remoto de cada perfil, sem vazar leitura entre perfis.
 * Retorna true se algo mudou (chamador emite o evento).
 */
export function applyRemoteReadNotifications(data: any): boolean {
  if (!data || typeof data !== "object") return false;
  let changed = false;
  const mergeProfile = (pid: string, remote: unknown) => {
    if (!Array.isArray(remote)) return;
    const local = getReadNotificationIds(pid);
    const merged = [...new Set([...local, ...remote.filter((id) => typeof id === "string")])];
    if (merged.length !== local.length) {
      saveReadNotificationIds(merged, pid);
      changed = true;
    }
  };
  mergeProfile(DEFAULT_PROFILE_ID, data.readNotifications);
  const byProfile = data.readNotificationsPorPerfil || {};
  for (const rawPid of Object.keys(byProfile)) {
    const pid = sanitizeProfileId(rawPid);
    if (pid === DEFAULT_PROFILE_ID) continue;
    mergeProfile(pid, byProfile[rawPid]);
  }
  return changed;
}

export async function fetchReadNotificationsFromCloud(): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  if (firestoreQuotaBackoffRemainingMs() > 0) return;
  const capturedUid = user.uid;

  try {
    const snap = await fetchUserDocShared(user.uid);
    if (auth.currentUser?.uid === capturedUid && snap.exists && snap.data && applyRemoteReadNotifications(snap.data)) {
      window.dispatchEvent(new CustomEvent("playinfinity:notifications_updated"));
    }
  } catch (e) {
    noteFirestoreError(e);
    console.warn("[Firestore Fetch] Erro ao baixar notificações lidas:", e);
  }
}

export const markNotificationAsRead = (notificationId: string) => {
  try {
    const pid = readActiveProfileId();
    const current = getReadNotificationIds(pid);
    if (!current.includes(notificationId)) {
      const updated = [...current, notificationId];
      saveReadNotificationIds(updated, pid);
      syncReadNotificationsToCloud(updated, pid);
      window.dispatchEvent(new CustomEvent("playinfinity:notifications_updated"));
    }
  } catch (e) {
    console.error("Erro ao marcar notificação como lida:", e);
  }
};

export const markAllNotificationsAsRead = (notificationIds: string[]) => {
  try {
    const pid = readActiveProfileId();
    const current = getReadNotificationIds(pid);
    const merged = Array.from(new Set([...current, ...notificationIds]));
    saveReadNotificationIds(merged, pid);
    syncReadNotificationsToCloud(merged, pid);
    window.dispatchEvent(new CustomEvent("playinfinity:notifications_updated"));
  } catch (e) {
    console.error("Erro ao marcar todas como lidas:", e);
  }
};

const formatReleasedAgo = (airDate: string): string => {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const [y, m, d] = airDate.split('-').map(Number);
  const release = new Date(y, m - 1, d);

  // Diferença por DIA de calendário: com hora, episódio de ontem às
  // 01:00 de hoje virava "Hoje" (floor de 1h/24h = 0).
  const diffDays = Math.round((today.getTime() - release.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays === 0) return "Hoje";
  if (diffDays === 1) return "Ontem";
  if (diffDays > 1 && diffDays <= 7) return `Há ${diffDays} dias`;
  if (diffDays > 7 && diffDays <= 30) return `Há ${Math.floor(diffDays / 7)} semana(s)`;
  return `Lançado em ${d.toString().padStart(2, '0')}/${m.toString().padStart(2, '0')}`;
};

/**
 * Coleta os novos episódios lançados para as séries favoritas do usuário.
 * Retorna episódios lançados hoje ou recentemente nos últimos 30 dias.
 */
export const getFavoriteEpisodeNotifications = (favoriteIds: number[]): EpisodeNotification[] => {
  if (!favoriteIds || favoriteIds.length === 0) return [];

  // Dispara checagem em background de novos episódios caso o cache precise de atualização
  syncNotificationsInBackground(favoriteIds);

  const readIds = new Set(getReadNotificationIds());
  const allScheduled = getScheduleForFavorites(favoriteIds);
  // Data LOCAL: toISOString é UTC — às 21h no Brasil já é "amanhã" em UTC
  // e episódio que estreia amanhã aparecia como lançado hoje.
  const nowLocal = new Date();
  const todayStr = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, "0")}-${String(nowLocal.getDate()).padStart(2, "0")}`;
  
  // O(1) lookup para a data de favoritação de cada série
  const favoriteTimestamps = getFavoriteTimestamps();

  // Filtra episódios que já saíram (today ou released até 30 dias atrás)
  const notifications: EpisodeNotification[] = [];

  allScheduled.forEach(ep => {
    // Apenas episódios lançados COM fonte confirmada pra assistir:
    // lançamento no TMDB sem servidor não notifica (bug Sweetpea T2),
    // e cache antigo sem sourceConfirmed também não ressuscita.
    if (isNotificationEligible(ep, todayStr)) {
      
      // Regra de Ouro (Pedido do Usuário): 
      // Não notificar episódios que foram lançados ANTES do usuário começar a seguir a série.
      const favTimestamp = favoriteTimestamps[ep.seriesId] || (ep.tmdbId ? favoriteTimestamps[ep.tmdbId] : undefined);
      if (favTimestamp) {
        const favDate = new Date(favTimestamp);
        const favDateStr = `${favDate.getFullYear()}-${String(favDate.getMonth() + 1).padStart(2, "0")}-${String(favDate.getDate()).padStart(2, "0")}`;
        // Se o episódio lançou antes do dia que ele favoritou, ignora.
        if (ep.airDate < favDateStr) {
          return;
        }
      }

      // Calcula a diferença de dias
      const [ry, rm, rd] = ep.airDate.split("-").map(Number);
      const releaseDate = new Date(ry, (rm || 1) - 1, rd || 1);
      const todayDate = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate());
      const diffDays = Math.round((todayDate.getTime() - releaseDate.getTime()) / (1000 * 60 * 60 * 24));

      // Só mostra se for recente (até 30 dias atrás)
      if (diffDays <= 30) {
        const resolvedTmdbId = ep.tmdbId || ep.seriesId;
        const isWatched =
          isEpisodeWatched(resolvedTmdbId, ep.seasonNumber, ep.episodeNumber) ||
          isEpisodeWatched(ep.seriesId, ep.seasonNumber, ep.episodeNumber);
        const isToday = ep.airDate === todayStr;
        const isRead = readIds.has(ep.id);

        notifications.push({
          id: ep.id,
          seriesId: ep.seriesId,
          tmdbId: resolvedTmdbId,
          imdbId: ep.imdbId,
          seriesTitle: ep.seriesTitle,
          seriesPoster: ep.seriesPoster,
          seriesBackdrop: ep.seriesBackdrop,
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          episodeTitle: ep.episodeTitle,
          airDate: ep.airDate,
          airTime: ep.airTime,
          playerUrl: ep.playerUrl,
          isNew: !isRead,
          isToday,
          isWatched,
          releasedAgoText: formatReleasedAgo(ep.airDate),
          audio: ep.audio ?? null,
          certification: ep.certification,
          adult: ep.adult,
          original_language: ep.original_language,
          genre_ids: ep.genre_ids,
          isAnime: ep.isAnime,
          isDorama: ep.isDorama,
        });
      }
    }
  });

  // Ordena os mais recentes primeiro
  return notifications.sort((a, b) => b.airDate.localeCompare(a.airDate) || b.episodeNumber - a.episodeNumber);
};
