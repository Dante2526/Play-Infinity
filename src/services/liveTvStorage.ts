import { LiveChannel, INITIAL_LIVE_CHANNELS, dedupeLiveServers, mergeCustomLiveServers, normalizeLiveSearchText } from '../data/liveChannels';
import { getLocalChannelSettings, mergeChannelsWithSettings } from './liveChannelService';
import { resolveChannelLogo } from '../utils/channelLogos';
import { scopedStorageKey } from './profileScope';
import { getLiveCatalogue } from './liveCatalogue';

const FAVORITES_KEY = 'play_infinity_live_favorites';
const CUSTOM_CHANNELS_KEY = 'play_infinity_custom_channels';
const LAST_CHANNEL_KEY = 'play_infinity_last_channel_id';

/**
 * Chaves Live que são DA CONTA (favoritos, canais custom/importados e
 * último canal): clearLocalUserData (utils/safeStorage) apaga as
 * três na troca/logout/revogação p/ não vazarem p/ próxima conta no
 * mesmo aparelho — manter em sincronia com a lista de lá.
 */
export const LIVE_USER_STORAGE_KEYS = [FAVORITES_KEY, CUSTOM_CHANNELS_KEY, LAST_CHANNEL_KEY] as const;

/**
 * Favoritos por perfil: o padrão usa a chave legada (migração — quem
 * já tinha favoritos continua com eles no perfil principal); demais
 * perfis, incluindo criança, têm lista própria e começam vazios, sem
 * herdar favorito adulto. Limpeza de conta apaga pelo sufixo __p_.
 */
export function favoriteChannelStorageKey(profileId?: string | null): string {
  return scopedStorageKey(FAVORITES_KEY, profileId);
}

export function getFavoriteChannelIds(profileId?: string | null): string[] {
  // Sem profileId explícito, scopedStorageKey resolve o ativo; o seed
  // legado só vale quando a chave resolvida é a legada (padrão).
  const key = favoriteChannelStorageKey(profileId);
  const seed = key === FAVORITES_KEY ? ['premiere-1', 'ge-fast', 'globo'] : [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return seed;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id) : seed;
  } catch (err) {
    console.error("Erro em liveTvStorage (getFavorites):", err);
    return key === FAVORITES_KEY ? ['premiere-1', 'ge-fast'] : [];
  }
}

export function toggleFavoriteChannel(channelId: string, profileId?: string | null): boolean {
  const favs = getFavoriteChannelIds(profileId);
  const exists = favs.includes(channelId);
  const updated = exists ? favs.filter(id => id !== channelId) : [...favs, channelId];
  try {
    localStorage.setItem(favoriteChannelStorageKey(profileId), JSON.stringify(updated));
  } catch (err) {
    console.warn('Erro ao salvar canal favorito:', err);
  }
  return !exists;
}

const LIVE_CATEGORIES = new Set(['Esportes', 'TV Aberta', 'Notícias', 'Filmes & Séries', 'Infantil', 'Variedades']);

/** Valida/migra um canal vindo do localStorage; null = descartar sem quebrar a página. */
export function sanitizeStoredLiveChannel(raw: unknown): LiveChannel | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== 'string' || !c.id || typeof c.name !== 'string' || !c.name.trim()) return null;
  if (!Array.isArray(c.servers)) return null;
  const servers = dedupeLiveServers(c.servers.filter((srv): srv is LiveChannel['servers'][number] =>
    !!srv && typeof srv === 'object' && typeof (srv as any).url === 'string' && !!(srv as any).url.trim()
  ).map((srv: any) => ({
    name: typeof srv.name === 'string' && srv.name ? srv.name : 'Servidor',
    url: srv.url.trim(),
    isProxy: !!srv.isProxy,
    ...(srv.isEmbed ? { isEmbed: true } : {}),
    ...(typeof srv.referer === 'string' && srv.referer ? { referer: srv.referer } : {}),
    ...(typeof srv.userAgent === 'string' && srv.userAgent ? { userAgent: srv.userAgent } : {}),
  })));
  if (!servers.length) return null;
  return {
    id: c.id,
    name: c.name.trim(),
    category: (typeof c.category === 'string' && LIVE_CATEGORIES.has(c.category) ? c.category : 'Variedades') as LiveChannel['category'],
    logo: typeof c.logo === 'string' ? c.logo : '',
    currentProgram: typeof c.currentProgram === 'string' ? c.currentProgram : undefined,
    quality: c.quality === '1080p' || c.quality === '720p' ? c.quality : 'HD',
    isCustom: true,
    servers,
    description: typeof c.description === 'string' ? c.description : undefined,
    substituteLabel: typeof c.substituteLabel === 'string' ? c.substituteLabel : undefined,
  };
}

