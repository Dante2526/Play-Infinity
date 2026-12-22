import { Router } from "express";
import { Readable } from "node:stream";
import { ARTPLAYER_VOLUME_FIX_SNIPPET } from "../utils/playerAudioBoost";
import { validateSafeUrl, isSuperflixDetected, isPrivateOrLocalHost } from "../utils/helpers";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { watchPlayerWorkingPrefixCache, WATCH_PLAYER_WORKING_PREFIX_TTL_MS as PREFIX_CACHE_TTL } from "../utils/caches";
import { verifyWatchPlayerHtmlStreamVerdict } from "./encontreiLookup";
import { isWatchPlayerUnavailablePage } from "../services/playbackChecks";
import { fetchWatchPlayerPageCached, type WatchPlayerPage } from "../services/watchPlayerPageCache";
import { fetchWithValidatedRedirects, readJsonWithCap, readTextWithCap, PROXY_HTML_SANDBOX_CSP, OPAQUE_ORIGIN_SHIM_TAG } from "../utils/httpSecurity";
import { setBoundedMapEntry } from "../utils/boundedCache";
import { pipeUpstreamToResponse, proxyMediaFraming } from "../utils/proxyStream";
import { resolveLiveSegmentContentType } from "../utils/liveHlsPlaylist";
import { isWatchLegendadoHtml, selectWatchPlayerChoice } from "../services/playbackHealth";
export { isWatchLegendadoHtml, selectWatchPlayerChoice };
import {
  acquireWatchStreamSlot,
  deepRewriteWatchStreamUrls,
  deriveWatchRequestOrigin,
  findWatchPlaylistReplacement,
  getCachedWatchPlaylist,
  invalidateWatchResignCache,
  isWatchPlaylistUriAllowed,
  isWatchProxyEntryUrl,
  looksLikeWatchPlaylist,
  parseWatchHlsToken,
  peekWatchPlaylistBody,
  releaseWatchStreamSlot,
  resignWatchUrl,
  rewriteWatchPlaylist,
  rewriteWatchStreamUrlsInText,
  setCachedWatchPlaylist,
  shouldCacheWatchPlaylist,
  shouldResignWatchStatus,
  stripWatchSignatureParams,
  WATCH_HLS_TOKEN_RESIGN_GRACE_MS,
  watchProxyRangeHeader,
} from "../services/watchHlsProxy";

// Deadline TOTAL da abertura sanitizada: página inicial + variantes de
// prefixo + tela de opções + verificações de manifesto cabem em 6s (antes
// os timeouts individuais somavam ~27s no pior caso).
const WATCH_PLAYER_DEADLINE_MS = 6000;

