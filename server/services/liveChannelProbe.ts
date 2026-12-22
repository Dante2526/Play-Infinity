/**
 * Sondagem justa de canais ao vivo para o Sentinela (Byte).
 *
 * Regras de justiça do probe (letra B do plano Byte/Sentinela):
 *  - Sondar a MESMA forma que o cliente toca: servidor externo com
 *    isProxy/referer/userAgent vai pelo /api/live-stream-proxy com
 *    &referer=/&agente= (mesma derivação de src/services/liveStreamUrl.ts),
 *    nunca direto na CDN com headers fixos; rota interna resolve via
 *    http://127.0.0.1:<PORT> (sem hairpin público) para o alvo que o
 *    redirect do cliente entregaria (proxy assinado com referer/agente
 *    ou CDN direto quando o resolver dispensa proxy).
 *  - Embed é alternativa real do cliente: embed vivo conta como online
 *    (probe injetado pelo Sentinela, mesmo pipeline do /api/embed-player).
 *    Embed negado/inalcançável é inconclusivo (allowlist/snapshot pode
 *    oscilar); só página buscada sem player é prova conclusiva contra ele.
 *  - 401/403/408/429/500/502/503/504 e erro de rede transitório NÃO são
 *    "canal morto": são INCONCLUSIVOS (token girando, anti-bot, geo,
 *    rate-limit ou CDN/gateway oscilando podem responder assim para a
 *    VPS e tocar normalmente no navegador do usuário). Exceção: o 502
 *    AGREGADO do resolver local (/api/external-channel success:false =
 *    todas as fontes sondadas em profundidade, nenhuma utilizável) e o
 *    404 do /api/saimo-source são veredito do nosso próprio resolver,
 *    não status cru de CDN — esses seguem conclusivos, com a dupla
 *    bateria + re-sondagem fora do cache negativo como trava.
 *  - Online exige mídia, não só playlist: lê a playlist com teto
 *    (256 KB), segue variante de master (até 3) e confere chave/init e
 *    um segmento recente (Range de 1 KB) dentro do MESMO deadline —
 *    playlist viva com segmento morto não declara online, sem custo
 *    absurdo (poucos fetches pequenos, para no primeiro que prova).
 *  - Timeouts cobrem o orçamento inteiro da cadeia do proxy: resolver
 *    externo tem deadline de 8s e o /api/live-stream-proxy busca a
 *    playlist upstream com timeout de 8s; sondar com menos que isso
 *    acusava "fora do ar" no meio da cadeia.
 */

export interface SignalResult {
  online: boolean;
  /** true quando nada foi sondado (embed/sem URL) — nem online nem fora do ar. */
  unknown?: boolean;
  /**
   * true quando o sinal não prova morte do canal (401/403/408/429/5xx
   * transitório/timeout/stale/proxy local inacessível). Quem consome
   * NÃO deve contar como falha, NÃO deve zerar streak e NÃO deve gerar
   * alerta a partir disso — e nunca remover o canal por isso.
   */
  inconclusive?: boolean;
  /** Motivo curto do inconclusivo: forbidden|rate-limited|timeout|stale|upstream-502|... */
  reason?: string;
  statusCode: number;
  error?: string;
  /**
   * true quando o resultado é o veredito agregado do resolver local
   * (502 success:false do external-channel / 404 do saimo-source):
   * conclusivo mesmo com status que, vindo cru da CDN, seria
   * transitório. A reclassificação nunca desfaz esse veredito.
   */
  resolverVerdict?: boolean;
  providerDown?: boolean;
  providerName?: string;
}

/** Servidor na forma que o cliente conhece (catálogo mesclado/custom). */
export interface LiveProbeServer {
  name?: string;
  url: string;
  isProxy?: boolean;
  isEmbed?: boolean;
  referer?: string;
  userAgent?: string;
}

/** Orçamentos (ms) — ver cabeçalho. Exportados para testes/documentação. */
export const PROBE_BUDGETS_MS = {
  /** Resolver local (external-channel deadline 8s / saimo-source) + folga. */
  resolveLocalProxy: 10_000,
  /** Playlist via /api/live-stream-proxy (timeout upstream de 8s) + folga. */
  viaLiveStreamProxy: 10_000,
  /** /api/bolodechocolate: fetch upstream de até 15s + checagem do MPD. */
  boloDeChocolate: 20_000,
  /** URL direta de CDN (playlist + segmento no mesmo deadline). */
  direct: 8_000,
} as const;