export function sanitizeStoredLiveChannels(raw: unknown): LiveChannel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LiveChannel[] = [];
  for (const item of raw) {
    const ch = sanitizeStoredLiveChannel(item);
    if (!ch || seen.has(ch.id)) continue;
    seen.add(ch.id);
    out.push(ch);
  }
  return out;
}

export function getCustomChannels(): LiveChannel[] {
  try {
    const raw = localStorage.getItem(CUSTOM_CHANNELS_KEY);
    return raw ? sanitizeStoredLiveChannels(JSON.parse(raw)) : [];
  } catch (err) {
    console.error("Erro em liveTvStorage (getCustomChannels):", err);
    return [];
  }
}

export function saveCustomChannel(channel: LiveChannel): void {
  const current = getCustomChannels();
  const index = current.findIndex(c => c.id === channel.id);
  let updated: LiveChannel[];
  if (index >= 0) {
    updated = [...current];
    updated[index] = channel;
  } else {
    updated = [channel, ...current];
  }
  try {
    localStorage.setItem(CUSTOM_CHANNELS_KEY, JSON.stringify(updated));
  } catch (err) {
    console.warn('Erro ao salvar canal customizado:', err);
  }
}

export function deleteCustomChannel(channelId: string): void {
  const current = getCustomChannels();
  const updated = current.filter(c => c.id !== channelId);
  try {
    localStorage.setItem(CUSTOM_CHANNELS_KEY, JSON.stringify(updated));
  } catch (err) {
    console.warn('Erro ao excluir canal:', err);
  }
}

export function clearAllCustomChannels(): void {
  try {
    localStorage.removeItem(CUSTOM_CHANNELS_KEY);
  } catch (err) {
    console.warn('Erro ao limpar canais customizados:', err);
  }
}

export function getAllChannels(): LiveChannel[] {
  const baseChannels = getLiveCatalogue();
  const custom = getCustomChannels();
  // Se o usuário tiver um canal customizado antigo com url descontinuada da Pluto, descarta para usar a lista oficial atualizada
  const initialMap = new Map(baseChannels.map(c => [c.id, c]));
  const validCustom = custom.filter(c => {
    const blockedIds = ['xxx-anal', 'canal-adulto-1', 'canal-adulto-2', 'xxx-gay', 'xxx-hardcore', 'xxx-live-cams', 'of-juliana-bonde', 'of-elisa-sanches', 'of-mc-pipokinha'];
    if (blockedIds.includes(c.id) || (c as any).category === '+18' || (c as any).category === 'Adultos') {
      return false;
    }
    const hasBrokenUrl = c.servers?.some(s => typeof s.url === 'string' && (s.url.includes('plu-6102e04e9ab1db0007a980a1') || s.url.includes('mediatailor')));
    // URL descontinuada conhecida: descarta a cópia e usa o catálogo.
    // (Servidor único custom não é mais descartado: o merge com refresh
    // abaixo impede a cópia de congelar URL antiga.)
    if (initialMap.has(c.id) && hasBrokenUrl) {
      return false;
    }
    return true;
  });

  // Cópia custom local de canal do catálogo NÃO substitui o canal
  // inteiro (congelava URLs/tokens antigos para sempre): o catálogo
  // atual é a base e os servidores custom entram mesclados com refresh
  // (mergeCustomLiveServers). Canal só-custom continua entrando como
  // está, na frente.
  const customById = new Map(validCustom.map(c => [c.id, c]));
  const mergedBase = baseChannels.map(base => {
    const local = customById.get(base.id);
    // Oficial mesmo com servidor custom mesclado (isCustom=true): o
    // perfil criança filtra por isOfficial e toca só officialServers.
    if (!local) return { ...base, isOfficial: true, officialServers: base.servers };
    return {
      ...base,
      servers: mergeCustomLiveServers(base.servers, local.servers),
      isCustom: true,
      isOfficial: true,
      officialServers: base.servers,
    };
  });
  const customOnly = validCustom
    .filter(c => !initialMap.has(c.id))
    .map(c => ({ ...c, isOfficial: false, officialServers: undefined }));
  const combined = [...customOnly, ...mergedBase];

  // Aplica bloqueios e servidores customizados configurados pelo admin no Firestore
  const settings = getLocalChannelSettings();
  const merged = mergeChannelsWithSettings(combined, settings, false);

  // Garante que todo canal tenha logo válido e sem links quebrados
  return merged.map(channel => ({
    ...channel,
    logo: resolveChannelLogo(channel)
  }));
}

export function getLastPlayedChannelId(): string | null {
  try {
    return localStorage.getItem(LAST_CHANNEL_KEY);
  } catch (err) {
    console.error("Erro em liveTvStorage (getLastPlayedChannelId):", err);
    return null;
  }
}

export function setLastPlayedChannelId(channelId: string): void {
  try {
    localStorage.setItem(LAST_CHANNEL_KEY, channelId);
  } catch (err) {
    console.error("Erro em liveTvStorage (setLastPlayedChannelId):", err);
  }
}