// Extraído de videoScrapers.ts (Fase 4 da refatoração, sem mudança de
// comportamento): handler movido verbatim — paths, headers, status,
// timeouts, sondagem paralela de prefixos e watchdog idênticos. O cache
// de prefixo funcional é o singleton de ../utils/caches, compartilhado
// com /api/check-season — um único Map, nunca duas cópias.
const router = Router();

  // action_secure_sign (série): o player em origem opaca (CSP sandbox)
  // chama esta rota via fetch/XHR com Origin: null e X-Requested-With
  // ($.ajax) — preflight OPTIONS + ACAO obrigatórios, senão a assinatura
  // morre em CORS antes do GET. É JSON, não documento: CSP sandbox aqui
  // não protege nada e só confunde o cliente. A autorização continua
  // sendo a allowlist do alvo + tokenização da URL assinada; CORS não
  // libera nada que um cliente não-browser já não pudesse pedir.
  const setWatchSignCors = (res: any) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With");
    res.setHeader("Access-Control-Max-Age", "86400");
  };
  router.options("/api/watchplayer-stream", (req, res) => {
    if (!req.query.action_secure_sign) {
      res.setHeader("Allow", "GET");
      return res.status(405).end();
    }
    setWatchSignCors(res);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.status(204).end();
  });

  // API 6: Stream do WatchPlayer com Autoplay Imediato (sem ter que clicar em Opção 1)
  router.get("/api/watchplayer-stream", async (req, res) => {
    const isSignRequest = !!req.query.action_secure_sign;
    try {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      if (isSignRequest) {
        setWatchSignCors(res);
      } else {
        // HTML de terceiro same-origin: origem opaca via CSP sandbox
        // (sem allow-same-origin) em TODA resposta HTML da rota, inclusive
        // páginas de erro e navegação top-level. A resposta final troca
        // pelo CSP completo, que inclui o mesmo sandbox.
        res.setHeader("Content-Security-Policy", PROXY_HTML_SANDBOX_CSP);
      }
      
      const deadlineAt = Date.now() + WATCH_PLAYER_DEADLINE_MS;
      const remainingMs = () => Math.max(0, deadlineAt - Date.now());
      const isAllowedWatchUrl = async (raw: string): Promise<boolean> => {
        const check = validateSafeUrl(raw);
        if (!check.valid || !check.parsedUrl) return false;
        if (check.parsedUrl.protocol !== "https:") return false;
        const host = check.parsedUrl.hostname.toLowerCase();
        if (isServerBlacklisted(host) || isSuperflixDetected("", raw)) return false;
        return !(await isPrivateOrLocalHost(host));
      };
      const targetUrl = req.query.url as string;
      // ?t=<segundos> de retomada (playerRedirects repassa no redirect
      // legado): o wrapper ignorava e a posição pedida se perdia quando
      // não havia SEEK do modal. Sanitizado aqui, seek inicial no
      // script injetado (SEEK explícito/restore do AV Sync vencem).
      const rawResumeT = typeof req.query.t === "string" ? Number(req.query.t) : NaN;
      const initialResumeTime = Number.isFinite(rawResumeT) && rawResumeT > 2 ? Math.floor(rawResumeT) : 0;
      // Origem desta requisição p/ absolutizar URL nossa embutida no
      // HTML final: com <base> do Watch, '/api/watch-hls?tok=' relativo
      // à raiz resolveria pro host do Watch (fetch/XHR/src resolvem
      // contra document.baseURI), nunca pra VPS. Host só da allowlist
      // (deriveWatchRequestOrigin) — nada de ecoar header cru.
      const requestOrigin = deriveWatchRequestOrigin(
        req.headers.host,
        req.headers["x-forwarded-proto"] as string | undefined,
        req.protocol,
      );
      const validation = validateSafeUrl(targetUrl);
      if (!validation.valid) {
        // JSON no caminho de assinatura (com CORS, sem CSP sandbox);
        // HTML de erro só na navegação do player, já sandboxada acima.
        if (isSignRequest) return res.status(403).json({ error: "blocked" });
        return res.status(403).send(`Acesso bloqueado por segurança: ${validation.error}`);
      }

      // Se for requisição de assinatura MD5 de stream feita pelo próprio player da página
      if (isSignRequest) {
        const rawUrl = typeof req.query.raw_url === "string" ? req.query.raw_url : "";
        const signTarget = new URL(targetUrl);
        signTarget.searchParams.set("action_secure_sign", "1");
        if (rawUrl) signTarget.searchParams.set("raw_url", rawUrl);

        if (!(await isAllowedWatchUrl(signTarget.toString()))) return res.status(403).json({ error: "blocked" });
        let signRes = await fetch(signTarget.toString(), { signal: AbortSignal.timeout(Math.max(500, remainingMs())),
          redirect: "manual",
          headers: {
            "Referer": targetUrl,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
        });
        if (signRes.status >= 300 && signRes.status < 400) {
          const location = new URL(signRes.headers.get("location") || "", signTarget).toString();
          if (!(await isAllowedWatchUrl(location))) return res.status(403).json({ error: "blocked" });
          signRes = await fetch(location, { signal: AbortSignal.timeout(Math.max(500, remainingMs())), redirect: "manual",
            headers: { "Referer": targetUrl, "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" } });
        }
        const signData = await readJsonWithCap(signRes, 256 * 1024);
        // Página do token: wp= (effectiveTargetUrl anexado pelo guard
        // fetch/XHR) validado vence o url= original — variante de
        // prefixo/opção escolhida é onde a re-assinatura tem que bater.
        const wp = typeof req.query.wp === "string" ? req.query.wp : "";
        const signPage = wp && isWatchProxyEntryUrl(wp) ? wp : targetUrl;
        // A URL assinada não vai pro cliente: vira token do proxy HLS
        // (mesmo egress de quem assinou — assinatura IP-bound recusava
        // o navegador do cliente com 403).
        return res.json(deepRewriteWatchStreamUrls(signData, { page: signPage, origin: requestOrigin }));
      }

      // Heurística compartilhada (playbackChecks): frase de ausência só
      // decide sem URL de stream — página viva com "não encontrada" num
      // script não cai mais pra variante/fallback à toa.
      const isWatchPlayerUnavailable = isWatchPlayerUnavailablePage;

      const buildSilentChoiceUnavailable = () => `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}</style></head><body><script>try{window.parent.postMessage({type:"WATCHPLAY_UNAVAILABLE",reason:"choice_blocked",playerFrameUrl:window.location.href},"*");}catch(e){}</script></body></html>`;
      const parsedTarget = new URL(targetUrl);
      let effectiveTargetUrl = targetUrl;

      // Busca da página upstream com cache curto (60s ok / 15s negativo) +
      // dedup de inflight: probe de saúde e abertura compartilham o fetch.
      // O fetch compartilhado NÃO é abortado quando um cliente fecha (outros
      // podem estar esperando o mesmo resultado); quem limita é o orçamento.
      const fetchPage = (pageUrl: string, budgetMs: number): Promise<WatchPlayerPage> =>
        fetchWatchPlayerPageCached(pageUrl, budgetMs, async (url, timeoutMs) => {
          const pageDeadlineAt = Date.now() + timeoutMs;
          const headers = {
            "Referer": new URL(url).origin + "/",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          };
          let currentUrl = url;
          if (!(await isAllowedWatchUrl(currentUrl))) {
            return { status: 403, finalUrl: currentUrl, html: "", blockedRedirect: true };
          }
          let pageRes = await fetch(currentUrl, {
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(Math.max(300, pageDeadlineAt - Date.now())),
          });
          for (let hop = 0; pageRes.status >= 300 && pageRes.status < 400 && hop < 3; hop++) {
            const loc = pageRes.headers.get("location") || "";
            if (loc.includes("/login") || loc.includes("/admin") || loc.includes("/painel")) {
              return { status: pageRes.status, finalUrl: currentUrl, html: "", blockedRedirect: true };
            }
            let nextUrl: string;
            try { nextUrl = new URL(loc, currentUrl).toString(); } catch {
              return { status: 403, finalUrl: currentUrl, html: "", blockedRedirect: true };
            }
            // Cada salto revalidado: allowlist + blacklist + não-privado.
            if (!(await isAllowedWatchUrl(nextUrl))) {
              return { status: 403, finalUrl: currentUrl, html: "", blockedRedirect: true };
            }
            try { await pageRes.body?.cancel(); } catch {}
            currentUrl = nextUrl;
            pageRes = await fetch(currentUrl, {
              headers,
              redirect: "manual",
              signal: AbortSignal.timeout(Math.max(300, pageDeadlineAt - Date.now())),
            });
          }
          const cappedPage = pageRes.status === 200
            ? await readTextWithCap(pageRes, 2 * 1024 * 1024)
            : { text: "", exceeded: false };
          return {
            status: cappedPage.exceeded ? 502 : pageRes.status,
            finalUrl: currentUrl,
            html: cappedPage.exceeded ? "" : cappedPage.text,
            blockedRedirect: false,
          };
        });

      // Otimização: Identifica ID da série e aplica prefixo funcional previamente cacheado
      const seriesKeyMatch = parsedTarget.pathname.match(/\/(tvshow|series|serie)\/([^/]+)/);
      const seriesId = seriesKeyMatch ? seriesKeyMatch[2] : null;
      const currentPrefix = seriesKeyMatch ? seriesKeyMatch[1] : null;

      const cached = seriesId ? watchPlayerWorkingPrefixCache.get(seriesId) : null;
      if (seriesId && currentPrefix && cached && (Date.now() - cached.timestamp < PREFIX_CACHE_TTL)) {
        const cachedPrefix = cached.prefix;
        if (cachedPrefix !== currentPrefix) {
          effectiveTargetUrl = effectiveTargetUrl.replace(`/${currentPrefix}/`, `/${cachedPrefix}/`);
        }
      }

      let html = "";
      let isUnavailable = false;
      let upstreamRes: { status: number; url: string } | null = null;

      try {
        const page = await fetchPage(effectiveTargetUrl, Math.min(4500, remainingMs()));
        effectiveTargetUrl = page.finalUrl;
        upstreamRes = { status: page.status, url: page.finalUrl };
        if (page.status === 200 && !page.blockedRedirect) {
          html = page.html;
          if (isWatchPlayerUnavailable(html, effectiveTargetUrl, page.status)) {
            isUnavailable = true;
          }
        } else {
          isUnavailable = true;
        }
      } catch (err) {
        isUnavailable = true;
      }

      // Se a rota inicial falhou, testa todas as variantes concorrentemente em paralelo (sem esperar uma por uma)
      if (isUnavailable) {
        const alternateVariants: string[] = [];
        if (effectiveTargetUrl.includes("/tvshow/")) {
          alternateVariants.push(effectiveTargetUrl.replace("/tvshow/", "/series/"));
          alternateVariants.push(effectiveTargetUrl.replace("/tvshow/", "/serie/"));
        } else if (effectiveTargetUrl.includes("/series/")) {
          alternateVariants.push(effectiveTargetUrl.replace("/series/", "/tvshow/"));
          alternateVariants.push(effectiveTargetUrl.replace("/series/", "/serie/"));
        } else if (effectiveTargetUrl.includes("/serie/")) {
          alternateVariants.push(effectiveTargetUrl.replace("/serie/", "/series/"));
          alternateVariants.push(effectiveTargetUrl.replace("/serie/", "/tvshow/"));
        }

        if (alternateVariants.length > 0 && remainingMs() > 300) {
          const probeVariant = async (altUrl: string): Promise<{ url: string; status: number; html: string }> => {
            const page = await fetchPage(altUrl, Math.min(4000, remainingMs()));
            if (page.status === 200 && !page.blockedRedirect && !isWatchPlayerUnavailable(page.html, page.finalUrl, page.status)) {
              return { url: page.finalUrl, status: page.status, html: page.html };
            }
            throw new Error("Unavailable");
          };

          try {
            // Executa todas as variantes em paralelo: a primeira que responder com sucesso vence imediatamente!
            const winner = await Promise.any(alternateVariants.map(probeVariant));
            effectiveTargetUrl = winner.url;
            upstreamRes = { status: winner.status, url: winner.url };
            html = winner.html;
            isUnavailable = false;

            // Salva no cache o prefixo que funcionou para essa série
            if (seriesId) {
              const matchedWinner = winner.url.match(/\/(tvshow|series|serie)\//);
              if (matchedWinner) {
                setBoundedMapEntry(watchPlayerWorkingPrefixCache, seriesId, { prefix: matchedWinner[1], timestamp: Date.now() }, 1000);
              }
            }
          } catch (e) {
            // Nenhuma variante respondeu positivamente
          }
        }
      }

      if (isUnavailable) {
        console.warn(`[WatchPlayer Stream Status ${upstreamRes?.status ?? "sem resposta"}]: Episódio não encontrado ou tela de login no WatchPlayer (${effectiveTargetUrl}). Acionando fallback.`);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(404).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <head>
            <meta charset="utf-8">
            <style>
              html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
            </style>
          </head>
          <body>
            <script>
              try {
                window.parent.postMessage({ 
                  type: "WATCHPLAY_UNAVAILABLE", 
                  reason: "content_not_found",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
      }

      // 0.05 Filtro de Idioma: versão Legendada/Inglês provada aciona o
      // fallback pra buscar Dublado nos outros servidores. O filtro é
      // repetido DEPOIS da tela de escolha (A1): a página inicial pode
      // não ter marcador e a opção escolhida ser a legendada.
      const sendLegendadoUnavailable = () => {
        console.warn(`[WatchPlayer Stream]: Versão Legendada/Inglês detectada (${effectiveTargetUrl}). Acionando fallback para buscar versão PT-BR.`);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(404).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <head>
            <meta charset="utf-8">
            <style>
              html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
            </style>
          </head>
          <body>
            <script>
              try {
                window.parent.postMessage({
                  type: "WATCHPLAY_UNAVAILABLE",
                  reason: "english_language",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
      };
      if (isWatchLegendadoHtml(html)) return sendLegendadoUnavailable();

      // 0.0 Se o WatchPlayer retornou uma página de escolha de players intermediária (ex: "Escolha uma opção de player"),
      // auto-seleciona a opção prioritária (Dublado PT-BR / ?player=0) no próprio servidor de forma invisível
      if (
        html.includes("player-choice") ||
        html.includes("player-choice-option") ||
        html.includes("player-choice-title") ||
        /Escolha uma op[çc][ãa]o/i.test(html)
      ) {
        const optionMatches = [
          ...html.matchAll(/<a[^>]*class=["'][^"']*player-choice-option[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)
        ];
        // Prioriza estritamente Dublado PT-BR; só-legendado explícito
        // é indisponível pra cascata dublada (não escolhe a primeira).
        let selectedHref = selectWatchPlayerChoice(
          optionMatches.map(match => ({ href: match[1], text: match[2] })),
        ) || "";
        if (!selectedHref && optionMatches.length > 0) {
          return sendLegendadoUnavailable();
        }
        if (!selectedHref && !effectiveTargetUrl.includes("player=")) {
          selectedHref = "?player=0";
        }

        if (selectedHref) {
          const choiceUrl = new URL(selectedHref, effectiveTargetUrl).toString();
          if (!(await isAllowedWatchUrl(choiceUrl))) {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.status(404).send(buildSilentChoiceUnavailable());
          }
          console.log(`[WatchPlayer Stream] Auto-resolvendo tela de opções para o player direto: ${choiceUrl}`);
          effectiveTargetUrl = choiceUrl;
          try {
            const choicePage = await fetchPage(effectiveTargetUrl, remainingMs());
            if (choicePage.status === 200 && !choicePage.blockedRedirect && !isWatchPlayerUnavailable(choicePage.html, choicePage.finalUrl, choicePage.status)) {
              html = choicePage.html;
              effectiveTargetUrl = choicePage.finalUrl;
            } else {
              isUnavailable = true;
            }
          } catch (err: any) {
            console.warn("[WatchPlayer Choice Resolution Error]:", err.message);
            isUnavailable = true;
          }

          if (isUnavailable) {
            console.warn(`[WatchPlayer Stream]: Opção de player inválida ou inacessível (${effectiveTargetUrl}). Acionando fallback.`);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.status(404).send(`
              <!DOCTYPE html>
              <html lang="pt-BR">
              <head>
                <meta charset="utf-8">
                <style>
                  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
                </style>
              </head>
              <body>
                <script>
                  try {
                    window.parent.postMessage({ 
                      type: "WATCHPLAY_UNAVAILABLE", 
                      reason: "choice_unavailable",
                      playerFrameUrl: window.location.href
                    }, "*");
                  } catch(e) {}
                </script>
              </body>
              </html>
            `);
          }
        }
      }

      // A1: repete o filtro de idioma na página pós-escolha.
      if (isWatchLegendadoHtml(html)) return sendLegendadoUnavailable();

      // 0. Bloqueio definitivo do Superflix via heurística robusta (regex multi-domínio, meta refresh, scripts e redirects)
      const isFallbackMode = isSuperflixDetected(html, effectiveTargetUrl) || (upstreamRes?.url ? isSuperflixDetected("", upstreamRes.url) : false);

      if (isFallbackMode) {
        console.warn(`[Superflix Banido]: WatchPlayer tentou redirecionar para Superflix (${effectiveTargetUrl}). Bloqueando e acionando fallback.`);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(404).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <head>
            <meta charset="utf-8">
            <style>
              html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
            </style>
          </head>
          <body>
            <script>
              try {
                window.parent.postMessage({ 
                  type: "WATCHPLAY_UNAVAILABLE", 
                  reason: "superflix_banned",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
      }

      // 0.05 Fail-fast: se o WatchPlayer embutiu createMyPlayer({ url: "...m3u8" }) mas o manifesto
      // retorna 404 na CDN (ex.: temporada recém-lançada no TMDB ainda sem arquivo no WatchPlayer),
      // emite WATCHPLAY_UNAVAILABLE em ~300ms em vez de travar 10s tentando 5x o 404 no ArtPlayer.
      if (/createMyPlayer\s*\(/i.test(html) && /url\s*:\s*["']https?:\\?\/\\?\//i.test(html)) {
        // Tri-state: só "dead" provado (404/410/corpo não-HLS) emite
        // unavailable. 401/403 é recusa de assinatura = "unknown" — o
        // proxy + re-assinatura podem tocar, presença não some.
        const verdict = remainingMs() < 300 ? "live" : await verifyWatchPlayerHtmlStreamVerdict(html, Math.min(2000, remainingMs()));
        if (verdict === "dead") {
          console.warn(`[WatchPlayer Proxy] Stream embutido morto (404/inválido) para ${targetUrl}. Emitindo WATCHPLAY_UNAVAILABLE rápido.`);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          return res.status(200).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <body style="margin:0;padding:0;background:#000;overflow:hidden;">
            <script>
              try {
                window.parent.postMessage({
                  type: "WATCHPLAY_UNAVAILABLE",
                  reason: "m3u8_not_found",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
        }
      }

      // 0.1 Remoção do devtools detector e scripts que redirecionam para tela preta/404
      html = html.replace(/<script[^>]*devtools[^>]*><\/script>/gi, "");
      html = html.replace(/<script[^>]*analytics\.js[^>]*><\/script>/gi, "");
      html = html.replace(/<script[^>]*>[\s\S]*?devtoolsDetector[\s\S]*?<\/script>/gi, "");

      // 1. Ativar AUTO_PLAY_ENABLED no player oficial
      html = html.replace(/var AUTO_PLAY_ENABLED = false;/g, "var AUTO_PLAY_ENABLED = true;");
      html = html.replace(/AUTO_PLAY_ENABLED && options\.length == 1/g, "true");

      // 2. Redirecionar requisições da API interna para o proxy local e garantir carregamento dos assets (suporta v1 e v2)
      // URL nossa NUNCA relativa à raiz: o <base> do Watch (5.1) faz
      // fetch/XHR resolverem '/api/...' contra o host do Watch, não
      // contra a VPS. Absoluta com window.location.origin (a origem
      // real do iframe, sem depender de Host/forwarded no servidor).
      html = html.replace(/(?:var|let|const)\s+HOME_URL\s*=\s*['"]https:\/\/v[12]\.watchplay\.shop\/?['"];?/g, "var HOME_URL = (window.__PI_OWN_ORIGIN__ || window.location.origin) + '/api/watchplay-proxy';");
      html = html.replace(/\$\{HOME_URL\}\/api/g, () => "${window.__PI_OWN_ORIGIN__ || window.location.origin}/api/watchplay-proxy-api");
      html = html.replace(/HOME_URL(\s*\+\s*['"])\/api\//g, "(window.__PI_OWN_ORIGIN__ || window.location.origin)$1/api/watchplay-proxy-api/");
      html = html.replace(/HOME_URL(\s*\+\s*['"])\/api(?=['"])/g, "(window.__PI_OWN_ORIGIN__ || window.location.origin)$1/api/watchplay-proxy-api");
      html = html.replace(/src=["']\/assets\//g, 'src="https://v2.watchplay.shop/assets/');
      html = html.replace(/href=["']\/assets\//g, 'href="https://v2.watchplay.shop/assets/');

      // 3. Remover rastreadores, banners conhecidos, loaders nativos e telas de escolha
      html = html.replace(/_wau\.push\([^)]*\);?/g, "");
      html = html.replace(/<main[^>]*class=["'][^"']*player-choice[^"']*["'][^>]*>[\s\S]*?<\/main>/gi, "");
      html = html.replace(/<a[^>]*class=["'][^"']*player-back-options[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, "");
      html = html.replace(/<div[^>]*class=["'][^"']*changeOptions[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, "");
      html = html.replace(/Mostrar\s*Op[çc][õo]es/gi, "");
      html = html.replace(/\$\('body'\)\.append\(`<div class="player_loading">[\s\S]*?<\/div>`\);/g, "/* player_loading bloqueado */");
      html = html.replace(/\$\('body'\)\.append\(textoContexto\);/g, "/* notify bloqueado */");

      // 4. Inutilizar todos os controles e overlays nativos do Artplayer na própria inicialização
      html = html.replace(/setting:\s*true,/g, "setting: false,");
      html = html.replace(/pip:\s*true,/g, "pip: false,");
      html = html.replace(/playbackRate:\s*true,/g, "playbackRate: false,");
      html = html.replace(/aspectRatio:\s*true,/g, "aspectRatio: false,");
      html = html.replace(/lock:\s*true,/g, "lock: false,");
      html = html.replace(/fastForward:\s*true,/g, "fastForward: false,");
      html = html.replace(/autoOrientation:\s*true,/g, "autoOrientation: false,");
      html = html.replace(/fullscreen:\s*true,/g, "fullscreen: false,");
      html = html.replace(/fullscreenWeb:\s*true,/g, "fullscreenWeb: false,");

      // 4.0 Suporte robusto a filmes diretos com createMyPlayer e Artplayer
      html = html.replace(/createMyPlayer\(\s*\{/g, "window.artInstance = createMyPlayer({ autoplay: true, ");
      html = html.replace(/autoplay:\s*false/g, "autoplay: true");

      html = html.replace(
        /artInstance = new Artplayer\(\{/g,
        `${ARTPLAYER_VOLUME_FIX_SNIPPET}
          artInstance = new Artplayer({
            volume: 1,
            controls: [],
            hotkey: false,
            gesture: false,
            miniProgressBar: false,
            backdrop: false,
            playsInline: true,
            autoPlayback: false,
            icons: { state: '' },`
      );

      // 4.1 Otimização de Buffer e ABR estilo Netflix no Hls.js
      html = html.replace(
        /maxBufferLength:\s*10,\s*maxMaxBufferLength:\s*20/g,
        `enableWorker: true,
         lowLatencyMode: false,
         maxBufferLength: 60,
         maxMaxBufferLength: 120,
         maxBufferSize: 100 * 1000 * 1000,
         maxBufferHole: 0.5,
         backBufferLength: 90,
         abrEwmaDefaultEstimate: 4000000,
         abrBandWidthFactor: 0.85,
         abrBandWidthUpFactor: 0.7,
         fragLoadingMaxRetry: 6,
         manifestLoadingMaxRetry: 6,
         levelLoadingMaxRetry: 6,
         fragLoadingRetryDelay: 500`
      );

      // 5. Ocultar seletores nativos e carrossel de episódios no HTML inicial
      html = html.replace(
        /<div class="players_select_container">/g,
        '<div class="players_select_container" style="display:none !important; opacity:0 !important; visibility:hidden !important; pointer-events:none !important;">'
      );
      html = html.replace(
        /<div class="player_container">/g,
        '<div class="player_container visible" style="position:absolute !important; top:0 !important; left:0 !important; width:100% !important; height:100% !important; transition:none !important;">'
      );

      // 5.1 Garantir que todos os scripts, estilos e fontes carreguem da CDN oficial (v2.watchplay.shop) sem redirect 301 em cascata
      html = html.replace(/(src|href)=["']\/assets\/([^"']+)["']/gi, '$1="https://v2.watchplay.shop/assets/$2"');
      // <base> MANTIDA: asset relativo fora de /assets (src="assets/…",
      // poster, CSS url(…), href relativo) só resolve pro Watch com
      // ela — removê-la quebraria esses. O preço é que URL nossa
      // relativa à raiz seria sequestrada pro host do Watch, por isso
      // toda URL /api/watch* nossa sai absoluta com a nossa origem
      // (HOME_URL acima, piOwnApiUrl/piWatchProxySource e o token
      // embutido no HTML final). Primeira da página (logo após <head>,
      // com ou sem atributos): vence eventual <base> do upstream, que
      // o sanitizador mantém só se for do Watch; CSP base-uri trava
      // troca posterior.
      html = html.replace(/<head[^>]*>/i, (tag) => `${tag}<base href="https://v2.watchplay.shop/">`);

      // 6. Injetar CSS de blackout absoluto e script de monitoramento no <head>
      const autoPlayInjection = `
        <style>
          * {
            -webkit-tap-highlight-color: transparent !important;
          }

          html, body {
            background: #000 !important;
            margin: 0 !important;
            padding: 0 !important;
            width: 100% !important;
            height: 100% !important;
            overflow: hidden !important;
          }

          /* Oculta tudo que não for o vídeo: seletores de opções, carrossel, banners, toasts e loaders nativos */
          .players_select_container,
          .player-choice,
          .player-choice-card,
          .player-choice-options,
          .player-choice-option,
          .player-back-options,
          #player-choice-title,
          [class*="player-choice"],
          [class*="player-back"],
          .seasonepisodeSelector,
          .seasonSelector,
          .episodeSelector,
          .player_select_item,
          .player_loading,
          .changeOptions,
          .changeEpisode,
          .btn-opcoes,
          .mostrar_opcoes,
          #mostrar_opcoes,
          .embedder_especial,
          .embedder_info,
          .shion_native_notify_system,
          #_wau_container,
          [class*="player_loading"],
          [class*="seasonepisode"],
          [class*="select_language"],
          [class*="languages_selector"],
          [class*="changeOptions"],
          [class*="players_select"],
          [class*="option"],
          [id*="option"],
          .art-poster {
            display: none !important;
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            width: 0 !important;
            height: 0 !important;
            z-index: -9999 !important;
          }

          /* Container do player e raiz do Artplayer: SEMPRE visíveis e em tela cheia */
          .player_container,
          .player_container.visible,
          .player_container .infra,
          #artplayer-container,
          #tv-player,
          .art-video-player {
            display: block !important;
            position: absolute !important;
            top: 0 !important;
            left: 0 !important;
            width: 100% !important;
            height: 100% !important;
            opacity: 1 !important;
            visibility: visible !important;
            transition: none !important;
            transform: none !important;
            background: #000 !important;
            pointer-events: auto !important;
          }

          /* O vídeo original é a única coisa exibida com foco total */
          video,
          .art-video,
          .art-video-player video {
            display: block !important;
            position: absolute !important;
            top: 0 !important;
            left: 0 !important;
            width: 100% !important;
            height: 100% !important;
            object-fit: contain !important;
            opacity: 1 !important;
            visibility: visible !important;
            background: #000 !important;
            z-index: 5 !important;
          }

          /* BLINDAGEM COMPLETA DOS CONTROLES NATIVOS DO ARTPLAYER:
             Oculta a barra de controles e menus nativos para a Skin Netflix assumir,
             mas NUNCA destrói a camada de vídeo nem impede o funcionamento do player. */
          body.hide-native-controls .art-top,
          body.hide-native-controls .art-bottom,
          body.hide-native-controls .art-controls,
          body.hide-native-controls .art-controls-left,
          body.hide-native-controls .art-controls-center,
          body.hide-native-controls .art-controls-right,
          body.hide-native-controls .art-settings,
          body.hide-native-controls .art-setting,
          body.hide-native-controls .art-subtitle-setting,
          body.hide-native-controls .art-contextmenu,
          body.hide-native-controls .art-danmuku,
          body.hide-native-controls .art-fast-forward,
          body.hide-native-controls .art-lock,
          body.hide-native-controls .art-poster,
          body.hide-native-controls .art-notice,
          body.hide-native-controls .art-notice-inner,
          body.hide-native-controls .art-info,
          body.hide-native-controls .art-info-panel,
          body.hide-native-controls .art-progress,
          body.hide-native-controls .art-progress-loaded,
          body.hide-native-controls .art-progress-played,
          body.hide-native-controls .art-progress-highlight,
          body.hide-native-controls .art-progress-tip,
          body.hide-native-controls .art-control,
          body.hide-native-controls .art-control-fullscreen,
          body.hide-native-controls .art-control-volume,
          body.hide-native-controls .art-control-play,
          body.hide-native-controls .art-control-time,
          body.hide-native-controls [class*="art-control"],
          body.hide-native-controls .art-volume-panel,
          body.hide-native-controls .art-icon-state,
          body.hide-native-controls .wp-seek-10,
          body.hide-native-controls .wp-seek-back,
          body.hide-native-controls .wp-seek-forward,
          body.hide-native-controls [class*="wp-seek"],
          body.hide-native-controls #pip-skip-intro-btn,
          body.hide-native-controls #pip-skip-toast,
          body.hide-native-controls #tv-player .art-bottom,
          body.hide-native-controls #tv-player .art-controls,
          body.hide-native-controls #tv-player [class*="art-control"],
          body.hide-native-controls #tv-player .art-progress {
            display: none !important;
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            animation: none !important;
          }

          /* Ocultar elementos de estado sem usar display: none para não quebrar o Artplayer */
          .art-state,
          .art-layer-state,
          .art-loading,
          .art-layer-loading,
          .art-mask {
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            animation: none !important;
          }
        </style>

        <script>
          (function() {
            // Recebe estado da skin do iframe pai para mostrar/ocultar controles nativos
            window.addEventListener("message", function(e) {
              if (e.source !== window.parent) return;
              if (e.data && e.data.type === "NETFLIX_SKIN_ACTIVE") {
                document.body.classList.add("hide-native-controls");
              } else if (e.data && e.data.type === "NETFLIX_SKIN_INACTIVE") {
                document.body.classList.remove("hide-native-controls");
              }
            });

            // 0. Otimização Agressiva de Buffer e Fast-Seek no Hls.js
            function applyHlsFastSeekConfig(cfg) {
              if (!cfg) return;
              try {
                cfg.enableWorker = true;
                cfg.lowLatencyMode = false;
                cfg.maxBufferLength = 60; // 60s de buffer à frente para busca ágil
                cfg.maxMaxBufferLength = 120; // 120s mantidos conforme requisitado
                cfg.backBufferLength = 90; // Libera imediatamente segmentos passados da memória
                cfg.maxBufferSize = 100 * 1000 * 1000;
                cfg.maxBufferHole = 0.5;
                cfg.nudgeOffset = 0.15; // Nudge automático para transpor gaps de keyframe
                cfg.nudgeMaxRetry = 6;
                cfg.maxFragLookUpTolerance = 0.25;
                cfg.highBufferWatchdogPeriod = 1.5;
                cfg.startFragPrefetch = true; // Pré-busca o próximo segmento ao avançar
                cfg.progressive = true; // Decodificação progressiva imediata
                cfg.fragLoadingTimeOut = 20000;
                cfg.fragLoadingMaxRetry = 6;
                cfg.fragLoadingRetryDelay = 500;
                cfg.levelLoadingTimeOut = 20000;
                cfg.levelLoadingMaxRetry = 6;
                cfg.manifestLoadingTimeOut = 20000;
                cfg.manifestLoadingMaxRetry = 6;
              } catch(err) {}
            }

            // Página efetiva deste player (variante/opção já resolvidas
            // no servidor). Em origem opaca o Referer das chamadas à
            // nossa API vem truncado na origem (sem ?url=<página>), e o
            // token nascia sem page — re-assinatura sem página certa.
            // O guard anexa wp=<página> e o servidor valida
            // (isWatchProxyEntryUrl) antes de cair pro Referer.
            var piWatchPageUrl = ${JSON.stringify(isWatchProxyEntryUrl(effectiveTargetUrl) ? effectiveTargetUrl : "").replace(/</g, "\\u003c")};

            // URL nossa (/api/watch*) absoluta na nossa origem: com o
            // <base> do Watch no documento, '/api/watch-hls?tok=' e
            // '/api/watchplay-proxy-api' relativos à raiz resolviam
            // contra document.baseURI e iam pro host do Watch, nunca
            // pra VPS. Relativa, já nossa ou já sequestrada pelo base
            // (host do Watch com path nosso) vira origin+path+query;
            // qualquer outra URL passa intacta.
            function piOwnApiUrl(url) {
              try {
                if (typeof url !== 'string') return url;
                var parsed = new URL(url, window.location.href);
                var ownPaths = ['/api/watch-hls', '/api/watchplay-proxy', '/api/watchplay-proxy-api', '/api/watchplayer-stream'];
                // Prefixo com fronteira '/': sub-rota sob a base
                // (/api/watchplay-proxy-api/api) também é nossa e
                // resolvia contra o <base>; igualdade exata a perdia.
                // Fronteira evita casar irmã só parecida
                // (/api/watchplay-proxy-iframe não entra).
                var isOwnPath = ownPaths.some(function(p) {
                  return parsed.pathname === p || parsed.pathname.indexOf(p + '/') === 0;
                });
                if (!isOwnPath) return url;
                if (url.charAt(0) === '/' || parsed.origin === (window.__PI_OWN_ORIGIN__ || window.location.origin) ||
                    parsed.hostname === 'watchplay.shop' || parsed.hostname.endsWith('.watchplay.shop')) {
                  var search = parsed.search;
                  // wp= sem re-serializar a query inteira (tok/raw_url
                  // verbatim): troca o valor se já houver, senão anexa.
                  if (typeof piWatchPageUrl === 'string' && piWatchPageUrl) {
                    var wpParam = 'wp=' + encodeURIComponent(piWatchPageUrl);
                    if (/[?&]wp=/.test(search)) {
                      search = search.replace(/([?&])wp=[^&]*/, function(_m, sep) { return sep + wpParam; });
                    } else {
                      search += (search ? '&' : '?') + wpParam;
                    }
                  }
                  return (window.__PI_OWN_ORIGIN__ || window.location.origin) + parsed.pathname + search;
                }
              } catch(e) {}
              return url;
            }

            // Irmãos dinâmicos: fetch/XHR do player com URL nossa
            // relativa (token vindo do JSON da API, segmento fora do
            // loadSource) também resolvem contra o <base>. Guarda
            // estreita: só reescreve os paths nossos acima.
            try {
              if (typeof window.fetch === 'function' && !window.fetch.__piOwnApiGuard) {
                var origFetch = window.fetch;
                var guardedFetch = function(input, init) {
                  try {
                    if (typeof input === 'string') input = piOwnApiUrl(input);
                    else if (typeof URL !== 'undefined' && input instanceof URL) input = piOwnApiUrl(input.toString());
                    else if (typeof Request !== 'undefined' && input instanceof Request) {
                      var rewritten = piOwnApiUrl(input.url);
                      if (rewritten !== input.url) input = new Request(rewritten, input);
                    }
                  } catch(e) {}
                  return origFetch.call(this, input, init);
                };
                guardedFetch.__piOwnApiGuard = true;
                window.fetch = guardedFetch;
              }
              if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype &&
                  !XMLHttpRequest.prototype.__piOwnApiGuard) {
                var origXhrOpen = XMLHttpRequest.prototype.open;
                XMLHttpRequest.prototype.open = function(method, url) {
                  var args = Array.prototype.slice.call(arguments);
                  try {
                    if (typeof url === 'string') args[1] = piOwnApiUrl(url);
                    else if (typeof URL !== 'undefined' && url instanceof URL) args[1] = piOwnApiUrl(url.toString());
                  } catch(e) {}
                  return origXhrOpen.apply(this, args);
                };
                XMLHttpRequest.prototype.__piOwnApiGuard = true;
              }
            } catch(e) {}

            // Playlist/segmento do Watch passam pelo proxy da VPS (mesmo
            // egress de quem assinou): URL do CDN montada no navegador
            // (getepi/action_secure_sign) é reescrita pro proxy; token
            // já emitido pelo servidor passa direto — ABSOLUTO na nossa
            // origem, senão o loadSource do Hls.js resolve o relativo
            // contra o <base> do Watch. 401/403 fatal de rede = UMA
            // re-tentativa com re-assinatura (rs=1) antes do fallback
            // de servidor; segunda falha cai no fluxo normal.
            function piWatchProxySource(url) {
              try {
                if (typeof url !== 'string') return url;
                if (url.indexOf('/api/watch-hls') !== -1) return piOwnApiUrl(url);
                var parsed = new URL(url, window.location.href);
                var host = parsed.hostname.toLowerCase();
                // endsWith, não slice: '.watchplay.shop' tem 15 chars e
                // slice(-14) nunca casava — subdomínio do Watch passava
                // direto pro CDN sem proxy.
                var isWatchCdn = host === 'hclod.qzz.io' || host.endsWith('.hclod.qzz.io') ||
                  host === 'watchplay.shop' || host.endsWith('.watchplay.shop');
                if (parsed.protocol === 'https:' && isWatchCdn && /\\.m3u8($|\\?)/i.test(parsed.pathname + parsed.search)) {
                  // Via piOwnApiUrl: ganha wp=<página> p/ o watch-hls
                  // saber onde re-assinar (u= não carrega página).
                  return piOwnApiUrl('/api/watch-hls?u=' + encodeURIComponent(parsed.toString()));
                }
              } catch(e) {}
              return url;
            }

            function patchHlsConstructor(HlsClass) {
              if (!HlsClass || HlsClass.__patchedFastSeek) return HlsClass;
              var OrigHls = HlsClass;
              function PatchedHls(config) {
                config = config || {};
                applyHlsFastSeekConfig(config);
                var inst = new OrigHls(config);
                window.__lastHlsInstance = inst;
                try {
                  var origLoadSource = inst.loadSource.bind(inst);
                  // Retry de re-assinatura é POR FONTE/instância: a flag
                  // global antiga nunca resetava e o segundo episódio/
                  // fonte na mesma página ficava sem a re-tentativa.
                  // loadSource externo rearma; a re-tentativa em si usa
                  // origLoadSource direto e não se rearma.
                  var clearResignPending = function() {
                    inst.__piWatchResignRetryPending = false;
                    window.__piWatchResignRetryPending = false;
                    if (inst.__piWatchResignTimer) {
                      clearTimeout(inst.__piWatchResignTimer);
                      inst.__piWatchResignTimer = null;
                    }
                  };
                  inst.loadSource = function(url) {
                    inst.__piWatchResignRetryUsed = false;
                    clearResignPending();
                    inst.__piWatchSource = piWatchProxySource(url);
                    return origLoadSource(inst.__piWatchSource);
                  };
                  // Pending fecha por EVENTO de sucesso (manifesto/nível/
                  // fragmento), não por timer fixo de 8s que expirava no
                  // meio da re-assinatura e derrubava pro fallback. O
                  // timer é só teto de segurança >= orçamento do manifesto
                  // (20s de timeout + re-assinatura), com geração pra um
                  // timer velho não limpar um pending novo.
                  if (OrigHls.Events) {
                    ['MANIFEST_PARSED', 'LEVEL_LOADED', 'FRAG_BUFFERED'].forEach(function(name) {
                      if (OrigHls.Events[name]) {
                        inst.on(OrigHls.Events[name], function() {
                          if (inst.__piWatchResignRetryPending) clearResignPending();
                        });
                      }
                    });
                  }
                  if (OrigHls.Events && OrigHls.Events.ERROR) {
                    inst.on(OrigHls.Events.ERROR, function(_evt, data) {
                      try {
                        var code = data && data.response && data.response.code;
                        var isNetwork = data && (data.type === 'networkError' ||
                          (OrigHls.ErrorTypes && data.type === OrigHls.ErrorTypes.NETWORK_ERROR));
                        if (!data || !data.fatal || !isNetwork || (code !== 401 && code !== 403)) return;
                        if (inst.__piWatchResignRetryUsed) {
                          // Segunda recusa fatal já com a fonte re-assinada
                          // (não o eco imediato do primeiro erro): fecha o
                          // pending e deixa o fallback agir sem esperar o teto.
                          if (inst.__piWatchResignRetryPending &&
                              Date.now() - (inst.__piWatchResignStartedAt || 0) > 1000) {
                            clearResignPending();
                          }
                          return;
                        }
                        if (!inst.__piWatchSource) return;
                        inst.__piWatchResignRetryUsed = true;
                        inst.__piWatchResignRetryPending = true;
                        window.__piWatchResignRetryPending = true;
                        inst.__piWatchResignStartedAt = Date.now();
                        var generation = (inst.__piWatchResignGeneration || 0) + 1;
                        inst.__piWatchResignGeneration = generation;
                        console.warn('[WatchPlayer] Playlist recusada (' + code + '), re-assinando uma vez antes do fallback.');
                        var sep = inst.__piWatchSource.indexOf('?') === -1 ? '?' : '&';
                        origLoadSource(inst.__piWatchSource + sep + 'rs=1');
                        if (typeof inst.startLoad === 'function') inst.startLoad();
                        inst.__piWatchResignTimer = setTimeout(function() {
                          if (inst.__piWatchResignGeneration === generation) clearResignPending();
                        }, 30000);
                      } catch(e) {}
                    });
                  }
                } catch(e) {}
                return inst;
              }
              PatchedHls.prototype = OrigHls.prototype;
              Object.keys(OrigHls).forEach(function(k) {
                try { PatchedHls[k] = OrigHls[k]; } catch(e) {}
              });
              if (OrigHls.DefaultConfig) {
                applyHlsFastSeekConfig(OrigHls.DefaultConfig);
                PatchedHls.DefaultConfig = OrigHls.DefaultConfig;
              }
              PatchedHls.__patchedFastSeek = true;
              return PatchedHls;
            }

            if (window.Hls) {
              window.Hls = patchHlsConstructor(window.Hls);
            }
            try {
              var _Hls = window.Hls;
              Object.defineProperty(window, 'Hls', {
                configurable: true,
                enumerable: true,
                get: function() { return _Hls; },
                set: function(val) {
                  _Hls = patchHlsConstructor(val);
                }
              });
            } catch(e) {}

            // 1. MutationObserver que oculta overlays nativos adicionados dinamicamente
            // CUIDADO: não ocultar 'art-video-player' (container raiz) nem elementos de vídeo
            var observer = new MutationObserver(function(mutations) {
              for (var i = 0; i < mutations.length; i++) {
                var added = mutations[i].addedNodes;
                for (var j = 0; j < added.length; j++) {
                  var node = added[j];
                  if (node.nodeType !== 1) continue;
                  var cls = typeof node.className === 'string' ? node.className : '';
                  var tag = (node.tagName || '').toUpperCase();
                  // Remove poster padrao para evitar imagem de fundo (fundo cinza piscando)
                  if (tag === 'VIDEO') {
                    node.setAttribute('poster', 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
                  }
                  // Nunca tocar no container raiz do Artplayer nem nos elementos de vídeo para outras propriedades
                  if (cls.indexOf('art-video-player') !== -1 || tag === 'VIDEO') continue;
                  // Ocultar apenas elementos de overlay nativos desnecessários
                  if (
                    cls.indexOf('player_loading') !== -1 ||
                    cls.indexOf('shion_native') !== -1 ||
                    cls === 'art-state' ||
                    cls === 'art-mask' ||
                    cls === 'art-loading' ||
                    cls === 'art-notice' ||
                    cls === 'art-notice-inner'
                  ) {
                    if (cls !== 'art-state' && cls !== 'art-mask' && cls !== 'art-loading') {
                      node.style.setProperty('display', 'none', 'important');
                    }
                    node.style.setProperty('opacity', '0', 'important');
                    node.style.setProperty('visibility', 'hidden', 'important');
                    node.style.setProperty('pointer-events', 'none', 'important');
                  }
                }
              }
            });
            observer.observe(document.documentElement, { childList: true, subtree: true });

            // Identidade deste título/episódio p/ escopar o restore de
            // posição do AV Sync: o parâmetro url (alvo do embed) sem o
            // t= de retomada. Sem escopo, posição salva num título
            // vazava p/ outro aberto depois na mesma aba.
            function piAvsyncIdentity() {
              try {
                var params = new URLSearchParams(window.location.search);
                var target = params.get('url');
                if (target) return 'url:' + target;
                params.delete('t');
                return window.location.pathname + '?' + params.toString();
              } catch(e) { return window.location.pathname; }
            }

            // ?t=<segundos> da URL do iframe: posiciona na carga, uma
            // vez, quando houver metadados. Não briga com a retomada
            // existente: SEEK explícito da skin cancela o pendente e o
            // restore do AV Sync (posição mais recente, pós-reload)
            // vence o t. t no fim/além da duração não seeka (concluído
            // é decisão do modal, não pula pro ended).
            var initialResumeTime = ${initialResumeTime};
            var piInitialSeekDone = initialResumeTime <= 2;
            var piExplicitSeekReceived = false;
            function piAvsyncRestorePending() {
              try {
                var rawRestore = sessionStorage.getItem('_pi_avsync_seek_pos');
                if (!rawRestore) return false;
                var savedRestore = JSON.parse(rawRestore);
                return !!(savedRestore && typeof savedRestore === 'object' &&
                  savedRestore.identity === piAvsyncIdentity() &&
                  typeof savedRestore.at === 'number' && Date.now() - savedRestore.at < 5 * 60 * 1000 &&
                  parseFloat(savedRestore.pos) > 1);
              } catch(e) { return false; }
            }
            var piUserPaused = false;
            var piAvsyncRestorePendingSince = 0;
            // Restore de posição pós-reload do AV Sync. Extraído do
            // autoStartTimer: ele encerrava no play com readyState>=1
            // antes do restore (que exige >=3) e a posição voltava a
            // 0:00. Agora quem chama é o timer, o interval de status
            // (250ms) e o canplay — restore pendente sobrevive ao fim
            // do autoStart. Seek explícito da skin cancela o restore.
            function applyAvsyncRestore(v) {
              if (!v || window._piSeekRestored) return;
              if (piExplicitSeekReceived) {
                try { sessionStorage.removeItem('_pi_avsync_seek_pos'); } catch(e) {}
                window._piSeekRestored = true;
                return;
              }
              // Espera readyState >= 3 (HAVE_FUTURE_DATA): seek HLS com
              // readyState baixo (só metadata) falha/tela preta.
              if (v.readyState < 3) return;
              try {
                var seekPos = sessionStorage.getItem('_pi_avsync_seek_pos');
                if (!seekPos) return;
                var savedRestore = null;
                try { savedRestore = JSON.parse(seekPos); } catch(e) {}
                // Legado (número solto), outro título ou velho demais:
                // descarta sem seek — nunca vaza entre títulos.
                var restoreValid = savedRestore && typeof savedRestore === 'object' &&
                  savedRestore.identity === piAvsyncIdentity() &&
                  typeof savedRestore.at === 'number' && Date.now() - savedRestore.at < 5 * 60 * 1000;
                var pos = restoreValid ? parseFloat(savedRestore.pos) : NaN;
                if (!(pos > 1) || isNaN(pos)) {
                  sessionStorage.removeItem('_pi_avsync_seek_pos');
                  window._piSeekRestored = true;
                  return;
                }
                if (window._piSeekRetries === undefined) window._piSeekRetries = 0;
                window._piSeekRetries++;
                try {
                  if (window.artInstance && typeof window.artInstance.seek === 'number') {
                    window.artInstance.seek = pos;
                  } else if (window.artInstance && typeof window.artInstance.currentTime !== 'undefined') {
                    window.artInstance.currentTime = pos;
                  } else {
                    v.currentTime = pos;
                  }
                  console.warn('[A/V Sync v2] Restaurando posição após reload:', pos, 's (readyState=' + v.readyState + ', retry #' + window._piSeekRetries + ')');
                  // Play logo depois (HLS pode precisar pra requisitar
                  // segmentos da posição) — nunca por cima de pausa
                  // intencional; autoplay bloqueado cai p/ mudo avisado.
                  if (!piUserPaused) { try { v.play().catch(function(err){ if (!err || err.name !== "NotAllowedError") return; v.muted = true; v.play().then(function(){ try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {} }).catch(function(){}); }); } catch(e) {} }
                  sessionStorage.removeItem('_pi_avsync_seek_pos');
                  window._piSeekRestored = true;
                  // Restore aplicado vence o ?t= inicial.
                  window._piAvsyncRestoreApplied = true;
                  piInitialSeekDone = true;
                } catch(e) {
                  console.warn('[A/V Sync v2] Erro no seek de restore:', e?.message || e);
                  if (window._piSeekRetries >= 5) {
                    sessionStorage.removeItem('_pi_avsync_seek_pos');
                    window._piSeekRestored = true;
                  }
                }
              } catch(e) {}
            }
            function applyInitialResumeSeek(v) {
              if (piInitialSeekDone || piExplicitSeekReceived || !v) return;
              if (window._piAvsyncRestoreApplied) {
                piInitialSeekDone = true;
                return;
              }
              // Restore pendente vence o ?t=, mas NÃO marca done: se o
              // restore for descartado (inválido/expirado/falha), o ?t=
              // ainda posiciona em vez de voltar a 0:00.
              if (piAvsyncRestorePending()) return;
              var dur = v.duration;
              if (v.readyState < 1 || !dur || isNaN(dur) || dur === Infinity) return;
              if (initialResumeTime >= dur - 5 || (v.currentTime || 0) >= initialResumeTime - 2) {
                piInitialSeekDone = true;
                return;
              }
              piInitialSeekDone = true;
              // Sem play() aqui: quem toca é o autoplay/fluxo existente
              // (seek não pode atropelar pausa nem autoplay bloqueado).
              try { if (window.artInstance) window.artInstance.seek = initialResumeTime; } catch(e) {}
              try { v.currentTime = initialResumeTime; } catch(e) {}
            }

            // 2. Auto-Start rápido e resiliente para filmes e séries
            // Pausa intencional (PAUSE/toggle da skin): autoStart nunca
            // dá play por cima dela — sem flag, o tick de 60ms forçava
            // play nos primeiros 6s mesmo após PAUSE explícito.
            var tries = 0;
            var optionClicked = false;
            var autoStartTimer = setInterval(function() {
              // Orçamento de 6s NÃO corre durante a re-assinatura
              // 401/403 (janela própria de 30s) nem com a aba oculta
              // (timer/autoplay congelados): timeout_no_stream no meio
              // derrubava a re-tentativa/a abertura em segundo plano
              // pro fallback. Teto de 50 ticks durante o pending deixa
              // ~3s pós-sucesso pra duração/play aparecerem; se a
              // re-assinatura falhar, o erro fatal decide, não este
              // timer. O resto do tick (play, getepi, opção) continua.
              // Restore pendente segura o orçamento (teto 45s: depois
              // o timer pode encerrar, mas interval/canplay seguem
              // aplicando o restore quando readyState>=3 — posição
              // nunca é descartada pelo fim do autoStart).
              var piRestorePending = piAvsyncRestorePending() && !window._piSeekRestored;
              if (piRestorePending && !piAvsyncRestorePendingSince) piAvsyncRestorePendingSince = Date.now();
              var piRestoreHeld = piRestorePending &&
                (Date.now() - piAvsyncRestorePendingSince < 45000);
              var piAutoStartHeld = !!window.__piWatchResignRetryPending || document.hidden;
              if (piRestoreHeld) piAutoStartHeld = true;
              if (!piAutoStartHeld) tries++;
              else if (window.__piWatchResignRetryPending && tries > 50) tries = 50;

              // D) Detecção proativa do vídeo (Filmes via #tv-player e Séries)
              var v = getVideoElement();
              if (v) {
                applyAvsyncRestore(v);

                // Posiciona no ?t= antes do play audível (uma vez;
                // SEEK da skin/restore do AV Sync têm precedência).
                applyInitialResumeSeek(v);

                // Se o vídeo estiver pausado mas já com metadados ou pronto, tenta dar play
                if (!piUserPaused && v.paused && (v.readyState >= 1 || v.currentTime > 0)) {
                  v.play().catch(function(err) {
                    if (!err || err.name !== "NotAllowedError") return;
                    v.muted = true;
                    v.play().then(function() {
                      try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
                    }).catch(function() {});
                  });
                }
                // Se já possui duração válida ou está reproduzindo, envia status e estabiliza
                if ((v.duration > 0 && !isNaN(v.duration)) || v.currentTime > 0 || !v.paused) {
                  sendPlayerStatus(v);
                  if (!v.paused && !piRestoreHeld) {
                    clearInterval(autoStartTimer);
                    return;
                  }
                }
              }

              // A) Séries: aciona getepi imediatamente no episódio selecionado sem esperar dezenas de miniaturas
              var ep = document.querySelector('.episodeOption.active') || document.querySelector('.episodeOption');
              if (ep && window.$ && typeof window.getepi === 'function' && !window._epAutoTriggered) {
                window._epAutoTriggered = true;
                window.$(ep).removeClass('active');
                window.getepi(window.$(ep));
              }

              // B) Seletor de áudio (Dublado preferencialmente)
              var dublado = document.querySelector('.select_language[data-target="1"]');
              if (dublado && !dublado.classList.contains('active')) {
                dublado.click();
              }

              // C) Clica na opção de player assim que surgir (preferindo sempre versões com qualidade normal HD/FHD)
              if (!optionClicked) {
                var choiceOptions = Array.prototype.slice.call(document.querySelectorAll('.player-choice-option, a[href*="player="]'));
                if (choiceOptions.length > 0) {
                  // Filtra priorizando opções que NÃO sejam CAM/Cinema
                  var bestChoice = null;
                  var bestScore = -999;
                  for (var c = 0; c < choiceOptions.length; c++) {
                    var txt = (choiceOptions[c].textContent || '').toLowerCase();
                    var href = choiceOptions[c].getAttribute('href') || '';
                    var score = 0;
                    if (txt.includes('cam') || txt.includes('cinema') || txt.includes('ts') || href.includes('cam')) score -= 100;
                    if (txt.includes('dublado') || txt.includes('pt-br')) score += 10;
                    if (txt.includes('legendado') || txt.includes('inglês') || txt.includes('ingles')) score -= 100;
                    if (txt.includes('hd') || txt.includes('fhd') || txt.includes('1080')) score += 50;
                    
                    score += (c * 0.1); // Desempate preferindo as últimas opções (frequentemente as em HD)
                    
                    if (score > bestScore) {
                      bestScore = score;
                      bestChoice = choiceOptions[c];
                    }
                  }

                  if (!bestChoice) {
                    bestChoice = choiceOptions[choiceOptions.length - 1];
                  }

                  if (bestChoice && bestChoice.getAttribute('href')) {
                    optionClicked = true;
                    var optHref = bestChoice.getAttribute('href');
                    if (optHref) {
                      // href da opção resolveria contra o <base> e
                      // navegaria pro player cru do Watch, sem
                      // sanitização/skin/bridge. Reabre pela rota
                      // same-origin, preservando o ?t= de retomada.
                      var choiceTarget = null;
                      try {
                        if (optHref.indexOf('/api/') === 0) {
                          choiceTarget = (window.__PI_OWN_ORIGIN__ || window.location.origin) + optHref;
                        } else {
                          var paramsNow = new URLSearchParams(window.location.search);
                          var embedTarget = paramsNow.get('url') || 'https://v2.watchplay.shop/';
                          var resolvedChoice = new URL(optHref, embedTarget);
                          if (resolvedChoice.protocol === 'https:' &&
                              (resolvedChoice.hostname === 'watchplay.shop' ||
                               resolvedChoice.hostname.endsWith('.watchplay.shop'))) {
                            choiceTarget = (window.__PI_OWN_ORIGIN__ || window.location.origin) +
                              '/api/watchplayer-stream?url=' + encodeURIComponent(resolvedChoice.toString());
                            var resumeT = parseInt(paramsNow.get('t') || '0', 10);
                            if (resumeT > 2) choiceTarget += '&t=' + resumeT;
                          }
                        }
                      } catch(e) {}
                      window.location.href = choiceTarget || optHref;
                    }
                    return;
                  }
                }

                var selectItems = Array.prototype.slice.call(document.querySelectorAll('.players_select_items.visible .player_select_item, .player_select_item'));
                if (selectItems.length > 0) {
                  var bestItem = null;
                  var bestItemScore = -999;
                  for (var s = 0; s < selectItems.length; s++) {
                    var sTxt = (selectItems[s].textContent || '').toLowerCase();
                    var score = 0;
                    if (sTxt.includes('cam') || sTxt.includes('cinema') || sTxt.includes('ts')) score -= 100;
                    if (sTxt.includes('dublado') || sTxt.includes('pt-br')) score += 10;
                    if (sTxt.includes('legendado') || sTxt.includes('inglês') || sTxt.includes('ingles')) score -= 100;
                    if (sTxt.includes('hd') || sTxt.includes('fhd') || sTxt.includes('1080')) score += 50;
                    
                    score += (s * 0.1);
                    
                    if (score > bestItemScore) {
                      bestItemScore = score;
                      bestItem = selectItems[s];
                    }
                  }
                  if (!bestItem) {
                    bestItem = selectItems[selectItems.length - 1];
                  }
                  optionClicked = true;
                  bestItem.click();
                } else if (!document.querySelector('#tv-player') && !document.querySelector('video') && !window.artInstance) {
                  // Só aciona indisponibilidade se NÃO for um player direto de filme (#tv-player) e não houver vídeo após tempo razoável
                  // (nunca durante re-assinatura pendente/aba oculta)
                  if (!piUserPaused && !piAutoStartHeld && tries > 40 && document.querySelectorAll(".player_select_item").length === 0) {
                    clearInterval(autoStartTimer);
                    try { window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "no_sources", playerFrameUrl: window.location.href }, "*"); } catch(e){}
                    return;
                  }
                }
              }

              // Timeout após 100 ticks (6.0 segundos sem stream válido,
              // fora da janela de re-assinatura e com a aba visível)
              if (!piAutoStartHeld && tries > 100) {
                clearInterval(autoStartTimer);
                if (!piUserPaused && (!v || (!v.duration && v.currentTime === 0 && v.paused))) {
                  try {
                    window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "timeout_no_stream", playerFrameUrl: window.location.href }, "*");
                  } catch(e) {}
                }
              }
            }, 60);

            // 3. Funções de controle de vídeo e telemetria para o NetflixPlayerSkin
            var introSkippedForCurrentVideo = false;
            var skipDurationSeconds = 40;
            try {
              var savedSkip = parseInt(localStorage.getItem("playinfinity_skip_duration") || "40", 10);
              skipDurationSeconds = !savedSkip || savedSkip === 35 ? 40 : savedSkip;
            } catch(e) {}

            function getVideoElement() {
              if (window.artInstance && window.artInstance.video) {
                return window.artInstance.video;
              }
              return document.querySelector("video");
            }

            function triggerPlay() {
              piUserPaused = false;
              if (window.artInstance && typeof window.artInstance.play === "function") {
                try { window.artInstance.play(); } catch(e) {}
              }
              var v = getVideoElement();
              if (v) {
                v.play().catch(function(err) {
                  if (!err || err.name !== "NotAllowedError") return;
                  v.muted = true;
                  v.play().then(function() {
                    try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
                  }).catch(function() {});
                });
                sendPlayerStatus(v);
              }
            }

            function triggerPause() {
              piUserPaused = true;
              if (window.artInstance && typeof window.artInstance.pause === "function") {
                try { window.artInstance.pause(); } catch(e) {}
              }
              var v = getVideoElement();
              if (v) {
                v.pause();
                sendPlayerStatus(v);
              }
            }

            function triggerTogglePlay() {
              if (window.artInstance && typeof window.artInstance.toggle === "function") {
                try {
                  var vBeforeToggle = getVideoElement();
                  piUserPaused = !(vBeforeToggle && vBeforeToggle.paused);
                  window.artInstance.toggle();
                  var v = getVideoElement();
                  if (v) sendPlayerStatus(v);
                  return;
                } catch(e) {}
              }
              var v = getVideoElement();
              if (v) {
                if (v.paused) {
                  triggerPlay();
                } else {
                  triggerPause();
                }
              }
            }

            function doSkipIntro(seconds) {
              // Skip/undo é seek explícito: vence ?t= e restore pendentes.
              piExplicitSeekReceived = true;
              piInitialSeekDone = true;
              var sec = Number(seconds) !== undefined && !isNaN(Number(seconds)) ? Number(seconds) : (skipDurationSeconds || 40);
              var video = getVideoElement();
              if (video) {
                var current = video.currentTime || 0;
                var duration = video.duration || 3600;
                var targetTime = Math.max(0, Math.min(current + sec, duration - 10));
                
                try {
                  video.currentTime = targetTime;
                } catch(e) {}

                if (window.artInstance) {
                  try {
                    window.artInstance.currentTime = targetTime;
                  } catch(e) {}
                }

                if (sec > 0) {
                  introSkippedForCurrentVideo = true;
                }

                // Undo (sec<=0) não é skip: emitir INTRO_SKIPPED fazia a
                // skin tratar o desfazer como novo pulo de abertura.
                if (sec > 0) {
                  try {
                    window.parent.postMessage({
                      type: "WATCHPLAY_INTRO_SKIPPED",
                      seconds: sec,
                      newTime: targetTime
                    }, "*");
                  } catch(e) {}
                }
              }
            }

            // Watchdog de seek: só OBSERVA. startLoad() a cada 400ms
            // abortava o download do fragmento e recomeçava do zero,
            // sabotando seek >4s em rede comum. Recuperação tardia
            // ÚNICA: >2,8s sem progresso (buffered/posição parados) →
            // um startLoad no alvo (+ re-seek se nem pousou perto).
            var seekStallWatchdog = null;
            var _lastSeekStartLoad = { target: -1, at: 0 };
            function startLoadOnceForSeek(hls, target) {
              var nowMs = Date.now();
              if (Math.abs(_lastSeekStartLoad.target - target) < 0.5 && nowMs - _lastSeekStartLoad.at < 1500) return;
              _lastSeekStartLoad = { target: target, at: nowMs };
              try { hls.startLoad(target); } catch(err) {}
            }
            function monitorSeekProgress(targetTime) {
              if (seekStallWatchdog) clearInterval(seekStallWatchdog);
              var startedAt = Date.now();
              var lastProgressAt = startedAt;
              var lastCur = null;
              var lastBufferedEnd = -1;
              var recovered = false;
              seekStallWatchdog = setInterval(function() {
                var v = getVideoElement();
                var nowMs = Date.now();
                if (!v) {
                  if (nowMs - startedAt > 10000) clearInterval(seekStallWatchdog);
                  return;
                }
                var cur = v.currentTime || 0;
                var bufferedEnd = -1;
                var curBuffered = false;
                if (v.buffered && v.buffered.length > 0) {
                  for (var b = 0; b < v.buffered.length; b++) {
                    bufferedEnd = Math.max(bufferedEnd, v.buffered.end(b));
                    if (cur >= v.buffered.start(b) - 0.2 && cur <= v.buffered.end(b) + 0.2) curBuffered = true;
                  }
                }
                var landed = Math.abs(cur - targetTime) <= 1.5;
                var progressing = (lastCur !== null && Math.abs(cur - lastCur) > 0.1) ||
                  bufferedEnd > lastBufferedEnd + 0.1;
                if (progressing) lastProgressAt = nowMs;
                lastCur = cur;
                lastBufferedEnd = Math.max(lastBufferedEnd, bufferedEnd);

                if (landed && (progressing || v.paused)) {
                  clearInterval(seekStallWatchdog);
                  return;
                }
                if (landed && curBuffered && !v.paused && nowMs - startedAt >= 1200 && nowMs - lastProgressAt >= 1200) {
                  try { v.currentTime = cur + 0.12; } catch(err) {}
                  v.play().catch(function() {});
                  clearInterval(seekStallWatchdog);
                  return;
                }
                if (!recovered && nowMs - lastProgressAt > 2800) {
                  recovered = true;
                  if (!landed && !v.seeking) {
                    if (window.artInstance) { try { window.artInstance.seek = targetTime; } catch(err) {} }
                    try { v.currentTime = targetTime; } catch(err) {}
                  }
                  var activeHls = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
                  if (activeHls && typeof activeHls.startLoad === "function") {
                    _lastSeekStartLoad = { target: targetTime, at: nowMs };
                    try { activeHls.startLoad(targetTime); } catch(err) {}
                  }
                  if (!v.paused) v.play().catch(function() {});
                }
                if (nowMs - startedAt > 10000) clearInterval(seekStallWatchdog);
              }, 400);
            }

            // Tecla S manual
            window.addEventListener("keydown", function(e) {
              if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
              if (e.key === "s" || e.key === "S") {
                e.preventDefault();
                doSkipIntro(skipDurationSeconds);
              }
            });

            // Mensagens enviadas pela Skin Netflix VIP
            window.addEventListener("message", function(e) {
              if (e.source !== window.parent) return;
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      // Origem opaca (CSP sandbox): <track src> pra nossa
                      // origem cai no default-src 'self' (que não casa a
                      // origem real) e morre. fetch passa no connect-src
                      // https: + CORS (subtitle-file manda ACAO *) e o
                      // VTT entra como Blob URL da própria origem opaca.
                      var _subSeq = (window.__piSubtitleSeq = (window.__piSubtitleSeq || 0) + 1);
                      var _subClear = function() {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (window.__piSubtitleBlobUrl) {
                              try { URL.revokeObjectURL(window.__piSubtitleBlobUrl); } catch(_revErr) {}
                              window.__piSubtitleBlobUrl = null;
                          }
                      };
                      if (!e.data.url) { _subClear(); return; }
                      // Legenda só same-origin http(s): javascript:/data:/
                      // origem externa vindos de postMessage são recusados.
                      var _subUrl = null;
                      try { _subUrl = new URL(e.data.url, window.__PI_OWN_ORIGIN__ || window.location.origin); } catch(_subErr) {}
                      if (!_subUrl || (_subUrl.protocol !== 'https:' && _subUrl.protocol !== 'http:') || _subUrl.origin !== (window.__PI_OWN_ORIGIN__ || window.location.origin)) return;
                      var _subLabel = e.data.label || 'Português (Brasil)';
                      var _subShow = e.data.show !== false;
                      _subClear();
                      fetch(_subUrl.href, { credentials: 'omit' }).then(function(res) {
                          if (!res.ok) throw new Error('subtitle ' + res.status);
                          if (!res.body || !res.body.getReader) throw new Error('subtitle body');
                          // Leitura com teto (8 MB): VTT gigante/errado não
                          // bufferiza sem limite dentro do player.
                          var reader = res.body.getReader();
                          var chunks = [];
                          var total = 0;
                          var readNext = function() {
                              return reader.read().then(function(part) {
                                  if (part.done) {
                                      var bytes = new Uint8Array(total);
                                      var offset = 0;
                                      chunks.forEach(function(chunk) { bytes.set(chunk, offset); offset += chunk.byteLength; });
                                      return new TextDecoder('utf-8').decode(bytes);
                                  }
                                  total += part.value.byteLength;
                                  if (total > 8000000) {
                                      try { reader.cancel(); } catch(_cancelErr) {}
                                      throw new Error('subtitle too large');
                                  }
                                  chunks.push(part.value);
                                  return readNext();
                              });
                          };
                          return readNext();
                      }).then(function(vtt) {
                          // Pedido mais novo (ou limpeza) venceu a corrida:
                          // resposta velha não sobrescreve a legenda atual.
                          if (_subSeq !== window.__piSubtitleSeq) return;
                          if (!vtt || vtt.length > 8000000) return;
                          var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                          if (!vid) vid = document.querySelector('video');
                          if (!vid) return;
                          _subClear();
                          var blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
                          window.__piSubtitleBlobUrl = blobUrl;
                          var track = document.createElement('track');
                          track.id = 'playinfinity-subtitle';
                          track.kind = 'captions';
                          track.label = _subLabel;
                          track.srclang = 'pt-BR';
                          track.src = blobUrl;
                          track.default = true;
                          // Espera carregar para forçar o modo showing
                          if (_subShow) { track.addEventListener('load', function() { if (this.track) this.track.mode = 'showing'; }); }
                          vid.appendChild(track);
                          if (_subShow && track.track) { try { track.track.mode = 'showing'; } catch(_modeErr) {} }
                      }).catch(function() { /* sem legenda nova; playback segue */ });
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          if (tr.track) tr.track.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

              if (!e.data) return;
              var v = getVideoElement();

              switch (e.data.type) {
                case "SKIP_INTRO":
                  doSkipIntro(e.data.seconds || skipDurationSeconds);
                  break;

                case "PLAY":
                  triggerPlay();
                  break;

                case "PAUSE":
                  triggerPause();
                  break;

                case "TOGGLE_PLAY":
                  triggerTogglePlay();
                  break;

                case "SEEK":
                case "SEEK_ABSOLUTE":
                  // SEEK explícito da skin vence o ?t= ainda pendente.
                  piExplicitSeekReceived = true;
                  piInitialSeekDone = true;
                  var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                  if (typeof t === "number" && !isNaN(t)) {
                    var maxDur = (v && v.duration > 0) ? v.duration : ((window.artInstance && window.artInstance.duration > 0) ? window.artInstance.duration : 99999);
                    var targetTime = Math.max(0, Math.min(t, maxDur - 0.5));
                    var activeHls = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
                    if (activeHls && typeof activeHls.startLoad === "function") {
                      startLoadOnceForSeek(activeHls, targetTime);
                    }
                    if (window.artInstance) {
                      try { window.artInstance.seek = targetTime; } catch(err) {}
                      try { window.artInstance.currentTime = targetTime; } catch(err) {}
                    }
                    if (v) {
                      try { v.currentTime = targetTime; } catch(err) {}
                      sendPlayerStatus(v);
                      if (e.data.resumePlay) piUserPaused = false;
                      if (e.data.resumePlay || (e.data.wasPlaying !== false && !v.paused)) {
                        v.play().catch(function() {});
                      }
                    }
                    monitorSeekProgress(targetTime);
                  }
                  break;

                case "SEEK_RELATIVE":
                  piExplicitSeekReceived = true;
                  piInitialSeekDone = true;
                  if (typeof e.data.seconds === "number" && !isNaN(e.data.seconds)) {
                    var curT = (v && typeof v.currentTime === "number") ? v.currentTime : ((window.artInstance && window.artInstance.currentTime) || 0);
                    var maxD = (v && v.duration > 0) ? v.duration : ((window.artInstance && window.artInstance.duration > 0) ? window.artInstance.duration : 99999);
                    var newTime = typeof e.data.time === "number" && !isNaN(e.data.time)
                      ? Math.max(0, Math.min(e.data.time, maxD - 0.5))
                      : Math.max(0, Math.min(curT + e.data.seconds, maxD - 0.5));
                    var activeHlsRel = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
                    if (activeHlsRel && typeof activeHlsRel.startLoad === "function") {
                      startLoadOnceForSeek(activeHlsRel, newTime);
                    }
                    if (window.artInstance) {
                      try { window.artInstance.seek = newTime; } catch(err) {}
                      try { window.artInstance.currentTime = newTime; } catch(err) {}
                    }
                    if (v) {
                      try { v.currentTime = newTime; } catch(err) {}
                      sendPlayerStatus(v);
                      if (e.data.resumePlay) piUserPaused = false;
                      if (e.data.resumePlay || (e.data.wasPlaying !== false && !v.paused)) {
                        v.play().catch(function() {});
                      }
                    }
                    monitorSeekProgress(newTime);
                  }
                  break;

                case "SET_VOLUME":
                  if (v && typeof e.data.volume === "number") {
                    var vol = Math.max(0, Math.min(1, e.data.volume));
                    v.volume = vol;
                    if (!e.data.preserveMuted) v.muted = (vol === 0);
                    sendPlayerStatus(v);
                  }
                  break;

                case "SET_MUTED":
                  if (v) {
                    v.muted = !!e.data.muted;
                    sendPlayerStatus(v);
                  }
                  break;

                case "SET_PLAYBACK_RATE":
                  if (v && typeof e.data.rate === "number") {
                    v.playbackRate = e.data.rate;
                    sendPlayerStatus(v);
                  }
                  break;

                case "SET_SKIP_DURATION":
                  if (e.data.seconds) {
                    skipDurationSeconds = Number(e.data.seconds);
                    try {
                      localStorage.setItem("playinfinity_skip_duration", String(skipDurationSeconds));
                    } catch(err) {}
                  }
                  break;

                case "TOGGLE_PIP":
                case "REQUEST_PIP":
                  if (v) {
                    try {
                      if (document.pictureInPictureElement) {
                        document.exitPictureInPicture().catch(function() {});
                      } else if (v.requestPictureInPicture) {
                        v.requestPictureInPicture().catch(function() {});
                      }
                    } catch(err) {}
                  }
                  break;

                case "REQUEST_STATUS":
                  sendPlayerStatus(v);
                  break;
              }
            });

            // Envia telemetria limpa para a Skin Netflix do aplicativo principal
            function sendPlayerStatus(v) {
              if (!v) v = getVideoElement();
              if (!v) return;
              try {
                var bufferedEnd = 0;
                if (v.buffered && v.buffered.length > 0) {
                  bufferedEnd = v.buffered.end(v.buffered.length - 1);
                }
                var dur = v.duration;
                if ((!dur || isNaN(dur) || dur === Infinity) && window.artInstance && window.artInstance.duration) {
                  dur = window.artInstance.duration;
                }
                if (!dur || isNaN(dur) || dur === Infinity) {
                  dur = 0;
                }
                window.parent.postMessage({
                  type: "WATCHPLAY_STATUS",
                  currentTime: v.currentTime || 0,
                  duration: dur,
                  paused: !!v.paused, buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
                  muted: !!v.muted,
                  volume: typeof v.volume === "number" ? v.volume : 1,
                  buffered: bufferedEnd,
                  playbackRate: v.playbackRate || 1,
                  readyState: v.readyState || 0,
                  videoWidth: v.videoWidth || 0,
                  videoHeight: v.videoHeight || 0,
                }, "*");
              } catch(e) {}
            }

            var hasNotifiedEnded = false;
            function notifyEpisodeEnded() {
              if (hasNotifiedEnded) return;
              hasNotifiedEnded = true;
              try {
                window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
              } catch(e) {}
            }

            document.addEventListener('ended', function(e) {
              if (e.target && (e.target.tagName === 'VIDEO' || e.target.nodeName === 'VIDEO')) {
                notifyEpisodeEnded();
              }
            }, true);

            function handleVideoTimeUpdate(v) {
              if (!v) return;
              var cur = v.currentTime || 0;
              var dur = v.duration || 0;

              if (cur < 2 && introSkippedForCurrentVideo) {
                introSkippedForCurrentVideo = false;
              }

              if (cur >= 5 && cur <= 130 && !introSkippedForCurrentVideo) {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_INTRO_ACTIVE", active: true, currentTime: cur }, "*");
                } catch(e) {}
              } else {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_INTRO_ACTIVE", active: false, currentTime: cur }, "*");
                } catch(e) {}
              }

              // Replay/seek p/ trás depois do ended rearma a notificação:
              // sem reset, a segunda vez no fim nunca avisava de novo.
              if (hasNotifiedEnded && dur > 30 && cur < (dur - 5)) {
                hasNotifiedEnded = false;
              }
              if (!v.paused && dur > 30 && cur >= (dur - 1.5)) {
                notifyEpisodeEnded();
              }

              sendPlayerStatus(v);
            }

            window.addEventListener("pagehide", function() { clearInterval(_watchStatusInterval); });
            var _watchStatusInterval = setInterval(function() {
              var v = getVideoElement();
              if (v) {
                // Rede de segurança do ?t=/restore: o autoStart pode
                // encerrar (play) antes de readyState>=3; aqui restore
                // e seek inicial ainda pousam, sem rewind indevido.
                applyAvsyncRestore(v);
                applyInitialResumeSeek(v);
                sendPlayerStatus(v);
                if (!v.paused) {
                  handleVideoTimeUpdate(v);
                }
              }
            }, 250);

            ['play', 'pause', 'playing', 'timeupdate', 'waiting', 'stalled', 'seeking', 'seeked', 'volumechange', 'ratechange', 'loadedmetadata', 'canplay'].forEach(function(evtName) {
              document.addEventListener(evtName, function(e) {
                if (e.target && (e.target.tagName === 'VIDEO' || e.target.nodeName === 'VIDEO')) {
                  if (evtName === 'canplay') {
                    applyAvsyncRestore(e.target);
                    applyInitialResumeSeek(e.target);
                  }
                  sendPlayerStatus(e.target);
                }
              }, true);
            });

            // Detecção de erros no stream de vídeo ou perda de conexão para acionar fallback automático
            document.addEventListener('error', function(e) {
              if (e.target && (e.target.tagName === 'VIDEO' || e.target.nodeName === 'VIDEO')) {
                // Re-assinatura única em andamento (401/403): não derruba
                // pro fallback ainda; se ela falhar, o próximo erro cai aqui.
                if (window.__piWatchResignRetryPending) return;
                // Offline não é fonte morta (buffer atravessa o flap);
                // erro persistente ao voltar a rede re-dispara no online.
                if (navigator.onLine === false) { window.__piWatchErrorWhileOffline = true; return; }
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "video_playback_error", playerFrameUrl: window.location.href }, "*");
                } catch(err) {}
              }
            }, true);

            window.addEventListener('online', function() {
              if (!window.__piWatchErrorWhileOffline) return;
              window.__piWatchErrorWhileOffline = false;
              try {
                var vOnline = getVideoElement();
                if (vOnline && vOnline.error) vOnline.dispatchEvent(new Event('error', { bubbles: true }));
              } catch(err) {}
            });

            window.addEventListener('offline', function() {
              // 'offline' isolado NÃO derruba o stream: é sinal
              // transitório (flap de rede/Wi-Fi trocando) e com buffer
              // à frente a reprodução atravessa a queda. Sem buffer,
              // quem decide o fallback é o erro fatal real do Hls.js /
              // stall / timeout de abertura — não este evento, que
              // matava stream saudável com buffer no primeiro flap.
              // Aqui só telemetria pro modal enxergar o estado.
              try {
                var v = getVideoElement();
                var bufferedAhead = 0;
                if (v && v.buffered && v.buffered.length > 0) {
                  for (var b = 0; b < v.buffered.length; b++) {
                    if ((v.currentTime || 0) >= v.buffered.start(b) - 0.2) {
                      bufferedAhead = Math.max(bufferedAhead, v.buffered.end(b) - (v.currentTime || 0));
                    }
                  }
                }
                if (v) sendPlayerStatus(v);
                if (bufferedAhead > 2) return;
              } catch(err) {}
            });

            // Monitor e Auto-Healer de Integridade Áudio/Vídeo (A/V Sync & Frame Freeze Recovery)
            // Corrige automaticamente quando a voz/áudio continua mas a imagem do vídeo congela no navegador/GPU
            // v2: threshold 4 (era 2 → menos disparos falsos), reload após 2 heals falhados, cleanup do interval
            (function initAVSyncAutoHealer() {
              var lastFrameCallbackTime = Date.now();
              var lastCheckedCurrentTime = 0;
              var lastTotalFrames = 0;
              var stallTicks = 0;
              var isHealing = false;
              var lastHealAt = 0;
              // NOVO v2: tracking de heals falhos consecutivos e frames frescos sustentados
              var consecutiveFailedHeals = 0;
              var consecutiveFreshTicks = 0;
              var checkIntervalId = null;
              // NOVO v2: estado persistido entre reloads pra evitar loop infinito
              var sessionState = { reloadCount: 0, firstReloadAt: 0 };
              try {
                var saved = sessionStorage.getItem('_pi_avsync_state');
                if (saved) {
                  var parsed = JSON.parse(saved);
                  // Só considera se foi nos últimos 60s
                  if (parsed.firstReloadAt && Date.now() - parsed.firstReloadAt < 60000) {
                    sessionState = parsed;
                    console.warn('[A/V Sync v2 DEBUG] IIFE init: sessionState recuperado do sessionStorage:', JSON.stringify(sessionState));
                  } else {
                    sessionStorage.removeItem('_pi_avsync_state');
                    console.warn('[A/V Sync v2 DEBUG] IIFE init: sessionStorage expirado (>60s), removido');
                  }
                } else {
                  console.warn('[A/V Sync v2 DEBUG] IIFE init: nenhum sessionStorage encontrado (primeira sessão ou sessionStorage não persiste)');
                }
              } catch(e) {
                console.warn('[A/V Sync v2 DEBUG] IIFE init: erro lendo sessionStorage:', e?.message || e);
              }

              function trackFrameRender(v) {
                if (!v) return;
                if (typeof v.requestVideoFrameCallback === 'function' && !v._rvfcActive) {
                  v._rvfcActive = true;
                  function onFrame() {
                    lastFrameCallbackTime = Date.now();
                    if (v && !v.paused) {
                      v.requestVideoFrameCallback(onFrame);
                    } else if (v) {
                      v._rvfcActive = false;
                    }
                  }
                  try {
                    v.requestVideoFrameCallback(onFrame);
                  } catch(e) {
                    v._rvfcActive = false;
                  }
                }
              }

              function checkAVHealth() {
                var v = getVideoElement();
                // Aba oculta/minimizada: rVFC para de disparar e totalVideoFrames
                // congela mesmo com o audio andando. Sem esta guarda o healer via
                // "imagem congelada" falsa e curava/derrubava ao minimizar.
                // Reancora as baselines pra volta nao curar no 1o tick visivel.
                // Idem durante a re-assinatura 401/403: frame parado no
                // rebuffer não é congelamento, e curar/reload/UNAVAILABLE
                // aqui abortaria a re-tentativa em andamento.
                if (document.hidden || window.__piWatchResignRetryPending) {
                  stallTicks = 0;
                consecutiveFreshTicks = 0;
                  lastFrameCallbackTime = Date.now();
                  if (v) {
                    lastCheckedCurrentTime = v.currentTime || 0;
                    if (typeof v.getVideoPlaybackQuality === 'function') {
                      try { var qh = v.getVideoPlaybackQuality(); if (qh && typeof qh.totalVideoFrames === 'number') lastTotalFrames = qh.totalVideoFrames; } catch(e) {}
                    }
                  }
                  return;
                }
                if (!v) return;

                trackFrameRender(v);

                if (v.paused || v.ended || v.seeking || v.readyState < 2) {
                  stallTicks = 0;
                  consecutiveFreshTicks = 0;
                  lastCheckedCurrentTime = v.currentTime || 0;
                  return;
                }

                var now = Date.now();
                var cur = v.currentTime || 0;
                var audioMovingForward = cur > (lastCheckedCurrentTime + 0.35);
                lastCheckedCurrentTime = cur;

                if (audioMovingForward) {
                  var frameIsFresh = false;

                  if (typeof v.requestVideoFrameCallback === 'function') {
                    if ((now - lastFrameCallbackTime) < 1800) {
                      frameIsFresh = true;
                    }
                  }

                  if (typeof v.getVideoPlaybackQuality === 'function') {
                    try {
                      var q = v.getVideoPlaybackQuality();
                      if (q && typeof q.totalVideoFrames === 'number') {
                        if (q.totalVideoFrames > lastTotalFrames) {
                          frameIsFresh = true;
                          lastTotalFrames = q.totalVideoFrames;
                        }
                      }
                    } catch(e) {}
                  }

                  if (frameIsFresh) {
                    // NOVO v2: só reseta o contador de heals falhos se o frame ficar fresco
                    // por ~2.4s (3 ticks) — recuperação sustentada, não momentânea
                    consecutiveFreshTicks++;
                    // CORREÇÃO v2.1: era 3 ticks (2.4s) — agressivo demais, resetava entre reloads
                    // porque o frame recuperava brevemente. Agora 30 ticks (24s) = recuperação REAL.
                    if (consecutiveFreshTicks >= 30) {
                      if (consecutiveFailedHeals > 0 || sessionState.reloadCount > 0) {
                        console.warn('[A/V Sync v2 DEBUG] Recuperação sustentada (24s estável). Resetando contadores.');
                      }
                      consecutiveFailedHeals = 0;
                      // Limpa estado de session se recovery foi sustentado
                      if (sessionState.reloadCount > 0) {
                        sessionState = { reloadCount: 0, firstReloadAt: 0 };
                        try { sessionStorage.removeItem('_pi_avsync_state'); } catch(e) {}
                      }
                    }
                    stallTicks = 0;
                  } else if (typeof v.requestVideoFrameCallback === 'function' || typeof v.getVideoPlaybackQuality === 'function') {
                    consecutiveFreshTicks = 0;
                    stallTicks++;
                    // NOVO v2: threshold 4 (era 2) — requer 3.2s de stall sustentado antes de heal
                    if (stallTicks >= 4 && (now - lastHealAt > 3500) && !isHealing) {
                      // NOVO v2: se 2 heals falharam consecutivamente nesta sessão, escalar
                      if (consecutiveFailedHeals >= 2) {
                        // Se ainda não fizemos 2 reloads em 60s, fazer reload do iframe
                        if (sessionState.reloadCount < 2) {
                          // NOVO v2.2: salvar posição de playback antes de reload pra restaurar depois
                          // (evita episódio voltar do começo após reload)
                          try {
                            var savedPos = v.currentTime || 0;
                            if (savedPos > 1) {
                              sessionStorage.setItem('_pi_avsync_seek_pos', JSON.stringify({ pos: savedPos, identity: piAvsyncIdentity(), at: Date.now() }));
                              console.warn('[A/V Sync v2 DEBUG] Posição salva pra restore:', savedPos, 's');
                            }
                          } catch(e) {}
                          sessionState.reloadCount = (sessionState.reloadCount || 0) + 1;
                          if (!sessionState.firstReloadAt) sessionState.firstReloadAt = now;
                          console.warn('[A/V Sync v2 DEBUG] Reload disparado. Novo reloadCount:', sessionState.reloadCount, 'firstReloadAt:', sessionState.firstReloadAt, 'agora:', now);
                          try { sessionStorage.setItem('_pi_avsync_state', JSON.stringify(sessionState)); } catch(e) {
                            console.warn('[A/V Sync v2 DEBUG] ERRO salvando sessionStorage:', e?.message || e);
                          }
                          // Verificar se salvou mesmo
                          try {
                            var verify = sessionStorage.getItem('_pi_avsync_state');
                            console.warn('[A/V Sync v2 DEBUG] Verificação pós-save:', verify);
                          } catch(e) {}
                          console.warn('[Play Infinity A/V Sync] 2 heals falharam consecutivos. Recarregando player para recriar pipeline HLS...');
                          // Para o interval antes de recarregar
                          if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
                          try { window.location.reload(); } catch(e) {
                            console.error('[Play Infinity A/V Recovery Error]: reload falhou', e);
                          }
                          return;
                        } else {
                          // 2 reloads em 60s não resolveram — desistir e notificar parent pra trocar de servidor
                          console.error('[Play Infinity A/V Sync] Player persiste congelado após 2 reloads em 60s. Acionando fallback de servidor.');
                          try {
                            window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "av_sync_persistent_freeze", playerFrameUrl: window.location.href }, "*");
                          } catch(e) {}
                          if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
                          try { sessionStorage.removeItem('_pi_avsync_state'); } catch(e) {}
                          return;
                        }
                      }

                      console.warn('[Play Infinity A/V Sync] Imagem congelada com áudio em reprodução detectada. Executando auto-healing instantâneo...');
                      isHealing = true;
                      lastHealAt = now;
                      stallTicks = 0;
                      consecutiveFailedHeals++; // NOVO v2: incrementa contador antes do heal

                      try {
                        var hls = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
                        if (hls && typeof hls.recoverMediaError === 'function') {
                          try { hls.recoverMediaError(); } catch(he) {}
                        }

                        // Micro-nudge no decodificador de vídeo para desobstruir o pipeline da GPU sem perda de posição
                        var nowPos = v.currentTime;
                        v.currentTime = nowPos + 0.005;

                        v._rvfcActive = false;
                        trackFrameRender(v);
                      } catch(err) {
                        console.error('[Play Infinity A/V Recovery Error]:', err);
                      } finally {
                        setTimeout(function() { isHealing = false; }, 800);
                      }
                    }
                  } else {
                    stallTicks = 0;
                  }
                }
              }

              checkIntervalId = setInterval(checkAVHealth, 800);

              // NOVO v2: cleanup ao descarregar — evita leak de interval se iframe for removido
              window.addEventListener('beforeunload', function() {
                if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
              });
              // pagehide é mais confiável em mobile (iOS especialmente)
              window.addEventListener('pagehide', function() {
                if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
                try { if (window.artInstance && window.artInstance.hls) window.artInstance.hls.destroy(); } catch(e) {}
                try { if (window.__lastHlsInstance) window.__lastHlsInstance.destroy(); } catch(e) {}
              });
            })();

            // Blindagem do Artplayer: oculta controles via style (NÃO remove do DOM para não quebrar o player)
            var cleanArtNodes = function() {
              if (window.artInstance) {
                try {
                  if (window.artInstance.controls) window.artInstance.controls.show = false;
                } catch(e) {}
                // Ocultar via style apenas barras nativas de controle e avisos, sem bloquear a camada de vídeo e estado
                if (window.artInstance.template) {
                  ['$bottom', '$top', '$notice', '$controls', '$state', '$mask', '$loading'].forEach(function(k) {
                    try {
                      var el = window.artInstance.template[k];
                      if (el && el.style) {
                        if (k !== '$state' && k !== '$mask' && k !== '$loading') {
                          el.style.setProperty('display', 'none', 'important');
                        }
                        el.style.setProperty('opacity', '0', 'important');
                        el.style.setProperty('visibility', 'hidden', 'important');
                        el.style.setProperty('pointer-events', 'none', 'important');
                      }
                    } catch(e) {}
                  });
                }
              }
            };

            var artCheckInterval = setInterval(function() {
              if (window.artInstance) {
                cleanArtNodes();
                if (!window.artInstance._endedHooked) {
                  window.artInstance._endedHooked = true;
                  cleanArtNodes();
                  window.artInstance.on('ready', cleanArtNodes);
                  window.artInstance.on('video:play', cleanArtNodes);
                  window.artInstance.on('video:pause', cleanArtNodes);
                  window.artInstance.on('video:ended', notifyEpisodeEnded);
                  window.artInstance.on('error', function() {
                    if (window.__piWatchResignRetryPending) return;
                    if (navigator.onLine === false) { window.__piWatchErrorWhileOffline = true; return; }
                    try { window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "art_error", playerFrameUrl: window.location.href }, "*"); } catch(e) {}
                  });
                  window.artInstance.on('video:timeupdate', function() {
                    var v = window.artInstance.video;
                    if (v) handleVideoTimeUpdate(v);
                  });
                }
              }
            }, 300);
            window.addEventListener('pagehide', function() { clearInterval(artCheckInterval); clearInterval(autoStartTimer); clearInterval(seekStallWatchdog); });
          })();
        </script>
      `;

      html = html.replace("</head>", `${autoPlayInjection}</head>`);

      // Verificação proativa de integridade da mídia no CDN (se retornar 404, aciona fallback para VIP Player imediatamente)
      const m3u8Match = html.match(/url:\s*["']([^"']+\.m3u8[^"']*)["']/i);
      if (m3u8Match && remainingMs() > 300) {
        let testUrl = m3u8Match[1].replace(/\\/g, "");
        let cdnHostOk = false;
        try {
          const cdnUrl = new URL(testUrl);
          cdnHostOk = cdnUrl.protocol === "https:" && !isServerBlacklisted(cdnUrl.hostname) &&
            !(await isPrivateOrLocalHost(cdnUrl.hostname));
        } catch {}
        if (cdnHostOk) try {
          const cdnCheck = await fetch(testUrl, {
            method: "HEAD",
            headers: { "Referer": effectiveTargetUrl, "User-Agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(Math.max(300, Math.min(1800, remainingMs())))
          });
          if (cdnCheck.status === 404) {
            // Nunca logar a URL assinada — só status/host.
            console.warn(`[WatchPlayer Stream]: CDN retornou 404 para o manifesto m3u8 (host ${new URL(testUrl).hostname}). Acionando indisponibilidade para fallback imediato.`);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.send(`
              <!DOCTYPE html>
              <html lang="pt-BR">
              <head><meta charset="utf-8"></head>
              <body style="background:#000;">
                <script>
                  try {
                    window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "cdn_404", playerFrameUrl: window.location.href }, "*");
                  } catch(e) {}
                </script>
              </body>
              </html>
            `);
          }
        } catch (e) {
          // Em caso de timeout ou falha de rede na verificação rápida, segue o fluxo normal
        }
      }

      // HTML de terceiro servido same-origin: remove vetores que não são
      // o player (meta-refresh, form, object/embed, script externo fora
      // do WatchPlay) e trava com CSP + sandbox de origem opaca (sem
      // allow-same-origin). O shim de storage/origem entra primeiro no
      // <head> e as URLs nossas usam __PI_OWN_ORIGIN__ + CORS Origin:null
      // nos proxies (watch-hls/watchplay-proxy-api) p/ não quebrar a API.
      html = html
        .replace(/<meta[^>]+http-equiv=["']?refresh["']?[^>]*>/gi, "")
        .replace(/<\/?(?:form|object|embed|base)[^>]*>/gi, (tag) => tag.toLowerCase().includes("watchplay.shop") ? tag : "")
        .replace(/<script[^>]+src=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (tag, src) => {
          try {
            const u = new URL(src, effectiveTargetUrl);
            return u.protocol === "https:" && /(?:^|\.)watchplay\.shop$/.test(u.hostname) && !isServerBlacklisted(u.hostname) ? tag : "";
          } catch { return ""; }
        });
      // Playlist assinada embutida (createMyPlayer) vira token do proxy
      // HLS: cliente baixa da VPS (mesmo egress de quem assinou), nunca
      // direto do CDN com outro IP (403 de assinatura IP-bound).
      html = rewriteWatchStreamUrlsInText(html, { page: effectiveTargetUrl, origin: requestOrigin });
      // Token embutido absoluto na nossa origem: no caminho HLS
      // nativo (video.src) e em string do player, '/api/watch-hls?tok='
      // relativo à raiz resolveria contra o <base> do Watch. Só
      // ?tok= (o script injetado usa ?u= já com window.location.origin).
      if (requestOrigin) {
        html = html.replace(/(^|["'=:(])\/api\/watch-hls\?tok=/gm, `$1${requestOrigin}/api/watch-hls?tok=`);
      }
      // Shim ANTES de qualquer script deles (storage/origem opaca).
      html = /<head[^>]*>/i.test(html)
        ? html.replace(/<head[^>]*>/i, (tag) => tag + OPAQUE_ORIGIN_SHIM_TAG)
        : OPAQUE_ORIGIN_SHIM_TAG + html;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy",
        PROXY_HTML_SANDBOX_CSP + "; " +
        "default-src 'self' blob: https://v2.watchplay.shop https://v1.watchplay.shop; " +
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://v2.watchplay.shop https://v1.watchplay.shop; " +
        "style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:; " +
        "media-src 'self' blob: https:; connect-src 'self' https:; font-src 'self' data: https:; " +
        "frame-src https:; object-src 'none'; base-uri https://v2.watchplay.shop; form-action 'none'");
      return res.send(html);
    } catch (err: any) {
      console.warn("[WatchPlayer Stream Error]:", err.message, "- Acionando fallback seguro.");
      // Assinatura é JSON com CORS (sem CSP sandbox): erro também,
      // nunca a página HTML de fallback que o $.ajax não sabe ler.
      if (isSignRequest) return res.status(502).json({ error: "sign_failed" });
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(`
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
          </style>
        </head>
        <body>
          <script>
            try {
              window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "stream_error", playerFrameUrl: window.location.href }, "*");
            } catch(e) {}
          </script>
        </body>
        </html>
      `);
    }
  });

  // ==========================================================================
  // GET /api/watch-hls?tok=<token opaco> | ?u=<playlist do CDN do Watch>
  // Proxy de playlist+segmentos do WatchPlay pela VPS (mesmo egress de
  // quem assinou — assinatura IP-bound recusava o cliente com 403).
  // Entrada: token cifrado emitido por nós (HTML/API reescritos) ou, no
  // caminho em que o player monta a URL no navegador, `u` restrito à
  // allowlist do CDN do Watch. 401/403 upstream = UMA re-assinatura e
  // nova tentativa; segunda falha devolve o status pro fallback normal.
  // Segmento é pipe sem bufferizar (VPS 1 GB), idle só esperando byte
  // do upstream. Log só status/host — nunca URL assinada.
  // ==========================================================================
  // Player em origem opaca (CSP sandbox) busca playlist/segmento com
  // Origin: null — sem ACAO o hls.js morre em CORS. Token/allowlist
  // continuam sendo a autorização; CORS não libera nada sozinho.
  const watchHlsCors = (req: any, res: any, next: any) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Range");
    res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
    if (req.method === "OPTIONS") return res.status(204).end();
    return next();
  };
  router.options("/api/watch-hls", watchHlsCors);
  router.get("/api/watch-hls", watchHlsCors, async (req, res) => {
    const forceResign = req.query.rs === "1";
    let upstreamUrl = "";
    let pageUrl: string | undefined;
    let parentUrl: string | undefined;
    // Token autêntico mas expirado + rs=1: aceito SÓ pra re-assinar
    // (filme longo/pausa); a URL velha nunca é servida sem re-assinar.
    let expiredToken = false;

    const tok = typeof req.query.tok === "string" ? req.query.tok : "";
    if (tok) {
      let payload = parseWatchHlsToken(tok);
      if (!payload && forceResign) {
        payload = parseWatchHlsToken(tok, Date.now(), {
          allowExpiredMs: WATCH_HLS_TOKEN_RESIGN_GRACE_MS,
        });
        expiredToken = !!payload;
      }
      if (!payload) return res.status(403).send("Token inválido ou expirado");
      upstreamUrl = payload.u;
      pageUrl = payload.p;
      parentUrl = payload.parent;
    } else if (typeof req.query.u === "string" && req.query.u) {
      upstreamUrl = req.query.u;
      if (!isWatchProxyEntryUrl(upstreamUrl)) return res.status(403).send("Host não permitido");
    } else {
      return res.status(400).send("Parâmetro ausente");
    }

    // wp=<página> do guard fetch/XHR (Referer truncado na origem
    // opaca): só preenche página ausente (u= ou token sem p) e só
    // validado — página do token autêntico nunca é sobrescrita.
    if (!pageUrl) {
      const wp = typeof req.query.wp === "string" ? req.query.wp : "";
      if (wp && isWatchProxyEntryUrl(wp)) pageUrl = wp;
    }

    if (!isWatchPlaylistUriAllowed(upstreamUrl)) return res.status(403).send("URL não permitida");
    let upstreamHost = "";
    try {
      upstreamHost = new URL(upstreamUrl).hostname.toLowerCase();
    } catch {
      return res.status(400).send("URL inválida");
    }
    if (await isPrivateOrLocalHost(upstreamHost)) return res.status(403).send("Host privado não permitido");

    const isPlaylistRequest = /\.m3u8($|\?)/i.test(upstreamUrl);
    if (isPlaylistRequest && !forceResign) {
      const cached = getCachedWatchPlaylist(upstreamUrl);
      if (cached) {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Cache-Control", "private, max-age=15");
        return res.send(cached);
      }
    }

    if (!acquireWatchStreamSlot()) {
      res.setHeader("Retry-After", "2");
      return res.status(503).send("Proxy ocupado, tente novamente");
    }
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotReleased) {
        slotReleased = true;
        releaseWatchStreamSlot();
      }
    };
    res.once("close", releaseSlot);
    res.once("finish", releaseSlot);

    const controller = new AbortController();
    // res 'close', NÃO req 'close': GET sem body emite req close assim
    // que o pedido é lido (Node 16+), abortando o upstream saudável.
    // Só aborta se a resposta ainda não terminou (cliente foi embora).
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    const referer = pageUrl && isWatchProxyEntryUrl(pageUrl) ? pageUrl : "https://v2.watchplay.shop/";

    // Deadline de HEADERS ~15s + idle de corpo ~15s: upstream que nunca
    // responde não segura slot/socket pra sempre, e pipe que progride
    // não é morto por deadline total. Range do cliente só vai pra
    // segmento/chave — em playlist truncava o manifesto e envenenava
    // o cache com o pedaço.
    let lastForwardedRange: string | undefined;
    const fetchUpstream = async (url: string, opts: { noRange?: boolean } = {}): Promise<Response> => {
      const range = opts.noRange
        ? undefined
        : watchProxyRangeHeader(url, typeof req.headers.range === "string" ? req.headers.range : undefined);
      lastForwardedRange = range;
      // Deadline de headers próprio, limpo assim que os headers chegam:
      // o timeoutMs do helper continuaria armado durante o corpo e
      // mataria pipe de segmento que está progredindo. Corpo só tem
      // idle (bodyIdleTimeoutMs + idle do pipe).
      const headersController = new AbortController();
      if (controller.signal.aborted) headersController.abort();
      else controller.signal.addEventListener("abort", () => headersController.abort(), { once: true });
      const headersTimer = setTimeout(() => headersController.abort(), 15000);
      try {
        return await fetchWithValidatedRedirects(url, {
          headers: {
            Referer: referer,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            // Sem identity o fetch descomprime gzip/br mantendo CL/CE
            // codificados: repassar o CL = ERR_CONTENT_LENGTH_MISMATCH.
            "Accept-Encoding": "identity",
            ...(range ? { Range: range } : {}),
          },
          signal: headersController.signal,
          maxRedirects: 4,
          bodyIdleTimeoutMs: 15000,
          checkPrivateHost: isPrivateOrLocalHost,
          validateUrl: (u) => isWatchPlaylistUriAllowed(u.toString()),
        });
      } finally {
        clearTimeout(headersTimer);
      }
    };

    // Re-assinatura única: playlist re-assina a si mesma; segmento/
    // variante/chave re-assina a playlist pai e re-deriva a URI por
    // host+caminho+query-sem-assinatura na playlist fresca. Sem página
    // conhecida, tenta a origem do Watch como página de assinatura
    // (melhor esforço). Registra (página, crua) pra invalidar o cache
    // de assinatura se a URL assinada for recusada com 401/403.
    let lastResign: { page: string; raw: string; signedUrl: string } | null = null;
    const resignOnce = async (failedUrl: string, forceFresh = false): Promise<string | null> => {
      const signPage = pageUrl && isWatchProxyEntryUrl(pageUrl) ? pageUrl : "https://v2.watchplay.shop/";
      const raw = stripWatchSignatureParams(
        !parentUrl || parentUrl === failedUrl ? failedUrl : parentUrl,
      );
      const signed = await resignWatchUrl(signPage, raw, fetch, Date.now(), { forceFresh });
      if (!signed) return null;
      lastResign = { page: signPage, raw, signedUrl: signed };
      if (!parentUrl || parentUrl === failedUrl) return signed;
      try {
        const parentRes = await fetchUpstream(signed, { noRange: true });
        if (!parentRes.ok) {
          if (shouldResignWatchStatus(parentRes.status)) {
            invalidateWatchResignCache(signPage, raw);
          }
          try { await parentRes.body?.cancel(); } catch {}
          return null;
        }
        const { text, exceeded } = await readTextWithCap(parentRes, 2 * 1024 * 1024, {
          timeoutMs: 15000,
          idleTimeoutMs: 15000,
        });
        if (exceeded) return null;
        return findWatchPlaylistReplacement(text, signed, failedUrl);
      } catch {
        return null;
      }
    };

    try {
      let effectiveUrl = upstreamUrl;
      let upstream: Response | null = null;

      if (forceResign) {
        const resigned = await resignOnce(effectiveUrl);
        if (resigned && isWatchPlaylistUriAllowed(resigned)) {
          effectiveUrl = resigned;
        } else if (expiredToken) {
          // Token expirado sem re-assinatura nova: nunca serve a URL
          // velha — 403 pro fallback normal do player.
          releaseSlot();
          return res.status(403).send("Token expirado");
        }
      }
      upstream = await fetchUpstream(effectiveUrl);

      if (shouldResignWatchStatus(upstream.status)) {
        const failedStatus = upstream.status;
        try { await upstream.body?.cancel(); } catch {}
        // Se quem foi recusada é a própria URL recém-assinada (cache de
        // 60s envenenado), invalida e assina do zero uma vez; senão é a
        // re-assinatura normal da URL do token.
        const signedRefused = !!lastResign && effectiveUrl === lastResign.signedUrl;
        if (signedRefused && lastResign) {
          invalidateWatchResignCache(lastResign.page, lastResign.raw);
        }
        const resigned = await resignOnce(effectiveUrl, signedRefused);
        if (resigned && resigned !== effectiveUrl && isWatchPlaylistUriAllowed(resigned)) {
          console.warn(`[Watch HLS Proxy] Upstream ${failedStatus} em ${upstreamHost}; re-assinatura única aplicada.`);
          effectiveUrl = resigned;
          upstream = await fetchUpstream(effectiveUrl);
          if (shouldResignWatchStatus(upstream.status) && lastResign) {
            // Assinatura nova também recusada: invalida pra próxima
            // tentativa não reusar a envenenada por 60s.
            invalidateWatchResignCache(lastResign.page, lastResign.raw);
          }
        } else {
          console.warn(`[Watch HLS Proxy] Upstream ${failedStatus} em ${upstreamHost}; re-assinatura não resolveu.`);
          releaseSlot();
          return res.status(failedStatus).send(`Upstream HTTP ${failedStatus}`);
        }
      }

      if (!upstream.ok && upstream.status !== 206) {
        const status = upstream.status;
        try { await upstream.body?.cancel(); } catch {}
        releaseSlot();
        return res.status(status).send(`Upstream HTTP ${status}`);
      }

      let contentType = upstream.headers.get("content-type") || "";
      let maybePlaylist =
        isPlaylistRequest || contentType.includes("mpegurl") || contentType.includes("x-mpegurl");

      // Playlist conhecida que mesmo assim veio 206 (Range extensionless
      // ou upstream ignorando): busca inteira sem Range, nunca serve
      // nem cacheia manifesto truncado.
      if (maybePlaylist && upstream.status === 206) {
        try { await upstream.body?.cancel(); } catch {}
        upstream = await fetchUpstream(effectiveUrl, { noRange: true });
        if (!upstream.ok) {
          const status = upstream.status;
          try { await upstream.body?.cancel(); } catch {}
          releaseSlot();
          return res.status(status).send(`Upstream HTTP ${status}`);
        }
        contentType = upstream.headers.get("content-type") || contentType;
      }

      // Peek em URL sem extensão/content-type de playlist: segmento e
      // playlist extensionless chegam com o mesmo octet-stream. #EXTM3U
      // = playlist (reescreve); senão o corpo remontado segue em pipe.
      if (!maybePlaylist && upstream.body && !contentType.toLowerCase().includes("text/html")) {
        const peeked = await peekWatchPlaylistBody(upstream);
        if (peeked.isPlaylist) {
          maybePlaylist = true;
          if (upstream.status === 206) {
            // Playlist extensionless pedida com Range veio truncada:
            // descarta e busca inteira sem Range (nunca cacheia 206).
            try { await peeked.response.body?.cancel(); } catch {}
            upstream = await fetchUpstream(effectiveUrl, { noRange: true });
            if (!upstream.ok) {
              const status = upstream.status;
              try { await upstream.body?.cancel(); } catch {}
              releaseSlot();
              return res.status(status).send(`Upstream HTTP ${status}`);
            }
            contentType = upstream.headers.get("content-type") || contentType;
          } else {
            upstream = peeked.response;
          }
        } else {
          upstream = peeked.response;
        }
      }

      if (maybePlaylist) {
        const { text, exceeded, timedOut } = await readTextWithCap(upstream, 2 * 1024 * 1024, {
          timeoutMs: 15000,
          idleTimeoutMs: 15000,
        });
        if (exceeded) {
          releaseSlot();
          return res.status(timedOut ? 504 : 502).send(
            timedOut ? "Playlist demorou demais" : "Playlist grande demais",
          );
        }
        if (!looksLikeWatchPlaylist(text)) {
          releaseSlot();
          return res.status(502).send("Upstream não retornou playlist HLS");
        }
        const rewritten = rewriteWatchPlaylist(text, upstream.url || effectiveUrl, { page: pageUrl });
        // Só playlist inteira (200) entra no cache — 206 truncado nunca.
        if (shouldCacheWatchPlaylist(upstream.status)) {
          setCachedWatchPlaylist(upstreamUrl, rewritten);
        }
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Cache-Control", "private, max-age=15");
        releaseSlot();
        return res.send(rewritten);
      }

      // Segmento/chave/init: HTML de erro nunca vira segmento (demuxer
      // descartaria e travaria sem NETWORK_ERROR).
      if (contentType.toLowerCase().includes("text/html")) {
        try { await upstream.body?.cancel(); } catch {}
        releaseSlot();
        return res.status(502).send("Upstream retornou HTML em vez de mídia");
      }
      // Framing validado ANTES dos headers (mesmo contrato Saimo/Byse):
      // CL/CR crus com gzip/br descomprimido, 206 com CL total ou sem
      // CR são o ERR_CONTENT_LENGTH_MISMATCH. 200 codificado segue
      // chunked sem CL; 206 inválido é 502 honesto.
      const framing = proxyMediaFraming({
        status: upstream.status,
        contentLength: upstream.headers.get("content-length"),
        contentRange: upstream.headers.get("content-range"),
        contentEncoding: upstream.headers.get("content-encoding"),
        requestedRange: lastForwardedRange ?? null,
      });
      if (!framing.ok || !upstream.body) {
        try { await upstream.body?.cancel(); } catch {}
        releaseSlot();
        return res.status(502).send("Segmento com enquadramento inválido");
      }
      res.status(framing.status);
      // Segmento mascarado (CDN devolvendo .ts como image/png/text/css)
      // sob nosniff (helmet) quebra o HLS nativo Safari/iOS/TV se o
      // Content-Type cru atravessar: normaliza pela extensão como
      // streamberry/anime/live, preservando .m4s/.aac/.vtt/.key.
      // URL efetiva pós-redirect/re-assinatura manda na extensão.
      res.setHeader(
        "Content-Type",
        resolveLiveSegmentContentType(upstream.url || effectiveUrl, contentType),
      );
      res.setHeader("Cache-Control", "private, max-age=600");
      res.setHeader("X-Accel-Buffering", "no");
      res.setHeader("accept-ranges", "bytes");
      if (framing.contentLength !== null) {
        res.setHeader("content-length", String(framing.contentLength));
      }
      if (framing.contentRange) res.setHeader("content-range", framing.contentRange);
      const bodyAny = upstream.body as any;
      const nodeStream = typeof bodyAny.pipe === "function" ? bodyAny : Readable.fromWeb(upstream.body as any);
      // Idle só esperando byte do upstream, nunca no drain do cliente.
      void pipeUpstreamToResponse(nodeStream, res, {
        idleMs: 15000,
        expectedBytes: framing.expectedBytes,
        onTimeout: () => controller.abort(),
      }).finally(releaseSlot);
      return;
    } catch (err: any) {
      releaseSlot();
      if (!res.headersSent) {
        const status = typeof err?.statusCode === "number" ? err.statusCode : 502;
        return res.status(status).send("Falha no proxy do Watch");
      }
      try { res.destroy(); } catch {}
      return;
    }
  });

export default router;
