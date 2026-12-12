/**
 * Rotas de suporte ao player Nixplay e Native Player (MP4)
 */
import { Router } from "express";
import { isNixplayAvailable, loadNixplayCatalog, resolveNixplaySeriesId } from "../services/nixplayCatalog";
import { isPrivateOrLocalHost } from "../utils/helpers";
import { RedirectBlockedError, fetchWithValidatedRedirects } from "../utils/httpSecurity";
import { requireAdminAuth } from "../middlewares/requireAdminAuth";

const router = Router();

// ---------------------------------------------------------------------------
// Allowlist Anti-SSRF dos endpoints de proxy/resolução (relatório #8):
// /api/nixplay-proxy e /api/nixplay-resolve fetchavam QUALQUER URL recebida
// na query (verificado em produção: streamavam a resposta de
// http://127.0.0.1:3000/api/health — proxy aberto + oráculo de rede interna).
// Agora o hostname precisa estar na allowlist E passar pela validação
// anti-SSRF com resolução DNS ativa (isPrivateOrLocalHost).
const NIXPLAY_PROXY_ALLOWED_HOSTS = [
  "nixplay.lat",          // origem Xtream: player_api + arquivos .mp4
  "r2.dev",               // buckets públicos do Cloudflare R2 (pub-<hash>.r2.dev)
  "workers.dev",          // "Worker de reprodução" do Nixplay (Cloudflare Workers)
  "cloudflarestream.com", // entrega via Cloudflare Stream
  // Extensão sem redeploy caso o provedor rotacione a CDN:
  // NIXPLAY_PROXY_EXTRA_HOSTS=cdn1.exemplo.com.br,cdn2.exemplo.com.br
  ...(process.env.NIXPLAY_PROXY_EXTRA_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
];

function isAllowedNixplayProxyHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return NIXPLAY_PROXY_ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith("." + allowed));
}

/**
 * Normaliza o `episodes` do get_series_info (Xtream) em temporadas ordenadas.
 * Formatos reais: dict { "0": [...], "1": [...], "2": [...] } (chave =
 * temporada, 0 = especiais) ou, raramente, array único com campo `season`
 * em cada episódio. Dentro da temporada, ordena por
 * episode_num/episode_number quando o campo existe (a ordem do upstream
 * nem sempre é a ordem de exibição); sem o campo, preserva a ordem dada.
 */
export function normalizeNixplaySeasons(episodesData: any): Array<{ season: number; episodes: any[] }> {
  const bySeason = new Map<number, any[]>();
  const push = (season: number, eps: any[]) => {
    if (!Number.isInteger(season) || season < 0 || !Array.isArray(eps)) return;
    const list = bySeason.get(season) || [];
    list.push(...eps);
    bySeason.set(season, list);
  };
  if (Array.isArray(episodesData)) {
    const hasSeasonField = episodesData.some((ep: any) => Number.isInteger(Number(ep?.season)));
    if (hasSeasonField) {
      for (const ep of episodesData) push(Number(ep?.season), [ep]);
    } else {
      push(1, episodesData);
    }
  } else if (episodesData && typeof episodesData === "object") {
    for (const key of Object.keys(episodesData)) push(Number(key), episodesData[key]);
  }
  const epOrder = (ep: any): number => {
    const n = Number(ep?.episode_num ?? ep?.episode_number ?? ep?.ep_num);
    return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
  };
  return [...bySeason.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season, episodes]) => ({
      season,
      episodes: episodes
        .map((ep: any, i: number) => ({ ep, i }))
        .sort((a, b) => (epOrder(a.ep) - epOrder(b.ep)) || (a.i - b.i))
        .map((x) => x.ep),
    }));
}