// Padrões de URLs de proxy local que precisam ser resolvidas para HLS real
const LOCAL_PROXY_PATTERNS = [
  '/api/external-channel',
  '/api/saimo-source',
  '/api/bolodechocolate',
];

export function isLocalProxyUrl(url: string): boolean {
  return LOCAL_PROXY_PATTERNS.some((pattern) => url.startsWith(pattern));
}

/** true para fontes cujo resolver tem cache negativo (45s) + breaker de fonte. */
export function hasResolverNegativeCache(servers: { url: string; isEmbed?: boolean }[]): boolean {
  return servers.some(
    (s) => !s.isEmbed && (s.url.startsWith('/api/external-channel') || s.url.startsWith('/api/saimo-source'))
  );
}

/**
 * Status HTTP que NÃO provam morte: autenticação/token girando (401),
 * anti-bot/geo (403), timeout do gateway/CDN (408/504), rate-limit
 * (429) e erro transitório de upstream/CDN/proxy (500/502/503).
 * Morte conclusiva fica para 404/410, 200 sem playlist/mídia e o
 * veredito agregado do resolver local (ver resolveLocalProxy).
 */
export const INCONCLUSIVE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  401, 403, 408, 429, 500, 502, 503, 504,
]);

function inconclusiveReasonForStatus(status: number): string {
  switch (status) {
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 408: return 'timeout';
    case 429: return 'rate-limited';
    default: return `upstream-${status}`;
  }
}

/**
 * Reclassifica um resultado de sondagem: status transitório de
 * CDN/gateway/proxy e erro de rede (status 0) viram inconclusivos,
 * mesmo que a sonda subjacente os tenha devolvido como morte. É a
 * trava central do item "401/408/502/503 contam como morte": vale
 * para qualquer sonda injetada (direta, proxy, Xtream, DASH).
 * Bloqueio anti-SSRF e canal inválido são conclusivos (o cliente
 * também não toca isso) e não são reclassificados.
 */
export function reclassifySignalResult(result: SignalResult): SignalResult {
  if (
    result.online || result.unknown || result.inconclusive ||
    result.providerDown || result.resolverVerdict
  ) {
    return result;
  }
  if (INCONCLUSIVE_HTTP_STATUSES.has(result.statusCode)) {
    return {
      ...result,
      inconclusive: true,
      reason: inconclusiveReasonForStatus(result.statusCode),
      error: result.error || `HTTP ${result.statusCode} (inconclusivo)`,
    };
  }
  if (result.statusCode === 0) {
    const message = result.error || '';
    if (/bloqueado|inv[aá]lid/i.test(message)) return result;
    return {
      ...result,
      inconclusive: true,
      reason: /timeout/i.test(message) ? 'timeout' : 'network',
      error: message || 'Erro de rede (inconclusivo)',
    };
  }
  return result;
}

/**
 * URL na forma que o cliente toca (espelho de deriveLiveStreamUrl):
 * externo http(s) com isProxy ou referer/userAgent vai pelo proxy
 * interno com &referer=/&agente=; rota interna e direto sem headers
 * ficam como estão. Sondar a CDN crua com headers fixos acusava morte
 * de canal que só toca via proxy (e vice-versa).
 */