/** ID estável de canal importado: mesmo nome+URL = mesmo ID entre importações. */
export function stableImportedChannelId(name: string, url: string): string {
  const slug = normalizeLiveSearchText(name).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'canal';
  let hash = 5381;
  const seed = `${normalizeLiveSearchText(name)}|${url.trim()}`;
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) + hash + seed.charCodeAt(i)) >>> 0;
  return `custom-${slug}-${hash.toString(36)}`;
}

/**
 * Analisa lista M3U/M3U8: #EXTINF, #EXTVLCOPT (http-referrer/http-user-agent),
 * URLs relativas (resolvidas contra baseUrl quando informada; sem base,
 * rota interna "/api/..." é aceita como está) e ID estável por nome+URL.
 */
export function parseM3UPlaylist(m3uContent: string, baseUrl?: string): LiveChannel[] {
  const lines = (m3uContent || '').split(/\r?\n/);
  const results: LiveChannel[] = [];
  const seenIds = new Set<string>();
  let currentMeta: (Partial<LiveChannel> & { referer?: string; userAgent?: string }) | null = null;

  const resolveUrl = (raw: string): string | null => {
    const value = raw.trim();
    if (!value) return null;
    if (/^https?:\/\//i.test(value) || value.startsWith('/api/')) return value;
    if (baseUrl) {
      try { return new URL(value, baseUrl).toString(); } catch { return null; }
    }
    // Relativa sem base não é reproduzível — descarta em vez de importar quebrada.
    return null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const nameMatch = line.match(/,(.+)$/);
      const name = nameMatch ? nameMatch[1].trim() : 'Canal Importado';
      const logoMatch = line.match(/tvg-logo="([^"]+)"/);
      const groupMatch = line.match(/group-title="([^"]+)"/);
      let category: LiveChannel['category'] = 'Variedades';
      const grp = normalizeLiveSearchText(groupMatch ? groupMatch[1] : '');
      const n = normalizeLiveSearchText(name);
      if (grp.includes('sport') || grp.includes('esporte') || n.includes('premiere') || n.includes('sport') || n.includes('espn') || n.includes('futebol')) category = 'Esportes';
      else if (grp.includes('aberta') || grp.includes('aberto') || n.includes('globo') || n.includes('sbt') || n.includes('record') || n.includes('band')) category = 'TV Aberta';
      else if (grp.includes('news') || grp.includes('noticia') || n.includes('news') || n.includes('jornal')) category = 'Notícias';
      else if (grp.includes('filme') || grp.includes('cinema') || grp.includes('serie') || n.includes('telecine') || n.includes('hbo') || n.includes('filme')) category = 'Filmes & Séries';
      else if (grp.includes('infantil') || grp.includes('kids') || grp.includes('anime') || n.includes('desenho')) category = 'Infantil';
      currentMeta = {
        name,
        category,
        logo: logoMatch ? logoMatch[1] : '',
        quality: n.includes('1080') || n.includes('fhd') ? '1080p' : '720p',
        isCustom: true,
      };
      continue;
    }

    if (line.startsWith('#EXTVLCOPT:')) {
      if (!currentMeta) continue;
      const opt = line.slice('#EXTVLCOPT:'.length);
      const eq = opt.indexOf('=');
      if (eq < 0) continue;
      const key = opt.slice(0, eq).trim().toLowerCase();
      const value = opt.slice(eq + 1).trim();
      if (key === 'http-referrer' || key === 'http-referer') currentMeta.referer = value;
      if (key === 'http-user-agent') currentMeta.userAgent = value;
      continue;
    }

    if (line.startsWith('#')) continue;
    if (!currentMeta) continue;
    const url = resolveUrl(line);
    if (!url) { currentMeta = null; continue; }
    const name = currentMeta.name || 'Canal M3U';
    const id = stableImportedChannelId(name, url);
    if (!seenIds.has(id)) {
      seenIds.add(id);
      const extra = {
        ...(currentMeta.referer ? { referer: currentMeta.referer } : {}),
        ...(currentMeta.userAgent ? { userAgent: currentMeta.userAgent } : {}),
      };
      results.push({
        id,
        name,
        category: currentMeta.category || 'Variedades',
        logo: currentMeta.logo || 'https://images.unsplash.com/photo-1593784991095-a205069470b6?w=320&auto=format&fit=crop&q=80',
        currentProgram: 'Transmissão Ao Vivo Importada M3U',
        quality: currentMeta.quality || 'HD',
        isCustom: true,
        servers: dedupeLiveServers([
          { name: 'Servidor Proxy (Recomendado)', url, isProxy: !url.startsWith('/api/'), ...extra },
          { name: 'Servidor Direto', url, isProxy: false, ...extra },
        ]),
      });
    }
    currentMeta = null;
  }
  return results;
}