/**
 * Resolve (season, episode) do TMDB para o episódio certo do Nixplay.
 *
 * O TMDB numera reiniciando por temporada (S2E1 = 1º ep da S2), mas alguns
 * animes chegam com numeração contínua (S2E63 = 63º ep global, ex. HxH).
 * Heurística, nesta ordem:
 *  1. season=0 → especiais da temporada 0 do Nixplay (nunca vira S1).
 *  2. Se a temporada pedida existe no Nixplay e o episódio cabe nela
 *     (episode <= nº de eps daquela temporada) → numeração que reinicia:
 *     pega o episode-ésimo daquela temporada. É o caso S2E1.
 *  3. Senão, se episode cabe no total (sem especiais) → numeração contínua:
 *     pega o episode-ésimo global. Cobre S1E62 com Nixplay dividido em
 *     várias temporadas e o anime contínuo S2E63.
 * Ambiguidade residual (sem dados do TMDB aqui, impossível distinguir):
 * temporada do TMDB mais longa que a do Nixplay com splits diferentes
 * (ex. TMDB S2E30, Nixplay S2 com 12 eps) cai no ramo contínuo. Preferimos
 * preservar o comportamento antigo nesse caso a inventar um offset.
 * Retorna null quando não há episódio correspondente (nunca chuta outro).
 */
export function resolveNixplayEpisode(
  episodesData: any,
  season: number,
  episode: number
): { episode: any; globalEp: number; totalEpisodes: number } | null {
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) return null;
  const seasons = normalizeNixplaySeasons(episodesData);
  const totalEpisodes = seasons.reduce((sum, s) => sum + s.episodes.length, 0);
  if (totalEpisodes === 0) return null;

  if (season === 0) {
    const specials = seasons.find((s) => s.season === 0);
    if (!specials || episode > specials.episodes.length) return null;
    return { episode: specials.episodes[episode - 1], globalEp: episode, totalEpisodes };
  }

  const regular = seasons.filter((s) => s.season >= 1);
  const totalRegular = regular.reduce((sum, s) => sum + s.episodes.length, 0);
  const target = regular.find((s) => s.season === season);

  if (target && episode <= target.episodes.length) {
    const offset = regular
      .filter((s) => s.season < season)
      .reduce((sum, s) => sum + s.episodes.length, 0);
    return { episode: target.episodes[episode - 1], globalEp: offset + episode, totalEpisodes };
  }

  if (episode <= totalRegular) {
    const flat = regular.flatMap((s) => s.episodes);
    return { episode: flat[episode - 1], globalEp: episode, totalEpisodes };
  }

  return null;
}

// Verifica se um filme/série existe no Nixplay e retorna o series_id correto
// (necessário porque para algumas séries, series_id != tmdb_id, ex: HxH)
router.get("/api/nixplay-check", async (req, res) => {
  // Provedor Nixplay suspenso: credenciais upstream desativadas (HTTP 401 Disabled).
  return res.json({ available: false });
});

// Resolve o redirect do Nixplay server-side e retorna a URL assinada do R2 para o player
router.get("/api/nixplay-resolve", async (req, res) => {
  const nixUrl = req.query.url as string;
  if (!nixUrl) return res.status(400).json({ error: "Missing url" });

  // Anti-SSRF (relatório #8): a resolução só aceita a própria origem Nixplay.
  // Antes, o endpoint fetchava qualquer host e devolvia status/Location de
  // serviços internos (oráculo cego de rede, confirmado em produção com
  // http://127.0.0.1:3000/api/health). O único caller legítimo (iframe do
  // /api/native-player) só chama com URLs nixplay.lat (needsResolve).
  let parsedInput: URL;
  try {
    parsedInput = new URL(String(nixUrl));
  } catch {
    return res.status(400).json({ error: "Formato de URL inválido." });
  }
  const inputHost = parsedInput.hostname.toLowerCase();
  if (parsedInput.protocol !== "http:" && parsedInput.protocol !== "https:") {
    return res.status(400).json({ error: "Protocolo inválido. Apenas HTTP e HTTPS são permitidos." });
  }
  if (inputHost !== "nixplay.lat" && !inputHost.endsWith(".nixplay.lat")) {
    return res.status(403).json({ error: `Domínio '${inputHost}' não autorizado na resolução.` });
  }
  if (await isPrivateOrLocalHost(inputHost)) {
    return res.status(403).json({ error: "Acesso a endereço IP privado ou interno bloqueado por segurança (Anti-SSRF)." });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const upstream = await fetch(nixUrl, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": "https://nixplay.lat/",
        "Origin": "https://nixplay.lat",
        "Connection": "keep-alive",
      },
    });

    clearTimeout(timeout);

    const location = upstream.headers.get("location");

    if ((upstream.status === 302 || upstream.status === 301) && location) {
      return res.json({ url: location });
    }

    if (upstream.ok) {
      return res.json({ url: nixUrl });
    }

    return res.status(upstream.status).json({ error: `Nixplay retornou ${upstream.status}` });
  } catch (err: any) {
    console.error("[nixplay-resolve] Erro:", err?.message);
    return res.status(502).json({ error: err?.message || "Erro ao resolver URL" });
  }
});

