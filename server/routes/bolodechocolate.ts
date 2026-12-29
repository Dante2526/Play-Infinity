/**
 * Endpoint: GET /api/bolodechocolate?canal=Premiere%20Clubes
 * (`canal` é o nome real do canal, com espaço; slug legado também passa)
 * 
 * Faz fetch do bolodechocolate.fit, decodifica o array DCI (base64),
 * extrai o DASH MPD URL + ClearKey DRM.
 * 
 * Retorna: { mpd_url, ck_id, ck_key }
 * 
 * O bolodechocolate.fit não tem ads nem anti-sandbox.
 * O stream é MPEG-DASH com ClearKey DRM na CDN aiv-cdn.net.
 */
import { Router } from "express";
import { Readable } from "stream";
import { clearExternalCatalogCache, getSaimoDashSource } from "../services/externalCatalog";
import { getSaimoLiveDashSource, forceTokenRefresh } from "../services/saimoLiveTokenWatcher";
import { setBoundedMapEntry } from "../utils/boundedCache";
import { claimLiveRefreshCooldown, isLiveRetryRefreshQuery } from "../utils/liveHlsPlaylist";
import { readTextWithCap } from "../utils/httpSecurity";

const router = Router();

const BREADCRUMB_BASE = 17890309;

/**
 * Nome de canal aceito no parâmetro `canal`: é o NOME real do canal
 * ("Premiere Clubes", "SporTV 2", "DAZN (Jogo 1)"), não um slug — o
 * catálogo (liveChannels + getPublicLiveChannels via encodeURIComponent)
 * manda o nome com espaço/acento/pontuação e o Express decodifica %20
 * antes daqui. A regex antiga sem espaço devolvia 400 nos 5 canais DASH
 * HD do catálogo (e em qualquer canal externo com espaço) ANTES da
 * busca Saimo, que espera justamente o nome. Mesmo alfabeto de
 * validateExternalChannelName: letras unicode, dígitos, espaço e
 * pontuação comum — sem `/`, `\`, `%`, `<`, `>` (sem path traversal
 * nem injeção). Retorna o nome normalizado (trim + espaços colapsados)
 * ou null.
 */
export function validateBoloChannelName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null; // controle não vira espaço
  const name = raw.trim().replace(/\s+/g, " ");
  if (!name || name.length > 80) return null;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} &().\-+':,!_]*$/u.test(name)) return null;
  if (name.includes("..")) return null;
  return name;
}

/**
 * Slug do path upstream (`/embed/<slug>.html`): só [a-z0-9_-], sem
 * acento/espaço/pontuação — "Premiere Clubes" → "premiereclubes"
 * (formato do exemplo no topo), "SporTV 2" → "sportv2", slug legado
 * com hífen/underscore passa intacto. O nome cru NUNCA entra no path,
 * então liberar espaço na validação não abre injeção na URL upstream.
 */
export function boloChannelSlug(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
}

// Cache em memória indexado por canal (5 min de TTL)
const boloCacheMap = new Map<string, { url: string; ck_id: string; ck_key: string; expires: number }>();

/**
 * Cooldown do refresh forçado por retry (`&_cb=`/`refresh=1`), alinhado
 * ao debounce de 30s do forceTokenRefresh: sem ele, `_cb` arbitrário
 * bypassava o cache de 5 min e martelava bolodechocolate.fit/catálogo
 * a cada request. Dentro da janela serve-se o resultado da renovação
 * recente (já fresco); a próxima renovação real sai após 30s/canal.
 */
export const BOLO_FORCE_REFRESH_COOLDOWN_MS = 30 * 1000;
const boloForceRefreshAt = new Map<string, number>();
/** Refresh em voo por canal: retry concorrente aguarda o mesmo em vez
 *  de servir o token velho enquanto o primeiro ainda busca o novo. */
const boloForceRefreshInflight = new Map<string, Promise<void>>();

function decodeDCI(html: string): { url: string; ck_id: string; ck_key: string } | null {
  // Extrai o array DCI
  const match = html.match(/var DCI = \[([\s\S]*?)\]/);
  if (!match) return null;

  const items = match[1].match(/"([^"]+)"/g)?.map(s => s.replace(/"/g, '')) || [];

  // Decodifica: base64 → remove non-digits → parseInt → subtract BASE → charCode
  let trg = '';
  for (const item of items) {
    try {
      const decoded = Buffer.from(item, 'base64').toString('utf-8');
      const digits = decoded.replace(/\D/g, '');
      if (digits) {
        const charCode = parseInt(digits) - BREADCRUMB_BASE;
        if (charCode >= 0 && charCode <= 1114111) {
          trg += String.fromCharCode(charCode);
        }
      }
    } catch {}
  }

  // Extrai url, ck_id, ck_key do HTML decodificado
  const urlMatch = trg.match(/window\.url\s*=\s*"([^"]+)"/);
  const ckIdMatch = trg.match(/window\.ck_id\s*=\s*"([^"]+)"/);
  const ckKeyMatch = trg.match(/window\.ck_key\s*=\s*"([^"]+)"/);

  if (!urlMatch || !ckIdMatch || !ckKeyMatch) return null;

  return {
    url: urlMatch[1],
    ck_id: ckIdMatch[1],
    ck_key: ckKeyMatch[1],
  };
}

