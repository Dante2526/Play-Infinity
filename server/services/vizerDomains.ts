// One domain list for catalogue resolution and the admin health monitor.
// vizer.golf/dog/center passaram a redirecionar pra vizer.city em
// 17/12/2026 e todos (city incluso) pra vizer.futbol em 24/12/2026
// (301 na listagem, redirect de aplicação no AJAX). Em 26/12/2026 o
// vizer.guru (já em produção/allowlist) respondia 301 e a listagem
// estourava o timeout, enquanto o vizer.futbol servia a listagem —
// futbol volta a ser o primário provado e guru fica como fallback
// configurado (redirect pra ele é seguido e memorizado).
export const VIZER_DOMAINS = ['https://www.vizer.futbol', 'https://vizer.futbol', 'https://www.vizer.guru', 'https://vizer.guru', 'https://www.vizer.city', 'https://vizer.city', 'https://www.vizer.golf', 'https://vizer.golf', 'https://www.vizer.dog', 'https://vizer.dog', 'https://www.vizer.center', 'https://vizer.center'];
let workingDomain: string | null = null;
export const getVizerWorkingDomain = () => workingDomain;
// Um host por família primeiro (www de cada domínio), apex só na segunda
// passada: www+apex do mesmo domínio morto pendurado comia o deadline
// inteiro da sonda sequencial antes de chegar num domínio vivo
// (guru 301 + timeout de 20s no painel em 26/12/2026).
export const getVizerDomainOrder = () => {
  const families = VIZER_DOMAINS.filter(base => base.includes('://www.'));
  const apexes = VIZER_DOMAINS.filter(base => !base.includes('://www.'));
  const ordered = [...families, ...apexes];
  return workingDomain ? [workingDomain, ...ordered.filter(base => base !== workingDomain)] : ordered;
};
export function rememberVizerDomain(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password && VIZER_DOMAINS.includes(url.origin)) workingDomain = url.origin;
  } catch { /* Only configured provider origins can become preferred. */ }
}

/** Check the same catalogue listing used by live lookups, not just a 200
 * homepage. A failed domain does not imply cached files or media are offline. */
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
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Accept: 'text/html' } });
        lastStatus = response.status;
        const redirect = response.headers.get('location');
        if (response.status >= 300 && response.status < 400 && redirect) {
          await response.body?.cancel().catch(() => {});
          const target = new URL(redirect, url);
          if (target.protocol !== 'https:' || target.username || target.password || !VIZER_DOMAINS.includes(target.origin)) {
            lastError = 'Vizer redirecionou para um domínio não configurado.';
            if (target.protocol === 'https:' && !target.username && !target.password) {
              detectedNewDomain = target.origin;
            }
            break;
          }
          url = target.href; continue;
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
                || /<title[^>]*>[^<]*(?:just a moment|access denied|attention required|sign in|log in)/i.test(partial)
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
          let target: URL | null = null;
          try { target = new URL(appRedirect, url); } catch { /* segue pra validação abaixo */ }
          if (target && target.protocol === 'https:' && !target.username && !target.password && VIZER_DOMAINS.includes(target.origin)) {
            url = target.href; continue;
          }
          lastError = 'Vizer redirecionou para um domínio não configurado.';
          if (target && target.protocol === 'https:' && !target.username && !target.password) {
            detectedNewDomain = target.origin;
          }
          break;
        }
        const catalogue = /\/series\/online\/[a-z0-9-]+-\d+\/|\/filmes\/online\/[a-z0-9-]+-\d+\//i.test(html);
        const blocked = /<title[^>]*>[^<]*(?:just a moment|access denied|attention required|sign in|log in)/i.test(html);
        if (!catalogue || blocked) {
          lastError = 'O domínio respondeu, mas não foi possível validar a listagem do catálogo.'; break;
        }
        const active = new URL(url).origin; rememberVizerDomain(active);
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
  // Domínio novo detectado não pode ser apagado pelo timeout dos demais:
  // é a causa acionável (migração), o resto é inconclusivo.
  if (detectedNewDomain) lastError = 'Vizer redirecionou para um domínio não configurado.';
  return { name: 'Catálogo Vizer', url: first, status: 'OFFLINE' as const,
    latencyMs: Date.now() - started, statusCode: lastStatus, error: lastError,
    ...(detectedNewDomain ? { detectedNewDomain } : {}) };
}