// NOVO: Resolve o episode ID correto do Nixplay dado seriesId + season + episode (do TMDB)
// Necessário porque TMDB e Nixplay usam estruturas de temporada DIFERENTES.
// Ex: HxH TMDB S1 tem 62 eps, mas Nixplay tem 6 temporadas (26+12+20+17+61+12=148).
// Este endpoint faz o "flatten" dos episódios do Nixplay e encontra o ID correto.
// Cache em memória pra não re-fetchar get_series_info toda vez.
const nixplayEpisodeCache = new Map<string, { episodesData: any; fetchedAt: number }>();
const NIXPLAY_CACHE_TTL = 6 * 60 * 60 * 1000; // 6h

router.get("/api/nixplay-episode-id", async (req, res) => {
  const seriesId = req.query.seriesId as string;
  // season=0 (especiais) é válido — `parseInt(...) || 1` o convertia em S1
  // e tocava o episódio errado. Ausente = S1E1 (legado); inválido = 400.
  const season = req.query.season === undefined ? 1 : Number(req.query.season);
  const episode = req.query.episode === undefined ? 1 : Number(req.query.episode);
  if (!seriesId) return res.status(400).json({ error: "Missing seriesId" });
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) {
    return res.status(400).json({ error: "season/episode inválidos" });
  }

  try {
    // Busca (ou usa cache) do get_series_info. O mapeamento TMDB→Nixplay
    // (reinicia por temporada vs. contínuo de anime) é resolveNixplayEpisode.
    let cached = nixplayEpisodeCache.get(seriesId);
    if (!cached || (Date.now() - cached.fetchedAt > NIXPLAY_CACHE_TTL)) {
      const infoUrl = `https://nixplay.lat/player_api.php?username=testelogado-vods&password=GwXanZ3Dj&action=get_series_info&series_id=${seriesId}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      const response = await fetch(infoUrl, { signal: controller.signal });
      clearTimeout(timeout);
      if (!response.ok) {
        return res.status(502).json({ error: `Nixplay API retornou ${response.status}` });
      }
      const data = await response.json();
      // Guarda o episodes cru (dict por temporada): achatar aqui perdia a
      // fronteira de temporada e fazia S2E1 cair no 1º ep da S1.
      cached = { episodesData: data.episodes || {}, fetchedAt: Date.now() };
      nixplayEpisodeCache.set(seriesId, cached);
    }

    const resolved = resolveNixplayEpisode(cached.episodesData, season, episode);
    if (!resolved) {
      const totalEpisodes = normalizeNixplaySeasons(cached.episodesData)
        .reduce((sum, s) => sum + s.episodes.length, 0);
      return res.status(404).json({
        error: `Episódio S${season}E${episode} não encontrado (série tem ${totalEpisodes} eps)`,
        totalEpisodes,
      });
    }

    const ep = resolved.episode;
    const epId = ep.id || ep.episode_id;
    if (!epId) {
      return res.status(404).json({ error: "ID do episódio não encontrado" });
    }

    // Monta a URL do Nixplay
    const nixUrl = `https://nixplay.lat/series/testelogado-vods/GwXanZ3Dj/${epId}.mp4`;

    // Resolve o redirect pra pegar a URL final assinada
    const resolveController = new AbortController();
    const resolveTimeout = setTimeout(() => resolveController.abort(), 8000);
    const upstream = await fetch(nixUrl, {
      method: "GET",
      redirect: "manual",
      signal: resolveController.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": "https://nixplay.lat/",
        "Origin": "https://nixplay.lat",
        "Connection": "keep-alive",
      },
    });
    clearTimeout(resolveTimeout);

    let finalUrl = nixUrl;
    if ((upstream.status === 302 || upstream.status === 301) && upstream.headers.get("location")) {
      finalUrl = upstream.headers.get("location")!;
    }

    return res.json({
      success: true,
      episodeId: epId,
      nixplayUrl: nixUrl,
      videoUrl: finalUrl,
      totalEpisodes: resolved.totalEpisodes,
    });
  } catch (err: any) {
    console.error("[nixplay-episode-id] Erro:", err?.message);
    return res.status(500).json({ error: err?.message || "Erro interno" });
  }
});

