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

/** Último uid logado neste navegador (quarentena do local no boot). */
export const LAST_UID_STORAGE_KEY = "playinfinity_last_uid";

/**
 * Boot com auth null NÃO apaga o local de quem estava logado: duas
 * abas inicializando Auth (admin + filme, mesma conta) podem emitir
 * null transitório, e apagar histórico+dirty aqui destruía o
 * progresso que só existia no aparelho (nuvem congelada por quota
 * devolvia o ponto antigo no relogin — 2026-12-26). Logout explícito
 * já limpa antes do signOut (UserProfilePage/AuthModal); sessão que
 * cai NO MEIO da execução (hadSessionThisRun) segue limpando.
 */
export function shouldPreserveLocalOnAuthNull(input: {
  hadSessionThisRun: boolean;
  wasLoggedIn: boolean;
}): boolean {
  return !input.hadSessionThisRun && input.wasLoggedIn;
}

/**
 * Local preservado no boot só volta p/ a MESMA conta: uid entrante
 * diferente do último logado limpa antes de qualquer fetch/merge.
 * Sem lastUid gravado (legado) não limpa — merge por uid do
 * histórico já descarta item de outra conta.
 */
export function shouldClearLocalForIncomingUser(input: {
  lastUid: string | null | undefined;
  uid: string | null | undefined;
}): boolean {
  return Boolean(input.lastUid && input.uid && input.lastUid !== input.uid);
}

/**
 * Login manual da MESMA conta não limpa o local antes: o progresso
 * em quarentena (auth null transitório + nuvem congelada por quota)
 * só existe no aparelho e o merge pós-login precisa dele. E-mail
 * diferente (ou sem último e-mail) limpa como antes; mesmo e-mail
 * com uid trocado é pego depois pelo shouldClearLocalForIncomingUser.
 */
export function shouldClearLocalBeforeLogin(input: {
  lastEmail: string | null | undefined;
  email: string | null | undefined;
}): boolean {
  const last = (input.lastEmail || "").trim().toLowerCase();
  const next = (input.email || "").trim().toLowerCase();
  return !last || !next || last !== next;
}

export function clearLocalUserData() {
  // Chaves REAIS lidas/escritas pelos serviços (verificar ao adicionar novos
  // serviços com estado local). favorite_timestamps e deleted_history ficavam
  // de fora antes — vazavam pra próxima conta no mesmo navegador em TODA troca
  // (timestamps contaminando a ordem dos favoritos; tombstones de histórico
  // deletado filtrando o histórico baixado da nuvem da conta nova).
  const keysToRemove = [
    "playinfinity_logged_in",
    "playinfinity_last_uid",
    "playinfinity_cached_subscription",
    "playinfinity_playback_history",
    "playinfinity_deleted_history",
    "playinfinity_favorites",
    "playinfinity_user_favorites",
    "playinfinity_favorite_timestamps",
    // Tombstones/tipos do perfil principal (sem sufixo __p_): sem
    // limpar, a conta nova herdava remoções da anterior e apagava
    // os próprios favoritos da nuvem no merge (auditoria 2026-12-28).
    "playinfinity_favorite_tombstones",
    "playinfinity_favorite_types",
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
        // (histórico/favoritos/assistidos/dirty com sufixo __p_<id>) +
        // HQ/mangá da conta (progresso/tombstone/dirty/modo do leitor/
        // balões, chaves pi:hq-* escopadas por uid+perfil).
        if (key && (key.startsWith("playinfinity_comments_") || key.includes("__p_") || key.startsWith("pi:hq-"))) {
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
    if (key.startsWith("local:playinfinity_comments_") || key.includes("__p_") || key.startsWith("local:pi:hq-")) {
      memoryStorage.delete(key);
    }
  }
}
