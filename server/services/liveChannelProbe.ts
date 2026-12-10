interface SignalResult {
  online: boolean;
  statusCode: number;
  error?: string;
  providerDown?: boolean;
  providerName?: string;
}

/** Check alternatives sequentially, stopping at the first usable signal. */
export async function probeChannelServers(
  servers: { url: string; isEmbed?: boolean }[],
  probe: (url: string, timeout: number) => Promise<SignalResult>,
  skipXtream = false
): Promise<SignalResult> {
  let last: SignalResult = { online: false, statusCode: 0, error: 'Sem sinal HLS verificável' };
  let providerFailure: SignalResult | undefined;
  let probed = 0;
  // Base URL para resolver canais externos no servidor
  const BASE_URL = 'https://play-infinity.stream';
  // Padrões de URLs de proxy local que precisam ser resolvidas para HLS real
  const LOCAL_PROXY_PATTERNS = [
    '/api/external-channel',
    '/api/saimo-source',
    '/api/bolodechocolate',
  ];
  function isLocalProxyUrl(url: string): boolean {
    return LOCAL_PROXY_PATTERNS.some(pattern => url.startsWith(pattern));
  }
  async function resolveLocalProxy(url: string): Promise<string> {
    const resolveUrl = `${BASE_URL}${url}${url.includes('?') ? '&' : '?'}format=json`;
    try {
      const res = await fetch(resolveUrl, { method: 'GET', headers: { 'Accept': 'application/json' } });
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.url) {
          return data.url;
        }
      }
    } catch {
      // Se falhar ao resolver, retorna URL original
    }
    return url;
  }
  for (const server of servers) {
    if (!server.url || server.isEmbed) continue;
    if ((skipXtream || providerFailure) && server.url.startsWith('/api/iptv/')) continue;
    probed++;
    try {
      // Para URLs de proxy local, resolve a HLS real antes de testar
      let urlToProbe = server.url;
      if (isLocalProxyUrl(server.url)) {
        urlToProbe = await resolveLocalProxy(server.url);
      }
      last = await probe(urlToProbe, isLocalProxyUrl(urlToProbe) ? 12000 : 7000);
    } catch {
      last = { online: false, statusCode: 0, error: 'Falha ao consultar sinal' };
    }
    if (last.online) return last;
    if (last.providerDown) providerFailure = last;
  }
  // Canal 100% embed (MinhaTela e provedores de iframe): não existe playlist
  // HLS nossa para sondar — o player de terceiros gerencia o sinal dentro do
  // iframe (mesma semântica do LivePlayerModal: embed = online por definição).
  // Sem isso, o Sentinela acusaria "fora do ar" em canal que nunca foi testável.
  if (probed === 0 && servers.length > 0) {
    return { online: true, statusCode: 0, error: 'Embed (sem probe HLS)' };
  }
  return providerFailure || last;
}
