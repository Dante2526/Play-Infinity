import { isBlockedByAdmin } from "../utils/playerServerKeys";
import { isServerBlacklisted } from "../data/serverBlacklist";

// Construção da lista de servidores do player VOD (função pura).
// Extraído de VideoPlayerModal.tsx (Fase 4 da refatoração, sem mudança de
// comportamento): todas as entradas são explícitas; refs e callbacks do
// modal entram por opções para os buildUrl continuarem lendo os valores
// vivos (fileIds, tempo conhecido) exatamente como antes.
// Ordem/prioridade PT-BR e blacklist preservadas: BYSE primeiro,
// AnimesDigital (só anime) logo após, Saimo HLS/MP4 conforme a rede,
// MixDrop/WatchPlayer/VIP/Nixplay/StreamTape (interno), Seriesflix,
// VidMoly e Streamberry (só não-anime); Nixplay some se indisponível,
// blocks do admin e lista negra permanente filtram no fim.

export interface PlayerServerItem {
  key: string;
  label: string;
  badge?: string;
  buildUrl: (id: string, s?: number, e?: number) => string;
  isMatch: (u: string) => boolean;
  name: string;
  internalOnly?: boolean;
}

export interface PlayerServersConnection {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
}

export interface BuildPlayerServersOptions {
  isSeries: boolean;
  isAnimeMedia: boolean;
  season: number;
  episode: number;
  title: string;
  tmdbId?: number;
  imdbId?: string;
  defaultUrl?: string;
  effectiveMovieId: number | null;
  mixdropFileId: string | null;
  streamtapeFileId: string | null;
  nixplayAvailable: boolean;
  nixplaySeriesId: string | null;
  blockedServerKeys: Set<string>;
  mixdropFileIdsRef: { current: Record<string, string | null> };
  streamtapeFileIdsRef: { current: Record<string, string | null> };
  lastKnownTimeRef: { current: number };
  connection?: PlayerServersConnection | null;
  toNativeBridgeUrl: (mp4Url: string) => string;
  buildBalancedMixdropUrl: (fileId?: string | null, targetSeason?: number, targetEpisode?: number, exclude?: string[]) => string | null;
  buildMixdropFallbackUrl: () => string;
}

