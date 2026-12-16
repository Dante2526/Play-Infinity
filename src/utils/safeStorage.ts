/**
 * Utilitário seguro para localStorage e sessionStorage.
 * Smart TVs (Tizen, webOS, Android TV WebViews ou modo anônimo) frequentemente
 * lançam exceções como SecurityError ou QuotaExceededError ao acessar o storage diretamente.
 */

const memoryStorage = new Map<string, string>();

export const safeLocalStorage = {
  getItem(key: string): string | null {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage.getItem(key);
      }
    } catch (e) {
      // Fallback em memória caso o navegador da TV bloqueie o localStorage
    }
    return memoryStorage.get(`local:${key}`) ?? null;
  },

  setItem(key: string, value: string): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, value);
        return;
      }
    } catch (e) {
      // Falha silenciosa com salvamento em memória
    }
    memoryStorage.set(`local:${key}`, value);
  },

  removeItem(key: string): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    } catch(e){console.warn("Silenced error:", e);}
    memoryStorage.delete(`local:${key}`);
  }
};

export const safeSessionStorage = {
  getItem(key: string): string | null {
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        return window.sessionStorage.getItem(key);
      }
    } catch(e){console.warn("Silenced error:", e);}
    return memoryStorage.get(`session:${key}`) ?? null;
  },

  setItem(key: string, value: string): void {
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.setItem(key, value);
        return;
      }
    } catch(e){console.warn("Silenced error:", e);}
    memoryStorage.set(`session:${key}`, value);
  },

  removeItem(key: string): void {
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.removeItem(key);
      }
    } catch(e){console.warn("Silenced error:", e);}
    memoryStorage.delete(`session:${key}`);
  }
};

export function clearLocalUserData() {
  // Chaves REAIS lidas/escritas pelos serviços (verificar ao adicionar novos
  // serviços com estado local). favorite_timestamps e deleted_history ficavam
  // de fora antes — vazavam pra próxima conta no mesmo navegador em TODA troca
  // (timestamps contaminando a ordem dos favoritos; tombstones de histórico
  // deletado filtrando o histórico baixado da nuvem da conta nova).
  const keysToRemove = [
    "playinfinity_logged_in",
    "playinfinity_cached_subscription",
    "playinfinity_playback_history",
    "playinfinity_deleted_history",
    "playinfinity_favorites",
    "playinfinity_user_favorites",
    "playinfinity_favorite_timestamps",
    "playinfinity_dynamic_favorites_meta",
    "playinfinity_watched_episodes",
    "playinfinity_watched_seasons",
    "playinfinity_watched_v2",
    "playinfinity_history_v2",
    "playinfinity_schedule_cache",
    "playinfinity_schedule_cache_v2",
    "playinfinity_schedule_cache_v3",
    "playinfinity_read_notifications",
    "playinfinity_download_history",
    // Flags "sujo" de sync (histórico/watched): sem limpar, a conta nova
    // herdava o dirty da anterior e podia reenviar resíduo dela.
    "playinfinity_history_dirty",
    "playinfinity_watched_dirty",
    // (5/7/8) prefs/fila de viagem/sementes são da conta: não vazam
    // para a próxima conta no mesmo aparelho.
    "playinfinity_offline_prefs",
    "playinfinity_smart_downloads_state",
    "playinfinity_travel_queue",
    // Perfis de visualização são da conta (a lista volta da nuvem no
    // próximo login); acessibilidade é do aparelho e fica.
    "playinfinity_profiles_v1",
    // Live da conta (services/liveTvStorage.LIVE_USER_STORAGE_KEYS):
    // favoritos, canais custom/importados (URLs do usuário anterior!)
    // e último canal não vazam p/ próxima conta no mesmo aparelho.
    "play_infinity_live_favorites",
    "play_infinity_custom_channels",
    "play_infinity_last_channel_id"
  ];
  
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      keysToRemove.forEach(k => window.localStorage.removeItem(k));
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const key = window.localStorage.key(i);
        // Comentários por título + dados escopados por perfil
        // (histórico/favoritos/assistidos/dirty com sufixo __p_<id>).
        if (key && (key.startsWith("playinfinity_comments_") || key.includes("__p_"))) {
          window.localStorage.removeItem(key);
        }
      }
    }
  } catch(e) {
    console.warn("Silenced error during clear:", e);
  }
  
  keysToRemove.forEach(k => memoryStorage.delete(`local:${k}`));
  // Fallback em memória (TV sem localStorage) segue a mesma regra:
  // comentários por título e chaves escopadas por perfil também saem.
  for (const key of Array.from(memoryStorage.keys())) {
    if (key.startsWith("local:playinfinity_comments_") || key.includes("__p_")) {
      memoryStorage.delete(key);
    }
  }
}
