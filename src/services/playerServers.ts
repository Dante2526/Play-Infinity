import { isBlockedByAdmin } from "../utils/playerServerKeys";
import { isServerBlacklisted } from "../data/serverBlacklist";

// Construção da lista de servidores do player VOD (função pura).
// Extraído de VideoPlayerModal.tsx (Fase 4 da refatoração, sem mudança de
// comportamento): todas as entradas são explícitas; refs e callbacks do
// modal entram por opções para os buildUrl continuarem lendo os valores
// vivos (fileIds, tempo conhecido) exatamente como antes.
// Ordem/prioridade PT-BR e blacklist preservadas: BYSE primeiro,
// AnimesDigital (só anime) logo após, Saimo HLS/MP4 conforme a rede,
// MixDrop/VIP/StreamTape (interno), Streamberry Vidara/Lulu
// (só não-anime) e WatchPlayer por último (reserva, 15/12/2026);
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
  blockedServerKeys: Set<string>;
  mixdropFileIdsRef: { current: Record<string, string | null> };
  streamtapeFileIdsRef: { current: Record<string, string | null> };
  lastKnownTimeRef: { current: number };
  connection?: PlayerServersConnection | null;
  buildBalancedMixdropUrl: (fileId?: string | null, targetSeason?: number, targetEpisode?: number, exclude?: string[]) => string | null;
  buildMixdropFallbackUrl: (targetSeason?: number, targetEpisode?: number) => string;
  /** Sessão Saimo desta abertura (pin MP4 + heartbeat na mesma sessão). */
  saimoSessionId?: string;
}

/** Áudio conhecido deste título/episódio (health/hints), nunca o badge. */
export type KnownServerAudio = 'dub' | 'leg' | 'unknown';

/**
 * Agrupa os servidores CONFIRMADOS do seletor por áudio provado
 * (Near, 2026-12-30: trocar legendado↔dublado no Áudio+Servidor).
 * Ordem fixa Dublado → Legendado → sem prova ("Outros servidores",
 * nunca rotulado com idioma inventado); dentro do grupo, a ordem de
 * entrada (cascata) é preservada — o primeiro é o melhor daquele
 * áudio. Grupo vazio não entra: idioma sem servidor provado não
 * aparece nem como opção desabilitada.
 */
export interface AudioServerGroup<T> {
  audio: KnownServerAudio;
  label: string;
  servers: T[];
}
export function groupServersByAudio<T extends { audio?: KnownServerAudio }>(
  servers: readonly T[],
): AudioServerGroup<T>[] {
  const labels: Record<KnownServerAudio, string> = {
    dub: 'Dublado',
    leg: 'Legendado',
    unknown: 'Outros servidores',
  };
  return (['dub', 'leg', 'unknown'] as KnownServerAudio[])
    .map(audio => ({
      audio,
      label: labels[audio],
      servers: servers.filter(srv => (srv.audio ?? 'unknown') === audio),
    }))
    .filter(group => group.servers.length > 0);
}

/** Melhor servidor provado daquele áudio (primeiro na ordem da cascata). */
export function bestServerForAudio<T extends { audio?: KnownServerAudio }>(
  servers: readonly T[],
  audio: 'dub' | 'leg',
): T | undefined {
  return servers.find(srv => srv.audio === audio);
}

/**
 * Badge exibido derivado da evidência (A1): remove qualquer afirmação
 * de áudio do badge estático e só afirma dublado/legendado com áudio
 * conhecido deste título. Sem prova, badge neutro — VIP/Watch/Vidara/
 * Lulu/MixDrop legendados não são exibidos como dublados.
 */
export function serverBadgeForAudio(
  badge: string | undefined,
  audio: KnownServerAudio | undefined,
): string | undefined {
  const parts = (badge || '')
    .split('•')
    .map(part => part.trim())
    .filter(part => part && !/dublado|legendado|pt-br|portugu/i.test(part));
  if (audio === 'dub') parts.push('Áudio Dublado PT-BR');
  else if (audio === 'leg') parts.push('Áudio Legendado');
  return parts.length ? parts.join(' • ') : undefined;
}


