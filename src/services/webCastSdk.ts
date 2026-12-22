/**
 * Google Cast Framework SDK (sender web) — carregamento tardio e wiring mínimo.
 *
 * Por que lazy (e não <script> no index.html):
 *  - evita o custo do SDK em TODOS os page views do site;
 *  - evita carregar o SDK dentro do WebView do app Android (lá o cast é do
 *    plugin nativo @caprockapps/capacitor-chromecast; o caminho web do
 *    CastModal nem roda quando Capacitor.isNativePlatform() = true);
 *  - Safari/Firefox não suportam o SDK — sem desperdício (no Safari o AirPlay
 *    segue pelo Remote Playback API dentro do CastModal).
 *
 * Receiver: CC1AD845 (Default Media Receiver) — o MESMO que o strings.xml do
 * app Android impõe ao plugin nativo. A TV busca o stream direto da URL; não
 * há registro no Google Cloud e não precisa de receiver customizado para
 * HLS/MP4. Requisito único: site em HTTPS (play-infinity.stream já está).
 */

// Default Media Receiver — mesmo app_id do Android (android/app/src/main/res/values/strings.xml).
import { isSmartTvUserAgent } from '../utils/smartTvKeys';

export const CAST_DEFAULT_RECEIVER_APP_ID = 'CC1AD845';

const CAST_SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';

let sdkPromise: Promise<any> | null = null;
let optionsApplied = false;

/**
 * Chromium real (Chrome/Edge desktop, Chrome Android). CriOS/FxiOS/EdgiOS são
 * WebKit no iOS (o SDK não roda — AirPlay cobre o Safari). Navegador de TV não
 * transmite para TV (o fluxo natural lá é abrir o site direto pelo QR).
 */
export function isChromiumBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/CriOS|FxiOS|EdgiOS/i.test(ua)) return false;
  if (isSmartTvUserAgent(ua)) return false;
  return /Chrome|Chromium|Edg\//.test(ua);
}

/** Instância do CastContext se o SDK já carregou; senão null. */
function getCastContext(): any | null {
  if (typeof window === 'undefined') return null;
  const w = window as any;
  const CastContext = w?.cast?.framework?.CastContext;
  return CastContext ? CastContext.getInstance() : null;
}

function applyOptions(ctx: any): any {
  if (!optionsApplied) {
    try {
      ctx.setOptions({
        receiverApplicationId: CAST_DEFAULT_RECEIVER_APP_ID,
        autoJoinPolicy: 'origin_scoped',
        language: 'pt-BR'
      });
    } catch (e) {
      // setOptions duplicado em versões antigas do SDK — já configurado, segue.
    }
    optionsApplied = true;
  }
  return ctx;
}

/**
 * Carrega o SDK do Cast (uma única vez) e devolve o CastContext configurado.
 * Rejeita se o navegador não tiver Cast disponível, se a carga falhar ou se
 * estourar o timeout — o chamador decide se cai para AirPlay/Presentation.
 */
export function loadCastFramework(): Promise<any> {
  const existing = getCastContext();
  if (existing) return Promise.resolve(applyOptions(existing));
  if (sdkPromise) return sdkPromise;

  sdkPromise = new Promise((resolve, reject) => {
    const w = window as any;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sdkPromise = null;
      reject(new Error('Tempo esgotado ao carregar o transmissor do Cast'));
    }, 12000);

    // O callback global precisa existir ANTES do script entrar no DOM.
    w.__onGCastApiAvailable = (isAvailable: boolean) => {
      if (settled) return;
      const ctx = getCastContext();
      if (!isAvailable || !ctx) {
        settled = true;
        clearTimeout(timer);
        sdkPromise = null;
        reject(new Error('Cast indisponível neste navegador'));
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(applyOptions(ctx));
    };

    const script = document.createElement('script');
    script.src = CAST_SDK_URL;
    script.async = true;
    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sdkPromise = null;
      reject(new Error('Falha ao carregar o transmissor do Cast'));
    };
    document.head.appendChild(script);
  });

  return sdkPromise;
}

