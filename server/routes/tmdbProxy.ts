import { Router } from "express";
import { tmdbCache } from "../utils/caches";
import { getSaimoStore } from "../services/saimoSqliteStore";
import { readTextWithCap } from "../utils/httpSecurity";

const router = Router();
const _tmdbProxyInflight = new Map<string, Promise<{ status: number; data: any; stale?: boolean }>>();
// Última tentativa de refresh em background por chave: upstream fora do ar
// não pode virar um fetch novo a cada request que lê o stale.
const _tmdbRefreshAttemptAt = new Map<string, number>();

// Janela fresca do cache: dentro dela nem chama o TMDB. Depois dela a
// entrada vira stale-while-revalidate (LRU guarda até 12h): responde o
// stale na hora e atualiza em background. Sem isso, toda expiração (e
// todo deploy, que zera a memória) fazia a home inteira esperar o TMDB
// frio numa VPS de 1GB — discover frio medido em 5s+, concorrente >9s,
// e o cliente abortava no timeout dele caindo no fallback vazio.
export const TMDB_CACHE_FRESH_MS = 15 * 60 * 1000;
const TMDB_REFRESH_THROTTLE_MS = 60 * 1000;
const TMDB_LIST_STALE_MAX_MS = 12 * 60 * 60 * 1000;
const TMDB_NON_LIST_STALE_IF_ERROR_MS = 2 * 60 * 60 * 1000;
const TMDB_MAX_BACKGROUND_REFRESH = 3;
const TMDB_MAX_REFRESH_ATTEMPTS = 512;
const TMDB_CLOCK_SKEW_MS = 60 * 1000;
let _tmdbBackgroundRefreshActive = 0;
const _tmdbRefreshScheduled = new Set<string>();

type TmdbCacheEntry = { status: number; data: any; fetchedAt?: number };

function isTmdbListPath(cleanPath: string): boolean {
  return /^(discover|trending)\//.test(cleanPath)
    || /^(movie|tv)\/(popular|top_rated)$/.test(cleanPath)
    || /^(movie|tv)\/\d+\/(similar|recommendations)$/.test(cleanPath);
}

function expectsTmdbResults(cleanPath: string): boolean {
  return isTmdbListPath(cleanPath) || cleanPath.startsWith("search/");
}

function isValidTmdbData(cleanPath: string, data: any): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (data.success === false) return false;
  if ("status_code" in data && data.status_code !== 1) return false;
  if (expectsTmdbResults(cleanPath) && !Array.isArray(data.results)) return false;
  return true;
}

function hasUsableTmdbResults(data: any): boolean {
  return Array.isArray(data?.results) && data.results.some((item: any) => item && typeof item === "object" && item.id != null && item.id !== "" && Number(item.id) > 0);
}

function validCachedEntry(cacheKey: string, cleanPath: string): TmdbCacheEntry | undefined {
  const cached = tmdbCache.get(cacheKey) as TmdbCacheEntry | undefined;
  if (!cached) return undefined;
  const fetchedAt = cached.fetchedAt;
  const ageMs = typeof fetchedAt === "number" && Number.isFinite(fetchedAt) ? Date.now() - fetchedAt : Number.NaN;
  const staleMaxMs = isTmdbListPath(cleanPath) ? TMDB_LIST_STALE_MAX_MS : TMDB_NON_LIST_STALE_IF_ERROR_MS;
  if (cached.status !== 200 || !isValidTmdbData(cleanPath, cached.data)
      || !Number.isFinite(ageMs) || ageMs < -TMDB_CLOCK_SKEW_MS || ageMs > staleMaxMs
      || (expectsTmdbResults(cleanPath) && !hasUsableTmdbResults(cached.data))) {
    tmdbCache.delete(cacheKey);
    return undefined;
  }
  return cached;
}

function staleIfErrorEntry(cacheKey: string, cleanPath: string): TmdbCacheEntry | undefined {
  // validCachedEntry já impõe o teto de stale por tipo de rota.
  return validCachedEntry(cacheKey, cleanPath);
}