/**
 * Carimba a sessão Saimo do modal numa URL pré-resolvida pelo health
 * (que não pode carregar sessão: cache compartilhado entre clientes).
 * Sem isto, pin MP4/heartbeat/renovação usam sessões distintas.
 */
export function withSaimoSessionParam(url: string, session: string | undefined): string {
  if (!url || !session || !url.startsWith('/api/saimo-proxy-iframe')) return url;
  try {
    const parsed = new URL(url, 'https://local');
    parsed.searchParams.set('session', session);
    return parsed.pathname + parsed.search;
  } catch { return url; }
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
  blockedServerKeys,
  mixdropFileIdsRef,
  streamtapeFileIdsRef,
  lastKnownTimeRef,
  connection,
  buildBalancedMixdropUrl,
  buildMixdropFallbackUrl,
  saimoSessionId,
}: BuildPlayerServersOptions): PlayerServerItem[] {
  let list: PlayerServerItem[] = [];

  if (isSeries) {
    list = [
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
      },
      {
        key: "srv_mixdrop",
        label: "MixDrop",
        badge: "MixDrop VIP HD • Skin Netflix",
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
        key: "srv_vip",
        label: "VIP Player",
        badge: "VIP Player HD • Sem Anúncios",
        buildUrl: (id: string, s?: number, e?: number) => {
          // VIP resolve por tmdb_id e, quando o Ajax só devolve fontes
          // blacklisted, o backend retenta resolvendo pelo nome (catálogo
          // em disco).
          const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "";
          const nameParam = cleanTitle ? `&name=${encodeURIComponent(cleanTitle)}` : "";
          return `/api/vip-proxy-iframe?id=${id}&s=${s ?? season ?? 1}&e=${e ?? episode ?? 1}${nameParam}`;
        },
        isMatch: (u: string) => u.includes("/api/vip-proxy-iframe") || u.includes("myembed.biz") || u.includes("playerflix") || u.includes("/api/myembed-stream"),
        name: "VIP Player"
      }
    ];
  } else {
    list = [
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
      },
      {
        key: "srv_mixdrop",
        label: "MixDrop",
        badge: "MixDrop VIP HD • Skin Netflix",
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
        key: "srv_vip",
        label: "VIP Player",
        badge: "VIP Player HD • Sem Anúncios",
        buildUrl: (id: string) =>
          `/api/myembed-stream?id=${imdbId || effectiveMovieId || id}&type=movie&cb=${Date.now()}`,
        isMatch: (u: string) => u.includes("/api/vip-proxy-iframe") || u.includes("myembed.biz") || u.includes("playerflix") || u.includes("/api/myembed-stream"),
        name: "VIP Player"
      }
    ];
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
    if (saimoSessionId) params.set('session', saimoSessionId);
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
      // Sem afirmação de áudio no badge estático: dublado/legendado só
      // com prova deste episódio (health/hints via serverBadgeForAudio).
      badge: 'Anime FHD',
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
        const tid = Number(effectiveMovieId || tmdbId || id);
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
    // ── MeusAnimes HD: catálogo SQLite + modo live (Blogger MP4 720p) ──
    // Prioridade PT-BR (dublado primeiro, fallback legendado). Aparece no
    // modal Áudio + Servidor quando o SQLite ou o probe live confirma mídia.
    list.splice(2, 0, {
      key: 'srv_meusanimes',
      label: 'MeusAnimes HD',
      name: 'MeusAnimes',
      badge: 'Anime HD',
      buildUrl: (id: string, s?: number, e?: number) => {
        const params = new URLSearchParams({
          name: anidigitalName,
          type: isSeries ? 'tv' : 'movie',
          audio: 'dub',
          cb: String(Date.now()),
        });
        const tid = Number(effectiveMovieId || tmdbId || id);
        if (Number.isFinite(tid) && tid > 0) params.set('tmdb_id', String(tid));
        if (isSeries) {
          params.set('s', String(s ?? season));
          params.set('e', String(e ?? episode));
        }
        if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 0) {
          params.set('t', String(lastKnownTimeRef.current));
        }
        return '/api/meusanimes-proxy-iframe?' + params;
      },
      isMatch: (u: string) => u.includes('/api/meusanimes-proxy-iframe'),
    });
  }

  const streamberryTitle = title?.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() || '';

  // ── Streamberry: Vidara HD (Lulu removido 2026-12-29, origem fora do ar) (HLS 1080p • Skin Netflix • Sem Anúncios; áudio vem da evidência) ──
  if (streamberryTitle.length >= 2 && !isAnimeMedia) {
    const makeStreamberryBuilder = (provider: 'vidara' | 'lulu') => (id: string, s?: number, e?: number) => {
      const epS = s ?? season ?? 1;
      const epE = e ?? episode ?? 1;
      const params = new URLSearchParams({
        provider,
        id: String(effectiveMovieId || tmdbId || id),
        type: isSeries ? 'tv' : 'movie',
        name: streamberryTitle,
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
        badge: 'Vidara 1080p • Sem Anúncios',
        buildUrl: makeStreamberryBuilder('vidara'),
        isMatch: (u: string) => u.includes('/api/streamberry-proxy-iframe') && u.includes('provider=vidara'),
      }
    );
  }

  // WatchPlay é RESERVA (decisão do Near, 15/12/2026): atrás de todos
  // os provados (Byse/AniDigital/Saimo/MixDrop/StreamTape/Vidara/Lulu/
  // VIP) no seletor e na cascata. Continua elegível com a mesma
  // evidência dos demais — título que só ele tem toca nele, e a troca
  // manual continua respeitada (playbackStartup trata userPreferred).
  list.push({
    key: "srv_watchplay",
    label: "WatchPlayer",
    badge: "WatchPlayer Oficial",
    // Abertura pela rota sanitizada same-origin — exatamente o que o
    // probe de saúde sonda (v2 + /api/watchplayer-stream): filtro PT-BR,
    // fail-fast e skin Netflix. Playlist/segmentos vão pelo proxy HLS
    // da VPS (/api/watch-hls, mesmo egress de quem assinou).
    buildUrl: (id: string, s?: number, e?: number) => {
      if (isSeries) {
        const ep = e ?? episode ?? 1;
        const requestedSeason = s ?? season ?? 1;
        // Episódio absoluto (>50) só vira T1 sem temporada >1 pedida
        // (mesma regra de playerRedirects): S3E60 é real da T3.
        const watchSeason = ep > 50 && requestedSeason <= 1 ? 1 : requestedSeason;
        return `/api/watchplayer-stream?url=${encodeURIComponent(`https://v2.watchplay.shop/tvshow/${id}/${watchSeason}/${ep}`)}`;
      }
      return `/api/watchplayer-stream?url=${encodeURIComponent(`https://v2.watchplay.shop/movie/${imdbId || effectiveMovieId || id}`)}`;
    },
    isMatch: (u: string) => u.includes("/api/watchplayer-stream") || u.includes("/api/watchplay-proxy-iframe") || u.includes("watchplay.shop"),
    name: "WatchPlayer"
  });

  // Aplica blocks dinâmicos vindos do painel admin (Firestore/painel via /api/server-blocks)
  // O admin pode bloquear qualquer server_key pra esse tmdbId (ex: srv_watchplay pra F1).
  if (blockedServerKeys.size > 0) {
    list = list.filter(s => !isBlockedByAdmin(s.key, blockedServerKeys));
  }

  // Aplica a lista negra permanente (hardcoded em src/data/serverBlacklist.ts)
  list = list.filter(s => !isServerBlacklisted(s.key));

  return list;
}
