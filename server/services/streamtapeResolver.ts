import { createSharedFileCache } from './sharedFileCache';
import { createProviderCircuitBreaker } from './providerCircuitBreaker';
import { readTextWithCap } from '../utils/httpSecurity';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const pageHosts = ['streamtape.com', 'streamtape.net', 'streamtape.cc', 'streamtape.site'];
const isHost = (host: string, roots: string[]) => roots.some(root => host === root || host.endsWith('.' + root));

// Parse only the string operations used to construct the playback link. Never
// execute scripts supplied by an upstream page inside the server process.
function stringExpression(source: string, values: Map<string, string>) {
  let pos = 0;
  const space = () => { while (/\s/.test(source[pos] || '') && pos < source.length) pos++; };
  const expect = (token: string) => { space(); if (!source.startsWith(token, pos)) throw new Error('Unsupported expression'); pos += token.length; };
  function literal(): string {
    space(); const quote = source[pos++];
    if (quote !== '"' && quote !== "'") throw new Error('Expected string');
    let value = '';
    while (pos < source.length) {
      let char = source[pos++];
      if (char === quote) return value;
      if (char === '\\') {
        char = source[pos++];
        if (char === 'x' || char === 'u') {
          const length = char === 'x' ? 2 : 4;
          const hex = source.slice(pos, pos + length);
          if (!new RegExp('^[a-fA-F0-9]{' + length + '}$').test(hex)) throw new Error('Bad escape');
          value += String.fromCharCode(parseInt(hex, 16)); pos += length; continue;
        }
        if (char === '\n') continue;
        value += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' } as Record<string, string>)[char] ?? char;
      } else value += char;
      if (value.length > 16384) throw new Error('Link too long');
    }
    throw new Error('Unterminated string');
  }
  function number() {
    space(); const match = source.slice(pos).match(/^-?\d{1,6}(?!\d)/);
    if (!match) throw new Error('Expected index');
    pos += match[0].length; return Number(match[0]);
  }
  function primary(): string {
    space(); let value: string;
    if (source[pos] === '(') { pos++; value = expression(); expect(')'); }
    else if (source[pos] === '"' || source[pos] === "'") value = literal();
    else {
      expect('document'); expect('.'); expect('getElementById'); expect('(');
      const id = literal(); expect(')'); expect('.'); expect('innerHTML');
      if (!values.has(id)) throw new Error('Unknown link element');
      value = values.get(id)!;
    }
    while (true) {
      space(); if (source[pos] !== '.') break;
      pos++; space(); const method = source.slice(pos).match(/^(substring|slice)\b/)?.[0];
      if (!method) throw new Error('Unsupported string method');
      pos += method.length; expect('('); const start = number(); space();
      let end: number | undefined;
      if (source[pos] === ',') { pos++; end = number(); }
      expect(')'); value = method === 'slice' ? value.slice(start, end) : value.substring(start, end);
    }
    return value;
  }
  function expression(): string {
    let value = primary(); space();
    while (source[pos] === '+') { pos++; value += primary(); space(); if (value.length > 16384) throw new Error('Link too long'); }
    return value;
  }
  const value = expression(); space();
  if (pos !== source.length) throw new Error('Trailing script');
  return value;
}