// Página bridge genérica para tocar arquivos .mp4 cru (ex: Nixplay) e emitir eventos para a skin
router.get("/api/native-player", async (req, res) => {
  let videoUrl = req.query.url as string;
  if (!videoUrl) return res.status(400).send("Missing url parameter");

  // NOVO: Se a URL é do Nixplay (series), resolve o episode ID correto.
  // Necessário porque TMDB e Nixplay usam estruturas de temporada diferentes.
  // Ex: HxH TMDB S1 E27 → URL original: 46298001027 (não existe, S1 só tem 26 eps)
  //     → endpoint resolve pra: 46298002001 (S2 E1 do Nixplay, que é o 27º ep global)
  if (videoUrl.includes("nixplay.lat/series/")) {
    try {
      // Extrai seriesId, season e episode da URL
      // URL pattern: https://nixplay.lat/series/testelogado-vods/GwXanZ3Dj/<seriesId><SSS><EEE>.mp4
      const match = videoUrl.match(/\/(\d+)\.mp4$/);
      if (match) {
        const fullId = match[1];
        // Os últimos 6 dígitos são SSS + EEE (3+3)
        const seriesId = fullId.slice(0, -6);
        const seasonStr = fullId.slice(-6, -3);
        const episodeStr = fullId.slice(-3);
        const tmdbSeason = parseInt(seasonStr, 10);
        const tmdbEpisode = parseInt(episodeStr, 10);

        // Usa o cache pra achar o episódio correto
        let cached = nixplayEpisodeCache.get(seriesId);
        if (!cached || (Date.now() - cached.fetchedAt > NIXPLAY_CACHE_TTL)) {
          const infoUrl = `https://nixplay.lat/player_api.php?username=testelogado-vods&password=GwXanZ3Dj&action=get_series_info&series_id=${seriesId}`;
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 15000);
          const response = await fetch(infoUrl, { signal: controller.signal });
          clearTimeout(timeout);
          if (response.ok) {
            const data = await response.json();
            cached = { episodesData: data.episodes || {}, fetchedAt: Date.now() };
            nixplayEpisodeCache.set(seriesId, cached);
          }
        }

        if (cached) {
          // Mesmo mapeamento do /api/nixplay-episode-id: S2E1 é o 1º ep da
          // S2 (não o 1º global); anime contínuo S2E63 segue global.
          const resolved = resolveNixplayEpisode(cached.episodesData, tmdbSeason, tmdbEpisode);
          if (resolved) {
            const correctId = resolved.episode.id || resolved.episode.episode_id;
            if (correctId) {
              // Substitui a URL com o ID correto
              videoUrl = `https://nixplay.lat/series/testelogado-vods/GwXanZ3Dj/${correctId}.mp4`;
              console.log(`[nixplay] Episódio remapeado: TMDB S${tmdbSeason}E${tmdbEpisode} → Nixplay ID ${correctId} (ep global ${resolved.globalEp})`);
            }
          }
        }
      }
    } catch (e) {
      // Se falha, usa a URL original (pode funcionar para séries onde tmdb_id == series_id)
      console.warn("[nixplay] Erro ao remapear episódio, usando URL original:", e);
    }
  }

  const encodedUrl = encodeURIComponent(videoUrl);

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    * { margin:0; padding:0; box-sizing:border-box; } 
    html,body { width:100%; height:100%; background:#000; overflow:hidden; } 
    video { width:100%; height:100%; object-fit:contain; background:#000; outline:none; }
    #loader { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:#000; }
    .spinner { width: 50px; height: 50px; border: 4px solid rgba(255,255,255,0.1); border-left-color: #E50914; border-radius: 50%; animation: spin 1s linear infinite; }
    @keyframes spin { 100% { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div id="loader"><div class="spinner"></div></div>
  <video id="native-video" playsinline autoplay></video>
  <script>
    var video = document.getElementById('native-video');
    var loader = document.getElementById('loader');

    function sendStatus() {
      if (!video) return;
      window.parent.postMessage({
        type: 'WATCHPLAY_STATUS',
        data: {
          currentTime: video.currentTime || 0,
          duration: video.duration || 0,
          paused: video.paused,
          muted: video.muted,
          volume: video.volume,
          buffered: video.buffered && video.buffered.length > 0 ? (video.buffered.end(video.buffered.length - 1) / Math.max(video.duration || 1, 1)) * 100 : 0,
          readyState: video.readyState
        }
      }, '*');
    }

    function initVideo(src) {
      loader.style.display = 'none';
      video.src = src;
      video.addEventListener('play', sendStatus);
      video.addEventListener('pause', sendStatus);
      video.addEventListener('timeupdate', sendStatus);
      video.addEventListener('durationchange', sendStatus);
      video.addEventListener('volumechange', sendStatus);
      video.addEventListener('progress', sendStatus);
      video.addEventListener('seeking', sendStatus);
      video.addEventListener('seeked', sendStatus);
      video.addEventListener('error', function() {
        window.parent.postMessage({ type: 'WATCHPLAY_ERROR', reason: 'native_src_error' }, '*');
      });
      setInterval(sendStatus, 1000);
      sendStatus();
    }

    var rawUrl = decodeURIComponent('${encodedUrl}');
    var needsResolve = rawUrl.indexOf('nixplay.lat') !== -1;

    function applyNixProxy(url) {
      if (!url) return url;
      if (url.indexOf('/api/nixplay-proxy') !== -1) return url;
      if (url.indexOf('http') === 0 && (url.indexOf('nixplay') !== -1 || url.indexOf('r2') !== -1 || url.indexOf('cloudflare') !== -1)) {
        return '/api/nixplay-proxy?url=' + encodeURIComponent(url);
      }
      return url;
    }

    if (needsResolve) {
      fetch('/api/nixplay-resolve?url=' + encodeURIComponent(rawUrl))
        .then(function(r) { return r.json(); })
        .then(function(data) { initVideo(applyNixProxy(data.url || rawUrl)); })
        .catch(function() { initVideo(applyNixProxy(rawUrl)); });
    } else {
      initVideo(applyNixProxy(rawUrl));
    }
    window.addEventListener('message', function(e) {
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                      if (!vid) vid = document.querySelector('video');
                      if (vid) {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (e.data.url) {
                              var track = document.createElement('track');
                              track.id = 'playinfinity-subtitle';
                              track.kind = 'captions';
                              track.label = e.data.label || 'Português (Brasil)';
                              track.srclang = 'pt-BR';
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

      if (!video) return;
      var cmd = e.data;
      if (!cmd || !cmd.type) return;
      try {
        if (cmd.type === 'PLAY' || cmd.type === 'play') {
          video.play().then(sendStatus).catch(function(){
            video.muted = true;
            video.play().then(function(){
              try { window.parent.postMessage({ type: 'WATCHPLAY_AUTOPLAY_MUTED' }, '*'); } catch(e){}
              sendStatus();
            }).catch(function(){ sendStatus(); });
          });
        }
        else if (cmd.type === 'PAUSE' || cmd.type === 'pause') {
          video.pause();
        }
        else if (cmd.type === 'TOGGLE_PLAY' || cmd.type === 'togglePlay') {
          if (video.paused) { video.play().catch(function(){}); } else { video.pause(); }
        }
        else if (cmd.type === 'SEEK' || cmd.type === 'seek' || cmd.type === 'SEEK_ABSOLUTE' || cmd.type === 'SEEK_RELATIVE') {
          var target = typeof cmd.time === 'number' ? cmd.time : cmd.targetTime;
          if (typeof target !== 'number' && typeof cmd.seconds === 'number') {
            target = (video.currentTime || 0) + cmd.seconds;
          }
          if (typeof target === 'number' && !isNaN(target)) {
            video.currentTime = Math.max(0, Math.min(target, (video.duration || 99999)));
          }
        }
        else if (cmd.type === 'SKIP_INTRO') {
          var sec = Number(cmd.seconds) || 85;
          video.currentTime = Math.max(0, Math.min((video.currentTime || 0) + sec, (video.duration || 99999) - 5));
        }
        else if (cmd.type === 'SET_PLAYBACK_RATE' || cmd.type === 'setPlaybackRate') {
          video.playbackRate = Number(cmd.rate) || 1;
        }
        else if (cmd.type === 'SET_VOLUME' && typeof cmd.volume === 'number') {
          video.volume = Math.max(0, Math.min(1, cmd.volume));
          video.muted = (cmd.volume === 0);
        }
        else if (cmd.type === 'setMuted' || cmd.type === 'SET_MUTED') {
          video.muted = !!cmd.muted;
        }
        else if (cmd.type === 'REQUEST_NIXPLAY_STATS') {
          if (typeof window.nixplayStats === 'function') window.nixplayStats();
        }
        sendStatus();
      } catch(err) {}
    });

    // ========================================================
    // TELEMETRIA NIXPLAY: DETECTOR DE ENGASGOS, BUFFER E FRAMES
    // ========================================================
    var stallStart = 0;
    var totalStalls = 0;
    var totalStallDuration = 0;

    function getBufferAhead() {
      if (!video || !video.buffered || video.buffered.length === 0) return 0;
      var cur = video.currentTime || 0;
      for (var i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= cur && cur <= video.buffered.end(i)) {
          return +(video.buffered.end(i) - cur).toFixed(2);
        }
      }
      return 0;
    }

    function getQualityStats() {
      if (video && typeof video.getVideoPlaybackQuality === 'function') {
        try {
          var q = video.getVideoPlaybackQuality();
          return {
            totalFrames: q.totalVideoFrames || 0,
            droppedFrames: q.droppedVideoFrames || 0,
            corruptedFrames: q.corruptedVideoFrames || 0
          };
        } catch(e) {}
      }
      return null;
    }

    function reportStall(reason) {
      if (!video || video.paused || video.ended) return;
      var now = Date.now();
      if (stallStart === 0) {
        stallStart = now;
        totalStalls++;
      }
      var duration = +((now - stallStart) / 1000).toFixed(2);
      var bufferSec = getBufferAhead();
      var q = getQualityStats();

      window.parent.postMessage({
        type: 'NIXPLAY_TELEMETRY_EVENT',
        event: 'stall',
        reason: reason,
        duration: duration,
        bufferAhead: bufferSec,
        currentTime: +(video.currentTime || 0).toFixed(1),
        src: video.currentSrc || video.src || '',
        videoWidth: video.videoWidth || 0,
        videoHeight: video.videoHeight || 0,
        networkState: video.networkState,
        readyState: video.readyState,
        quality: q,
        totalStalls: totalStalls
      }, '*');
    }

    function clearStall() {
      if (stallStart > 0) {
        var duration = +((Date.now() - stallStart) / 1000).toFixed(2);
        totalStallDuration += duration;
        window.parent.postMessage({
          type: 'NIXPLAY_TELEMETRY_EVENT',
          event: 'recovered',
          stallDuration: duration,
          bufferAhead: getBufferAhead(),
          currentTime: +(video.currentTime || 0).toFixed(1)
        }, '*');
        stallStart = 0;
      }
    }

    video.addEventListener('waiting', function() { reportStall('waiting (buffer esgotado)'); });
    video.addEventListener('stalled', function() { reportStall('stalled (CDN parou de responder dados)'); });
    video.addEventListener('playing', clearStall);
    video.addEventListener('canplay', clearStall);

    // Watchdog de congelamento de tela (detecta quando o vídeo trava sem evento waiting nativo)
    var lastCheckedTime = 0;
    var lastCheckWallTime = Date.now();
    var frozenTicks = 0;
    setInterval(function() {
      if (!video || video.paused || video.ended || video.seeking) {
        lastCheckedTime = video ? video.currentTime : 0;
        lastCheckWallTime = Date.now();
        frozenTicks = 0;
        return;
      }
      var now = Date.now();
      var wallDelta = (now - lastCheckWallTime) / 1000;
      var timeDelta = (video.currentTime || 0) - lastCheckedTime;
      lastCheckedTime = video.currentTime || 0;
      lastCheckWallTime = now;

      // Se passou ~0.7s no relógio real e o vídeo andou menos de 0.05s
      if (wallDelta >= 0.7 && timeDelta < 0.05) {
        frozenTicks++;
        if (frozenTicks >= 2) {
          reportStall('frame_freeze (áudio/vídeo congelado)');
        }
        if (frozenTicks === 3) {
          try {
            video.currentTime = Math.max(0, (video.currentTime || 0) + 0.01);
            video.play().catch(function(){});
          } catch(e){}
        } else if (frozenTicks === 6) {
          try {
            video.currentTime = Math.max(0, (video.currentTime || 0) - 0.2);
            video.play().catch(function(){});
          } catch(e){}
        } else if (frozenTicks >= 10) {
          try {
            window.parent.postMessage({ type: 'WATCHPLAY_ERROR', reason: 'frame_freeze_unrecoverable' }, '*');
          } catch(e){}
        }
      } else {
        if (frozenTicks >= 2) clearStall();
        frozenTicks = 0;
      }
    }, 600);

    // Comando sob demanda no console: window.nixplayStats()
    window.nixplayStats = function() {
      var q = getQualityStats();
      var stats = {
        'Tempo Atual': +(video.currentTime || 0).toFixed(2) + 's',
        'Duração': +(video.duration || 0).toFixed(2) + 's',
        'Pausado': video.paused,
        'Buffer à Frente': getBufferAhead() + 's',
        'Resolução': (video.videoWidth || 0) + 'x' + (video.videoHeight || 0),
        'Estado de Rede': ['EMPTY (0)', 'IDLE (1)', 'LOADING (2)', 'NO_SOURCE (3)'][video.networkState] || video.networkState,
        'Ready State': ['HAVE_NOTHING (0)', 'HAVE_METADATA (1)', 'HAVE_CURRENT_DATA (2)', 'HAVE_FUTURE_DATA (3)', 'HAVE_ENOUGH_DATA (4)'][video.readyState] || video.readyState,
        'Engasgos Detectados': totalStalls,
        'Tempo Total Travado': +(totalStallDuration).toFixed(2) + 's',
        'Perda de Quadros': q ? (q.droppedFrames + ' drops / ' + q.totalFrames + ' frames total (' + (q.totalFrames ? ((q.droppedFrames / q.totalFrames) * 100).toFixed(2) : 0) + '%)') : 'N/A',
        'URL da Fonte CDN': video.currentSrc || video.src
      };
      console.log('%c[NixPlay Telemetria] 📊 RELATÓRIO DO STREAMING', 'background:#1e293b;color:#38bdf8;font-weight:bold;padding:4px 8px;border-radius:4px;');
      console.table(stats);
      return stats;
    };
  </script>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(html);
});

// Proxy de streaming seguro para Nixplay (evita quedas de conexão do Cloudflare R2 / Nixplay CDN)
router.get("/api/nixplay-proxy", async (req, res) => {
  try {
    const targetUrl = String(req.query.url || "").trim();
    if (!targetUrl) {
      return res.status(400).send("URL de mídia inválida.");
    }

    // Anti-SSRF + allowlist de hostname (relatório #8): este endpoint era um
    // proxy ABERTO — fetchava qualquer URL (inclusive interna) e streamava a
    // resposta de volta (confirmado em produção lendo o loopback). Hostnames
    // válidos: origem Nixplay e CDNs Cloudflare (R2/Workers/Stream) para onde
    // o redirect de reprodução aponta; hosts privados são barrados SEM fetch.
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(targetUrl);
    } catch {
      return res.status(400).send("URL de mídia inválida.");
    }
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      return res.status(400).send("URL de mídia inválida.");
    }
    if (!isAllowedNixplayProxyHost(parsedTarget.hostname)) {
      return res.status(403).send(`Domínio '${parsedTarget.hostname}' não autorizado no proxy de mídia.`);
    }
    if (await isPrivateOrLocalHost(parsedTarget.hostname)) {
      return res.status(403).send("Acesso a endereço IP privado ou interno bloqueado por segurança (Anti-SSRF).");
    }

    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept": "*/*",
      "Accept-Encoding": "identity",
      "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
      "Referer": "https://nixplay.lat/",
      "Origin": "https://nixplay.lat",
      "Connection": "keep-alive",
    };

    if (req.headers.range) {
      headers["Range"] = req.headers.range as string;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    req.on("close", () => controller.abort());

    const upstream = await fetchWithValidatedRedirects(targetUrl, {
      signal: controller.signal,
      headers,
      maxRedirects: 4,
      checkPrivateHost: isPrivateOrLocalHost,
      validateUrl: (u) => isAllowedNixplayProxyHost(u.hostname),
    });
    clearTimeout(timeoutId);

    res.status(upstream.status);

    for (const [key, value] of upstream.headers.entries()) {
      const lk = key.toLowerCase();
      if (lk === "content-length") continue;
      if (["content-type", "content-range", "accept-ranges"].includes(lk)) {
        res.setHeader(key, value);
      }
    }
    res.setHeader("Access-Control-Allow-Origin", "*");

    if (!upstream.body) {
      return res.end();
    }

    const { Readable } = await import("stream");
    // @ts-ignore
    const source = Readable.fromWeb(upstream.body);
    let sourceFailed = false;
    source.on("error", () => {
      if (sourceFailed || res.writableEnded) return;
      sourceFailed = true;
      controller.abort();
      if (upstream.status === 206) res.destroy();
      else res.end();
    });
    source.pipe(res);

    res.on("close", () => controller.abort());
    res.on("error", () => controller.abort());
  } catch (err: any) {
    if (err instanceof RedirectBlockedError) {
      if (!res.headersSent) return res.status(err.statusCode).send(err.message);
      return;
    }
    if ((err as any)?.name === "AbortError") {
      if (!res.headersSent) res.end();
      return;
    }
    console.error("[nixplay-proxy] Erro:", err);
    if (!res.headersSent) res.status(500).send("Erro no proxy do Nixplay");
    else res.destroy();
  }
});

// Endpoint de TESTE pra validar Cloudflare Worker.
// (relatório #8) Era público e devolvia o CORPO de qualquer URL (sample de
// 500 chars) — inclusive interna: SSRF full-read confirmado em produção
// lendo o /api/health do loopback. Agora exige autenticação admin, como o
// restante das ferramentas de diagnóstico do painel.
router.get("/api/proxy-test", requireAdminAuth, async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const targetUrl = String(req.query.url || "").trim();
  if (!targetUrl) {
    return res.status(400).json({ error: "Parâmetro 'url' é obrigatório" });
  }

  const workerProxyUrl = process.env.WORKER_PROXY_URL;
  const useWorker = !!workerProxyUrl;

  const fetchUrl = useWorker
    ? `${workerProxyUrl}?url=${encodeURIComponent(targetUrl)}`
    : targetUrl;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    const upstream = await fetch(fetchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    const body = await upstream.text();
    const isCFBlocked = body.includes('Attention Required') || body.includes('Just a moment');
    const titleMatch = body.match(/<title>([^<]+)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : null;

    return res.json({
      target_url: targetUrl,
      via_worker: useWorker,
      worker_url: workerProxyUrl || null,
      status: upstream.status,
      body_size: body.length,
      title,
      cloudflare_blocked: isCFBlocked,
      sample: body.substring(0, 500),
    });
  } catch (err: any) {
    return res.status(502).json({
      error: 'Erro ao fetchar URL',
      detail: err.message,
      target_url: targetUrl,
      via_worker: useWorker,
    });
  }
});

export default router;

