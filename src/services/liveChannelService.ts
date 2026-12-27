import { doc, getDoc, setDoc, onSnapshot, arrayUnion, arrayRemove, deleteField } from "firebase/firestore";
import { db } from "./firebase";
import {
  LiveChannel,
  isLiveChannelBlocked,
  liveChannelIdentityKey,
  liveChannelNameFromExternalId,
  mergeCustomLiveServers,
} from "../data/liveChannels";

export interface LiveChannelServer {
  name: string;
  url: string;
  isProxy?: boolean;
  isEmbed?: boolean;
  referer?: string;
  userAgent?: string;
}

export interface LiveChannelSettings {
  blockedChannelIds: string[];
  customServers: Record<string, LiveChannelServer[]>;
  updatedAt?: string;
  updatedBy?: string;
}

const SETTINGS_DOC_PATH = "system_settings";
const SETTINGS_DOC_ID = "live_channels";
const LOCAL_STORAGE_KEY = "play_infinity_live_channel_settings";

const DEFAULT_SETTINGS: LiveChannelSettings = {
  blockedChannelIds: [],
  customServers: {}
};

/**
 * Lê configurações de canais do localStorage para inicialização síncrona instantânea
 */
export function getLocalChannelSettings(): LiveChannelSettings {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return DEFAULT_SETTINGS;
}

/**
 * Salva localmente as configurações
 */
function saveLocalChannelSettings(settings: LiveChannelSettings) {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(settings));
  } catch {}
}

/**
 * Estado compartilhado do listener: App (player aberto), LiveTvPage e
 * AdminLiveChannels assinavam o MESMO doc ao mesmo tempo — 3 listeners
 * e 3x a leitura inicial + cada atualização. Agora é 1 listener por
 * aba com refcount; fetch usa o valor compartilhado/cache local fresco
 * em vez de getDoc extra (o admin fazia fetch + subscribe = 2 leituras).
 * Erro do listener (ex.: quota RESOURCE_EXHAUSTED) entra em backoff de
 * 5min: novas assinaturas servem o cache local sem recriar listener
 * martelando o Firestore.
 */
const SETTINGS_FRESH_MS = 2 * 60 * 1000;
const LISTENER_ERROR_BACKOFF_MS = 5 * 60 * 1000;
let sharedSettings: LiveChannelSettings | null = null;
let sharedSettingsAt = 0;
let sharedUnsubscribe: (() => void) | null = null;
let listenerErrorUntil = 0;
const settingsSubscribers = new Set<(settings: LiveChannelSettings) => void>();

function publishSettings(settings: LiveChannelSettings) {
  sharedSettings = settings;
  sharedSettingsAt = Date.now();
  saveLocalChannelSettings(settings);
  settingsSubscribers.forEach((cb) => {
    try { cb(settings); } catch { /* assinante quebrado não derruba os outros */ }
  });
}

function ensureSharedListener(): void {
  if (sharedUnsubscribe || Date.now() < listenerErrorUntil) return;
  try {
    const ref = doc(db, SETTINGS_DOC_PATH, SETTINGS_DOC_ID);
    sharedUnsubscribe = onSnapshot(
      ref,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as LiveChannelSettings;
          publishSettings({
            blockedChannelIds: Array.isArray(data.blockedChannelIds) ? data.blockedChannelIds : [],
            customServers: data.customServers || {},
            updatedAt: data.updatedAt,
            updatedBy: data.updatedBy
          });
        } else {
          publishSettings(DEFAULT_SETTINGS);
        }
      },
      (err) => {
        console.warn("[liveChannelService] Erro no listener do Firestore:", err);
        sharedUnsubscribe = null;
        listenerErrorUntil = Date.now() + LISTENER_ERROR_BACKOFF_MS;
        const local = getLocalChannelSettings();
        settingsSubscribers.forEach((cb) => {
          try { cb(local); } catch { /* idem */ }
        });
      }
    );
  } catch (e) {
    console.warn("[liveChannelService] Falha ao criar snapshot listener:", e);
    listenerErrorUntil = Date.now() + LISTENER_ERROR_BACKOFF_MS;
  }
}

/**
 * Busca configurações: valor compartilhado fresco ou cache local
 * recente vencem sem leitura; só sem nada fresco vai ao Firestore
 * (1 getDoc, que também alimenta o estado compartilhado).
 */
export async function fetchLiveChannelSettings(): Promise<LiveChannelSettings> {
  if (sharedSettings && Date.now() - sharedSettingsAt < SETTINGS_FRESH_MS) {
    return sharedSettings;
  }
  if (Date.now() < listenerErrorUntil) return getLocalChannelSettings();
  try {
    const ref = doc(db, SETTINGS_DOC_PATH, SETTINGS_DOC_ID);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const data = snap.data() as LiveChannelSettings;
      const merged: LiveChannelSettings = {
        blockedChannelIds: Array.isArray(data.blockedChannelIds) ? data.blockedChannelIds : [],
        customServers: data.customServers || {},
        updatedAt: data.updatedAt,
        updatedBy: data.updatedBy
      };
      publishSettings(merged);
      return merged;
    }
    publishSettings(DEFAULT_SETTINGS);
    return DEFAULT_SETTINGS;
  } catch (e) {
    console.warn("[liveChannelService] Erro ao buscar configurações do Firestore, usando cache:", e);
    listenerErrorUntil = Date.now() + LISTENER_ERROR_BACKOFF_MS;
  }
  return getLocalChannelSettings();
}