export function clientFormProbeUrl(server: LiveProbeServer): string {
  const url = server.url || '';
  const isInternalApi = url.startsWith('/api/');
  const needsHeaderProxy =
    !isInternalApi && /^https?:\/\//i.test(url) && !!(server.referer || server.userAgent);
  const useProxy = !!server.isProxy || needsHeaderProxy;
  if (!useProxy || isInternalApi || !/^https?:\/\//i.test(url)) return url;
  const headerParams =
    `${server.referer ? `&referer=${encodeURIComponent(server.referer)}` : ''}` +
    `${server.userAgent ? `&agente=${encodeURIComponent(server.userAgent)}` : ''}`;
  return `/api/live-stream-proxy?url=${encodeURIComponent(url)}${headerParams}`;
}

export interface ChannelSourceInfo {
  /** Chave estável de agrupamento (fonte/base do canal). */
  key: string;
  /** Rótulo humano para o painel ("Saimo (catálogo externo)", host, ...). */
  label: string;
}

/**
 * Fonte/base de um canal a partir do servidor titular (primeiro não-embed).
 * É a chave de agrupamento dos alertas no painel: 70 canais Saimo mortos
 * viram 1 item expansível, não 70 alertas individuais.
 */
export function channelSourceInfo(
  servers: { url: string; isEmbed?: boolean }[] | undefined | null
): ChannelSourceInfo {
  const titular = (servers || []).find((s) => s.url && !s.isEmbed) || (servers || [])[0];
  const url = titular?.url || '';
  if (!url) return { key: 'sem-fonte', label: 'Sem fonte' };
  if (url.startsWith('/api/saimo-source')) return { key: 'saimo', label: 'Saimo (fonte dinâmica)' };
  if (url.startsWith('/api/external-channel')) return { key: 'saimo-externo', label: 'Saimo (catálogo externo)' };
  if (url.startsWith('/api/bolodechocolate')) return { key: 'bolodechocolate', label: 'BoloDeChocolate (DASH)' };
  if (url.startsWith('/api/iptv/')) return { key: 'xtream', label: 'Xtream' };
  if (url.startsWith('/api/live-stream-proxy')) return { key: 'proxy', label: 'Proxy interno' };
  if (url.startsWith('/')) return { key: `rota:${url.split('?')[0]}`, label: url.split('?')[0] };
  try {
    const host = new URL(url).hostname.toLowerCase();
    return { key: `host:${host}`, label: host };
  } catch {
    return { key: 'outra', label: 'Outra fonte' };
  }
}

function localBaseUrl(): string {
  // Mesmo default do probeLiveStreamUrl: PM2 injeta PORT em produção.
  const port =
    typeof process !== 'undefined' && process.env && process.env.PORT ? process.env.PORT : 3000;
  return `http://127.0.0.1:${port}`;
}

type ResolveOutcome =
  | { kind: 'resolved'; url: string }
  | { kind: 'failed'; result: SignalResult };

/**
 * Resolve uma URL de proxy local para a URL sondável (proxy assinado ou
 * CDN direto) chamando a própria rota em 127.0.0.1 com timeout — o
 * mesmo alvo que o redirect 302 entregaria ao cliente.
 * Falha do resolver é resultado de primeira classe (não cai para sondar a
 * URL original de novo, o que dobrava a carga e batia no cache negativo):
 *  - 502 agregado do external-channel (success:false, todas as fontes
 *    sondadas em profundidade e nenhuma utilizável) = morto conclusivo;
 *  - 404 do saimo-source (success:false) = fonte ausente, conclusivo;
 *  - 401/403/408/429/500/503/504, 502 sem corpo do resolver (nginx/
 *    gateway) e timeout/local inacessível = inconclusivo.
 */
async function resolveLocalProxy(url: string): Promise<ResolveOutcome> {
  const resolveUrl = `${localBaseUrl()}${url}${url.includes('?') ? '&' : '?'}format=json`;
  let res: Response;
  try {
    res = await fetch(resolveUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PROBE_BUDGETS_MS.resolveLocalProxy),
    });
  } catch (err: any) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      kind: 'failed',
      result: {
        online: false,
        inconclusive: true,
        reason: isTimeout ? 'timeout' : 'local-unreachable',
        statusCode: 0,
        error: isTimeout
          ? 'Timeout resolvendo fonte local'
          : 'Proxy local inacessível ao resolver fonte',
      },
    };
  }

  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (res.ok && data?.success && typeof data.url === 'string' && data.url) {
    return { kind: 'resolved', url: data.url };
  }

  const statusCode = res.status;
  const upstreamError =
    typeof data?.error === 'string' && data.error ? data.error.slice(0, 160) : undefined;
  // Veredito agregado do NOSSO resolver (corpo success:false): não é
  // status cru de CDN. 502 do external-channel só chega aqui depois de
  // sondar todas as fontes em profundidade; 404 do saimo-source é
  // fonte ausente no catálogo fresco. Os dois são conclusivos.
  const isResolverVerdict =
    data?.success === false &&
    ((statusCode === 502 && url.startsWith('/api/external-channel')) ||
      (statusCode === 404 && url.startsWith('/api/saimo-source')));
  if (!isResolverVerdict && INCONCLUSIVE_HTTP_STATUSES.has(statusCode)) {
    return {
      kind: 'failed',
      result: {
        online: false,
        inconclusive: true,
        reason: inconclusiveReasonForStatus(statusCode),
        statusCode,
        error: upstreamError || `Resolver local retornou HTTP ${statusCode} (inconclusivo)`,
      },
    };
  }
  return {
    kind: 'failed',
    result: {
      online: false,
      statusCode,
      ...(isResolverVerdict ? { resolverVerdict: true } : {}),
      error: upstreamError || `Resolver local retornou HTTP ${statusCode}`,
    },
  };
}