/** Cancelamento do seletor nativo do Chrome NÃO é erro (mesma regra do plugin Android). */
export function isCastUserCancel(err: any): boolean {
  const reason = err == null ? '' : String((err && (err.message || err.errorCode)) || err);
  return /cancel/i.test(reason);
}

/**
 * A URL é um stream que a TV consegue buscar direto (não uma página
 * embed)? Quando a resolução falhava, a página do WatchPlay era
 * enviada ao receiver como "video/mp4" e a TV só devolvia erro
 * genérico — melhor barrar antes, com mensagem honesta.
 */
export function isDirectCastUrl(url: string): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url, 'https://play-infinity.stream');
  } catch {
    return false;
  }
  const path = parsed.pathname.toLowerCase();
  // Wrapper HTML / resolve JSON NUNCA é mídia — mesmo com ".mp4"/".m3u8"
  // na query codificada. O sufixo genérico *-stream aceitava justamente
  // os wrappers (watchplayer/myembed/md/vixsrc/anime-stream devolvem
  // página de player) e a TV recebia HTML rotulado como vídeo.
  if (/^\/api\/(watchplayer-stream|myembed-stream|md-stream|vixsrc-stream|anime-stream|embed-player|native-player)(\/|$)/.test(path)) return false;
  if (/^\/api\/[a-z0-9/-]*-(proxy-iframe|lookup|resolve)(\/|$)/.test(path)) return false;
  if (/\.(m3u8|mp4|webm|mov|m4v|ts)$/.test(path)) return true;
  // Proxies same-origin de MÍDIA do próprio app (allowlist explícita,
  // não sufixo: *-stream também é wrapper, ver acima). O md-proxy é A
  // URL que o cast VOD resolve (format=json) e só passava por acidente
  // quando a query codificada continha ".mp4".
  if (/^\/api\/(streamberry-hls|anidigital-stream|byse-stream|saimo-stream|streamtape-stream|md-proxy|live-stream-proxy|external-channel|saimo-source|iptv|saimo-hls-segment|anime\/hls-proxy)(\/|$)/.test(path)) return true;
  // CDN com token na query e sem extensão conhecida: aceita se a query
  // denuncia o formato; página embed (watchplay etc.) não tem isso.
  const q = parsed.search.toLowerCase();
  return q.includes('.m3u8') || q.includes('.mp4');
}

