// One domain list for catalogue resolution and the admin health monitor.
// vizer.golf/dog/center passaram a redirecionar pra vizer.city em
// 17/12/2026 e todos (city incluso) pra vizer.futbol em 24/12/2026
// (301 na listagem, redirect de aplicação no AJAX). Em 26/12/2026 o
// vizer.guru (já em produção/allowlist) respondia 301 e a listagem
// estourava o timeout, enquanto o vizer.futbol servia a listagem —
// futbol volta a ser o primário provado e guru fica como fallback
// configurado (redirect pra ele é seguido e memorizado).
//
// 29/12/2026: todos os domínios configurados passaram a redirecionar
// pra um domínio novo fora da lista e o monitor só avisava — troca
// manual a cada migração. Agora a migração é acompanhada sozinha:
// redirect (HTTP ou de aplicação) vindo de domínio conhecido pra um
// candidato `vizer.<tld>` dispara validação forte (listagem real com
// vários títulos + busca AJAX de título conhecido respondendo no
// formato esperado); só com as duas provas o domínio é adotado,
// persistido entre workers e vira o primeiro da ordem — sem deploy.
// Candidato que não prova (parked/sequestrado/challenge) nunca é
// adotado e o último bom continua valendo. Encontrei segue primário;
// Vizer é só descoberta.
import { createSharedFileCache } from "./sharedFileCache";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";

export const VIZER_DOMAINS = ['https://www.vizer.futbol', 'https://vizer.futbol', 'https://www.vizer.guru', 'https://vizer.guru', 'https://www.vizer.city', 'https://vizer.city', 'https://www.vizer.golf', 'https://vizer.golf', 'https://www.vizer.dog', 'https://vizer.dog', 'https://www.vizer.center', 'https://vizer.center'];

// Padrão estrito do candidato: só `vizer.<tld>` (com ou sem www),
// https, sem credenciais nem porta exótica, fora da blacklist. Qualquer
// outro host vindo de redirect continua nunca sendo contactado
// (anti-SSRF) — a descoberta só segue a família do próprio Vizer.
const VIZER_CANDIDATE_HOST = /^(?:www\.)?vizer\.[a-z]{2,24}$/;
export function isVizerCandidateOrigin(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password
      && (!url.port || url.port === '443')
      && VIZER_CANDIDATE_HOST.test(url.hostname)
      && !isServerBlacklisted(url.hostname);
  } catch { return false; }
}

// Domínios adotados em runtime, compartilhados entre os workers PM2
// (arquivo atômico do sharedFileCache) pra troca valer sem deploy e
// sobreviver a restart. TTL longo renovado a cada adoção/prova; a
// ordem sempre mantém os configurados como fallback (último bom).
interface AdoptedVizerDomains { origins: string[]; updatedAt: number }
const adoptedCache = createSharedFileCache<AdoptedVizerDomains>({
  name: 'vizer-domains-cache.json',
  defaultTtlMs: 30 * 24 * 60 * 60 * 1000,
  validate: (value): value is AdoptedVizerDomains =>
    !!value && typeof value === 'object'
    && Array.isArray((value as AdoptedVizerDomains).origins)
    && (value as AdoptedVizerDomains).origins.every(o => typeof o === 'string' && isVizerCandidateOrigin(o)),
});
const ADOPTED_KEY = 'adopted';
const MAX_ADOPTED = 8;

export function getAdoptedVizerDomains(): string[] {
  const entry = adoptedCache.get(ADOPTED_KEY);
  return entry ? [...entry.origins] : [];
}

