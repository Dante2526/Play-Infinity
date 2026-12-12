// Fontes/status dos catálogos Vizer/Encontrei extraídos de
// encontreiLookup.ts (refatoração Fase 4, sem mudança de comportamento).
// Caches de fontes e de servidores descobertos ao vivo são singleton de
// módulo deste arquivo; resolvers live vêm de vizerResolver/
// encontreiResolver e os índices do catalogueStore (dono único).
// encontreiLookup re-exporta as funções públicas para preservar imports
// existentes.
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { extractStreamberryCatalogIds, fetchStreamberryPlayers } from "./streamberryResolver";
import {
  loadCatalogs,
  getEncontreiMovieIndex,
  getEncontreiEpisodeIndex,
  getEncontreiSeriesSeasonsIndex,
  getVizerMovieIndex,
  getVizerEpisodeIndex,
  getVizerSeriesSeasonsIndex,
  tmdbToSerieIdMap as _tmdbToSerieIdMap,
} from "./catalogueStore";
import { getSaimoStore } from "./saimoSqliteStore";
import { cleanCatalogFileId } from "../utils/encontreiParsing";
import { resolveEncontreiEpisode, resolveEncontreiMovie, ensureEncontreiFreshContent, encontreiPlayerData, encontreiEpisodeId } from "./encontreiResolver";
import { resolveVizerEpisode, resolveVizerMovie, ensureVizerFreshContent, _tmdbToVizerMovieIdMap, loadVizerMovieIds, vizerFetchJson, syncSharedVizerFreshMap, vizerFetchEpisodesList } from "./vizerResolver";

/** Cached catalogue remains useful even when live domain checks fail. */
export function getVizerCatalogStatus() {
  loadCatalogs();
  return { movies: getVizerMovieIndex().size, episodes: getVizerEpisodeIndex().size, series: getVizerSeriesSeasonsIndex().size };
}

/** Espelho do getVizerCatalogStatus para o catálogo encontrei (fallback, mais filmes). */
export function getEncontreiCatalogStatus() {
  loadCatalogs();
  return { movies: getEncontreiMovieIndex().size, episodes: getEncontreiEpisodeIndex().size, series: getEncontreiSeriesSeasonsIndex().size };
}

/** Read both catalogue copies independently, including StreamTape-only entries.
 * A shared lookup avoids duplicate live scans when viewers start together. */
const catalogueMediaSourcePending = new Map<string, Promise<Array<{ fileId: string; source: 'encontrei' | 'vizer'; audio: string }>>>();
const catalogueMediaSourceCache = new Map<string, { expires: number; sources: Array<{ fileId: string; source: 'encontrei' | 'vizer'; audio: string }> }>();
async function getCatalogueMediaSources(provider: 'streamtape' | 'mixdrop', id: number, season?: number, episode?: number, name?: string, refresh = false) {
  loadCatalogs();
  const tv = season !== undefined && episode !== undefined;
  const epKey = `${id}:${season}:${episode}`;
  const key = `${provider}:${ !tv ? 'movie' : 'tv'}:${id}:${season || 0}:${episode || 0}:${name || ''}`;
  const cached = catalogueMediaSourceCache.get(key);
  if (!refresh && cached && cached.expires > Date.now()) {
    const encId = (tv ? getEncontreiEpisodeIndex().get(epKey) : getEncontreiMovieIndex().get(id))?.servers?.[provider];
    const vizId = (tv ? getVizerEpisodeIndex().get(epKey) : getVizerMovieIndex().get(id))?.servers?.[provider];
    const hasNew = (encId && !cached.sources.some(s => s.fileId === encId)) || (vizId && !cached.sources.some(s => s.fileId === vizId));
    if (!hasNew) return cached.sources;
  }
  if (catalogueMediaSourcePending.has(key)) return catalogueMediaSourcePending.get(key)!;
  if (catalogueMediaSourcePending.size >= 6) return [];
  const pending = (async () => {
    const lookups = [
      { source: 'encontrei' as const, entry: tv ? getEncontreiEpisodeIndex().get(epKey) : getEncontreiMovieIndex().get(id),
        live: () => tv ? resolveEncontreiEpisode(id, season!, episode!, name) : resolveEncontreiMovie(id, name) },
      { source: 'vizer' as const, entry: tv ? getVizerEpisodeIndex().get(epKey) : getVizerMovieIndex().get(id),
        live: () => tv ? resolveVizerEpisode(id, season!, episode!, name) : resolveVizerMovie(id, name) },
    ];
    const results = await Promise.all(lookups.map(async lookup => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const entry = refresh ? null : lookup.entry;
        const entryId = cleanCatalogFileId(entry?.servers?.[provider]);
        const live = entryId ? null : await Promise.race([
          lookup.live(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 9000); }),
        ]);
        const fileId = entryId || cleanCatalogFileId(live?.[provider]) || cleanCatalogFileId(lookup.entry?.servers?.[provider]);
        return fileId ? { fileId, source: lookup.source, audio: entry?.audio || live?.audio || lookup.entry?.audio || 'Dublado' } : null;
      } catch { return null; }
      finally { clearTimeout(timer); }
    }));
    const sources = results.filter((value): value is NonNullable<typeof value> => !!value);
    if (sources.length) {
      if (catalogueMediaSourceCache.size >= 500) catalogueMediaSourceCache.delete(catalogueMediaSourceCache.keys().next().value!);
      catalogueMediaSourceCache.set(key, { expires: Date.now() + 30000, sources });
    }
    return sources;
  })().finally(() => catalogueMediaSourcePending.delete(key));
  catalogueMediaSourcePending.set(key, pending);
  return pending;
}