function fetchUpstream(cacheKey: string, cleanPath: string, query: URLSearchParams) {
  let inflight = _tmdbProxyInflight.get(cacheKey);
  if (inflight) return inflight;
  inflight = (async () => {
    const apiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY || "";
    const upstreamQuery = new URLSearchParams(query);
    upstreamQuery.set("api_key", apiKey);
    const url = `https://api.themoviedb.org/3/${cleanPath}?${upstreamQuery.toString()}`;
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { "accept": "application/json" }
    });
    const { text: tmdbText, exceeded: tmdbExceeded } = await readTextWithCap(response, 4 * 1024 * 1024);
    if (tmdbExceeded) throw new Error("TMDB response too large");
    let data: any = null;
    try { data = JSON.parse(tmdbText); } catch { data = null; }
    // Upstream não-JSON (HTML de erro de CDN etc.) cai no caminho de
    // payload inválido abaixo: stale se houver, senão 502 — nunca 500
    // genérico escondendo que quem falhou foi o TMDB.

    // Auto-correção de digitação (typo): se a busca no TMDB retornar vazia,
    // consulta títulos aproximados no catálogo local do Saimo (ex.: Matcbox -> Matchbox)
    if (cleanPath.startsWith("search/") && (!data?.results || data.results.length === 0)) {
      const rawQuery = upstreamQuery.get("query") || "";
      const saimoStore = getSaimoStore();
      const corrected = saimoStore?.findFuzzyTitle(rawQuery);
      if (corrected && corrected.toLowerCase() !== rawQuery.toLowerCase()) {
        const retryQuery = new URLSearchParams(upstreamQuery);
        retryQuery.set("query", corrected);
        const retryUrl = `https://api.themoviedb.org/3/${cleanPath}?${retryQuery.toString()}`;
        try {
          const retryRes = await fetch(retryUrl, {
            signal: AbortSignal.timeout(5000),
            headers: { "accept": "application/json" }
          });
          const { text: retryText, exceeded: retryExceeded } = await readTextWithCap(retryRes, 4 * 1024 * 1024);
          const retryData = retryExceeded ? null : JSON.parse(retryText);
          if (retryRes.ok && retryData?.results && retryData.results.length > 0) {
            data = retryData;
          }
        } catch {}
      }
    }

    if (response.ok && isValidTmdbData(cleanPath, data)) {
      // Lista/busca vazia não envenena nem apaga a última boa: vazio
      // transitório do upstream já derrubou fileira da home. Sem cache
      // anterior o vazio é devolvido, mas nunca gravado.
      if (expectsTmdbResults(cleanPath) && !hasUsableTmdbResults(data)) {
        if (isTmdbListPath(cleanPath)) {
          const previous = staleIfErrorEntry(cacheKey, cleanPath);
          if (previous) return { status: previous.status, data: previous.data, stale: true };
        } else {
          // Busca vazia é resposta legítima, não falha transitória:
          // stale aqui ressuscita resultado que já não existe e o
          // stale-if-error seguinte traria ele de volta. Apaga o velho.
          tmdbCache.delete(cacheKey);
        }
        return { status: response.status, data };
      }
      tmdbCache.set(cacheKey, { status: response.status, data, fetchedAt: Date.now() });
      return { status: response.status, data };
    }
    // Payload de erro com HTTP 200, forma inválida ou 429/5xx: stale
    // válido (dentro do teto) serve melhor; erro definitivo (401/404)
    // continua definitivo e nunca vira cache.
    if (response.ok || response.status === 429 || response.status >= 500) {
      const previous = staleIfErrorEntry(cacheKey, cleanPath);
      if (previous) return { status: previous.status, data: previous.data, stale: true };
      if (response.ok) return { status: 502, data: { error: "Resposta inválida do TMDB." } };
    }
    return { status: response.status, data };
  })();
  _tmdbProxyInflight.set(cacheKey, inflight);
  // Limpeza por identidade ao assentar (sucesso ou erro): waiter antigo
  // apagando sem identidade removia a entrada de uma busca nova já
  // registrada (dedupe perdido / fetch duplicado sob concorrência).
  // O catch aqui só evita unhandledRejection no refresh em background;
  // quem aguarda o inflight continua vendo o erro.
  inflight.catch(() => {}).finally(() => {
    if (_tmdbProxyInflight.get(cacheKey) === inflight) {
      _tmdbProxyInflight.delete(cacheKey);
    }
  });
  return inflight;
}

function refreshInBackground(cacheKey: string, cleanPath: string, query: URLSearchParams) {
  // Já há voo (foreground ou refresh): juntar nele não consome throttle.
  if (_tmdbProxyInflight.has(cacheKey)) return;
  // Teto de concorrência: 10 fileiras vencendo juntas não viram 10
  // fetches simultâneos na VPS de 1GB. Quem ficou de fora NÃO consome
  // throttle — a próxima leitura stale tenta de novo.
  if (_tmdbBackgroundRefreshActive >= TMDB_MAX_BACKGROUND_REFRESH) {
    // Sem fila, quem ficou de fora só revalidava se o cliente pedisse
    // de novo — home já renderizada com stale ficava stale. Agenda
    // uma nova tentativa (dedupe por chave, timer não segura o worker).
    if (!_tmdbRefreshScheduled.has(cacheKey)) {
      _tmdbRefreshScheduled.add(cacheKey);
      const timer = setTimeout(() => {
        _tmdbRefreshScheduled.delete(cacheKey);
        const entry = validCachedEntry(cacheKey, cleanPath);
        if (entry && Date.now() - (entry.fetchedAt || 0) >= TMDB_CACHE_FRESH_MS) {
          refreshInBackground(cacheKey, cleanPath, query);
        }
      }, 5000);
      if (typeof timer.unref === "function") timer.unref();
    }
    return;
  }
  const now = Date.now();
  const last = _tmdbRefreshAttemptAt.get(cacheKey) || 0;
  if (last <= now && now - last < TMDB_REFRESH_THROTTLE_MS) return;
  _tmdbRefreshAttemptAt.delete(cacheKey);
  _tmdbRefreshAttemptAt.set(cacheKey, now);
  // Poda com teto duro: vencidos fora e, se ainda passar, os mais
  // antigos fora (ordem de inserção). Sem teto, chave distinta a cada
  // request fazia o Map crescer sem limite.
  for (const [key, at] of _tmdbRefreshAttemptAt) {
    if (at > now || now - at >= TMDB_REFRESH_THROTTLE_MS) _tmdbRefreshAttemptAt.delete(key);
  }
  while (_tmdbRefreshAttemptAt.size > TMDB_MAX_REFRESH_ATTEMPTS) {
    const oldest = _tmdbRefreshAttemptAt.keys().next().value;
    if (!oldest) break;
    _tmdbRefreshAttemptAt.delete(oldest);
  }
  _tmdbBackgroundRefreshActive++;
  const done = () => { _tmdbBackgroundRefreshActive = Math.max(0, _tmdbBackgroundRefreshActive - 1); };
  fetchUpstream(cacheKey, cleanPath, query).then(done, done);
}