// ---------------------------------------------------------------------------
// Sonda de playlist + segmento (online exige mídia de verdade)
// ---------------------------------------------------------------------------

const PLAYLIST_MAX_BYTES = 256 * 1024;
const SEGMENT_PROBE_BYTES = 1024;
const PROBE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export interface PlaylistProbeDeps {
  /** Fetch injetável (testes); default global. */
  fetchImpl?: typeof fetch;
  /**
   * Anti-SSRF para host absoluto (DNS privado/local): injetado pelo
   * Sentinela (utils/helpers). Sem ele, só IP literal privado é barrado.
   */
  isHostAllowed?: (hostname: string) => Promise<boolean>;
}

interface ParsedPlaylist {
  kind: 'master' | 'media';
  urls: string[];
  keyUrl: string | null;
  mapUrl: string | null;
  ended: boolean;
  liveEdgeAt: number | null;
}

function parsePlaylist(text: string, baseUrl: string): ParsedPlaylist | null {
  if (!text.includes('#EXTM3U')) return null;
  const hasInf = /^#EXTINF:/m.test(text);
  const hasStreamInf = /^#EXT-X-STREAM-INF:/m.test(text);
  if (!hasInf && !hasStreamInf) return null;
  const urls: string[] = [];
  let keyUrl: string | null = null;
  let mapUrl: string | null = null;
  let ended = false;
  let lastPdt: number | null = null;
  let durationAfterPdt = 0;
  let pendingDuration = 0;
  const resolve = (raw: string): string | null => {
    try {
      const resolved = new URL(raw, baseUrl).toString();
      return resolved.length <= 8192 ? resolved : null;
    } catch {
      return null;
    }
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const uri = line.match(/URI="([^"]+)"/i)?.[1];
      if (uri && !/METHOD=NONE/i.test(line)) keyUrl = resolve(uri) || keyUrl;
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const uri = line.match(/URI="([^"]+)"/i)?.[1];
      if (uri) mapUrl = resolve(uri) || mapUrl;
      continue;
    }
    if (line.startsWith('#EXT-X-ENDLIST')) { ended = true; continue; }
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const t = Date.parse(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length).trim());
      if (Number.isFinite(t)) { lastPdt = t; durationAfterPdt = 0; }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const d = Number(line.slice('#EXTINF:'.length).split(',')[0]);
      pendingDuration = Number.isFinite(d) && d > 0 ? d : 0;
      continue;
    }
    if (line.startsWith('#')) continue;
    const resolved = resolve(line);
    if (!resolved) return null;
    urls.push(resolved);
    if (lastPdt !== null) durationAfterPdt += pendingDuration;
    pendingDuration = 0;
  }
  if (urls.length === 0) return null;
  return {
    kind: hasInf ? 'media' : 'master',
    urls,
    keyUrl,
    mapUrl,
    ended,
    liveEdgeAt: lastPdt !== null ? lastPdt + durationAfterPdt * 1000 : null,
  };
}

function isPrivateIpLiteral(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host === '::1') return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd');
}

async function readPrefix(
  res: Response,
  limit: number
): Promise<{ bytes: Uint8Array; complete: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), complete: true };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) {
        const out = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
        return { bytes: out, complete: true };
      }
      const piece = value.subarray(0, limit - size);
      chunks.push(piece);
      size += piece.length;
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
    return { bytes: out, complete: false };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function segmentBytesLookLikeMedia(bytes: Uint8Array, contentType: string, encrypted: boolean): boolean {
  if (bytes.length === 0) return false;
  // Página de erro/login disfarçada de segmento nunca é mídia.
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 64))).trimStart();
  if (head.startsWith('<') || head.startsWith('{')) return false;
  if (bytes[0] === 0x47) return true; // MPEG-TS sync
  if (bytes.length >= 8) {
    const tag = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (tag === 'ftyp' || tag === 'styp' || tag === 'moof' || tag === 'sidx') return true;
  }
  if (bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0) return true; // AAC ADTS
  if (head.startsWith('ID3')) return true; // MP3/AAC com tag
  // Segmento AES-128 não tem magic legível; chave já conferida à parte.
  if (encrypted) return true;
  const type = contentType.toLowerCase();
  return type.startsWith('video/') || type.startsWith('audio/') || type.includes('mp2t');
}