export function buildPlayerServers({
  isSeries,
  isAnimeMedia,
  season,
  episode,
  title,
  tmdbId,
  imdbId,
  defaultUrl,
  effectiveMovieId,
  mixdropFileId,
  streamtapeFileId,
  nixplayAvailable,
  nixplaySeriesId,
  blockedServerKeys,
  mixdropFileIdsRef,
  streamtapeFileIdsRef,
  lastKnownTimeRef,
  connection,
  toNativeBridgeUrl,
  buildBalancedMixdropUrl,
  buildMixdropFallbackUrl,
}: BuildPlayerServersOptions): PlayerServerItem[] {
  let list: PlayerServerItem[] = [];

  if (isSeries) {
    list = [
      {
        key: "srv_mixdrop",
        label: "MixDrop",
        badge: "MixDrop VIP HD • Áudio Dublado PT-BR • Skin Netflix",
        buildUrl: (id: string, s?: number, e?: number) => {
          const epS = s ?? season ?? 1;
          const epE = e ?? episode ?? 1;
          const lookupId = effectiveMovieId || tmdbId || id;
          const targetKey = `tv:${lookupId}:${epS}:${epE}`;
          const targetFid = mixdropFileIdsRef.current[targetKey] || (epS === season && epE === episode ? mixdropFileId : null);
          if (effectiveMovieId || tmdbId) return buildBalancedMixdropUrl(targetFid, epS, epE)!;
          if (targetFid) {
            return buildBalancedMixdropUrl(targetFid, epS, epE) || `/api/md-stream?url=${encodeURIComponent(`https://mxdrop.top/e/${imdbId || id}`)}`;
          }
          if (epS === season && epE === episode && defaultUrl && (defaultUrl.includes("mixdrop") || defaultUrl.includes("mxdrop"))) {
            return defaultUrl;
          }
          return `/api/md-stream?url=${encodeURIComponent(`https://mxdrop.top/e/${imdbId || id}`)}&cb=${Date.now()}`;
        },
        isMatch: (u: string) => u.includes('/api/md-stream') || u.includes("mixdrop") || u.includes("mxdrop"),
        name: "MixDrop"
      },
      {
        key: "srv_watchplay",
        label: "WatchPlayer",
        badge: "WatchPlayer Oficial • Dublado em Português (Brasil)",
        buildUrl: (id: string, s?: number, e?: number) =>
          `/api/watchplay-proxy-iframe?id=${id}&s=${s || 1}&e=${e || 1}`,
        isMatch: (u: string) => u.includes("/api/watchplay-proxy-iframe") || (u.includes("watchplay.shop") && !u.includes("/api/watchplayer-stream")),
        name: "WatchPlayer"
      },
      {
        key: "srv_vip",
        label: "VIP Player",
        badge: "VIP Player HD • Áudio Dublado PT-BR • Sem Anúncios",
        buildUrl: (id: string, s?: number, e?: number) => {
          // Passa o series_id do Nixplay pro backend: quando o Ajax com tmdb_id só
          // devolve fontes blacklisted, ele retenta com esse series_id (ou resolve
          // pelo nome via resolveNixplaySeriesId). Evita VIP_UNAVAILABLE indevido.
          const nixId = nixplaySeriesId ? encodeURIComponent(String(nixplaySeriesId)) : "";
          const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "";
          const nameParam = cleanTitle ? `&name=${encodeURIComponent(cleanTitle)}` : "";
          return `/api/vip-proxy-iframe?id=${id}&s=${s || 1}&e=${e || 1}${nixId ? `&nixId=${nixId}` : ""}${nameParam}`;
        },
        isMatch: (u: string) => u.includes("/api/vip-proxy-iframe") || u.includes("myembed.biz") || u.includes("playerflix") || u.includes("/api/myembed-stream"),
        name: "VIP Player"
      },
      {
        key: "srv_nixplay",
        label: "Nixplay",
        badge: "Nixplay Premium • Áudio Dublado PT-BR • Skin Netflix",
        buildUrl: (id: string, s?: number, e?: number) => {
          let tmdb = tmdbId || id;
          if (String(tmdb).startsWith('tt')) {
            tmdb = !String(id).startsWith('tt') ? id : tmdb;
          }
          // NOVO: usa endpoint /api/nixplay-episode-id que resolve o ID correto
          // fazendo o flatten das temporadas do Nixplay (que podem diferir do TMDB)
          const nixId = nixplaySeriesId || tmdb;
          return toNativeBridgeUrl(`https://nixplay.lat/series/testelogado-vods/GwXanZ3Dj/${nixId}${String(s || 1).padStart(3, '0')}${String(e || 1).padStart(3, '0')}.mp4`);
        },
        isMatch: (u: string) => u.includes("nixplay.lat"),
        name: "Nixplay"
      },
      {
        key: "srv_streamtape",
        label: "StreamTape HD",
        badge: "StreamTape • MP4 direto • Skin Netflix 100%",
        buildUrl: (id: string, s?: number, e?: number) => {
          const epS = s ?? season ?? 1;
          const epE = e ?? episode ?? 1;
          const lookupId = effectiveMovieId || tmdbId || id;
          const targetKey = `tv:${lookupId}:${epS}:${epE}`;
          const fidVal = streamtapeFileIdsRef.current[targetKey];
          const isSameEp = epS === season && epE === episode;
          const fid = (fidVal || (isSameEp ? streamtapeFileId : null)) ? `&fileId=${encodeURIComponent(fidVal || streamtapeFileId || "")}` : "";
          const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "";
          const nameParam = cleanTitle ? `&name=${encodeURIComponent(cleanTitle)}` : "";
          const tParam = (isSameEp && lastKnownTimeRef.current && lastKnownTimeRef.current > 2) ? `&t=${Math.floor(lastKnownTimeRef.current)}` : "";
          return `/api/streamtape-proxy-iframe?id=${id}&s=${epS}&e=${epE}${fid}${nameParam}${tParam}&cb=${Date.now()}`;
        },
        isMatch: (u: string) => u.includes("/api/streamtape-proxy-iframe") || u.includes("streamtape"),
        name: "StreamTape HD",
        // Servidor de fallback interno: nunca aparece na UI do usuário
        // (acionado automaticamente quando o servidor primário falha).
        internalOnly: true
      }
    ];
  } else {
    list = [
      {
        key: "srv_mixdrop",
        label: "MixDrop",
        badge: "MixDrop VIP HD • Áudio Dublado PT-BR • Skin Netflix",
        buildUrl: () => {
          if (effectiveMovieId || tmdbId) return buildBalancedMixdropUrl(mixdropFileId)!;
          // Prioridade 1: fileId do catálogo encontrei.me (HD, sem marca d'água)
          if (mixdropFileId) {
            return buildBalancedMixdropUrl(mixdropFileId) || buildMixdropFallbackUrl();
          }
          // Prioridade 2: defaultUrl se já é uma URL do MixDrop
          if (defaultUrl && (defaultUrl.includes("mixdrop") || defaultUrl.includes("mxdrop"))) {
            return defaultUrl;
          }
          // Prioridade 3: fallback (pode ser versão cam)
          return buildMixdropFallbackUrl();
        },
        isMatch: (u: string) => u.includes('/api/md-stream') || u.includes("mixdrop") || u.includes("mxdrop"),
        name: "MixDrop"
      },
      {
        key: "srv_watchplay",
        label: "WatchPlayer",
        badge: "WatchPlayer Oficial • Dublado em Português (Brasil)",
        buildUrl: (id: string) => `https://v1.watchplay.shop/movie/${imdbId || effectiveMovieId || id}?cb=${Date.now()}`,
        isMatch: (u: string) => u.includes("/api/watchplay-proxy-iframe") || (u.includes("watchplay.shop") && !u.includes("/api/watchplayer-stream")),
        name: "WatchPlayer"
      },
      {
        key: "srv_vip",
        label: "VIP Player",
        badge: "VIP Player HD • Áudio Dublado PT-BR • Sem Anúncios",
        buildUrl: (id: string) =>
          `/api/myembed-stream?id=${imdbId || effectiveMovieId || id}&type=movie&cb=${Date.now()}`,
        isMatch: (u: string) => u.includes("/api/vip-proxy-iframe") || u.includes("myembed.biz") || u.includes("playerflix") || u.includes("/api/myembed-stream"),
        name: "VIP Player"
      },
      {
        key: "srv_nixplay",
        label: "Nixplay",
        badge: "Nixplay Premium • Áudio Dublado PT-BR • Skin Netflix",
        buildUrl: (id: string) => {
          let tmdb = effectiveMovieId || tmdbId || id;
          if (String(tmdb).startsWith('tt')) {
            tmdb = !String(id).startsWith('tt') ? id : tmdb;
          }
          return toNativeBridgeUrl(`https://nixplay.lat/movie/testelogado-vods/GwXanZ3Dj/${tmdb}.mp4`);
        },
        isMatch: (u: string) => u.includes("nixplay.lat"),
        name: "Nixplay"
      },
      {
        key: "srv_streamtape",
        label: "StreamTape HD",
        badge: "StreamTape • MP4 direto • Skin Netflix 100%",
        buildUrl: (id: string) => {
          const fid = streamtapeFileId ? `&fileId=${encodeURIComponent(streamtapeFileId)}` : "";
          const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "";
          const nameParam = cleanTitle ? `&name=${encodeURIComponent(cleanTitle)}` : "";
          const tParam = (lastKnownTimeRef.current && lastKnownTimeRef.current > 2) ? `&t=${Math.floor(lastKnownTimeRef.current)}` : "";
          return `/api/streamtape-proxy-iframe?id=${effectiveMovieId || tmdbId || id}${fid}${nameParam}${tParam}&cb=${Date.now()}`;
        },
        isMatch: (u: string) => u.includes("/api/streamtape-proxy-iframe") || u.includes("streamtape"),
        name: "StreamTape HD",
        // Servidor de fallback interno: nunca aparece na UI do usuário
        // (acionado automaticamente quando o servidor primário falha).
        internalOnly: true
      }
    ];
  }

  // Adiciona Seriesflix HD (vidsrc.sh decrypt + proxy) — usa hls.js + Netflix skin 100%
  if (isSeries && tmdbId) {
    list.push({
      key: "srv_vidsrc",
      label: "Seriesflix HD (Dublado)",
      badge: "Seriesflix HD • Stream decifrado • Skin Netflix 100%",
      buildUrl: (id: string, s?: number, e?: number) => {
        const epS = s ?? season ?? 1;
        const epE = e ?? episode ?? 1;
        const tParam = (epS === season && epE === episode && lastKnownTimeRef.current > 2) ? `&t=${Math.floor(lastKnownTimeRef.current)}` : "";
        return `/api/vidsrc-player?tmdb=${tmdbId}&season=${epS}&episode=${epE}${tParam}`;
      },
      isMatch: (u: string) => u.includes("/api/vidsrc-player") || u.includes("/api/vidsrc-stream") || u.includes("/api/vidsrc-proxy"),
      name: "Seriesflix HD (Dublado)"
    });
  }


  // ── Saimo TV VOD: duas variantes de servidor ──
  // (a) HLS é o padrão do backend: os manifestos FirePlayer do Saimo têm
  //     ABR (360p/720p trocam sozinhos quando a rede oscila), faixas de
  //     áudio por idioma e legendas embutidas — nada disso existe no MP4.
  // (b) MP4 fica como botão separado "Turbo": início rápido e seek
  //     instantâneo (Range direto no arquivo).
  // (c) A ordem AUTO segue a rede do aparelho (Network Information API):
  //     4G estável (≥5Mbps, sem saveData) → MP4 primeiro; fraca, com
  //     saveData ou API ausente (iOS/Safari/Firefox) → HLS, porque o ABR
  //     segura o playback quando a banda oscila.
  const saimoBuildUrl = (id: string, s?: number, e?: number, prefer: 'hls' | 'mp4' = 'hls') => {
    const params = new URLSearchParams({
      id: String(effectiveMovieId || tmdbId || id),
      type: isSeries ? 'tv' : 'movie',
      prefer,
      cb: String(Date.now()),
    });
    if (isSeries) {
      params.set('s', String(s ?? season));
      params.set('e', String(e ?? episode));
    }
    if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 0) {
      params.set('t', String(lastKnownTimeRef.current));
    }
    return `/api/saimo-proxy-iframe?${params}`;
  };
  const saimoHlsEntry = {
    key: 'srv_saimo_hls', label: 'Saimo Play HD', name: 'Saimo Play', badge: 'Auto-qualidade • Multi-áudio',
    buildUrl: (id: string, s?: number, e?: number) => saimoBuildUrl(id, s, e, 'hls'),
    isMatch: (u: string) => u.includes('/api/saimo-proxy-iframe') && /prefer=hls/.test(u),
  };
  const saimoMp4Entry = {
    key: 'srv_saimo_mp4', label: 'Saimo Turbo', name: 'Saimo MP4', badge: 'Início rápido • MP4',
    buildUrl: (id: string, s?: number, e?: number) => saimoBuildUrl(id, s, e, 'mp4'),
    isMatch: (u: string) => u.includes('/api/saimo-proxy-iframe') && /prefer=mp4/.test(u),
  };
  const navConn = connection || null;
  const saimoStrongNet = !!navConn && navConn.saveData !== true &&
    String(navConn.effectiveType || '') === '4g' &&
    (typeof navConn.downlink !== 'number' || navConn.downlink >= 5);
  if (saimoStrongNet) {
    list.unshift(saimoHlsEntry);
    list.unshift(saimoMp4Entry);
  } else {
    list.unshift(saimoMp4Entry);
    list.unshift(saimoHlsEntry);
  }

  list.unshift({
    key: 'srv_byse', label: 'BYSE HD', name: 'BYSE', badge: 'HLS • Player integrado',
    buildUrl: (id: string, s?: number, e?: number) => {
      const identity = new URLSearchParams({id:String(effectiveMovieId || tmdbId || id),name:title?.split(/\s*-\s*(?:T\d|Temporada)/i)[0].trim()||''});
      if(isSeries){identity.set('s',String(s??season));identity.set('e',String(e??episode));}
      if((s===undefined||s===season)&&(e===undefined||e===episode)&&lastKnownTimeRef.current>0)identity.set('t',String(lastKnownTimeRef.current));
      return '/api/byse-proxy-iframe?'+identity;
    },
    isMatch: (url: string) => url.includes('/api/byse-'),
  });

  // ── AnimesDigital: anime FHD via HLS direto da CDN ──
  // Catálogo focado em anime (~19k itens): legendado FHD (hardsub PT) e
  // dublado. O health-probe (/api/anidigital-lookup) só libera o botão
  // quando a busca por nome acha o título — para conteúdo não-anime o
  // servidor nunca fica disponível (state: unavailable no startup).
  // Posição: logo após o BYSE; a skin Netflix cobre 100% (wrapper com
  // protocolo WATCHPLAY próprio — ADR-0004).
  const anidigitalName = title?.split(/\s*-\s*(?:T\d|Temporada)/i)[0].trim() || '';
  if (anidigitalName.length >= 2 && isAnimeMedia) {
    list.splice(1, 0, {
      key: 'srv_anidigital',
      label: 'Anime Digital',
      name: 'AnimesDigital',
      badge: 'Anime FHD • Legendado/Dublado',
      buildUrl: (id: string, s?: number, e?: number) => {
        const params = new URLSearchParams({
          name: anidigitalName,
          type: isSeries ? 'tv' : 'movie',
          // Prioridade PT-BR (AGENTS.md): pede dub; o resolver cai pra leg
          // se o dub não estiver no catálogo SQLite.
          audio: 'dub',
          cb: String(Date.now()),
        });
        // tmdb_id ativa o lookup SQLite-first (instantâneo) no resolver;
        // sem ele, cai pro live search em /func/listanime.
        const tid = Number(id);
        if (Number.isFinite(tid) && tid > 0) params.set('tmdb_id', String(tid));
        if (isSeries) {
          params.set('s', String(s ?? season));
          params.set('e', String(e ?? episode));
        }
        if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 0) {
          params.set('t', String(lastKnownTimeRef.current));
        }
        return '/api/anidigital-proxy-iframe?' + params;
      },
      isMatch: (u: string) => u.includes('/api/anidigital-proxy-iframe'),
    });
  }

  // ── VidMoly HD (FilmeFlix): HLS direto da CDN (CORS *, zero banda na VPS) ──
  const vidmolyTitle = title?.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() || '';
  if (vidmolyTitle.length >= 2 && !isAnimeMedia) {
    list.push({
      key: 'srv_vidmoly',
      label: 'VidMoly HD',
      name: 'VidMoly',
      badge: 'VidMoly HD • Áudio Dublado PT-BR • Sem Anúncios',
      buildUrl: (id: string, s?: number, e?: number) => {
        const epS = s ?? season ?? 1;
        const epE = e ?? episode ?? 1;
        const params = new URLSearchParams({
          id: String(effectiveMovieId || tmdbId || id),
          type: isSeries ? 'tv' : 'movie',
          name: vidmolyTitle,
          cb: String(Date.now()),
        });
        if (isSeries) {
          params.set('s', String(epS));
          params.set('e', String(epE));
        }
        if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 2) {
          params.set('t', String(Math.floor(lastKnownTimeRef.current)));
        }
        return `/api/filmeflix-proxy-iframe?${params}`;
      },
      isMatch: (u: string) => u.includes('/api/filmeflix-proxy-iframe'),
    });
  }

  // ── Streamberry: Vidara HD & Lulu HD (HLS 1080p Dublado PT-BR • Skin Netflix • Sem Anúncios) ──
  if (vidmolyTitle.length >= 2 && !isAnimeMedia) {
    const makeStreamberryBuilder = (provider: 'vidara' | 'lulu') => (id: string, s?: number, e?: number) => {
      const epS = s ?? season ?? 1;
      const epE = e ?? episode ?? 1;
      const params = new URLSearchParams({
        provider,
        id: String(effectiveMovieId || tmdbId || id),
        type: isSeries ? 'tv' : 'movie',
        name: vidmolyTitle,
        cb: String(Date.now()),
      });
      if (isSeries) {
        params.set('s', String(epS));
        params.set('e', String(epE));
      }
      if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 2) {
        params.set('t', String(Math.floor(lastKnownTimeRef.current)));
      }
      return `/api/streamberry-proxy-iframe?${params}`;
    };
    list.push(
      {
        key: 'srv_vidara',
        label: 'Vidara HD',
        name: 'Vidara',
        badge: 'Vidara 1080p • Áudio Dublado PT-BR • Sem Anúncios',
        buildUrl: makeStreamberryBuilder('vidara'),
        isMatch: (u: string) => u.includes('/api/streamberry-proxy-iframe') && u.includes('provider=vidara'),
      },
      {
        key: 'srv_lulu',
        label: 'Lulu HD',
        name: 'Lulu',
        badge: 'Lulu 1080p • Áudio Dublado PT-BR • Sem Anúncios',
        buildUrl: makeStreamberryBuilder('lulu'),
        isMatch: (u: string) => u.includes('/api/streamberry-proxy-iframe') && u.includes('provider=lulu'),
      }
    );
  }

  if (!nixplayAvailable) {
    list = list.filter(s => s.key !== "srv_nixplay");
  }

  // Aplica blocks dinâmicos vindos do painel admin (Firestore/painel via /api/server-blocks)
  // O admin pode bloquear qualquer server_key pra esse tmdbId (ex: srv_watchplay pra F1).
  if (blockedServerKeys.size > 0) {
    list = list.filter(s => !isBlockedByAdmin(s.key, blockedServerKeys));
  }

  // Aplica a lista negra permanente (hardcoded em src/data/serverBlacklist.ts)
  list = list.filter(s => !isServerBlacklisted(s.key));

  return list;
}