export function extractStreamtapeVideoUrl(html: string, fileId: string): string | null {
  const values = new Map<string, string>();
  const seen = new Set<string>();
  const assignment = /document\s*\.\s*getElementById\s*\(\s*(['"])(robotlink|botlink|norobotlink)\1\s*\)\s*\.\s*innerHTML\s*(\+?=)\s*/g;
  for (const match of html.matchAll(assignment)) {
    const id = match[2]; seen.add(id);
    let end = match.index! + match[0].length, quote = '', escaped = false;
    for (; end < html.length; end++) {
      const char = html[end];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ';' || html.startsWith('</script', end)) break;
      if (end - match.index! > 20000) break;
    }
    try {
      const value = stringExpression(html.slice(match.index! + match[0].length, end), values);
      values.set(id, (match[3] === '+=' ? values.get(id) || '' : '') + value);
    } catch { values.delete(id); }
  }
  const ids = seen.has('robotlink') || seen.has('botlink') ? ['robotlink', 'botlink'] : ['norobotlink'];
  for (const id of ids) {
    const value = values.get(id); if (!value) continue;
    try {
      const url = new URL(value.replace(/&amp;/g, '&'), 'https://streamtape.com');
      if (url.protocol !== 'https:' || url.username || url.password || !isHost(url.hostname, pageHosts) ||
        url.pathname !== '/get_video' || url.searchParams.get('id') !== fileId) continue;
      if (!url.searchParams.has('stream')) url.search += (url.search ? '&' : '?') + 'stream=1';
      return url.href;
    } catch { /* Only validated provider links are candidates. */ }
  }
  return null;
}

export type StreamtapeResolution = {
  directUrl: string | null;
  failure?: { stage: 'input' | 'embed' | 'extract' | 'handoff'; code: string; status?: number };
};

/**
 * Falha transitória (busy ≠ ausência): breaker aberto, 429/5xx, rede e
 * timeout não provam que o arquivo morreu — quem seleciona fonte (pool)
 * não pode penalizar a cópia nem descer de camada de áudio por isso.
 */
export function isStreamtapeTransientFailure(
  failure: StreamtapeResolution['failure'],
): boolean {
  if (!failure) return false;
  if (failure.code === 'circuit_open' || failure.code === 'network' || failure.code === 'timeout') return true;
  const status = failure.status;
  return status === 408 || status === 425 || status === 429 ||
    (typeof status === 'number' && status >= 500 && status <= 599);
}

/** Status que provam token/arquivo morto: a URL em cache nunca deve ser reusada. */
export function isStreamtapeTokenInvalidStatus(status: number | undefined | null): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/**
 * Só falha transitória do upstream (429/5xx) ganha cache negativo curto
 * (≤60s): martelar o provedor durante rate-limit/indisponibilidade só piora.
 * 401/403/404/410, timeout e erro de rede NÃO são cacheados — a próxima
 * tentativa pode recuperar de imediato (e refresh sempre ignora o negativo).
 */
export function streamtapeNegativeCacheTtlMs(
  failure: StreamtapeResolution['failure'],
  requestedMs = 30000,
): number {
  const status = failure?.status;
  if (status !== 429 && !(typeof status === 'number' && status >= 500 && status <= 599)) return 0;
  return Math.max(0, Math.min(60000, requestedMs));
}

type CachedResolution = { result: StreamtapeResolution; expires: number };
const isCachedResolution = (value: unknown): value is CachedResolution => {
  const v = value as CachedResolution | null;
  return !!v && typeof v === 'object' && typeof v.expires === 'number' &&
    !!v.result && typeof v.result === 'object' &&
    (typeof v.result.directUrl === 'string' || v.result.directUrl === null);
};

export function createStreamtapeResolver(options: {
  timeoutMs?: number; phaseTimeoutMs?: number; ttlMs?: number; negativeTtlMs?: number;
  /** Margem de expiração: token a <margem de vencer é renovado antes de
   * ser entregue (o play não nasce com token morrendo). Padrão 60s. */
  expiryMarginMs?: number;
  /** Cache compartilhado entre workers PM2 (arquivo atômico). Testes podem
   * apontar filePath próprio; desligado automaticamente em teste. */
  sharedCacheFile?: string;
  sharedCacheEnabled?: boolean;
} = {}) {
  // Resolução + negativo no mesmo arquivo compartilhado (prefixos r:/n:):
  // health num worker e iframe no outro reusam o mesmo token, e a
  // invalidação (tombstone) propaga pros dois.
  const shared = createSharedFileCache<CachedResolution>({
    name: 'streamtape-resolve-cache.json',
    filePath: options.sharedCacheFile,
    enabled: options.sharedCacheEnabled,
    maxEntries: 1000,
    validate: isCachedResolution,
  });
  const cache = {
    get: (id: string) => shared.get('r:' + id),
    set: (id: string, value: CachedResolution) => shared.set('r:' + id, value, value.expires),
    delete: (id: string) => shared.delete('r:' + id),
  };
  const negativeCache = {
    get: (id: string) => shared.get('n:' + id),
    set: (id: string, value: CachedResolution) => shared.set('n:' + id, value, value.expires),
    delete: (id: string) => shared.delete('n:' + id),
  };
  const breaker = createProviderCircuitBreaker();
  // `refresh` marca jobs que já nasceram como renovação forçada: refreshes
  // concorrentes compartilham esse job, mas um refresh que chega durante um
  // job comum (que pode devolver o token que acabou de morrer) encadeia uma
  // resolução NOVA depois que ele termina, em vez de retornar o job em voo.
  const inflight = new Map<string, { promise: Promise<StreamtapeResolution>; refresh: boolean }>();
  async function load(fileId: string): Promise<StreamtapeResolution> {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000);
    const embedUrl = `https://streamtape.com/e/${encodeURIComponent(fileId)}/`;
    const cookies = new Map<string, Map<string, string>>();
    let stage: 'embed' | 'extract' | 'handoff' = 'embed';
    async function request(url: string, method: string, text = false) {
      const phase = new AbortController();
      const abort = () => phase.abort();
      controller.signal.addEventListener('abort', abort, { once: true });
      if (controller.signal.aborted) phase.abort();
      const timer = setTimeout(abort, Math.min(options.phaseTimeoutMs ?? 5000, method === 'HEAD' ? 3000 : 5000));
      try {
        const host = new URL(url).hostname;
        const cookie = [...(cookies.get(host)?.entries() || [])].map(([key, value]) => key + '=' + value).join('; ');
        const response = await fetch(url, { method, redirect: 'manual', signal: phase.signal,
          headers: { 'User-Agent': USER_AGENT, Accept: text ? 'text/html,application/xhtml+xml,*/*' : '*/*',
            'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7', Referer: embedUrl,
            ...(cookie ? { Cookie: cookie } : {}) } });
        for (const item of response.headers.getSetCookie()) {
          const pair = item.split(';', 1)[0]; const separator = pair.indexOf('=');
          if (separator > 0) {
            if (!cookies.has(host)) cookies.set(host, new Map());
            cookies.get(host)!.set(pair.slice(0, separator), pair.slice(separator + 1));
          }
        }
        let body = '';
        if (text) {
          const capped = await readTextWithCap(response, 2 * 1024 * 1024);
          if (capped.exceeded) throw new Error('upstream_body_too_large');
          body = capped.text;
        }
        if (!text) await response.body?.cancel().catch(() => {});
        return { response, body };
      } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abort); }
    }
    try {
      let page: Awaited<ReturnType<typeof request>> | undefined;
      for (let attempt = 0; attempt < 2 && !controller.signal.aborted; attempt++) {
        try {
          let pageUrl = embedUrl;
          for (let hop = 0; hop < 3; hop++) {
            page = await request(pageUrl, 'GET', true);
            const location = page.response.headers.get('location');
            if (page.response.status < 300 || page.response.status >= 400 || !location) break;
            const target = new URL(location, pageUrl);
            if (target.protocol !== 'https:' || target.username || target.password || !isHost(target.hostname, pageHosts)) {
              return { directUrl: null, failure: { stage, code: 'invalid_redirect' } };
            }
            pageUrl = target.href;
          }
        } catch { if (attempt === 1) throw new Error('network'); }
        if (page?.response.ok || (page && page.response.status < 500)) break;
      }
      if (!page) throw new Error('network');
      if (!page.response.ok) return { directUrl: null, failure: { stage, code: 'upstream_http', status: page.response.status } };
      if (/Video not found|has been deleted/i.test(page.body)) return { directUrl: null, failure: { stage, code: 'file_removed' } };
      stage = 'extract';
      const next = extractStreamtapeVideoUrl(page.body, fileId);
      if (!next) return { directUrl: null, failure: { stage, code: 'playback_link_missing' } };
      stage = 'handoff';
      let url = next;
      for (let hop = 0; hop < 3 && !controller.signal.aborted; hop++) {
        let head: Awaited<ReturnType<typeof request>> | undefined;
        try { head = await request(url, 'HEAD'); } catch { /* GET may work even when HEAD is rejected or reset. */ }
        let result = head;
        if (!head?.response.headers.get('location') || head.response.status >= 400) result = await request(url, 'GET');
        if (!result) throw new Error('network');
        const location = result.response.headers.get('location');
        if (!location) {
          if (result.response.ok && /^video\//i.test(result.response.headers.get('content-type') || '')) return { directUrl: url };
          return { directUrl: null, failure: { stage, code: 'redirect_missing', status: result.response.status } };
        }
        const target = new URL(location, url);
        if (target.protocol !== 'https:' || target.username || target.password ||
          !isHost(target.hostname, [...pageHosts, 'tapecontent.net'])) return { directUrl: null, failure: { stage, code: 'invalid_redirect' } };
        if (isHost(target.hostname, ['tapecontent.net'])) return { directUrl: target.href };
        url = target.href;
      }
      return { directUrl: null, failure: { stage, code: controller.signal.aborted ? 'timeout' : 'redirect_limit' } };
    } catch { return { directUrl: null, failure: { stage, code: controller.signal.aborted ? 'timeout' : 'network' } }; }
    finally { clearTimeout(deadline); }
  }
  function resolve(fileId: string, refresh = false): Promise<StreamtapeResolution> {
    const clean = String(fileId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(clean)) return Promise.resolve({ directUrl: null, failure: { stage: 'extract', code: 'invalid_file_id' } });
    const pending = inflight.get(clean);
    if (pending) {
      if (!refresh || pending.refresh) return pending.promise;
      // Encadeia: espera o job comum terminar (sem propagar o resultado
      // dele) e só então força uma resolução nova. Refreshes que chegarem
      // enquanto o job encadeado roda compartilham esse job (refresh=true).
      return pending.promise.then(
        () => resolve(clean, true),
        () => resolve(clean, true),
      );
    }
    const hit = cache.get(clean);
    const margin = options.expiryMarginMs ?? 60000;
    // Margem de expiração: token a menos da margem de vencer NÃO é
    // entregue — renova antes (stale-if-error abaixo cobre a renovação
    // falhar com o token antigo ainda tecnicamente válido).
    if (!refresh && hit && hit.expires > Date.now() + margin) return Promise.resolve(hit.result);
    if (!refresh && !(hit && hit.expires > Date.now())) {
      const negative = negativeCache.get(clean);
      if (negative && negative.expires > Date.now()) return Promise.resolve(negative.result);
      if (negative) negativeCache.delete(clean);
    }
    // Freio por provedor: upstream em 429/5xx/rede repetido abre o
    // breaker e a resolução falha rápido. Refresh (proxy provou token
    // morto) fura o freio — é o caminho de recuperação do play atual.
    if (!breaker.allow('streamtape', { force: refresh })) {
      const blocked: StreamtapeResolution = { directUrl: null, failure: { stage: 'embed', code: 'circuit_open', status: 429 } };
      if (hit && hit.expires > Date.now()) return Promise.resolve(hit.result);
      return Promise.resolve(blocked);
    }
    negativeCache.delete(clean);
    const promise = load(clean).then(result => {
      if (result.directUrl) {
        breaker.recordSuccess('streamtape');
        negativeCache.delete(clean);
        cache.set(clean, { result, expires: Date.now() + (options.ttlMs ?? 20 * 60 * 1000) });
        return result;
      }
      const status = result.failure?.status;
      if (status === 429 || (typeof status === 'number' && status >= 500) ||
          result.failure?.code === 'network' || result.failure?.code === 'timeout') {
        breaker.recordTransientFailure('streamtape');
      } else {
        breaker.recordDefinitive('streamtape');
      }
      // Token/arquivo morto nunca fica em cache positivo; transitório
      // (429/5xx) ganha negativo curto pra não martelar o upstream.
      if (isStreamtapeTokenInvalidStatus(status)) cache.delete(clean);
      const negativeTtl = streamtapeNegativeCacheTtlMs(result.failure, options.negativeTtlMs ?? 30000);
      if (negativeTtl > 0) {
        negativeCache.set(clean, { result, expires: Date.now() + negativeTtl });
      }
      // Stale-if-error: renovação falhou mas o token anterior ainda não
      // expirou de fato (só entrou na margem) — entrega ele em vez de
      // derrubar um play viável. Refresh explícito não usa stale: quem
      // pediu refresh provou que o token atual morreu.
      if (!refresh && hit && hit.expires > Date.now() &&
          !isStreamtapeTokenInvalidStatus(status)) {
        return hit.result;
      }
      if (!hit || hit.expires <= Date.now()) cache.delete(clean);
      return result;
    }).finally(() => {
      if (inflight.get(clean)?.promise === promise) inflight.delete(clean);
    });
    inflight.set(clean, { promise, refresh }); return promise;
  }
  return {
    resolve,
    /**
     * Invalida a URL cacheada quando o proxy de mídia prova que ela morreu
     * (401/403/404/410). Com `directUrl`, só apaga se ainda for a mesma URL —
     * uma renovação concorrente pode já ter gravado um token novo válido.
     */
    invalidate(fileId: string, directUrl?: string, status?: number): boolean {
      if (status !== undefined && !isStreamtapeTokenInvalidStatus(status)) return false;
      const clean = String(fileId || '').trim();
      const hit = cache.get(clean);
      if (!hit) return false;
      if (directUrl && hit.result.directUrl !== directUrl) return false;
      cache.delete(clean);
      return true;
    },
  };
}
