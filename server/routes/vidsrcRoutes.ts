/**
 * Vidsrc Routes — Stream URL decifrado + proxy de segmentos com CORS
 *
 * Arquitetura:
 * 1. /api/vidsrc-stream?tmdb=X&season=Y&episode=Z
 *    - vs_src.php → cloudorchestranova → playerUrl → streamBase
 *    - API + &stream_urls → encrypted stream_urls + WASM URL
 *    - WASM decrypt → 3 m3u8 URLs
 *    - generate.php → token (VPS IP)
 *    - Fetch master.m3u8 → rewrite URLs to go through proxy
 *    - Return rewritten m3u8 (hls.js loads this)
 *
 * 2. /api/vidsrc-proxy?url=BASE64
 *    - Generic proxy for comityofcognomen.site
 *    - If m3u8: rewrite URLs inside to also go through proxy
 *    - If segment: proxy bytes with CORS * + Range support
 *    - All requests use VPS IP (token IP-bound to VPS)
 */
import { Router } from "express";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";

const router = Router();
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Origin, Accept, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
};

// Whitelist dinâmica de domínios que o proxy pode acessar
const allowedHostsSet = new Set<string>([
  "comityofcognomen.site",
  "data.vidsrc.sh",
  "vidsrc.sh",
  "cloudorchestranova.com",
]);

function isAllowedVidsrcHost(hostname: string): boolean {
  if (allowedHostsSet.has(hostname)) return true;
  // Bloqueia IPs privados/locais (anti-SSRF)
  if (
    hostname === "localhost" ||
    hostname.startsWith("127.") ||
    hostname.startsWith("10.") ||
    hostname.startsWith("192.168.") ||
    hostname.startsWith("172.16.") ||
    hostname.startsWith("169.254.")
  ) {
    return false;
  }
  // Permite domínios de streaming da infraestrutura do vidsrc
  return (
    hostname.endsWith(".site") ||
    hostname.endsWith(".space") ||
    hostname.endsWith(".online") ||
    hostname.endsWith(".top") ||
    hostname.endsWith(".sh") ||
    hostname.endsWith("cloudorchestranova.com") ||
    hostname.endsWith("vidsrc.sh")
  );
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ===== Cache em memória (5 min) =====
const streamCache = new Map<string, { m3u8: string; expires: number }>();
const STREAM_CACHE_TTL = 5 * 60 * 1000;

// ===== Cache de Tokens de Autorização por Origin (evita erro 429 Too Many Requests) =====
const tokenCache = new Map<string, { token: string; expires: number }>();

async function getOriginToken(origin: string): Promise<string> {
  const cached = tokenCache.get(origin);
  if (cached && cached.expires > Date.now()) {
    return cached.token;
  }

  // Tenta obter novo token com retry e tratamento de 429
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await fetch(`${origin}/generate.php`, { signal: AbortSignal.timeout(15000),
        headers: { "User-Agent": UA },
      });
      const text = (await resp.text()).trim();

      if (resp.ok && text.startsWith("eyJ")) {
        // JWT válido — cacheia por 2 horas (expiração real do token é 4h)
        tokenCache.set(origin, {
          token: text,
          expires: Date.now() + 2 * 60 * 60 * 1000,
        });
        return text;
      }

      if (resp.status === 429 && cached?.token) {
        console.warn(`[vidsrc] 429 Too Many Requests em ${origin}/generate.php. Reutilizando token em cache.`);
        return cached.token;
      }
    } catch (err: any) {
      console.warn(`[vidsrc] Falha ao obter token de ${origin} (tentativa ${attempt}):`, err.message);
    }

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  if (cached?.token) {
    return cached.token;
  }

  throw new Error(`Falha ao obter token de autorização de ${origin}`);
}