/** ContentType pelo formato real (antes tudo que não era HLS virava mp4). */
export function castContentType(url: string, isLive: boolean): string {
  if (isLive) return 'application/x-mpegURL';
  let path = '';
  let search = '';
  try {
    const parsed = new URL(url, 'https://play-infinity.stream');
    path = parsed.pathname.toLowerCase();
    search = parsed.search.toLowerCase();
  } catch {
    path = String(url || '').toLowerCase();
  }
  // Rotas proxy cujo topo (a URL que vai pro MediaInfo) é manifesto
  // HLS, mesmo sem ".m3u8" no path: o streamberry-hls do find-cast-source
  // carrega o m3u8 codificado em u=...&sig= e caía em video/mp4 — a TV
  // tentava tocar playlist como MP4. Segmentos aninhados dessas rotas
  // quem busca é o receiver a partir da playlist, sem este rótulo.
  if (/^\/api\/(streamberry-hls|anidigital-stream|byse-stream|anime\/hls-proxy|external-channel|saimo-source|iptv)(\/|$)/.test(path)) return 'application/x-mpegURL';
  if (/^\/api\/live-stream-proxy(\/|$)/.test(path)) {
    return search.includes('kind=segment') ? 'video/mp2t' : 'application/x-mpegURL';
  }
  // saimo-stream serve HLS ou MP4 conforme prefer= (default HLS-first).
  if (/^\/api\/saimo-stream(\/|$)/.test(path)) {
    return search.includes('prefer=mp4') ? 'video/mp4' : 'application/x-mpegURL';
  }
  if (/\.m3u8$/.test(path)) return 'application/x-mpegURL';
  if (/\.webm$/.test(path)) return 'video/webm';
  if (/\.ts$/.test(path)) return 'video/mp2t';
  if (/\.(mp4|mov|m4v)$/.test(path)) return 'video/mp4';
  // Manifesto codificado na query (u=https%3A%2F%2F...%2Fmaster.m3u8%3Ftoken
  // ou ...m3u8&sig=): o ".m3u8" não é seguido de ?/# no texto cru.
  if (/\.m3u8(?:[?&#]|%3f|%26|$)/i.test(url)) return 'application/x-mpegURL';
  if (/\.webm(?:[?&#]|%3f|%26|$)/i.test(url)) return 'video/webm';
  if (/\.ts(?:[?&#]|%3f|%26|$)/i.test(url)) return 'video/mp2t';
  return 'video/mp4';
}

/**
 * Posição inicial do cast VOD: explícita (inclusive 0 = do início)
 * vence; salva/atual só retoma se passou do começo e não concluiu
 * (>=95% ou a <30s do fim = concluído, recomeça). Live = 0 sempre.
 */
export function resolveCastStartTime(input: {
  isLive?: boolean;
  explicitStartSec?: number | null;
  currentTimeSec?: number | null;
  durationSec?: number | null;
}): number {
  if (input.isLive) return 0;
  if (typeof input.explicitStartSec === "number" && Number.isFinite(input.explicitStartSec)) {
    return Math.max(0, Math.floor(input.explicitStartSec));
  }
  const current = Number(input.currentTimeSec) || 0;
  const duration = Number(input.durationSec) || 0;
  if (!Number.isFinite(current) || current < 5) return 0;
  if (duration > 0 && (current >= duration * 0.95 || duration - current < 30)) return 0;
  return Math.floor(current);
}

/** Monta o LoadRequest (MediaInfo + metadata + autoplay) para o receiver default. */
export function buildWebCastLoadRequest(opts: { url: string; isLive: boolean; title?: string; startTimeSec?: number; autoplay?: boolean }): any {
  const chromeAny = (window as any).chrome;
  const mediaInfo = new chromeAny.cast.media.MediaInfo(
    opts.url,
    castContentType(opts.url, opts.isLive)
  );
  mediaInfo.streamType = opts.isLive
    ? chromeAny.cast.media.StreamType.LIVE
    : chromeAny.cast.media.StreamType.BUFFERED;
  const metadata = new chromeAny.cast.media.GenericMediaMetadata();
  metadata.title = opts.title || 'Play Infinity';
  mediaInfo.metadata = metadata;
  const request = new chromeAny.cast.media.LoadRequest(mediaInfo);
  // Pausa intencional local não vira autoplay na TV.
  request.autoplay = opts.autoplay !== false;
  // Retomada na TV (antes o cast VOD sempre começava do zero).
  const startTime = resolveCastStartTime({
    isLive: opts.isLive,
    explicitStartSec: typeof opts.startTimeSec === "number" ? opts.startTimeSec : null,
  });
  if (startTime > 0) request.currentTime = startTime;
  return request;
}

/**
 * Evento do plugin nativo de cast significa fim/desconexão?
 * Payload de estado genérico só encerra com marca explícita de
 * fim/desconexão; mídia pausada/buffering NÃO encerra (pausado
 * segura a tela) e IDLE só conta com idleReason de término
 * (FINISHED/CANCELLED/ERROR), nunca sozinho.
 */
export function isNativeCastEndEvent(eventName: string, payload: any): boolean {
  const endName = /session(Ended|Ending|Disconnected)|cast(Ended|Disconnected)|disconnected/i;
  if (endName.test(eventName)) return true;
  const state = String(
    payload?.state || payload?.sessionState || payload?.status || payload?.playerState || '',
  );
  const idleReason = String(payload?.idleReason || payload?.reason || '');
  const finished = /finished|cancelled|canceled|error|interrupted/i.test(idleReason);
  const isIdle = /^idle$/i.test(state);
  if (isIdle) return finished;
  const endedState = /ended|ending|disconnected|no_?session/i.test(state);
  if (endedState) return true;
  const finishedReason = /finished|cancelled|canceled/i.test(String(payload?.idleReason || ''));
  return finishedReason;
}