let workingDomain: string | null = null;
export const getVizerWorkingDomain = () => workingDomain;
// Um host por família primeiro (www de cada domínio), apex só na segunda
// passada: www+apex do mesmo domínio morto pendurado comia o deadline
// inteiro da sonda sequencial antes de chegar num domínio vivo
// (guru 301 + timeout de 20s no painel em 26/12/2026). Adotado em
// runtime entra na frente dos configurados (é o atual provado), e o
// que funcionou por último fica em primeiro de todos.
export const getVizerDomainOrder = () => {
  const families = VIZER_DOMAINS.filter(base => base.includes('://www.'));
  const apexes = VIZER_DOMAINS.filter(base => !base.includes('://www.'));
  const ordered = [...getAdoptedVizerDomains(), ...families, ...apexes]
    .filter((base, index, all) => all.indexOf(base) === index);
  return workingDomain ? [workingDomain, ...ordered.filter(base => base !== workingDomain)] : ordered;
};
export function rememberVizerDomain(raw: string) {
  try {
    const url = new URL(raw);
    if (isVizerCandidateOrigin(url.origin)
      && (VIZER_DOMAINS.includes(url.origin) || getAdoptedVizerDomains().includes(url.origin))) {
      workingDomain = url.origin;
    }
  } catch { /* Only configured/adopted provider origins can become preferred. */ }
}

/** Adota domínio já validado: persiste entre workers, vira preferido e
 *  loga a troca. Chamado só depois da validação forte (ou de prova
 *  equivalente no resolver: dados reais vindos do domínio novo). */
export function adoptVizerDomain(rawOrigin: string, proof: string): boolean {
  let origin: string;
  try { origin = new URL(rawOrigin).origin; } catch { return false; }
  if (!isVizerCandidateOrigin(origin)) return false;
  const previous = getAdoptedVizerDomains();
  const origins = [origin, ...previous.filter(o => o !== origin)].slice(0, MAX_ADOPTED);
  adoptedCache.set(ADOPTED_KEY, { origins, updatedAt: Date.now() });
  workingDomain = origin;
  if (previous[0] !== origin) {
    console.log(`[vizer-domain] domínio adotado: ${origin} (prova: ${proof}; anterior: ${previous[0] || VIZER_DOMAINS[0]})`);
  }
  return true;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CATALOGUE_LINK = /\/series\/online\/[a-z0-9-]+-\d+\/|\/filmes\/online\/[a-z0-9-]+-\d+\//gi;
const BLOCKED_TITLE = /<title[^>]*>[^<]*(?:just a moment|access denied|attention required|sign in|log in|domain for sale|parked)/i;

async function readCapped(response: Response, cap = 256 * 1024): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (size < cap) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const chunk = value.subarray(0, cap - size); chunks.push(chunk); size += chunk.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Validação forte de candidato a domínio novo. Duas provas, as duas
 * obrigatórias:
 * 1. Listagem /series/online/ responde 200 com vários links reais de
 *    catálogo e título do Vizer (parked/challenge/login não passa);
 *    redirects no caminho só dentro da família vizer.<tld>.
 * 2. Busca AJAX de título conhecido (do=buscarContent) responde JSON
 *    com html contendo links de catálogo — formato da API esperado,
 *    não só uma página bonita copiada.
 * Retorna a origem final provada ou null. Nunca contacta host fora
 * do padrão, mesmo que o redirect aponte pra lá.
 */
export async function validateVizerCandidate(
  rawOrigin: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
  let origin: string;
  try { origin = new URL(rawOrigin).origin; } catch { return null; }
  if (!isVizerCandidateOrigin(origin)) return null;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 15000)])
    : AbortSignal.timeout(options.timeoutMs ?? 15000);
  try {
    let url = `${origin}/series/online/`;
    let listingHtml = '';
    for (let hop = 0; hop < 4; hop++) {
      const response = await fetch(url, { redirect: 'manual', signal, headers: { 'User-Agent': UA, Accept: 'text/html' } });
      const redirect = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && redirect) {
        await response.body?.cancel().catch(() => {});
        const target = new URL(redirect, url);
        if (!isVizerCandidateOrigin(target.origin)) return null;
        url = target.href; continue;
      }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return null; }
      listingHtml = await readCapped(response);
      // Redirect de aplicação na listagem: segue só dentro da família.
      if (listingHtml.trimStart().startsWith('{')) {
        let appRedirect = '';
        try { appRedirect = String(JSON.parse(listingHtml)?.redirect || ''); } catch { /* não é JSON */ }
        if (!appRedirect) return null;
        const target = new URL(appRedirect, url);
        if (!isVizerCandidateOrigin(target.origin) || target.href === url) return null;
        url = target.href; continue;
      }
      break;
    }
    const finalOrigin = new URL(url).origin;
    const links = new Set(listingHtml.match(CATALOGUE_LINK) || []);
    if (links.size < 3 || BLOCKED_TITLE.test(listingHtml) || !/<title[^>]*>[^<]*vizer/i.test(listingHtml)) return null;
    const search = await fetch(
      `${finalOrigin}/index.php?app=videobox&module=video&controller=index&do=buscarContent&q=${encodeURIComponent('harry potter')}&type=series`,
      { redirect: 'manual', signal, headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json', Referer: `${finalOrigin}/buscar/` } },
    );
    if (!search.ok) { await search.body?.cancel().catch(() => {}); return null; }
    const payload = JSON.parse(await readCapped(search, 512 * 1024));
    const html = String(payload?.html || '');
    if (!html || !(html.match(CATALOGUE_LINK) || []).length) return null;
    return finalOrigin;
  } catch { return null; }
}