// ===== Função: cadeia completa de decrypt =====
async function getRewrittenM3u8(tmdb: string, season: string, episode: string): Promise<string> {
  const cacheKey = `${tmdb}:${season}:${episode}`;
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.m3u8;

  // 1. vs_src.php
  const r1 = await fetch(`https://vidsrc.sh/vs_src.php?type=tv&id=${tmdb}&season=${season}&episode=${episode}`, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" } });
  const d1 = await r1.json();
  const cloudUrl = d1.src;

  // 2. cloudorchestranova shell → playerUrl
  const r2 = await fetch(cloudUrl, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" } });
  const h2 = await r2.text();
  const pm = h2.match(/"playerUrl":"([^"]+)"/);
  if (!pm) throw new Error("playerUrl not found");
  const playerUrl = "https://cloudorchestranova.com" + pm[1].replace(/\\u0026/g, "&");

  // 3. player page → streamBase (PRECISA de Referer do cloudUrl!)
  const r3 = await fetch(playerUrl, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: cloudUrl } });
  const h3 = await r3.text();
  const sbm = h3.match(/"streamBase":"([^"]+)"/);
  if (!sbm) throw new Error("streamBase not found");
  const streamBase = sbm[1].replace(/\\u0026/g, "&");

  // 4. API + &stream_urls → encrypted + WASM
  const streamApiUrl = `${streamBase}&season=${season}&episode=${episode}&stream_urls`;
  const r4 = await fetch(streamApiUrl, { signal: AbortSignal.timeout(15000),
    headers: { "User-Agent": UA, Accept: "application/json" },
  });
  const d4 = await r4.json();
  if (!d4.data?.stream_urls || !d4.vs?.wasm_url) throw new Error("no stream_urls");

  // 5. WASM decrypt
  const enc = Buffer.from(d4.data.stream_urls, "base64");
  const wasmResp = await fetch(d4.vs.wasm_url, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA } });
  const wasmBuf = await wasmResp.arrayBuffer();
  const mod = await WebAssembly.compile(wasmBuf);
  const inst = await WebAssembly.instantiate(mod, {});
  const ptr = (inst.exports as any).alloc(enc.length);
  new Uint8Array((inst.exports as any).memory.buffer, ptr, enc.length).set(enc);
  const outLen = (inst.exports as any).decrypt(ptr, enc.length);
  const txt = new TextDecoder().decode(
    new Uint8Array((inst.exports as any).memory.buffer, ptr + 12, outLen)
  );
  const urls = txt.split("\n").filter((s) => s.trim());
  if (!urls.length) throw new Error("no decrypted URLs");

  // Registra os hosts descriptografados na whitelist dinâmica
  for (const u of urls) {
    try {
      allowedHostsSet.add(new URL(u).hostname);
    } catch {}
  }

  // 6. Token com cache e proteção anti-429
  const origin = new URL(urls[0]).origin;
  const token = await getOriginToken(origin);

  // 7. Fetch master.m3u8 (VPS IP + token)
  const masterUrl = urls[0] + (urls[0].includes("?") ? "&" : "?") + "token=" + token;
  const r5 = await fetch(masterUrl, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": UA, Referer: "https://cloudorchestranova.com/" } });
  const masterM3u8 = await r5.text();

  // 8. Rewrite m3u8 — todas URLs apontam pra /api/vidsrc-proxy
  const baseUrl = new URL(masterUrl);
  const rewritten = rewriteM3u8(masterM3u8, baseUrl.origin, token);

  // Cache
  streamCache.set(cacheKey, { m3u8: rewritten, expires: Date.now() + STREAM_CACHE_TTL });
  console.log(`[vidsrc] OK: tmdb=${tmdb} s${season}e${episode} → ${urls.length} URLs, token OK`);

  return rewritten;
}

