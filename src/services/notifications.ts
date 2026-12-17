import { getFavoriteIds, getFavoriteTimestamps, getScheduleForFavorites, fetchDynamicScheduleForFavorites, scheduleCacheSignature, scheduleCacheMatches, SeriesScheduleEpisode } from "./favorites";
import { isEpisodeWatched } from "./watchedEpisodes";
import { db, auth } from "./firebase";
import { doc, getDoc, setDoc } from "firebase/firestore";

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
}

const READ_NOTIFICATIONS_STORAGE_KEY = "playinfinity_read_notifications";
const SCHEDULE_CACHE_KEY = "playinfinity_schedule_cache_v3";

let isSyncingDynamicSchedule = false;
let lastDynamicSyncTime = 0;
const DYNAMIC_SYNC_THROTTLE = 2 * 60 * 1000; // 2 minutos

/**
 * Dispara uma sincronização em background do cronograma real de episódios do TMDB
 * para as séries seguidas pelo usuário, atualizando o cache e emitindo evento
 */
export const syncNotificationsInBackground = (favoriteIds: number[]) => {
  if (!favoriteIds || favoriteIds.length === 0) return;
  const now = Date.now();
  if (isSyncingDynamicSchedule || now - lastDynamicSyncTime < DYNAMIC_SYNC_THROTTLE) return;

  isSyncingDynamicSchedule = true;
  lastDynamicSyncTime = now;

  const scopeAtStart = scheduleCacheSignature(favoriteIds);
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
      isSyncingDynamicSchedule = false;
    });
};

export const getReadNotificationIds = (): string[] => {
  try {
    const saved = localStorage.getItem(READ_NOTIFICATIONS_STORAGE_KEY);
    if (saved) {
      return JSON.parse(saved);
    }
  } catch (e) {
    console.error("Erro ao obter notificações lidas:", e);
  }
  return [];
};

let syncReadTimeout: any = null;

function syncReadNotificationsToCloud(ids: string[]) {
  if (syncReadTimeout) clearTimeout(syncReadTimeout);
  
  syncReadTimeout = setTimeout(async () => {
    const user = auth.currentUser;
    if (!user) return; // Só sincroniza se estiver logado
    
    try {
      const userRef = doc(db, "usuarios", user.uid);
      await setDoc(userRef, { readNotifications: ids }, { merge: true });
    } catch (e) {
      console.warn("[Firestore Sync] Falha ao sincronizar notificações lidas:", e);
    }
  }, 5000);
}

export async function fetchReadNotificationsFromCloud(): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  
  try {
    let snap = await getDoc(doc(db, "usuarios", user.uid));
    if (!snap.exists()) {
      snap = await getDoc(doc(db, "users", user.uid));
    }
    if (snap.exists()) {
      const data = snap.data();
      const remoteReads = data.readNotifications;
      if (remoteReads && Array.isArray(remoteReads)) {
        const local = getReadNotificationIds();
        const merged = Array.from(new Set([...local, ...remoteReads]));
        localStorage.setItem(READ_NOTIFICATIONS_STORAGE_KEY, JSON.stringify(merged));
        window.dispatchEvent(new CustomEvent("playinfinity:notifications_updated"));
      }
    }
  } catch (e) {
    console.warn("[Firestore Fetch] Erro ao baixar notificações lidas:", e);
  }
}

export const markNotificationAsRead = (notificationId: string) => {
  try {
    const current = getReadNotificationIds();
    if (!current.includes(notificationId)) {
      const updated = [...current, notificationId];
      localStorage.setItem(READ_NOTIFICATIONS_STORAGE_KEY, JSON.stringify(updated));
      syncReadNotificationsToCloud(updated);
      window.dispatchEvent(new CustomEvent("playinfinity:notifications_updated"));
    }
  } catch (e) {
    console.error("Erro ao marcar notificação como lida:", e);
  }
};

export const markAllNotificationsAsRead = (notificationIds: string[]) => {
  try {
    const current = getReadNotificationIds();
    const merged = Array.from(new Set([...current, ...notificationIds]));
    localStorage.setItem(READ_NOTIFICATIONS_STORAGE_KEY, JSON.stringify(merged));
    syncReadNotificationsToCloud(merged);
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
    // Apenas episódios que já lançaram (data <= hoje)
    if (ep.airDate <= todayStr) {
      // Pula séries já concluídas (Ended) ou resumos sintéticos de temporada encerrada
      if (ep.status === 'series_ended' || ep.status === 'season_ended' || ep.seriesStatus === 'Ended') {
        return;
      }
      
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
          releasedAgoText: formatReleasedAgo(ep.airDate)
        });
      }
    }
  });

  // Ordena os mais recentes primeiro
  return notifications.sort((a, b) => b.airDate.localeCompare(a.airDate) || b.episodeNumber - a.episodeNumber);
};
