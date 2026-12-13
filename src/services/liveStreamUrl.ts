export interface LiveStreamServerLike {
  url?: string;
  isProxy?: boolean;
  isEmbed?: boolean;
  referer?: string;
  userAgent?: string;
}

export interface LiveStreamUrlDerivation {
  proxyBase: string;
  rawUrl: string;
  isInternalApi: boolean;
  cacheBustSuffix: string;
  streamUrl: string;
  isDashStream: boolean;
  isEmbedStream: boolean;
}

/**
 * Derivação pura da URL atual do stream live, a partir do servidor
 * selecionado, do nonce de reload e da plataforma.
 *
 * Web usa a própria origem; um localhost de build nunca pode chegar aos
 * espectadores. Clientes Capacitor empacotados usam a API pública HTTPS.
 *
 * Referer/User-Agent do canal (import M3U #EXTVLCOPT, catálogo) NÃO são
 * descartados: navegador não deixa setar esses headers, então fonte
 * externa com referer/UA vai obrigatoriamente pelo proxy interno com
 * &referer=/&agente= (parâmetros que o live-stream-proxy já honra e
 * propaga aos segmentos). Rota interna (/api/...) resolve headers no
 * servidor e fica como está.
 */
export function deriveLiveStreamUrl(
  currentServer: LiveStreamServerLike | undefined,
  reloadNonce: number,
  isNativePlatform: boolean,
): LiveStreamUrlDerivation {
  const proxyBase = isNativePlatform ? 'https://play-infinity.stream' : '';
  const serverUrl = currentServer?.url || '';
  const rawUrl = serverUrl.startsWith('/api/external-channel?')
    ? `${serverUrl}&retry=${reloadNonce}&_cb=${reloadNonce}`
    : serverUrl;
  const isInternalApi = rawUrl.startsWith('/api/');
  const needsHeaderProxy =
    !isInternalApi && /^https?:\/\//i.test(rawUrl) && !!(currentServer?.referer || currentServer?.userAgent);
  const useProxy = !!currentServer?.isProxy || needsHeaderProxy;
  const headerParams = useProxy
    ? `${currentServer?.referer ? `&referer=${encodeURIComponent(currentServer.referer)}` : ''}${currentServer?.userAgent ? `&agente=${encodeURIComponent(currentServer.userAgent)}` : ''}`
    : '';
  const cacheBustSuffix = reloadNonce > 0 && rawUrl && !currentServer?.isEmbed && !serverUrl.startsWith('/api/external-channel?')
    ? `${useProxy || rawUrl.includes('?') ? '&' : '?'}_cb=${reloadNonce}`
    : '';
  const streamUrl = useProxy
    ? `${proxyBase}/api/live-stream-proxy?url=${encodeURIComponent(rawUrl)}${headerParams}${cacheBustSuffix}`
    : (isInternalApi ? `${proxyBase}${rawUrl}${cacheBustSuffix}` : rawUrl);

  // Detecta se é stream DASH (bolodechocolate) — usa dash.js em vez de hls.js
  const isDashStream = currentServer?.url?.includes("/api/bolodechocolate") || false;
  const isEmbedStream = currentServer?.isEmbed || false;

  return { proxyBase, rawUrl, isInternalApi, cacheBustSuffix, streamUrl, isDashStream, isEmbedStream };
}