// ===== Rewrite m3u8: troca URLs internas por proxy URLs =====
function rewriteM3u8(m3u8Text: string, origin: string, token: string): string {
  const lines = m3u8Text.split("\n");
  const result: string[] = [];

  for (let line of lines) {
    line = line.trim();
    if (!line) {
      result.push(line);
      continue;
    }
    if (line.startsWith("#")) {
      const rewrittenTag = line.replace(/URI="([^"]+)"/gi, (_m, uri) => {
        let fullUri: string;
        if (uri.startsWith("http")) {
          fullUri = uri;
        } else if (uri.startsWith("/")) {
          fullUri = origin + uri;
        } else {
          fullUri = origin + "/" + uri;
        }
        if (!fullUri.includes("token=") && token) {
          fullUri += (fullUri.includes("?") ? "&" : "?") + "token=" + token;
        }
        return `URI="/api/vidsrc-proxy?url=${encodeURIComponent(Buffer.from(fullUri).toString("base64"))}"`;
      });
      result.push(rewrittenTag);
      continue;
    }

    // É uma URL — pode ser relativa ou absoluta
    let fullUrl: string;
    if (line.startsWith("http")) {
      fullUrl = line;
    } else if (line.startsWith("/")) {
      fullUrl = origin + line;
    } else {
      fullUrl = origin + "/" + line;
    }

    // Garantir que tem token
    if (!fullUrl.includes("token=") && token) {
      fullUrl += (fullUrl.includes("?") ? "&" : "?") + "token=" + token;
    }

    // Rewrite pra proxy
    const proxyUrl = `/api/vidsrc-proxy?url=${encodeURIComponent(Buffer.from(fullUrl).toString("base64"))}`;
    result.push(proxyUrl);
  }

  return result.join("\n");
}

// ===== Endpoint: stream m3u8 reescrita =====
router.get("/api/vidsrc-stream", async (req, res) => {
  try {
    res.setHeader(CORS["Access-Control-Allow-Origin"] as string, "*");
    const tmdb = (req.query.tmdb as string) || "126027";
    const season = (req.query.season as string) || "1";
    let episode = (req.query.episode as string) || "1";

  if (parseInt(episode) > 50) {
    try {
      const tmdbRes = await fetch(
        `https://api.themoviedb.org/3/tv/${tmdb}/season/${season}?api_key=${process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY}&language=pt-BR`,
        { signal: AbortSignal.timeout(8000) }
      );
      const tmdbData = await tmdbRes.json();
      if (tmdbData.episodes) {
        const idx = tmdbData.episodes.findIndex((ep: any) => ep.episode_number === parseInt(episode));
        if (idx >= 0) episode = String(idx + 1);
      }
    } catch(err) {}
  }

    console.log(`[vidsrc-stream] tmdb=${tmdb} s${season}e${episode}`);
    const m3u8 = await getRewrittenM3u8(tmdb, season, episode);

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    return res.send(m3u8);
  } catch (err: any) {
    console.error("[vidsrc-stream] Error:", err.message);
    return res.status(502).json({ error: err.message });
  }
});

// ===== Endpoint: proxy de sub-playlists e segmentos =====
router.get("/api/vidsrc-proxy", async (req, res) => {
  try {
    const encodedUrl = req.query.url as string;
    if (!encodedUrl) return res.status(400).json({ error: "url parameter required" });

    const targetUrl = Buffer.from(encodedUrl, "base64").toString("utf-8");
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return res.status(400).json({ error: "invalid url" });
    }

    // Whitelist check
    if (!isAllowedVidsrcHost(parsed.hostname)) {
      console.warn(`[vidsrc-proxy] Host não permitido: ${parsed.hostname}`);
      return res.status(403).json({ error: "host not allowed" });
    }

    // Headers pra upstream
    const headers: Record<string, string> = {
      "User-Agent": UA,
      Referer: "https://cloudorchestranova.com/",
    };

    // Range support (pra seek/scrubber)
    if (req.headers.range) {
      headers["Range"] = req.headers.range as string;
    }

    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = (ms: number) => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => controller.abort(), ms);
    };
    armTimeout(15000);
    req.once("close", () => { clearTimeout(timeoutId); controller.abort(); });

    const upstream = await fetch(targetUrl, { signal: controller.signal, headers });
    if (!upstream.ok && upstream.status !== 206) {
      clearTimeout(timeoutId);
      return res.status(upstream.status).json({ error: `upstream ${upstream.status}` });
    }

    const contentType = upstream.headers.get("content-type") || "";

    // CORS
    for (const [k, v] of Object.entries(CORS)) {
      res.setHeader(k, v);
    }

    // Pass through content headers (sem content-length para evitar ERR_CONTENT_LENGTH_MISMATCH em cortes de conexão)
    for (const h of ["content-type", "content-range", "accept-ranges"]) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }

    // Se for m3u8 (playlist), rewrite URLs
    if (contentType.includes("mpegurl") || contentType.includes("m3u8") || targetUrl.includes(".m3u8")) {
      armTimeout(12000);
      const text = await upstream.text();
      clearTimeout(timeoutId);
      // Extrair origin da URL alvo
      const origin = parsed.protocol + "//" + parsed.host;
      // Extrair token da URL
      const token = parsed.searchParams.get("token") || "";
      const rewritten = rewriteM3u8(text, origin, token);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      return res.send(rewritten);
    }

    // Senão: segmento binário — proxy streaming direto sem alocar todo o arquivo na RAM da VPS
    res.status(upstream.status);
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("X-Accel-Buffering", "no");
    if (!upstream.headers.get("content-type")) {
      res.setHeader("Content-Type", "video/mp2t");
    }
    if (!upstream.body) {
      clearTimeout(timeoutId);
      return res.end();
    }
    const { Readable } = await import("stream");
    const source = Readable.fromWeb(upstream.body as any);
    let sourceFailed = false;
    const clearIdle = () => clearTimeout(timeoutId);
    const armIdle = () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        controller.abort();
        try { source.destroy(); } catch {}
        try { res.destroy(); } catch {}
      }, 15000);
    };
    armIdle();
    source.on("data", armIdle);
    source.once("end", clearIdle);
    source.on("error", () => {
      clearIdle();
      if (sourceFailed || res.writableEnded) return;
      sourceFailed = true;
      controller.abort();
      if (upstream.status === 206) res.destroy();
      else res.end();
    });
    res.once("finish", clearIdle);
    res.once("close", () => { clearIdle(); controller.abort(); try { source.destroy(); } catch {} });
    res.once("error", () => { clearIdle(); controller.abort(); });
    return source.pipe(res);
  } catch (err: any) {
    console.error("[vidsrc-proxy] Error:", err.message);
    return res.status(502).json({ error: err.message });
  }
});