/**
 * Sonda uma URL de playlist na forma do cliente (direta ou
 * /api/live-stream-proxy relativa) exigindo mídia: playlist com teto
 * de leitura, variante de master, chave/init e segmento recente.
 * Tudo dentro de um deadline único (timeoutMs) — custo limitado a
 * poucos fetches pequenos. Status transitório em qualquer etapa é
 * inconclusivo; 404/410 em todas as alternativas recentes e 200 sem
 * playlist/mídia são conclusivos.
 */
export async function probeLivePlaylistUrl(
  targetUrl: string,
  timeoutMs: number = PROBE_BUDGETS_MS.direct,
  deps: PlaylistProbeDeps = {}
): Promise<SignalResult> {
  const fetchImpl = deps.fetchImpl || fetch;
  const deadline = Date.now() + Math.max(1, timeoutMs);

  const fetchChecked = async (
    url: string,
    init: { range?: boolean } = {}
  ): Promise<Response> => {
    let current = url.startsWith('/') ? `${localBaseUrl()}${url}` : url;
    for (let hop = 0; hop <= 5; hop++) {
      const parsed = new URL(current);
      const isLocal = parsed.hostname === '127.0.0.1' && current.startsWith(localBaseUrl());
      if (!isLocal) {
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw Object.assign(new Error('Protocolo inválido'), { conclusive: true });
        }
        if (isPrivateIpLiteral(parsed.hostname)) {
          throw Object.assign(new Error('Bloqueado: endereço privado/local não permitido (Anti-SSRF).'), { conclusive: true });
        }
        if (deps.isHostAllowed && !(await deps.isHostAllowed(parsed.hostname))) {
          throw Object.assign(new Error('Bloqueado: endereço privado/local não permitido (Anti-SSRF).'), { conclusive: true });
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw Object.assign(new Error('Timeout'), { name: 'TimeoutError' });
      }
      const res = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining),
        headers: {
          'User-Agent': PROBE_UA,
          Accept: '*/*',
          Referer: 'https://play-infinity.stream/',
          ...(init.range ? { Range: `bytes=0-${SEGMENT_PROBE_BYTES - 1}` } : {}),
        },
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) return res;
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!location || hop === 5) {
        throw Object.assign(new Error('Redirect inválido'), { conclusive: true });
      }
      current = new URL(location, current).toString();
    }
    throw Object.assign(new Error('Redirect inválido'), { conclusive: true });
  };

  const statusResult = (status: number, what: string): SignalResult =>
    reclassifySignalResult({
      online: false,
      statusCode: status,
      error: `${what} retornou HTTP ${status}`,
    });

  const probeMediaPlaylist = async (
    playlist: ParsedPlaylist,
    statusCode: number
  ): Promise<SignalResult> => {
    if (playlist.ended) {
      return { online: false, inconclusive: true, reason: 'stale', statusCode, error: 'Playlist encerrada (inconclusivo)' };
    }
    if (playlist.liveEdgeAt && Date.now() - playlist.liveEdgeAt > 30 * 60 * 1000) {
      return { online: false, inconclusive: true, reason: 'stale', statusCode, error: 'Playlist stale (inconclusivo)' };
    }
    // Chave AES/init fMP4 mortos = player não toca, mesmo com segmento vivo.
    for (const [auxUrl, what] of [
      [playlist.keyUrl, 'Chave da playlist'],
      [playlist.mapUrl, 'Init da playlist'],
    ] as const) {
      if (!auxUrl) continue;
      const auxRes = await fetchChecked(auxUrl, { range: true });
      if (auxRes.status < 200 || auxRes.status >= 300) {
        await auxRes.body?.cancel().catch(() => undefined);
        return statusResult(auxRes.status, what);
      }
      const { bytes } = await readPrefix(auxRes, 64);
      if (bytes.length < 8) {
        return { online: false, statusCode: auxRes.status, error: `${what} vazia/curta demais` };
      }
    }
    // Segmentos recentes (live edge), do mais novo pro mais antigo: o
    // primeiro da janela pode ter expirado com o resto bom, e só o
    // primeiro em cache mascararia janela morta.
    const recent = playlist.urls.slice(-3).reverse();
    let lastDead: SignalResult | undefined;
    let lastInconclusive: SignalResult | undefined;
    for (const segmentUrl of recent) {
      let segRes = await fetchChecked(segmentUrl, { range: true });
      if (segRes.status === 416) {
        // Servidor que recusa Range em segmento pequeno: tenta sem Range.
        await segRes.body?.cancel().catch(() => undefined);
        segRes = await fetchChecked(segmentUrl);
      }
      if (segRes.status < 200 || segRes.status >= 300) {
        await segRes.body?.cancel().catch(() => undefined);
        const result = statusResult(segRes.status, 'Segmento');
        if (result.inconclusive) lastInconclusive = result;
        else lastDead = result;
        continue;
      }
      const { bytes } = await readPrefix(segRes, SEGMENT_PROBE_BYTES);
      const contentType = segRes.headers.get('content-type') || '';
      if (segmentBytesLookLikeMedia(bytes, contentType, !!playlist.keyUrl)) {
        return { online: true, statusCode };
      }
      lastDead = {
        online: false,
        statusCode: segRes.status,
        error: 'Segmento sem mídia (200 sem bytes de vídeo/áudio)',
      };
    }
    if (lastInconclusive) return lastInconclusive;
    return lastDead || { online: false, statusCode, error: 'Playlist sem segmento sondável' };
  };

  const probePlaylistAt = async (url: string, depth: number): Promise<SignalResult> => {
    const res = await fetchChecked(url);
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => undefined);
      return statusResult(res.status, 'Playlist');
    }
    const { bytes, complete } = await readPrefix(res, PLAYLIST_MAX_BYTES);
    let text = new TextDecoder().decode(bytes);
    if (!complete) text = text.slice(0, text.lastIndexOf('\n') + 1);
    const finalUrl = res.url || (url.startsWith('/') ? `${localBaseUrl()}${url}` : url);
    const playlist = parsePlaylist(text, finalUrl);
    if (!playlist) {
      return { online: false, statusCode: res.status, error: 'HTTP 200 sem playlist HLS válida' };
    }
    if (playlist.kind === 'media') return probeMediaPlaylist(playlist, res.status);
    // Master: cliente escolhe variante por ABR — qualquer variante viva
    // toca; sondar só a primeira era falso morto. Teto de 3 variantes.
    if (depth >= 1) {
      return { online: false, inconclusive: true, reason: 'master-aninhado', statusCode: res.status, error: 'Master dentro de master (inconclusivo)' };
    }
    let lastDead: SignalResult | undefined;
    let lastInconclusive: SignalResult | undefined;
    for (const variantUrl of playlist.urls.slice(0, 3)) {
      const result = await probePlaylistAt(variantUrl, depth + 1);
      if (result.online) return result;
      if (result.inconclusive) lastInconclusive = result;
      else lastDead = result;
    }
    if (lastInconclusive) return lastInconclusive;
    return lastDead || { online: false, statusCode: res.status, error: 'Master sem variante sondável' };
  };

  try {
    return reclassifySignalResult(await probePlaylistAt(targetUrl, 0));
  } catch (err: any) {
    if (err?.conclusive) {
      return { online: false, statusCode: 0, error: err.message };
    }
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      online: false,
      inconclusive: true,
      reason: isTimeout ? 'timeout' : 'network',
      statusCode: 0,
      error: isTimeout ? 'Timeout' : (err?.message || 'Erro de rede (inconclusivo)'),
    };
  }
}