export const getStreamtapeSources = (id: number, season?: number, episode?: number, name?: string, refresh = false) => getCatalogueMediaSources('streamtape', id, season, episode, name, refresh);
export const getMixdropSources = (id: number, season?: number, episode?: number, name?: string, refresh = false) => getCatalogueMediaSources('mixdrop', id, season, episode, name, refresh);

/** Cache persistente em memória para fileIds descobertos via playerData em runtime (sobrevive ao reload de 30m dos catálogos .db/.json) */
const _liveDiscoveredServers = new Map<string, { servers: Record<string, string>; server_audio: Record<string, string> }>();

/** BYSE discovery keeps audio and exact episode identity independent of MixDrop. */
export async function getByseSources(id: number, season?: number, episode?: number, name?: string, refresh = false) {
  loadCatalogs();
  const tv = season !== undefined && episode !== undefined;
  const key = `${id}:${season}:${episode}`;
  const liveKey = tv ? `tv:${key}` : `movie:${id}`;
  const cachedLive = !refresh ? _liveDiscoveredServers.get(liveKey) : undefined;
  const cachedByse = cleanCatalogFileId(cachedLive?.servers?.byse);
  if (cachedByse) {
    return [{ fileId: cachedByse, audio: cachedLive?.server_audio?.byse || 'Dublado', source: 'encontrei' as const }];
  }
  const found = (await Promise.all((['encontrei', 'vizer'] as const).map(async source => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async () => {
      const entry = source === 'encontrei' ? (tv ? getEncontreiEpisodeIndex().get(key) : getEncontreiMovieIndex().get(id)) : (tv ? getVizerEpisodeIndex().get(key) : getVizerMovieIndex().get(id));
      const entryByse = cleanCatalogFileId(entry?.servers?.byse);
      if (!refresh && entryByse) return { fileId: entryByse, audio: entry.audio || 'Dublado', source };
      let raw: any;
      if (source === 'encontrei') {
        if (tv) {
          if (!_tmdbToSerieIdMap.has(id)) await ensureEncontreiFreshContent('series', name);
          const series = _tmdbToSerieIdMap.get(id); if (!series) return null;
          const video = await encontreiEpisodeId(series, season!, episode!, true); if (!video) return null;
          raw = await encontreiPlayerData(video);
        } else {
          if (!entry) await ensureEncontreiFreshContent('movies', name);
          const movie = getEncontreiMovieIndex().get(id); if (!movie?.video_id) return null;
          raw = await encontreiPlayerData(movie.video_id);
        }
      } else if (tv) {
        syncSharedVizerFreshMap();
        if (!_tmdbToSerieIdMap.has(id)) await ensureVizerFreshContent('series', name);
        const series = _tmdbToSerieIdMap.get(id); if (!series) return null;
        const list = await vizerFetchEpisodesList(series, season!);
        const ep = list?.episodes?.find((x: any) => Number(x.number) === episode);
        const video = String(ep?.url || '').match(/-(\d+)\/?$/)?.[1]; if (!video) return null;
        raw = await vizerFetchJson(`do=playerData&id=${video}`, 5000);
      } else {
        loadVizerMovieIds();
        syncSharedVizerFreshMap();
        if (!_tmdbToVizerMovieIdMap.has(id)) await ensureVizerFreshContent('movies', name);
        const video = _tmdbToVizerMovieIdMap.get(id); if (!video) return null;
        raw = await vizerFetchJson(`do=playerData&id=${video}`, 5000);
      }
      // One playerData discovery supplies hints for all three hosters. Do not
      // perform three independent live scrapes for the same content.
      const liveServers:Record<string,string>={},serverAudio:Record<string,string>={};
      for(const [field,audio] of [['servers_dub','Dublado'],['servers_leg','Legendado']]){
        const value=String(raw?.[field]||'').replace(/&amp;/g,'&');
        for(const provider of ['byse','mixdrop','streamtape']){
          const fileId=cleanCatalogFileId(value.match(new RegExp('(?:^|&)'+provider+'=([a-zA-Z0-9_-]+)','i'))?.[1]);
          if(fileId&&!liveServers[provider]){liveServers[provider]=fileId;serverAudio[provider]=audio;}
        }
      }
      if(Object.keys(liveServers).length){
        const index=source==='encontrei'?(tv?getEncontreiEpisodeIndex():getEncontreiMovieIndex()):(tv?getVizerEpisodeIndex():getVizerMovieIndex());
        const target=index as Map<any,any>,identity=tv?key:id,previous=target.get(identity)||{};
        target.set(identity,{...previous,tmdb_id:id,season,episode,servers:{...previous.servers,...liveServers},server_audio:{...previous.server_audio,...serverAudio}});
        const prevLive=_liveDiscoveredServers.get(liveKey)||{servers:{},server_audio:{}};
        if(_liveDiscoveredServers.size>=2000)_liveDiscoveredServers.delete(_liveDiscoveredServers.keys().next().value!);
        _liveDiscoveredServers.set(liveKey,{
          servers:{...prevLive.servers,...liveServers},
          server_audio:{...prevLive.server_audio,...serverAudio}
        });
      }
      for (const [field, audio] of [['servers_dub', 'Dublado'], ['servers_leg', 'Legendado']]) {
        const fileId = cleanCatalogFileId(String(raw?.[field] || '').replace(/&amp;/g, '&').match(/(?:^|&)byse=([a-zA-Z0-9_-]+)/i)?.[1]);
        if (fileId) return { fileId, audio, source };
      }
      if (entryByse) return { fileId: entryByse, audio: entry.audio || 'Dublado', source };
      return null;
    };
    try { return await Promise.race([work(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 12000); })]); }
    catch { return null; } finally { clearTimeout(timer); }
  }))).filter((x): x is NonNullable<typeof x> => !!x).sort((a,b) => Number(a.audio !== 'Dublado') - Number(b.audio !== 'Dublado'));

  // 3ª fonte live de catálogo (Streamberry, sem cookie, 0.38s da VPS):
  // acionada apenas quando encontrei + vizer não retornaram BYSE e há título informado.
  if (found.length === 0 && name && name.trim().length >= 2) {
    try {
      const sbCat = await fetchStreamberryPlayers({
        id,
        type: tv ? "tv" : "movie",
        season,
        episode,
        name,
        force: refresh,
      });
      const sbIds = extractStreamberryCatalogIds(sbCat.players);
      if (sbIds) {
        const liveServers: Record<string, string> = {};
        const serverAudio: Record<string, string> = {};
        if (sbIds.byse) { liveServers.byse = sbIds.byse; serverAudio.byse = sbIds.audio; }
        if (sbIds.mixdrop) { liveServers.mixdrop = sbIds.mixdrop; serverAudio.mixdrop = sbIds.audio; }
        if (sbIds.streamtape) { liveServers.streamtape = sbIds.streamtape; serverAudio.streamtape = sbIds.audio; }
        if (Object.keys(liveServers).length) {
          const prevLive = _liveDiscoveredServers.get(liveKey) || { servers: {}, server_audio: {} };
          if (_liveDiscoveredServers.size >= 2000) _liveDiscoveredServers.delete(_liveDiscoveredServers.keys().next().value!);
          _liveDiscoveredServers.set(liveKey, {
            servers: { ...prevLive.servers, ...liveServers },
            server_audio: { ...prevLive.server_audio, ...serverAudio },
          });
        }
        if (sbIds.byse) {
          return [{ fileId: sbIds.byse, audio: sbIds.audio, source: 'encontrei' as const }];
        }
      }
    } catch {
      /* fallback silencioso */
    }
  }
  return found;
}