router.get("/api/bolodechocolate", async (req, res) => {
  try {
    res.setHeader("Access-Control-Allow-Origin", "*");
    // Retry do cliente (`&_cb=` do liveDashEngine / `refresh=1`): token
    // expirado não pode voltar de cache público nem do objeto antigo em
    // memória. Antes o backend ignorava o `_cb`, getSaimoDashSource
    // devolvia a URL velha (cache de arquivo de 5 min sombreando o
    // watcher), forceTokenRefresh nunca rodava com fonte presente e o
    // boloCacheMap segurava a URL expirada pelo TTL inteiro.
    const refreshRequested = isLiveRetryRefreshQuery(req.query as Record<string, unknown>);
    // Erro (400/502/500) nunca cacheável: public só no 200 válido.
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const okCache = () => {
      if (!refreshRequested) res.setHeader("Cache-Control", "public, max-age=60");
    };

    // Nome real do canal (com espaço/acento), validado sem caracteres
    // de path: é este nome que getSaimoDashSource/getSaimoLiveDashSource
    // esperam (normalizam por dentro). O slug só nasce p/ o upstream.
    const canal = validateBoloChannelName(req.query.canal);
    if (!canal || !boloChannelSlug(canal)) {
      return res.status(400).json({ error: "canal obrigatorio" });
    }

    // Chave pelo nome normalizado, não pelo slug: "Canal +1" e
    // "Canal 1" têm o mesmo slug mas são canais distintos e não podem
    // compartilhar entrada (cache nem cooldown).
    const cacheKey = canal.toLowerCase();
    let forceRefresh = false;
    if (refreshRequested) {
      const inflight = boloForceRefreshInflight.get(cacheKey);
      if (inflight) {
        await inflight;
        forceRefresh = true;
      } else if (claimLiveRefreshCooldown(
        boloForceRefreshAt, cacheKey, Date.now(), BOLO_FORCE_REFRESH_COOLDOWN_MS,
      )) {
        forceRefresh = true;
        const refreshWork = (async () => {
          boloCacheMap.delete(cacheKey);
          await forceTokenRefresh(canal);
          // O catálogo em arquivo (getSaimoDashSource) tem cache
          // próprio de 5 min: sem invalidar, ele sombreava o watcher
          // recém-renovado.
          clearExternalCatalogCache();
        })();
        boloForceRefreshInflight.set(cacheKey, refreshWork);
        try {
          await refreshWork;
        } finally {
          if (boloForceRefreshInflight.get(cacheKey) === refreshWork) {
            boloForceRefreshInflight.delete(cacheKey);
          }
        }
      }
    }

    // 1. Prioridade: fonte DASH ClearKey oficial (ex.: aiv-cdn.net) direto do catálogo Saimo.
    // O watcher (catálogo renovado a cada 20 min) é SEMPRE mais fresco
    // que o arquivo em disco (sync de 6h): ele vem primeiro também no
    // caminho normal — antes o disco sombreava o watcher e servia token
    // de até 6h mesmo com o watcher já tendo o novo, até o cliente
    // falhar e pedir refresh. O disco é só fallback (watcher ainda sem
    // o canal / processo recém-subido).
    let saimoDash = getSaimoLiveDashSource(canal) || getSaimoDashSource(canal);
    if (!saimoDash && !forceRefresh) {
      await forceTokenRefresh(canal);
      saimoDash = getSaimoLiveDashSource(canal) || getSaimoDashSource(canal);
    }
    if (saimoDash) {
      okCache();
      return res.json({
        mpd_url: saimoDash.url,
        ck_id: saimoDash.ckId,
        ck_key: saimoDash.ckKey,
        cached: !forceRefresh,
        source: "saimo",
      });
    }

    // Cache check por canal (5 min). No refresh efetivo a entrada já
    // foi invalidada acima; retry dentro do cooldown cai aqui e serve
    // o resultado da renovação recente.
    const cached = boloCacheMap.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      okCache(); return res.json({ mpd_url: cached.url, ck_id: cached.ck_id, ck_key: cached.ck_key, cached: true });
    }

    // Fetch do bolodechocolate.fit: só o slug [a-z0-9_-] entra no
    // path (encodeURIComponent por defesa em profundidade).
    const embedUrl = `https://bolodechocolate.fit/embed/${encodeURIComponent(boloChannelSlug(canal))}.html`;
    const upstream = await fetch(embedUrl, { signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,*/*",
        "Referer": "https://piratatvs.com/",
      },
    });

    if (!upstream.ok) {
      try { await upstream.body?.cancel(); } catch {}
      return res.status(502).json({ error: `bolodechocolate.fit retornou ${upstream.status}` });
    }

    const { text: html, exceeded } = await readTextWithCap(upstream, 2 * 1024 * 1024);
    if (exceeded) return res.status(502).json({ error: "Resposta do canal excedeu o limite" });

    // Decodifica o array DCI
    const decoded = decodeDCI(html);
    if (!decoded) {
      return res.status(502).json({ error: "Não foi possível decodificar o stream (DCI array)" });
    }

    // Atualiza cache por canal (5 min)
    setBoundedMapEntry(boloCacheMap, cacheKey, {
      url: decoded.url,
      ck_id: decoded.ck_id,
      ck_key: decoded.ck_key,
      expires: Date.now() + 5 * 60 * 1000,
    }, 200);

    // Sem URL no log: mpd_url carrega token da CDN.
    console.log(`[bolodechocolate] Canal: ${canal} | fonte decodificada`);

    okCache(); return res.json({
      mpd_url: decoded.url,
      ck_id: decoded.ck_id,
      ck_key: decoded.ck_key,
      cached: false,
    });
  } catch (err: any) {
    console.error("[bolodechocolate] Erro:", err?.message || err);
    return res.status(500).json({ error: "Erro interno" });
  }
});

export default router;