/**
 * Assina atualizações em tempo real (listener único compartilhado).
 * Entrega o valor conhecido na hora, se houver.
 */
export function subscribeLiveChannelSettings(callback: (settings: LiveChannelSettings) => void): () => void {
  settingsSubscribers.add(callback);
  ensureSharedListener();
  if (sharedSettings) {
    try { callback(sharedSettings); } catch { /* idem */ }
  } else if (Date.now() < listenerErrorUntil) {
    try { callback(getLocalChannelSettings()); } catch { /* idem */ }
  }
  return () => {
    settingsSubscribers.delete(callback);
    if (settingsSubscribers.size === 0 && sharedUnsubscribe) {
      sharedUnsubscribe();
      sharedUnsubscribe = null;
    }
  };
}

/**
 * Alterna bloqueio / ocultação de canal no Firestore
 */
export async function toggleChannelBlock(channelId: string, blocked: boolean, adminEmail?: string): Promise<void> {
  // Atômico e só neste campo: o read-modify-write antigo gravava o doc
  // inteiro a partir de leitura/cache possivelmente velho e ressuscitava
  // canal que o Byte tinha acabado de remover (ou apagava customServers
  // de outro admin).
  const ref = doc(db, SETTINGS_DOC_PATH, SETTINGS_DOC_ID);
  await setDoc(ref, {
    blockedChannelIds: blocked ? arrayUnion(channelId) : arrayRemove(channelId),
    updatedAt: new Date().toISOString(),
    updatedBy: adminEmail || "admin"
  }, { merge: true });
  const current = sharedSettings || getLocalChannelSettings();
  publishSettings({
    ...current,
    blockedChannelIds: blocked
      ? Array.from(new Set([...current.blockedChannelIds, channelId]))
      : current.blockedChannelIds.filter(id => id !== channelId),
  });
}

/**
 * Salva servidores customizados para um canal
 */
export async function saveChannelCustomServers(
  channelId: string,
  servers: LiveChannelServer[],
  adminEmail?: string
): Promise<void> {
  // Só a chave deste canal (merge profundo de mapa): gravar o doc inteiro
  // a partir de cache velho desfazia remoção do Byte e edição alheia.
  const ref = doc(db, SETTINGS_DOC_PATH, SETTINGS_DOC_ID);
  await setDoc(ref, {
    customServers: {
      [channelId]: servers && servers.length > 0 ? servers : deleteField(),
    },
    updatedAt: new Date().toISOString(),
    updatedBy: adminEmail || "admin"
  }, { merge: true });
  const current = sharedSettings || getLocalChannelSettings();
  const updatedCustomServers = { ...current.customServers };
  if (servers && servers.length > 0) updatedCustomServers[channelId] = servers;
  else delete updatedCustomServers[channelId];
  publishSettings({ ...current, customServers: updatedCustomServers });
}

/**
 * Restaura servidores originais de um canal
 */
export async function resetChannelCustomServers(channelId: string, adminEmail?: string): Promise<void> {
  return saveChannelCustomServers(channelId, [], adminEmail);
}

/**
 * Mescla catálogo original de canais com as configurações do admin
 * (bloqueios e substituições).
 *  - Bloqueio casa por id OU identidade do nome: rename do sync muda o
 *    id externo e o canal bloqueado não ressuscita.
 *  - Servidores custom são mesclados com o catálogo atual
 *    (mergeCustomLiveServers): a cópia salva não congela URL/token
 *    antigo nem parâmetro de rota interna pré-rename; edição de verdade
 *    do admin é preservada. Custom gravado sob id pré-rename também é
 *    encontrado pela identidade do nome.
 */
export function mergeChannelsWithSettings(
  rawChannels: LiveChannel[],
  settings: LiveChannelSettings,
  includeBlocked: boolean = false
): LiveChannel[] {
  const blockedIds = settings.blockedChannelIds || [];
  const customMap = settings.customServers || {};
  const customByIdentity = new Map<string, LiveChannelServer[]>();
  for (const [customId, servers] of Object.entries(customMap)) {
    if (!servers || servers.length === 0) continue;
    const name = liveChannelNameFromExternalId(customId);
    if (!name) continue;
    const key = liveChannelIdentityKey(name);
    if (key && !customByIdentity.has(key)) customByIdentity.set(key, servers);
  }

  return rawChannels
    .filter(ch => includeBlocked || !isLiveChannelBlocked(ch, blockedIds))
    .map(ch => {
      const custom =
        (customMap[ch.id] && customMap[ch.id].length > 0 ? customMap[ch.id] : undefined) ||
        customByIdentity.get(liveChannelIdentityKey(ch.name));
      if (custom && custom.length > 0) {
        return {
          ...ch,
          servers: mergeCustomLiveServers(ch.servers, custom),
          isCustom: true
        };
      }
      return ch;
    });
}