// ---------------------------------------------------------------------------
// Alternativas do canal (HLS + embed), na ordem do cliente
// ---------------------------------------------------------------------------

export interface ProbeChannelOptions {
  /**
   * Probe de embed injetado (Sentinela passa probeEmbedPlayer, mesmo
   * pipeline do /api/embed-player que o cliente usa). Sem ele, embed
   * segue não sondado (unknown se for a única alternativa) — quem
   * consome em produção deve injetar, senão embed vivo não salva o canal.
   */
  probeEmbed?: (url: string) => Promise<SignalResult>;
}

/** Check alternatives sequentially, stopping at the first usable signal. */
export async function probeChannelServers(
  servers: LiveProbeServer[],
  probe: (url: string, timeout: number) => Promise<SignalResult>,
  skipXtream = false,
  opts: ProbeChannelOptions = {}
): Promise<SignalResult> {
  let lastDead: SignalResult | undefined;
  let lastInconclusive: SignalResult | undefined;
  let providerFailure: SignalResult | undefined;
  let skippedXtream = false;
  let probed = 0;

  for (const server of servers) {
    if (!server.url) continue;
    if (server.isEmbed) {
      if (!opts.probeEmbed) continue;
      probed++;
      let embedResult: SignalResult;
      try {
        embedResult = await opts.probeEmbed(server.url);
      } catch {
        embedResult = {
          online: false,
          inconclusive: true,
          reason: 'embed-unreachable',
          statusCode: 0,
          error: 'Falha ao sondar embed (inconclusivo)',
        };
      }
      embedResult = reclassifySignalResult(embedResult);
      if (embedResult.online) return embedResult;
      if (embedResult.inconclusive) lastInconclusive = embedResult;
      else lastDead = embedResult;
      continue;
    }
    if ((skipXtream || providerFailure) && server.url.startsWith('/api/iptv/')) {
      skippedXtream = true;
      continue;
    }
    probed++;

    let result: SignalResult;
    try {
      if (server.url.startsWith('/api/bolodechocolate')) {
        // O probeLiveStreamUrl já trata o JSON {mpd_url} desta rota;
        // resolver aqui quebraria esse caminho. Orçamento cobre o fetch
        // upstream de 15s da rota + a checagem do MPD.
        result = await probe(server.url, PROBE_BUDGETS_MS.boloDeChocolate);
      } else if (isLocalProxyUrl(server.url)) {
        const outcome = await resolveLocalProxy(server.url);
        if (outcome.kind === 'failed') {
          result = outcome.result;
        } else {
          const budget = outcome.url.startsWith('/api/live-stream-proxy')
            ? PROBE_BUDGETS_MS.viaLiveStreamProxy
            : PROBE_BUDGETS_MS.direct;
          result = await probe(outcome.url, budget);
        }
      } else {
        // Forma do cliente: proxy/referer/UA quando o cliente usa.
        const clientUrl = clientFormProbeUrl(server);
        const budget = clientUrl.startsWith('/api/live-stream-proxy')
          ? PROBE_BUDGETS_MS.viaLiveStreamProxy
          : PROBE_BUDGETS_MS.direct;
        result = await probe(clientUrl, budget);
      }
    } catch {
      // probe() lançando é falha da sondagem, não prova de morte.
      result = {
        online: false,
        inconclusive: true,
        reason: 'probe-error',
        statusCode: 0,
        error: 'Falha ao consultar sinal',
      };
    }
    result = reclassifySignalResult(result);

    if (result.online) return result;
    if (result.providerDown) {
      providerFailure = result;
      continue;
    }
    if (result.inconclusive) lastInconclusive = result;
    else lastDead = result;
  }

  // Nada sondável (100% embed sem probe injetado, sem URL ou só Xtream
  // pulado): estado é DESCONHECIDO — nunca "online" (painel verde com
  // canal preto) nem "fora do ar" (alerta falso). Quem consome deve
  // tratar unknown à parte.
  if (probed === 0) {
    return { online: false, unknown: true, statusCode: 0, error: 'Sem sinal verificável (não sondado)' };
  }
  if (providerFailure) return providerFailure;
  // Justiça do probe: se alguma alternativa ficou inconclusiva
  // (401/403/408/429/5xx transitório/timeout/stale/embed negado), o
  // canal NÃO é dado como morto — aquela fonte pode tocar no navegador
  // do usuário mesmo recusando a VPS.
  if (lastInconclusive) return lastInconclusive;
  if (lastDead && skippedXtream) {
    // Alternativa Xtream não sondada (provedor fora): as demais mortas
    // não provam morte do canal — ele pode tocar pelo Xtream quando o
    // provedor voltar. Inconclusivo, nunca remoção.
    return {
      ...lastDead,
      inconclusive: true,
      reason: 'provider-down-skip',
      error: 'Alternativa Xtream não sondada (provedor fora) — inconclusivo',
    };
  }
  return lastDead || { online: false, statusCode: 0, error: 'Sem sinal verificável' };
}