// TMDB Proxy (Oculta a chave de API do cliente, evita vazamento no DevTools e cacheia em LRU)
router.get(["/api/tmdb", "/api/tmdb/*"], async (req, res) => {
    try {
      const tmdbPath = (req.params as any)[0] || (req.query.path as string) || "";
      const rawQuery = new URLSearchParams(req.query as any);
      // Normaliza a chave: api_key do cliente e cache-busters não podem
      // fragmentar/envenenar o cache (cada valor virava entrada nova e
      // expulsava as listas úteis do LRU); ordem dos params também não.
      const queryEntries = [...rawQuery.entries()]
        .filter(([key]) => !["path", "api_key", "cb", "_cb", "cache_buster", "_"].includes(key))
        .sort(([aKey, aValue], [bKey, bValue]) => aKey.localeCompare(bKey) || aValue.localeCompare(bValue));
      if (queryEntries.length > 50 || queryEntries.some(([, value]) => value.length > 512)) {
        return res.status(400).json({ error: "Consulta inválida." });
      }
      const query = new URLSearchParams(queryEntries);
      if (query.toString().length > 2048) {
        return res.status(400).json({ error: "Consulta inválida." });
      }

      const cleanPath = tmdbPath.replace(/^\/+/, "");
      // Path validado segmento a segmento: "..", "?" ou "#" crus
      // escapavam do prefixo /3/ e chamavam outro endpoint TMDB com a
      // nossa chave (quota drenada por cliente não autenticado).
      if (!cleanPath || cleanPath.length > 512 ||
          !cleanPath.split("/").every(seg => /^[A-Za-z0-9._~-]+$/.test(seg) && seg !== "." && seg !== "..")) {
        return res.status(400).json({ error: "Caminho inválido." });
      }
      const cacheKey = `${cleanPath}?${query.toString()}`;

      const cached = validCachedEntry(cacheKey, cleanPath);
      if (cached) {
        const ageMs = Math.max(0, Date.now() - (cached.fetchedAt || 0));
        if (ageMs < TMDB_CACHE_FRESH_MS) {
          // max-age é o RESTANTE da janela fresca: 900 fixo somava mais
          // 15min de browser por cima de entrada já quase vencida.
          const remainingSec = Math.max(0, Math.floor((TMDB_CACHE_FRESH_MS - ageMs) / 1000));
          res.setHeader("Cache-Control", `public, max-age=${remainingSec}`);
          return res.status(cached.status).json(cached.data);
        }
        if (isTmdbListPath(cleanPath)) {
          // Lista stale: responde já e revalida em background.
          refreshInBackground(cacheKey, cleanPath, query);
          res.setHeader("Cache-Control", "public, max-age=0, stale-while-revalidate=60");
          return res.status(cached.status).json(cached.data);
        }
        // Busca/detalhes/temporada NÃO servem stale de cara (resposta
        // errada, não fileira velha): busca fresco em foreground e o
        // stale só entra se o upstream falhar (stale-if-error).
      }

      try {
        const result = await fetchUpstream(cacheKey, cleanPath, query);
        if (result.stale) {
          res.setHeader("Cache-Control", "public, max-age=0, stale-while-revalidate=60");
        } else if (result.status === 200) {
          res.setHeader("Cache-Control", "public, max-age=120, stale-while-revalidate=300");
        }
        return res.status(result.status).json(result.data);
      } catch (err) {
        // Stale-if-error: outra requisição pode ter populado o cache
        // enquanto esta esperava; dado velho serve melhor que 500.
        const stale = staleIfErrorEntry(cacheKey, cleanPath);
        if (stale) {
          res.setHeader("Cache-Control", "public, max-age=0, stale-while-revalidate=60");
          return res.status(stale.status).json(stale.data);
        }
        throw err;
      }
    } catch (err: any) {
      const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
      console.error("[TMDB Proxy Error]:", err);
      return res.status(isTimeout ? 504 : 500).json({
        error: isTimeout ? "Tempo limite excedido ao consultar o TMDB." : "Erro interno no proxy do TMDB."
      });
    }
  });

export default router;