/**
 * Resolve um redirect (HTTP ou de aplicação) vindo de domínio Vizer
 * conhecido: configurado/adotado segue direto; candidato novo só
 * segue depois de validar e adotar. Fora do padrão: null, nunca
 * contactado. É o ponto único que health e resolver usam pra
 * acompanhar migração sem deploy, troque quantas vezes trocar.
 */
export async function resolveVizerRedirect(
  rawTarget: string,
  fromBase: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
  let target: URL;
  try { target = new URL(rawTarget, fromBase); } catch { return null; }
  if (!isVizerCandidateOrigin(target.origin)) return null;
  if (VIZER_DOMAINS.includes(target.origin) || getAdoptedVizerDomains().includes(target.origin)) {
    return target.href;
  }
  const proven = await validateVizerCandidate(target.origin, options);
  if (!proven) return null;
  adoptVizerDomain(proven, 'redirect+listagem+busca');
  // Preserva caminho/query do redirect quando a origem provada é a
  // mesma; se a validação caiu noutra origem da família, usa ela.
  return proven === target.origin ? target.href : `${proven}${target.pathname}${target.search}`;
}

/** Check the same catalogue listing used by live lookups, not just a 200
 * homepage. A failed domain does not imply cached files or media are offline.
 * Redirect pra domínio novo da família é validado e adotado na hora —
 * a bateria do sentinel (20min) e o painel passam a acompanhar a
 * migração sozinhos, sem alerta de troca manual. */
