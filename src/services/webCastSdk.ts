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
  if (/^\/api\/(streamberry-hls|anidigital-stream|meusanimes-stream|byse-stream|saimo-stream|streamtape-stream|md-proxy|live-stream-proxy|external-channel|saimo-source|iptv|saimo-hls-segment|anime\/hls-proxy)(\/|$)/.test(path)) return true;
  // CDN com token na query e sem extensão conhecida: aceita se a query
  // denuncia o formato; página embed (watchplay etc.) não tem isso.
  const q = parsed.search.toLowerCase();
  return q.includes('.m3u8') || q.includes('.mp4');
}

/**
 * ContentType pelo formato REAL da URL, ou null quando não dá pra
 * provar (página HTML/embed, extensão desconhecida, wrapper). Live
 * NÃO é sinônimo de HLS: canal .mp4/.ts rotulado mpegURL não toca na
 * TV (item 23). Quem chama valida com validateCastMediaUrl() antes
 * de mandar pro receiver — null aqui nunca vira rótulo inventado lá.
 */
export function classifyCastContentType(url: string): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url, 'https://play-infinity.stream');
  } catch {
    return null;
  }
  if (!/^https?:$/.test(parsed.protocol)) return null;
  const path = parsed.pathname.toLowerCase();
  // Wrapper HTML / página embed NUNCA é mídia, mesmo com .m3u8 na query.
  if (/^\/api\/(watchplayer-stream|myembed-stream|md-stream|vixsrc-stream|anime-stream|embed-player|native-player)(\/|$)/.test(path)) return null;
  if (/^\/api\/[a-z0-9/-]*-(proxy-iframe|lookup|resolve)(\/|$)/.test(path)) return null;
  if (/\.(html?|php|aspx?|jsp|asp)$/.test(path)) return null;
  // Segmento explícito das rotas proxy que reescrevem playlist
  // (live-stream-proxy e anime/hls-proxy): o servidor marca segmento
  // com is_segment=true e manifesto com is_manifest=true, sempre com
  // tok= opaco no live (a URL interna não aparece). "kind=segment"
  // nunca foi emitido nem lido pelo servidor — reconhecer só ele
  // deixava o segmento real sem tipo e a sonda decidia no escuro.
  // Interna visível (url=) com tipo provado vence o rótulo genérico:
  // is_segment também cobre init fMP4/chave/legenda aninhados, que
  // não são MP2T; sem interna legível, segmento de mídia = MP2T.
  if (/^\/api\/(live-stream-proxy|anime\/hls-proxy)(\/|$)/.test(path)
      && parsed.searchParams.get('is_segment') === 'true') {
    const inner = parsed.searchParams.get('url');
    return (inner ? classifyCastContentType(inner) : null) ?? 'video/mp2t';
  }
  // Rotas proxy cujo topo (a URL que vai pro MediaInfo) é manifesto
  // HLS, mesmo sem ".m3u8" no path: o streamberry-hls do find-cast-source
  // carrega o m3u8 codificado em u=...&sig= e caía em video/mp4 — a TV
  // tentava tocar playlist como MP4. Segmentos aninhados dessas rotas
  // quem busca é o receiver a partir da playlist, sem este rótulo.
  if (/^\/api\/(streamberry-hls|anidigital-stream|byse-stream|anime\/hls-proxy|external-channel|saimo-source|iptv)(\/|$)/.test(path)) return 'application/x-mpegURL';
  if (/^\/api\/live-stream-proxy(\/|$)/.test(path)) {
    // Variante/sub-playlist reescrita pelo servidor: is_manifest=true
    // é prova de manifesto mesmo com tok= opaco (sem url= legível).
    if (parsed.searchParams.get('is_manifest') === 'true') return 'application/x-mpegURL';
    // O tipo real é o da URL interna proxied: canal .mp4/.ts atrás do
    // proxy não vira HLS só por passar pelo proxy. Interna sem tipo
    // provado (tok= opaco de topo, sem marca) = null: o chamador
    // sonda os primeiros bytes ou recusa, nunca inventa o rótulo.
    const inner = parsed.searchParams.get('url');
    return inner ? classifyCastContentType(inner) : null;
  }
  // saimo-stream serve HLS ou MP4 conforme prefer= (default HLS-first).
  // Parâmetro exato: substring casava "prefer=mp4" dentro de outro valor.
  if (/^\/api\/saimo-stream(\/|$)/.test(path)) {
    return (parsed.searchParams.get('prefer') || '').toLowerCase() === 'mp4'
      ? 'video/mp4'
      : 'application/x-mpegURL';
  }
  // Proxies de arquivo MP4 do próprio app (topo é o arquivo, não playlist).
  if (/^\/api\/(md-proxy|streamtape-stream|meusanimes-stream)(\/|$)/.test(path)) return 'video/mp4';
  if (/\.m3u8$/.test(path)) return 'application/x-mpegURL';
  if (/\.webm$/.test(path)) return 'video/webm';
  if (/\.ts$/.test(path)) return 'video/mp2t';
  if (/\.(mp4|mov|m4v)$/.test(path)) return 'video/mp4';
  // Manifesto codificado na query (u=https%3A%2F%2F...%2Fmaster.m3u8%3Ftoken
  // ou ...m3u8&sig=): o ".m3u8" não é seguido de ?/# no texto cru.
  if (/\.m3u8(?:[?&#]|%3f|%26|$)/i.test(url)) return 'application/x-mpegURL';
  if (/\.webm(?:[?&#]|%3f|%26|$)/i.test(url)) return 'video/webm';
  if (/\.ts(?:[?&#]|%3f|%26|$)/i.test(url)) return 'video/mp2t';
  if (/\.mp4(?:[?&#]|%3f|%26|$)/i.test(url)) return 'video/mp4';
  return null;
}

export type CastMediaValidation =
  | { ok: true; contentType: string }
  | { ok: false; reason: 'empty' | 'not-direct' | 'html' | 'unknown-type' };

/**
 * Validação pré-receiver (VOD e Live): URL absoluta http(s), mídia
 * direta provada e contentType real. HTML/embed e tipo desconhecido
 * são recusados aqui — a TV não recebe página rotulada de vídeo.
 * Tipo desconhecido pode ser sondado pelo chamador (probe de bytes)
 * antes de recusar de vez; HTML não tem sonda que salve.
 */
export function validateCastMediaUrl(url: string, isLive: boolean): CastMediaValidation {
  if (!url) return { ok: false, reason: 'empty' };
  let parsed: URL;
  try {
    parsed = new URL(url, 'https://play-infinity.stream');
  } catch {
    return { ok: false, reason: 'not-direct' };
  }
  if (!/^https?:$/.test(parsed.protocol)) return { ok: false, reason: 'not-direct' };
  const path = parsed.pathname.toLowerCase();
  if (/\.(html?|php|aspx?|jsp|asp)$/.test(path)) return { ok: false, reason: 'html' };
  if (!isLive && !isDirectCastUrl(url)) return { ok: false, reason: 'not-direct' };
  if (isLive && /^\/api\/(watchplayer-stream|myembed-stream|md-stream|vixsrc-stream|anime-stream|embed-player|native-player)(\/|$)/.test(path)) {
    return { ok: false, reason: 'not-direct' };
  }
  const contentType = classifyCastContentType(url);
  if (!contentType) return { ok: false, reason: 'unknown-type' };
  return { ok: true, contentType };
}

/**
 * Classifica a resposta de uma sonda de bytes (URL sem extensão
 * conhecida): manifesto HLS, HTML disfarçado ou content-type de
 * mídia. Sem prova = null, nunca chute.
 */
export function classifyCastProbe(contentTypeHeader: string | null, bodyStart: string): string | null {
  const body = String(bodyStart || '').replace(/^﻿/, '').trimStart();
  if (/^#EXTM3U\b/.test(body)) return 'application/x-mpegURL';
  if (/^<!doctype\s+html|^<html[\s>]/i.test(body)) return null;
  const ct = String(contentTypeHeader || '').toLowerCase().split(';')[0].trim();
  if (ct === 'application/x-mpegurl' || ct === 'application/vnd.apple.mpegurl') return 'application/x-mpegURL';
  if (ct === 'video/mp4' || ct === 'video/webm' || ct === 'video/mp2t') return ct;
  if (ct === 'text/html' || ct === 'application/xhtml+xml') return null;
  return null;
}

/**
 * Posição vinda do receiver (web getEstimatedTime / nativo
 * MEDIA_UPDATE.currentTime), validada ANTES de converter:
 * Number(null) e Number("") são 0 finito e sobrescreviam a posição
 * conhecida com 0:00 num update sem posição — a recuperação então
 * recarregava do início. Sem posição provada = null (quem chama
 * mantém a anterior); 0 de verdade (número ou "0") continua 0.
 */
export function parseCastReceiverTimeSec(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  return null;
}

/**
 * Primeiros bytes do corpo de uma sonda, com teto duro: lê via
 * reader só até maxBytes e cancela o resto. O caminho antigo
 * (await res.text() e slice depois) baixava o stream inteiro p/ a
 * RAM quando o upstream ignorava o Range — canal contínuo só
 * parava no timeout. Sem reader não lê o corpo (nada de text()/
 * arrayBuffer() sem teto): quem chama classifica só pelo header.
 * O cancelamento por AbortController do chamador segue valendo:
 * abort durante o read rejeita aqui e propaga.
 */
export async function readCastProbeBodyStart(
  res: Response,
  maxBytes: number = 1024,
): Promise<string> {
  const reader = typeof res.body?.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const room = maxBytes - total;
      const slice = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    // Já temos o bastante (ou deu erro/abort): corta o download em
    // vez de deixar o upstream mandando stream p/ ninguém. Sem
    // await: ack de cancelamento lento não segura a sonda.
    try { void reader.cancel().catch(() => {}); } catch { /* corpo já encerrado */ }
    try { reader.releaseLock(); } catch { /* lock já liberado */ }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * ContentType p/ MediaInfo. Fluxos reais validam antes
 * (validateCastMediaUrl) e só chamam com tipo provado; o fallback
 * final existe só p/ compatibilidade de chamador antigo e não deve
 * ser alcançado com URL não validada.
 */
export function castContentType(url: string, isLive: boolean): string {
  return classifyCastContentType(url) ?? (isLive ? 'application/x-mpegURL' : 'video/mp4');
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

/**
 * Legenda externa utilizável pelo receiver: URL http(s) que a TV
 * consegue buscar sozinha (arquivo .vtt ou a rota /api/subtitle-file,
 * que serve VTT com CORS). blob:/data:/file: só existem neste
 * aparelho — mandar isso pra TV é legenda perdida em silêncio.
 */
export function isUsableCastSubtitleUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url, 'https://play-infinity.stream');
  } catch {
    return false;
  }
  if (!/^https?:$/.test(parsed.protocol)) return false;
  const path = parsed.pathname.toLowerCase();
  return /\.vtt$/.test(path) || /^\/api\/subtitle-file(\/|$)/.test(path);
}

/** Monta o LoadRequest (MediaInfo + metadata + autoplay) para o receiver default. */
export function buildWebCastLoadRequest(opts: {
  url: string;
  isLive: boolean;
  title?: string;
  startTimeSec?: number;
  autoplay?: boolean;
  /** Legenda externa (VTT) p/ ir junto no MediaInfo.tracks. */
  subtitleUrl?: string | null;
  subtitleLanguage?: string;
  /** ContentType já validado/sondado; ausente = classifica da URL. */
  contentType?: string;
}): any {
  const chromeAny = (window as any).chrome;
  const mediaInfo = new chromeAny.cast.media.MediaInfo(
    opts.url,
    opts.contentType || castContentType(opts.url, opts.isLive)
  );
  mediaInfo.streamType = opts.isLive
    ? chromeAny.cast.media.StreamType.LIVE
    : chromeAny.cast.media.StreamType.BUFFERED;
  const metadata = new chromeAny.cast.media.GenericMediaMetadata();
  metadata.title = opts.title || 'Play Infinity';
  mediaInfo.metadata = metadata;
  // Legenda externa vai como track ativa (item 5): sem isto o título
  // legendado tocava na TV sem legenda e ninguém avisava. URL não
  // utilizável NÃO entra (quem chama avisa na UI).
  let activeTrackIds: number[] | null = null;
  if (isUsableCastSubtitleUrl(opts.subtitleUrl)) {
    const track = new chromeAny.cast.media.Track(1, chromeAny.cast.media.TrackType.TEXT);
    track.trackContentId = opts.subtitleUrl;
    track.trackContentType = 'text/vtt';
    track.subtype = chromeAny.cast.media.TextTrackType.SUBTITLES;
    track.language = opts.subtitleLanguage || 'pt-BR';
    track.name = 'Português';
    mediaInfo.tracks = [track];
    activeTrackIds = [1];
  }
  const request = new chromeAny.cast.media.LoadRequest(mediaInfo);
  if (activeTrackIds) request.activeTrackIds = activeTrackIds;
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
 * Evento do plugin nativo (@caprockapps/capacitor-chromecast,
 * conferido no Java instalado) significa fim/desconexão?
 * Eventos REAIS emitidos via notifyListeners: SESSION_STARTED,
 * SESSION_ENDED, SESSION_RESUMED, SESSION_START_FAILED,
 * SESSION_LISTENER, SESSION_UPDATE (onSessionEnd chega aqui com
 * status "stopped"/"disconnected"), RECEIVER_LISTENER, MEDIA_LOAD,
 * MEDIA_UPDATE (playerState/idleReason/currentTime), RECEIVER_MESSAGE.
 * Mídia pausada/buffering NÃO encerra (pausado segura a tela); IDLE
 * só encerra com idleReason FINISHED/CANCELLED — ERROR é tratado
 * pela recuperação (item 6), não como fim silencioso.
 */
export function isNativeCastEndEvent(eventName: string, payload: any): boolean {
  if (eventName === 'SESSION_ENDED') return true;
  if (eventName === 'SESSION_UPDATE') {
    return /^(stopped|disconnected)$/i.test(String(payload?.status || ''));
  }
  if (eventName === 'MEDIA_UPDATE') {
    const playerState = String(payload?.playerState || '');
    const idleReason = String(payload?.idleReason || '');
    return /^idle$/i.test(playerState) && /^(finished|cancelled|canceled)$/i.test(idleReason);
  }
  return false;
}

/** Erro de mídia do receiver nativo (MEDIA_UPDATE IDLE + ERROR). */
export function isNativeCastMediaError(eventName: string, payload: any): boolean {
  return eventName === 'MEDIA_UPDATE'
    && /^idle$/i.test(String(payload?.playerState || ''))
    && /^error$/i.test(String(payload?.idleReason || ''));
}

/**
 * Gate "só o mais recente vale" p/ races de cast (zap/fechar):
 * cada operação captura um token; encerrar invalida todos os
 * pendentes e uma operação velha que termina depois NÃO pode
 * ressuscitar a sessão nem marcar a URL anterior como atual.
 */
export interface LatestOnlyGate {
  begin: () => number;
  isCurrent: (token: number) => boolean;
  invalidate: () => void;
  current: () => number;
}

export function createLatestOnlyGate(): LatestOnlyGate {
  let seq = 0;
  return {
    begin: () => { seq += 1; return seq; },
    isCurrent: (token) => token === seq,
    invalidate: () => { seq += 1; },
    current: () => seq,
  };
}

/** Intent do Web Video Caster (scheme real da URL, fallback p/ loja). */
export function buildWebVideoCasterIntent(absoluteUrl: string): string {
  const castPackage = 'com.instantbits.cast.webvideo';
  const fallbackUrl = `https://play.google.com/store/apps/details?id=${castPackage}`;
  const parsed = new URL(absoluteUrl);
  const intentPath = absoluteUrl.replace(/^https?:\/\//, '');
  const scheme = parsed.protocol.replace(':', '');
  return `intent://${intentPath}#Intent;package=${castPackage};scheme=${scheme};action=android.intent.action.VIEW;type=video/*;S.browser_fallback_url=${encodeURIComponent(fallbackUrl)};end;`;
}

export interface CastDeepLink {
  kind: 'movie' | 'series' | 'live';
  tmdbId?: number;
  season?: number;
  episode?: number;
  liveChannelId?: string;
  title?: string;
}

/**
 * URL do QR/link p/ TV levando ao CONTEÚDO (item 7): a navegação do
 * app é pushState sem mudar a URL, então location.href abria a home
 * na TV. Os parâmetros são o contrato que o App lê ao abrir
 * (parseCastDeepLink) e roteia p/ Detalhes/Live passando pelos
 * gates de plano/kids — nunca autoplay direto sem gate.
 */
export function buildCastQrUrl(origin: string, link: CastDeepLink): string {
  const url = new URL('/', origin);
  url.searchParams.set('cast', '1');
  url.searchParams.set('type', link.kind);
  if (link.tmdbId && Number.isFinite(link.tmdbId)) url.searchParams.set('tmdb', String(Math.trunc(link.tmdbId)));
  if (link.season && Number.isFinite(link.season)) url.searchParams.set('season', String(Math.trunc(link.season)));
  if (link.episode && Number.isFinite(link.episode)) url.searchParams.set('episode', String(Math.trunc(link.episode)));
  if (link.liveChannelId) url.searchParams.set('channel', link.liveChannelId);
  if (link.title) url.searchParams.set('title', link.title);
  return url.href;
}

/** Lê o contrato do QR (lado do App ao abrir na TV). Inválido = null. */
export function parseCastDeepLink(search: string | null | undefined): CastDeepLink | null {
  if (!search) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  } catch {
    return null;
  }
  if (params.get('cast') !== '1') return null;
  const type = params.get('type');
  if (type !== 'movie' && type !== 'series' && type !== 'live') return null;
  const num = (key: string): number | undefined => {
    const raw = params.get(key);
    if (!raw) return undefined;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : undefined;
  };
  const tmdbId = num('tmdb');
  const liveChannelId = params.get('channel') || undefined;
  if (type !== 'live' && !tmdbId) return null;
  if (type === 'live' && !liveChannelId && !params.get('title')) return null;
  return {
    kind: type,
    ...(tmdbId ? { tmdbId } : {}),
    ...(num('season') ? { season: num('season') } : {}),
    ...(num('episode') ? { episode: num('episode') } : {}),
    ...(liveChannelId ? { liveChannelId } : {}),
    ...(params.get('title') ? { title: params.get('title') as string } : {}),
  };
}
