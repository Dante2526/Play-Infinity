/**
 * Sondagem justa de canais ao vivo para o Sentinela (Byte).
 *
 * Regras de justiça do probe (letra B do plano Byte/Sentinela):
 *  - Nada de hairpin: URLs de proxy local (/api/external-channel,
 *    /api/saimo-source, /api/bolodechocolate) são resolvidas via
 *    http://127.0.0.1:<PORT> (mesmo processo Express), nunca via
 *    https://play-infinity.stream (DNS público + nginx + TLS de volta
 *    para a própria VPS), e sempre com timeout explícito.
 *  - 403/429/timeout/stale NÃO são "canal morto": são INCONCLUSIVOS
 *    (anti-bot, geo, rate-limit ou playlist velha podem responder assim
 *    para a VPS e tocar normalmente no navegador do usuário). Canal só
 *    é dado como fora se TODAS as alternativas sondáveis falharem de
 *    forma conclusiva (404/410/5xx/sem #EXTM3U etc.).
 *  - Timeouts de re-sondagem cobrem o orçamento inteiro da cadeia do
 *    proxy: resolver externo tem deadline de 8s e o /api/live-stream-proxy
 *    busca a playlist upstream com timeout de 8s; sondar com menos que
 *    isso acusava "fora do ar" no meio da cadeia.
 */

export interface SignalResult {
  online: boolean;
  /** true quando nada foi sondado (embed/sem URL) — nem online nem fora do ar. */
  unknown?: boolean;
  /**
   * true quando o sinal não prova morte do canal (403/429/timeout/stale/
   * proxy local inacessível). Quem consome NÃO deve contar como falha,
   * NÃO deve zerar streak e NÃO deve gerar alerta a partir disso.
   */
  inconclusive?: boolean;
  /** Motivo curto do inconclusivo: forbidden|rate-limited|timeout|stale|local-unreachable|... */
  reason?: string;
  statusCode: number;
  error?: string;
  providerDown?: boolean;
  providerName?: string;
}

/** Orçamentos (ms) — ver cabeçalho. Exportados para testes/documentação. */
export const PROBE_BUDGETS_MS = {
  /** Resolver local (external-channel deadline 8s / saimo-source) + folga. */
  resolveLocalProxy: 10_000,
  /** Playlist via /api/live-stream-proxy (timeout upstream de 8s) + folga. */
  viaLiveStreamProxy: 10_000,
  /** /api/bolodechocolate: fetch upstream de até 15s + checagem do MPD. */
  boloDeChocolate: 20_000,
  /** URL direta de CDN. */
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
 * CDN direto) chamando a própria rota em 127.0.0.1 com timeout.
 * Falha do resolver é resultado de primeira classe (não cai para sondar a
 * URL original de novo, o que dobrava a carga e batia no cache negativo):
 *  - 502 do external-channel = nenhuma fonte utilizável (morto conclusivo);
 *  - 404 do saimo-source = fonte não encontrada (morto conclusivo);
 *  - 403/429/timeout/servidor local inacessível = inconclusivo.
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
  if (statusCode === 403 || statusCode === 429) {
    return {
      kind: 'failed',
      result: {
        online: false,
        inconclusive: true,
        reason: statusCode === 403 ? 'forbidden' : 'rate-limited',
        statusCode,
        error: upstreamError || `Resolver local retornou HTTP ${statusCode}`,
      },
    };
  }
  return {
    kind: 'failed',
    result: {
      online: false,
      statusCode,
      error: upstreamError || `Resolver local retornou HTTP ${statusCode}`,
    },
  };
}

/** Check alternatives sequentially, stopping at the first usable signal. */
export async function probeChannelServers(
  servers: { url: string; isEmbed?: boolean }[],
  probe: (url: string, timeout: number) => Promise<SignalResult>,
  skipXtream = false
): Promise<SignalResult> {
  let lastDead: SignalResult | undefined;
  let lastInconclusive: SignalResult | undefined;
  let providerFailure: SignalResult | undefined;
  let probed = 0;

  for (const server of servers) {
    if (!server.url || server.isEmbed) continue;
    if ((skipXtream || providerFailure) && server.url.startsWith('/api/iptv/')) continue;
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
        result = await probe(server.url, PROBE_BUDGETS_MS.direct);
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

    if (result.online) return result;
    if (result.providerDown) {
      providerFailure = result;
      continue;
    }
    if (result.inconclusive) lastInconclusive = result;
    else lastDead = result;
  }

  // Nada sondável (100% embed, sem URL ou só Xtream pulado): estado é
  // DESCONHECIDO — nunca "online" (painel verde com canal preto) nem
  // "fora do ar" (alerta falso). Quem consome deve tratar unknown à parte.
  if (probed === 0) {
    return { online: false, unknown: true, statusCode: 0, error: 'Sem sinal HLS verificável (não sondado)' };
  }
  if (providerFailure) return providerFailure;
  // Justiça do probe: se alguma alternativa ficou inconclusiva (403/timeout/
  // stale), o canal NÃO é dado como morto — aquela fonte pode tocar no
  // navegador do usuário mesmo recusando a VPS.
  if (lastInconclusive) return lastInconclusive;
  return lastDead || { online: false, statusCode: 0, error: 'Sem sinal HLS verificável' };
}