export async function checkVizerHealth(options: { timeoutMs?: number; phaseTimeoutMs?: number } = {}) {
  const started = Date.now();
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 20000);
  let lastStatus = 0;
  let lastError = 'Não foi possível conectar aos domínios configurados do Vizer.';
  let detectedNewDomain: string | undefined = undefined;
  const first = getVizerDomainOrder()[0];
  const visited = new Set<string>();
  for (const base of getVizerDomainOrder()) {
    if (visited.has(base)) continue;
    if (deadline.aborted) break;
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(options.phaseTimeoutMs ?? 14000)]);
    let url = base + '/series/online/';
    try {
      for (let hop = 0; hop < 4; hop++) {
        visited.add(new URL(url).origin);
        const response = await fetch(url, { redirect: 'manual', signal,
          headers: { 'User-Agent': UA, Accept: 'text/html' } });
        lastStatus = response.status;
        const redirect = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && redirect) {
          await response.body?.cancel().catch(() => {});
          const target = new URL(redirect, url);
          const resolved = await resolveVizerRedirect(redirect, url, { signal });
          if (!resolved) {
            lastError = 'Vizer redirecionou para um domínio não validado.';
            if (isVizerCandidateOrigin(target.origin)) detectedNewDomain = target.origin;
            break;
          }
          url = resolved; continue;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          lastError = `A listagem do Vizer respondeu HTTP ${response.status}.`; break;
        }
        const reader = response.body?.getReader();
        const chunks: Uint8Array[] = []; let size = 0;
        const bodyStart = Date.now();
        try {
          let proofAt = 0;
          while (reader && size < 256 * 1024) {
            // Depois da prova, só uma graça curta pra amostra de
            // velocidade: corpo pendurado não segura a sonda.
            const read = reader.read();
            const { done, value } = proofAt
              ? await Promise.race([read, new Promise<{ done: true; value?: undefined }>(resolve => setTimeout(() => resolve({ done: true }), 200))])
              : await read;
            if (done || !value) break;
            const chunk = value.subarray(0, 256 * 1024 - size); chunks.push(chunk); size += chunk.length;
            // Prova já no chunk: não esperar o resto da página (listagem
            // grande/lenta estourava a fase mesmo já validável).
            if (!proofAt) {
              const partial = Buffer.concat(chunks).toString('utf8');
              if (/\/series\/online\/[a-z0-9-]+-\d+\/|\/filmes\/online\/[a-z0-9-]+-\d+\//i.test(partial)
                || BLOCKED_TITLE.test(partial)
                || (partial.trimStart().startsWith('{') && partial.includes('"redirect"'))) proofAt = Date.now();
            }
            if (proofAt && size >= 16384) break;
          }
        } finally { await reader?.cancel().catch(() => {}); }
        const bodyMs = Date.now() - bodyStart;
        // Throughput de download (KB/s) — mesmo threshold conservador do
        // adminOps.measureDownloadSpeed: < 16 KB ou < 25 ms é ruído de página
        // comprimida que chega instantaneamente, não throughput real.
        const speedKbps = size >= 16384 && bodyMs >= 25 ? Math.round((size / 1024) / (bodyMs / 1000)) : null;
        const html = Buffer.concat(chunks).toString('utf8');
        // Migração do Vizer também vem como redirect de aplicação:
        // HTTP 200 + {"redirect":"https://www.vizer.<novo>/..."}.
        const appRedirect = html.trimStart().startsWith('{')
          ? (() => { try { const parsed = JSON.parse(html); return typeof parsed?.redirect === 'string' ? parsed.redirect : ''; } catch { return ''; } })()
          : '';
        if (appRedirect) {
          const resolved = await resolveVizerRedirect(appRedirect, url, { signal });
          if (resolved && resolved !== url) { url = resolved; continue; }
          lastError = 'Vizer redirecionou para um domínio não validado.';
          try {
            const target = new URL(appRedirect, url);
            if (isVizerCandidateOrigin(target.origin)) detectedNewDomain = target.origin;
          } catch { /* redirect ilegível: sem candidato */ }
          break;
        }
        const catalogue = /\/series\/online\/[a-z0-9-]+-\d+\/|\/filmes\/online\/[a-z0-9-]+-\d+\//i.test(html);
        const blocked = BLOCKED_TITLE.test(html);
        if (!catalogue || blocked) {
          lastError = 'O domínio respondeu, mas não foi possível validar a listagem do catálogo.'; break;
        }
        const active = new URL(url).origin;
        // Listagem provada em domínio adotado renova a persistência;
        // em configurado, só memoriza a preferência.
        if (getAdoptedVizerDomains().includes(active)) adoptVizerDomain(active, 'listagem');
        else rememberVizerDomain(active);
        return { name: 'Catálogo Vizer', url: active, status: 'ONLINE' as const,
          latencyMs: Date.now() - started, statusCode: response.status,
          ...(active !== first ? { redirectedFrom: first } : {}),
          ...(speedKbps ? { speedKbps } : {}) };
      }
    } catch {
      // Timeout depois de um 301 não é "HTTP 301": status final é
      // desconhecido (0), senão o painel mostra o redirect como causa.
      lastStatus = 0;
      lastError = 'Falha ou timeout ao consultar a listagem do Vizer; disponibilidade não confirmada.';
    }
  }
  // Domínio novo detectado mas não validado não pode ser apagado pelo
  // timeout dos demais: é a causa acionável, o resto é inconclusivo.
  if (detectedNewDomain) lastError = 'Vizer redirecionou para um domínio não validado.';
  return { name: 'Catálogo Vizer', url: first, status: 'OFFLINE' as const,
    latencyMs: Date.now() - started, statusCode: lastStatus, error: lastError,
    ...(detectedNewDomain ? { detectedNewDomain } : {}) };
}