// Snapshot hints only: absent entries are NOT proof that a provider lacks content.
export function getPlaybackCataloguePresence(id: number, season?: number, episode?: number) {
  loadCatalogs();
  const tv=season!==undefined&&episode!==undefined,key=`${id}:${season}:${episode}`;
  const liveEntry=_liveDiscoveredServers.get(tv?`tv:${key}`:`movie:${id}`);
  const entries=[tv?getEncontreiEpisodeIndex().get(key):getEncontreiMovieIndex().get(id),tv?getVizerEpisodeIndex().get(key):getVizerMovieIndex().get(id),liveEntry].filter(Boolean);
  const result: Record<string, any> = Object.fromEntries(['byse','streamtape','mixdrop'].map(provider=>{const validEntries=entries.filter(e=>!!cleanCatalogFileId(e.servers?.[provider]));return ['srv_'+provider,{audioPriority:Math.min(2,...validEntries.map(e=>/dublad|nacional|portugu|pt[-_ ]?br/i.test(e.server_audio?.[provider]||e.audio||'')?0:(e.server_audio?.[provider]||e.audio)?2:1)),listed:validEntries.length>0,fileIds:[...new Set(validEntries.map(e=>cleanCatalogFileId(e.servers?.[provider])!).filter(Boolean))]}];}));
  const saimoStore = getSaimoStore();
  const saimoItem = saimoStore ? (tv ? saimoStore.findEpisode(id, season, episode) : saimoStore.findMovie(id)) : null;
  if (saimoItem) {
    const isValidSaimoUrl = (u: string) => Boolean(u && !u.includes('desativado.invalid') && !isServerBlacklisted(u));
    const dubUrls = Array.isArray(saimoItem.servers?.saimo_dub) ? saimoItem.servers.saimo_dub.filter(isValidSaimoUrl) : [];
    const legUrls = Array.isArray(saimoItem.servers?.saimo_leg) ? saimoItem.servers.saimo_leg.filter(isValidSaimoUrl) : [];
    const hasDub = dubUrls.length > 0;
    const hasLeg = legUrls.length > 0;
    if (hasDub || hasLeg) {
      // Saimo em duas variantes de servidor: HLS (ABR + multi-áudio, default
      // do /api/saimo-stream) e MP4 (início rápido). Cada variante só fica
      // "listed" quando o título tem fonte válida (não desativada nem blacklisted).
      const allSaimoUrls = [...dubUrls, ...legUrls];
      const isHlsUrl = (u: string) => /(\.m3u8|\.txt)(\?|$)/i.test(u) || u.includes('embedplayer2.xyz');
      const hasHls = allSaimoUrls.some(isHlsUrl);
      const hasMp4 = allSaimoUrls.some((u: string) => !isHlsUrl(u));
      result.srv_saimo = {
        audioPriority: hasDub ? 0 : 1,
        listed: true,
        fileIds: []
      };
      if (hasHls) {
        result.srv_saimo_hls = { audioPriority: hasDub ? 0 : 1, listed: true, fileIds: [] };
      }
      if (hasMp4) {
        result.srv_saimo_mp4 = { audioPriority: hasDub ? 0 : 1, listed: true, fileIds: [] };
      }
    }
  }
  return result;
}