// ===== Endpoint: player HTML (iframe + hls.js + postMessage) =====
// Mesmo padrão do /api/native-player: NetflixPlayerSkin comunica via postMessage
router.get("/api/vidsrc-player", async (req, res) => {
  const tmdb = (req.query.tmdb as string) || "126027";
  const season = (req.query.season as string) || "1";
  let episode = (req.query.episode as string) || "1";

  if (parseInt(episode) > 50) {
    try {
      const tmdbRes = await fetch(
        `https://api.themoviedb.org/3/tv/${tmdb}/season/${season}?api_key=${process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY}&language=pt-BR`,
        { signal: AbortSignal.timeout(8000) }
      );
      const tmdbData = await tmdbRes.json();
      if (tmdbData.episodes) {
        const idx = tmdbData.episodes.findIndex((ep: any) => ep.episode_number === parseInt(episode));
        if (idx >= 0) episode = String(idx + 1);
      }
    } catch(err) {}
  }

  const rawT = Number(req.query.t);
  const initialTime = Number.isFinite(rawT) && rawT > 0 ? rawT : 0;
  const streamUrl = `/api/vidsrc-stream?tmdb=${tmdb}&season=${season}&episode=${episode}`;

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<meta name="referrer" content="no-referrer">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  html,body { width:100%; height:100%; background:#000; overflow:hidden; }
  video { width:100%; height:100%; object-fit:contain; background:#000; outline:none; }
  #loader { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:#000; }
  .spinner { width:50px; height:50px; border:4px solid rgba(255,255,255,0.1); border-left-color:#E50914; border-radius:50%; animation:spin 1s linear infinite; }
  @keyframes spin { 100% { transform:rotate(360deg); } }
</style>
</head>
<body>
<div id="loader"><div class="spinner"></div></div>
<video id="v" playsinline webkit-playsinline></video>
<script src="/api/byse-hls.js"></script>
<script>
var video=document.getElementById('v'),loader=document.getElementById('loader');
var initialSeek=${initialTime};
var appliedInitial=false;
var hls=null;
var seekPending=false;
${buildPlayerAudioNormalizerScript("video")}
function applySeek(){
  if(!appliedInitial && video && video.readyState>=1 && initialSeek>0){
    appliedInitial=true;
    try{ video.currentTime=initialSeek; }catch(e){}
  }
}
function autoPlay(){
  var p=video.play();
  if(p!==undefined){
    p.then(sendStatus).catch(function(){
      video.muted=true;
      video.play().then(function(){
        try{ window.parent.postMessage({type:'WATCHPLAY_AUTOPLAY_MUTED'},'*'); }catch(e){}
        sendStatus();
      }).catch(function(){});
    });
  }
}
function sendStatus(){
  if(!video)return;
  var bufferedEnd=0;
  if(video.buffered&&video.buffered.length>0){
    bufferedEnd=video.buffered.end(video.buffered.length-1);
  }
  window.parent.postMessage({
    type:'WATCHPLAY_STATUS',
    data:{
      currentTime:video.currentTime||0,
      duration:video.duration||0,
      paused:video.paused,
      buffering:(video.readyState<2 && !(video.duration>0) && !(video.currentTime>0)) || (video.readyState<3 && !video.paused),
      muted:video.muted,
      volume:video.volume,
      buffered:bufferedEnd,
      playbackRate:video.playbackRate||1,
      readyState:video.readyState
    }
  },'*');
}
function initHls(url){
  loader.style.display='none';
  video.addEventListener('loadedmetadata',applySeek);
  video.addEventListener('canplay',applySeek);
  video.addEventListener('play',function(){applySeek();sendStatus();});
  video.addEventListener('pause',sendStatus);
  video.addEventListener('timeupdate',sendStatus);
  video.addEventListener('durationchange',sendStatus);
  video.addEventListener('volumechange',sendStatus);
  video.addEventListener('progress',sendStatus);
  video.addEventListener('playing',sendStatus);
  video.addEventListener('waiting',sendStatus);
  video.addEventListener('ended',function(){window.parent.postMessage({type:'WATCHPLAY_VIDEO_ENDED'},'*');});
  video.addEventListener('error',function(){if(hls)return;window.parent.postMessage({type:'WATCHPLAY_ERROR',reason:'video_error'},'*');});
  setInterval(sendStatus,500);

  if(window.Hls&&window.Hls.isSupported()){
    hls=new window.Hls({
      startPosition:initialSeek>0?initialSeek:-1,
      maxBufferLength:60,
      maxMaxBufferLength:120,
      maxBufferHole:0.5,
      maxSeekHole:2,
      nudgeOffset:0.2,
      backBufferLength:90,
      enableWorker:true,
      lowLatencyMode:false
    });
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.MANIFEST_PARSED,function(){
      applySeek();
      autoPlay();
    });
    hls.on(window.Hls.Events.ERROR,function(e,data){
      if(data&&data.fatal){
        if(data.type===window.Hls.ErrorTypes.NETWORK_ERROR){hls.startLoad();}
        else if(data.type===window.Hls.ErrorTypes.MEDIA_ERROR){hls.recoverMediaError();}
        else{window.parent.postMessage({type:'WATCHPLAY_ERROR',reason:'hls_fatal:'+data.type},'*');}
      }
    });
    // Fix audio/video desync após seek
    hls.on(window.Hls.Events.BUFFER_APPENDED,function(){
      if(seekPending){
        seekPending=false;
        try{
          // Sincroniza audio com video após fragmento carregado
          if(hls && hls.startLoad){
            hls.startLoad();
          }
        }catch(e){}
      }
    });
  }else if(video.canPlayType('application/vnd.apple.mpegurl')){
    video.src=url;
    video.addEventListener('loadedmetadata',function(){
      applySeek();
      autoPlay();
    });
  }
}
initHls('${streamUrl}');

// Receber comandos da NetflixPlayerSkin
window.addEventListener('message',function(e){
  if (e.source !== window.parent) return;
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

  if(!video)return;
  var cmd=e.data;
  if(!cmd||!cmd.type)return;
  try{
    if(cmd.type==='PLAY'||cmd.type==='play'){autoPlay();}
    else if(cmd.type==='PAUSE'||cmd.type==='pause'){video.pause();sendStatus();}
    else if(cmd.type==='TOGGLE_PLAY'||cmd.type==='togglePlay'){
      if(video.paused){
        var p=video.play();
        if(p!==undefined){
          p.then(sendStatus).catch(function(){
            video.muted=true;
            video.play().then(sendStatus).catch(function(){});
          });
        }
      }else{
        video.pause();
        sendStatus();
      }
    }
    else if(cmd.type==='SEEK'||cmd.type==='seek'||cmd.type==='SEEK_ABSOLUTE'||cmd.type==='SEEK_RELATIVE'){
      var target=typeof cmd.time==='number'?cmd.time:cmd.targetTime;
      if(typeof target!=='number'&&typeof cmd.seconds==='number'){target=(video.currentTime||0)+cmd.seconds;}
      if(typeof target==='number'&&!isNaN(target)){
        seekPending=true;
        if(video.readyState>=1){
          video.currentTime=Math.max(0,Math.min(target,(video.duration||99999)));
          if(hls){hls.startLoad();}
          sendStatus();
        }else{
          initialSeek=Math.max(0,target);
          appliedInitial=false;
        }
      }
    }
    else if(cmd.type==='SKIP_INTRO'){
      var sec=Number(cmd.seconds)||85;
      seekPending=true;
      video.currentTime=Math.max(0,Math.min((video.currentTime||0)+sec,(video.duration||99999)-5));
      if(hls){hls.startLoad();}
    }
    else if(cmd.type==='SET_PLAYBACK_RATE'||cmd.type==='setPlaybackRate'){
      video.playbackRate=Number(cmd.rate)||1;
    }
    else if(cmd.type==='SET_VOLUME'&&typeof cmd.volume==='number'){video.volume=Math.max(0,Math.min(1,cmd.volume));video.muted=(cmd.volume===0);}
    else if(cmd.type==='setMuted'||cmd.type==='SET_MUTED'){video.muted=!!cmd.muted;}
    else if(cmd.type==='REQUEST_STATUS'){sendStatus();return;}
    sendStatus();
  }catch(err){}
});
</script>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.send(html);
});

// Cache de verificação de temporada no vidsrc (TTL 30 min)
const vidsrcSeasonCache = new Map<string, { ok: boolean; timestamp: number }>();
const VIDSRC_SEASON_TTL = 30 * 60 * 1000;

export async function checkVidsrcSeason(
  tmdb: string | number,
  season: string | number
): Promise<boolean> {
  const key = `${tmdb}:${season}`;
  const cached = vidsrcSeasonCache.get(key);
  if (cached && Date.now() - cached.timestamp < VIDSRC_SEASON_TTL) {
    return cached.ok;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);

    const r1 = await fetch(
      `https://vidsrc.sh/vs_src.php?type=tv&id=${tmdb}&season=${season}&episode=1`,
      {
        headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" },
        signal: controller.signal,
      }
    );
    const d1 = await r1.json();
    if (!d1.src) {
      clearTimeout(timeout);
      vidsrcSeasonCache.set(key, { ok: false, timestamp: Date.now() });
      return false;
    }

    const r2 = await fetch(d1.src, {
      headers: { "User-Agent": UA, Referer: "https://vidsrc.sh/" },
      signal: controller.signal,
    });
    const h2 = await r2.text();
    const pm = h2.match(/"playerUrl":"([^"]+)"/);
    if (!pm) {
      clearTimeout(timeout);
      vidsrcSeasonCache.set(key, { ok: false, timestamp: Date.now() });
      return false;
    }
    const playerUrl = "https://cloudorchestranova.com" + pm[1].replace(/\\u0026/g, "&");

    const r3 = await fetch(playerUrl, {
      headers: { "User-Agent": UA, Referer: d1.src },
      signal: controller.signal,
    });
    const h3 = await r3.text();
    const sbm = h3.match(/"streamBase":"([^"]+)"/);
    if (!sbm) {
      clearTimeout(timeout);
      vidsrcSeasonCache.set(key, { ok: false, timestamp: Date.now() });
      return false;
    }
    const streamBase = sbm[1].replace(/\\u0026/g, "&");

    const streamApiUrl = `${streamBase}&season=${season}&episode=1&stream_urls`;
    const r4 = await fetch(streamApiUrl, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const d4 = await r4.json();
    const hasStreams = Boolean(d4.data?.stream_urls);

    vidsrcSeasonCache.set(key, { ok: hasStreams, timestamp: Date.now() });
    return hasStreams;
  } catch {
    return false;
  }
}

export default router;

