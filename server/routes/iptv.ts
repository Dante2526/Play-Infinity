import { isAllowedEmbedUrl, probeEmbedPlayer } from "../services/embedPlayerProxy";
import { readHealthPrefix } from "../services/playbackHealth";
import { Router } from "express";
import { isPrivateOrLocalHost, createOpaqueProxyToken } from "../utils/helpers";
import { readJsonWithCap, readTextWithCap, fetchWithValidatedRedirects, RedirectBlockedError } from "../utils/httpSecurity";
import { deepRewriteWatchStreamUrls, deriveWatchPageFromReferer, deriveWatchRequestOrigin, isWatchProxyEntryUrl } from "../services/watchHlsProxy";
import { applyViewerCors } from "../utils/viewerCors";

const router = Router();

// Cache de tokens por 1 hora (tokens Xtream duram mais que isso, mas refresh preventivo)
let cachedToken: { url: string; expires: number } | null = null;

export class XtreamNotConfiguredError extends Error {
  readonly code = "XTREAM_NOT_CONFIGURED";
  constructor() {
    super("Provedor Xtream não configurado no servidor.");
    this.name = "XtreamNotConfiguredError";
  }
}

export function getXtreamConfig(): { host: string; user: string; pass: string } | null {
  const user = (process.env.XTREAM_USER || "").trim();
  const pass = (process.env.XTREAM_PASS || "").trim();
  const rawHost = (process.env.XTREAM_HOST || "").trim().replace(/\/+$/, "");
  if (!user || !pass || !rawHost) return null;
  try {
    const parsed = new URL(rawHost);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { host: parsed.origin, user, pass };
  } catch {
    return null;
  }
}

function requireXtreamConfig() {
  const config = getXtreamConfig();
  if (!config) throw new XtreamNotConfiguredError();
  return config;
}

export function xtreamProviderName(): string {
  const config = getXtreamConfig();
  if (!config) return "Xtream";
  try { return new URL(config.host).hostname; } catch { return "Xtream"; }
}

export async function getFreshXtreamToken(): Promise<string> {
  if (cachedToken && cachedToken.expires > Date.now()) {
    return cachedToken.url;
  }
  const { host, user, pass } = requireXtreamConfig();

  // Faz autenticacao Xtream Codes — recebe player_api
  const authUrl = `${host}/player_api.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;
  const res = await fetchWithValidatedRedirects(authUrl, { signal: AbortSignal.timeout(15000), checkPrivateHost: isPrivateOrLocalHost });
  const data = await res.json();

  if (!data?.user_info?.auth) {
    throw new Error("Credenciais Xtream invalidas");
  }

  // Formato da URL mestre varia por provedor Xtream (com ou sem /live/).
  const isUpKiwi = new URL(host).hostname.endsWith("up.kiwi");
  const base = isUpKiwi
    ? `${host}/${encodeURIComponent(user)}/${encodeURIComponent(pass)}`
    : `${host}/live/${encodeURIComponent(user)}/${encodeURIComponent(pass)}`;

  cachedToken = {
    url: base,
    expires: Date.now() + 3600 * 1000 // refresh a cada 1h
  };
  return base;
}

// Preflight do receiver do Chromecast (e de qualquer fetch cross-origin
// com Range): sem OPTIONS a TV nem chega no 302 abaixo.
router.options("/api/iptv/:channelId", (req, res) => {
  applyViewerCors(req, res);
  return res.status(204).end();
});

// GET /api/iptv/:channelId -> devolve m3u8 com token fresco
router.get("/api/iptv/:channelId", async (req, res) => {
  // ACAO também no 302: fetch/XHR do receiver valida CORS em cada hop
  // do redirect, não só na playlist final do live-stream-proxy.
  applyViewerCors(req, res);
  try {
    const channelId = req.params.channelId;
    // stream_id Xtream é numérico: qualquer outra coisa (../, query
    // disfarçada, path extra) é injeção no path upstream com a nossa
    // credencial — recusa antes de montar a URL.
    if (!/^\d{1,12}$/.test(channelId)) {
      return res.status(400).json({ success: false, error: "Canal inválido." });
    }
    const base = await getFreshXtreamToken();

    // Constrói a URL fresca
    const streamUrl = `${base}/${channelId}.m3u8`;

    // Location RELATIVO (mesmo fix do externalRoutes) e OPACO: a URL
    // com usuário/senha Xtream não vai mais no `url=` do redirect
    // (histórico, log de acesso e qualquer um com o link liam a
    // credencial). Token cifrado com TTL; o live proxy decifra.
    const params = new URLSearchParams({ tok: createOpaqueProxyToken(streamUrl) });
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, `/api/live-stream-proxy?${params.toString()}`);
  } catch (e: any) {
    if (e instanceof XtreamNotConfiguredError) {
      return res.status(503).json({ success: false, error: "Canais Xtream indisponíveis: provedor não configurado no servidor." });
    }
    return res.status(502).json({ success: false, error: "Não foi possível obter o canal Xtream no momento." });
  }
});

// Cache em memória dos streams do provedor Xtream (TTL: 10 minutos)
let cachedLiveStreams: { data: any[]; expires: number } | null = null;

// GET /api/admin/iptv-streams -> Busca streams ao vivo no provedor para substituição
router.get("/api/admin/iptv-streams", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().toLowerCase();

    if (!cachedLiveStreams || cachedLiveStreams.expires < Date.now()) {
      const { host, user, pass } = requireXtreamConfig();

      const authUrl = `${host}/player_api.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}&action=get_live_streams`;
      const response = await fetchWithValidatedRedirects(authUrl, { signal: AbortSignal.timeout(15000), checkPrivateHost: isPrivateOrLocalHost });
      const list = await response.json();

      if (Array.isArray(list)) {
        cachedLiveStreams = {
          data: list.map((item: any) => ({
            streamId: String(item.stream_id),
            name: String(item.name || ""),
            streamType: item.stream_type,
            category: item.category_id,
            streamIcon: item.stream_icon
          })),
          expires: Date.now() + 10 * 60 * 1000
        };
      }
    }

    const all = cachedLiveStreams?.data || [];
    const filtered = q
      ? all.filter(s => s.name.toLowerCase().includes(q)).slice(0, 50)
      : all.slice(0, 50);

    res.json({
      success: true,
      total: all.length,
      count: filtered.length,
      streams: filtered
    });
  } catch (e: any) {
    if (e instanceof XtreamNotConfiguredError) {
      return res.status(503).json({ success: false, error: "Provedor Xtream não configurado no servidor." });
    }
    return res.status(502).json({ success: false, error: "Não foi possível consultar o provedor Xtream." });
  }
});

export interface ProbeResult {
  online: boolean;
  statusCode: number;
  error?: string;
  /**
   * true quando o sinal NÃO prova morte do canal (403/429/timeout/stale):
   * anti-bot, geo ou rate-limit podem recusar a VPS e tocar no navegador
   * do usuário. O Sentinela trata como inconclusivo — não conta falha,
   * não gera alerta, não zera streak.
   */
  inconclusive?: boolean;
  /** Motivo curto do inconclusivo: forbidden|rate-limited|timeout|stale. */
  reason?: string;
  /** Quando true, o problema não é do canal individual, mas do provedor
   *  Xtream inteiro (ex: up.kiwi caiu). O Sentinela usa isso pra gerar 1
   *  alerta de sistema ao invés de N alertas de "canal fora do ar". */
  providerDown?: boolean;
  /** Nome do provedor quando providerDown=true (ex: "up.kiwi"). */
  providerName?: string;
}

export async function probeLiveStreamUrl(targetUrl: string, timeoutMs = 7000): Promise<ProbeResult> {
  let isXtreamPath = false;
  try {
    let urlToProbe = targetUrl;
    if (targetUrl.startsWith("/api/iptv/")) {
      const channelId = targetUrl.replace("/api/iptv/", "").split(/[?#]/)[0];
      if (!/^\d{1,12}$/.test(channelId)) {
        return { online: false, statusCode: 0, error: "Canal Xtream inválido." };
      }
      isXtreamPath = true;
      // getFreshXtreamToken faz fetch + .json() no player_api.php. Se o
      // provedor (up.kiwi) caiu e respondeu HTML (Cloudflare error page),
      // .json() lança SyntaxError "Unexpected token '<'". Capturamos isso
      // e marcamos como providerDown ao invés de erro de canal individual.
      try {
        const base = await getFreshXtreamToken();
        urlToProbe = `${base}/${channelId}.m3u8`;
      } catch (authErr: any) {
        return {
          online: false,
          statusCode: 0,
          error: `Provedor Xtream indisponível: ${authErr.message}`,
          providerDown: true,
          providerName: xtreamProviderName()
        };
      }
    } else if (targetUrl.startsWith("/")) {
      // Rotas relativas (ex: /api/live-stream-proxy?url=...) são servidas pelo
      // app Express — default 3000 (idem server.ts e encontreiLookup.ts).
      // 8080 é o video-proxy, processo SEPARADO que não serve essas rotas.
      // Em produção o PM2 injeta PORT via ecosystem.config.cjs; o default
      // abaixo cobre dev local e execução direta via node dist/server.cjs.
      const port = process.env.PORT || 3000;
      urlToProbe = `http://127.0.0.1:${port}${targetUrl}`;
    } else if (/^https?:\/\//i.test(targetUrl)) {
      // URL absoluta externa: proteção Anti-SSRF — sem isto, o endpoint
      // /api/admin/probe-channel permitiria escanear a rede interna do VPS
      // (ex: 127.0.0.1, 10.x, 169.254.169.254 do metadata da OCI) através de
      // fetch do servidor, vazando status codes internos.
      try {
        const parsedExt = new URL(targetUrl);
        if (await isPrivateOrLocalHost(parsedExt.hostname)) {
          return {
            online: false,
            statusCode: 0,
            error: "Bloqueado: endereço privado/local não permitido (Anti-SSRF)."
          };
        }
      } catch {
        // URL malformada segue para o fetch falhar naturalmente
        // (comportamento anterior preservado)
      }
    }

    // Externa (incl. base Xtream resolvida): redirect validado salto a
    // salto — follow automático atravessava o anti-SSRF pra
    // 169.254.169.254/127.0.0.1. Loopback interno controlado segue direto.
    const isInternalLoopback = targetUrl.startsWith("/") && !isXtreamPath;
    const probeInit = {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Referer": "https://play-infinity.stream/"
      }
    };
    const response = isInternalLoopback
      ? await fetch(urlToProbe, probeInit)
      : await fetchWithValidatedRedirects(urlToProbe, {
          ...probeInit,
          checkPrivateHost: isPrivateOrLocalHost,
        });

    // Status 5xx do provedor Xtream também = queda do provedor (não do canal)
    if (isXtreamPath && response.status >= 500) {
      await response.body?.cancel();
      return {
        online: false,
        statusCode: response.status,
        error: `Provedor Xtream (${xtreamProviderName()}) retornou HTTP ${response.status}`,
        providerDown: true,
        providerName: xtreamProviderName()
      };
    }

    // 403/429/504 não provam morte: WAF/geo/rate-limit/gateway lento podem
    // recusar a VPS e o canal tocar no navegador do usuário. Inconclusivo.
    if (response.status === 403 || response.status === 429 || response.status === 504) {
      await response.body?.cancel();
      return {
        online: false,
        inconclusive: true,
        reason: response.status === 403 ? "forbidden" : response.status === 429 ? "rate-limited" : "timeout",
        statusCode: response.status,
        error: `HTTP ${response.status} (inconclusivo)`,
      };
    }

    const isOk = response.status === 200;
    let isHls = false;
    let stale = false;
    if (isOk && targetUrl.startsWith("/api/bolodechocolate")) {
      try {
        const data = await response.json();
        if (data?.mpd_url && /^https:\/\//i.test(data.mpd_url)) {
          const mpdRes = await fetchWithValidatedRedirects(data.mpd_url, {
            signal: AbortSignal.timeout(timeoutMs),
            headers: { "User-Agent": "Mozilla/5.0 Chrome/126.0.0.0" },
            checkPrivateHost: isPrivateOrLocalHost,
          });
          if (mpdRes.ok) {
            const mpdText = new TextDecoder().decode(await readHealthPrefix(mpdRes, 4096));
            isHls = mpdText.includes("<MPD");
          } else {
            if (mpdRes.status === 403 || mpdRes.status === 429) stale = true; // inconclusivo, ver abaixo
            await mpdRes.body?.cancel();
          }
        }
      } catch (mpdErr: any) {
        if (mpdErr?.name === "TimeoutError" || mpdErr?.name === "AbortError") stale = true;
      }
      if (stale && !isHls) {
        return {
          online: false,
          inconclusive: true,
          reason: "forbidden",
          statusCode: response.status,
          error: "MPD recusou a sondagem (inconclusivo)",
        };
      }
    } else if (isOk) {
      const text = new TextDecoder().decode(await readHealthPrefix(response, 4096));
      isHls = text.includes("#EXTM3U");
      if (isHls) {
        // Playlist encerrada (ENDLIST) ou com PROGRAM-DATE-TIME muito velho
        // é sinal STALE: pode ser cache/janela antiga, não prova que o canal
        // morreu nem que está vivo. Inconclusivo — nunca "online" nem alerta.
        if (/#EXT-X-ENDLIST/.test(text)) {
          stale = true;
        } else {
          const pdtMatches = [...text.matchAll(/#EXT-X-PROGRAM-DATE-TIME:([^\r\n]+)/g)];
          const lastPdt = pdtMatches.length > 0 ? Date.parse(pdtMatches[pdtMatches.length - 1][1].trim()) : NaN;
          // Janela live saudável tem poucos minutos; 30 min é folga generosa
          // para o início da janela (o prefixo lido é o começo da playlist).
          if (Number.isFinite(lastPdt) && Date.now() - lastPdt > 30 * 60 * 1000) stale = true;
        }
      }
    } else {
      await response.body?.cancel();
    }

    if (isOk && isHls && stale) {
      return {
        online: false,
        inconclusive: true,
        reason: "stale",
        statusCode: response.status,
        error: "Playlist stale/encerrada (inconclusivo)",
      };
    }

    return {
      online: isOk && isHls,
      statusCode: response.status,
      ...(isOk && !isHls ? { error: "HTTP 200 sem #EXTM3U" } : {}),
    };
  } catch (e: any) {
    const isTimeout = e.name === "TimeoutError" || e.name === "AbortError";
    return {
      online: false,
      // Timeout é inconclusivo: fonte lenta para a VPS pode tocar no cliente.
      ...(isTimeout ? { inconclusive: true, reason: "timeout" } : {}),
      statusCode: 0,
      error: isTimeout ? "Timeout" : e.message
    };
  }
}

// GET /api/admin/probe-channel -> Testa sinal HLS em tempo real
router.get("/api/admin/probe-channel", async (req, res) => {
  try {
    const targetUrl = String(req.query.url || "").trim();
    if (!targetUrl) {
      return res.status(400).json({ success: false, error: "URL obrigatória" });
    }

    // Canais e provedores embed (MinhaTela, players HTML):
    // sondados via probeEmbedPlayer sem exigir stream HLS #EXTM3U (evita falso-positivo OFF 200).
    let embedUrlToProbe = targetUrl;
    if (targetUrl.startsWith("/api/embed-player?")) {
      try {
        const parsed = new URL(targetUrl, "https://play-infinity.stream");
        embedUrlToProbe = parsed.searchParams.get("url") || targetUrl;
      } catch {}
    }
    if (isAllowedEmbedUrl(embedUrlToProbe)) {
      const embedProbe = await probeEmbedPlayer(embedUrlToProbe);
      return res.json({
        success: true,
        online: embedProbe.alive,
        statusCode: embedProbe.alive ? 200 : (embedProbe.status === "denied" ? 403 : 404),
        ...(embedProbe.alive ? {} : { error: `Embed ${embedProbe.status}` })
      });
    }

    // Timeout 12s para canais externos (/api/external-channel?name=...):
    // a cadeia é resolver com probe profundo (deadline 4.5s: playlist +
    // magic bytes do segmento) + redirect 302 + /api/live-stream-proxy que
    // re-busca a playlist upstream (timeout 8s lá dentro). O default 7s
    // estourava no meio e o teste de conexão do painel acusava "fora do ar"
    // mesmo com o canal funcionando. Canais diretos/amagi seguem rápidos.
    // Orçamento ≥ cadeia inteira do proxy: resolver externo (deadline 8s) +
    // /api/live-stream-proxy (upstream 8s) não cabem em 12s quando os dois
    // usam o teto; 18s cobre a cadeia sem acusar morte no meio do caminho.
    const result = await probeLiveStreamUrl(
      targetUrl,
      targetUrl.startsWith("/api/external-channel") || targetUrl.startsWith("/api/saimo-source")
        ? 18000
        : targetUrl.startsWith("/api/bolodechocolate")
          ? 20000
          : 8000
    );
    res.json({
      success: true,
      online: result.online,
      statusCode: result.statusCode,
      ...(result.inconclusive ? { inconclusive: true, reason: result.reason } : {}),
      ...(result.error ? { error: result.error } : {})
    });
  } catch (e: any) {
    res.json({
      success: true,
      online: false,
      statusCode: 0,
      error: e.message
    });
  }
});

  // Só admin (requireAdminAuth global em server.ts protege /api/admin
  // antes dos routers): sem chamador no frontend, a rota pública era
  // um fetch arbitrário de lista M3U pra qualquer um.
  router.post("/api/admin/parse-m3u-playlist", async (req, res) => {
    try {
      let { url, content } = req.body || {};
      if (!url && !content) {
        return res.status(400).json({ success: false, error: "Informe a URL ou o texto da lista M3U." });
      }

      let m3uText = content || "";

      if (url) {
        let fetchUrl = String(url).trim();

        let initialUrl: URL;
        try {
          initialUrl = new URL(fetchUrl);
        } catch {
          return res.status(400).json({ success: false, error: "Formato de URL inválido." });
        }

        if (initialUrl.protocol !== "http:" && initialUrl.protocol !== "https:") {
          return res.status(403).json({ success: false, error: "Protocolo não permitido." });
        }

        // Credencial embutida (user:pass@host) nunca vai pro fetch:
        // vazaria pro upstream/log e mascara o host real.
        if (initialUrl.username || initialUrl.password) {
          return res.status(403).json({ success: false, error: "URL com credencial embutida não permitida." });
        }

        // Converte links do GitHub blob/raw/repo para o raw direto —
        // SÓ hostname exato github.com/www.github.com, parseando a
        // URL (includes casava evil-github.com e github.com.evil.com).
        if (initialUrl.hostname === "github.com" || initialUrl.hostname === "www.github.com") {
          const segments = initialUrl.pathname.split("/").filter(Boolean);
          const [owner, repo, kind, ...rest] = segments;
          if (owner && repo && (kind === "blob" || kind === "raw") && rest.length > 0) {
            const rawUrl = new URL(
              `https://raw.githubusercontent.com/${owner}/${repo}/${rest.join("/")}`,
            );
            rawUrl.search = initialUrl.search;
            rawUrl.hash = initialUrl.hash;
            fetchUrl = rawUrl.toString();
          } else if (
            owner && repo &&
            !/\.(m3u|m3u8|txt)$/i.test(initialUrl.pathname)
          ) {
            // Link raiz de repositório (github.com/owner/repo): tenta
            // o arquivo CanaisBR01.m3u8 (fallback master->main abaixo).
            fetchUrl = `https://raw.githubusercontent.com/${owner}/${repo}/master/CanaisBR01.m3u8`;
          }
        }

        const parsedUrl = new URL(fetchUrl);

        if (await isPrivateOrLocalHost(parsedUrl.hostname)) {
          return res.status(403).json({ success: false, error: "Acesso a endereços locais/privados bloqueado por segurança (Anti-SSRF)." });
        }

        // SSRF protection: allow M3U playlists, TXT files or trusted repositories.
        // Host confiável por igualdade/sufixo de domínio, nunca includes
        // (evil-github.com / github.com.evil.com não são confiáveis).
        const pathname = parsedUrl.pathname.toLowerCase();
        const trustedHosts = ["github.com", "githubusercontent.com", "pastebin.com", "gitlab.com"];
        const isTrustedHost = trustedHosts.some(
          (host) => parsedUrl.hostname === host || parsedUrl.hostname.endsWith(`.${host}`),
        );
        if (!pathname.endsWith(".m3u") && !pathname.endsWith(".m3u8") && !pathname.endsWith(".txt") && !isTrustedHost) {
          return res.status(403).json({ success: false, error: "URL não aponta para um formato de lista suportado (.m3u, .m3u8, .txt) ou provedor compatível." });
        }

        // Redirect validado salto a salto: protocolo http/https e sem
        // credencial embutida; host privado é barrado pelo
        // checkPrivateHost padrão do helper (anti-SSRF no redirect,
        // que o fetch cru seguia sem revalidar).
        const validateM3uRedirectUrl = (u: URL) =>
          (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;

        let resp = await fetchWithValidatedRedirects(fetchUrl, {
          timeoutMs: 10000,
          timeoutScope: "headers",
          validateUrl: validateM3uRedirectUrl,
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Accept": "*/*"
          }
        });

        // Se falhou com 'master', tenta com 'main' se for raw do GitHub
        const isRawGithubHost =
          parsedUrl.hostname === "raw.githubusercontent.com" ||
          parsedUrl.hostname.endsWith(".raw.githubusercontent.com");
        if (!resp.ok && isRawGithubHost && parsedUrl.pathname.includes("/master/")) {
          const fallbackUrl = new URL(fetchUrl);
          fallbackUrl.pathname = fallbackUrl.pathname.replace("/master/", "/main/");
          try {
            const fbResp = await fetchWithValidatedRedirects(fallbackUrl.toString(), {
              timeoutMs: 8000,
              timeoutScope: "headers",
              validateUrl: validateM3uRedirectUrl,
              headers: { "User-Agent": "Mozilla/5.0", "Accept": "*/*" }
            });
            if (fbResp.ok) {
              await resp.body?.cancel().catch(() => undefined);
              resp = fbResp;
            } else {
              await fbResp.body?.cancel().catch(() => undefined);
            }
          } catch {}
        }

        if (!resp.ok) {
          await resp.body?.cancel().catch(() => undefined);
          return res.status(400).json({ success: false, error: `Não foi possível carregar a lista (HTTP ${resp.status}). Verifique se o link está público ou use a opção 'Anexar Arquivo'.` });
        }

        // Limite de 5MB em stream: content-length sozinho não segura
        // corpo chunked sem tamanho declarado.
        const cappedM3u = await readTextWithCap(resp, 5 * 1024 * 1024, { timeoutMs: 10000, idleTimeoutMs: 5000 });
        if (cappedM3u.exceeded) {
          return res.status(413).json({ success: false, error: "A lista M3U excede o tamanho máximo permitido de 5MB." });
        }
        m3uText = cappedM3u.text;
      }

      if (!m3uText || typeof m3uText !== "string") {
        return res.status(400).json({ success: false, error: "Conteúdo da lista vazio ou inválido." });
      }

      const trimmedText = m3uText.trim();
      if (trimmedText.startsWith("<!DOCTYPE") || trimmedText.startsWith("<html") || trimmedText.startsWith("<!doctype")) {
        return res.status(400).json({ 
          success: false, 
          error: "O link informado retornou uma página web (HTML) e não o arquivo de texto M3U. No GitHub, clique no botão 'Raw' para obter o link direto, ou baixe o arquivo .m3u8 e use a opção 'Anexar Arquivo'." 
        });
      }

      // Parser robusto de M3U
      const lines = m3uText.split(/\r?\n/);
      const parsedChannels: any[] = [];
      let currentInfo: any = null;

      for (let i = 0; i < lines.length && parsedChannels.length < 5000; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        if (line.startsWith("#EXTINF:")) {
          const nameMatch = line.match(/,(.+)$/);
          const name = nameMatch ? nameMatch[1].trim() : "Canal " + (parsedChannels.length + 1);
          const logoMatch = line.match(/tvg-logo="([^"]+)"/);
          const groupMatch = line.match(/group-title="([^"]+)"/);

          const group = (groupMatch ? groupMatch[1] : "").toLowerCase();
          const nameLower = name.toLowerCase();

          // Determina categoria inteligente
          let category = "Variedades";
          if (group.includes("sport") || group.includes("esporte") || nameLower.includes("premiere") || nameLower.includes("sport") || nameLower.includes("espn") || nameLower.includes("futebol") || nameLower.includes("combate") || nameLower.includes("dazn")) {
            category = "Esportes";
          } else if (group.includes("aberta") || group.includes("aberto") || nameLower.includes("globo") || nameLower.includes("sbt") || nameLower.includes("record") || nameLower.includes("band") || nameLower.includes("redetv") || nameLower.includes("cultura")) {
            category = "TV Aberta";
          } else if (group.includes("news") || group.includes("noticia") || nameLower.includes("jornal") || nameLower.includes("cnn") || nameLower.includes("globonews") || nameLower.includes("record news")) {
            category = "Notícias";
          } else if (group.includes("filme") || group.includes("cinema") || group.includes("serie") || nameLower.includes("telecine") || nameLower.includes("hbo") || nameLower.includes("megapix") || nameLower.includes("warner") || nameLower.includes("paramount") || nameLower.includes("universal")) {
            category = "Filmes & Séries";
          } else if (group.includes("infantil") || group.includes("kids") || group.includes("anime") || group.includes("desenho") || nameLower.includes("cartoon") || nameLower.includes("disney") || nameLower.includes("nickelodeon") || nameLower.includes("gloob")) {
            category = "Infantil";
          }

          currentInfo = {
            name,
            category,
            logo: logoMatch ? logoMatch[1] : "",
            quality: nameLower.includes("1080") || nameLower.includes("fhd") ? "1080p" : (nameLower.includes("720") || nameLower.includes("hd") ? "720p" : "HD")
          };
        } else if ((line.startsWith("http://") || line.startsWith("https://")) && currentInfo) {
          const id = "custom-" + Math.random().toString(36).substring(2, 9) + "-" + Date.now().toString(36);
          parsedChannels.push({
            id,
            name: currentInfo.name,
            category: currentInfo.category,
            quality: currentInfo.quality,
            logo: currentInfo.logo || "https://images.unsplash.com/photo-1593784991095-a205069470b6?w=320&auto=format&fit=crop&q=80",
            currentProgram: "Transmissão Ao Vivo • " + currentInfo.name,
            isCustom: true,
            servers: [
              {
                name: "Servidor Proxy Play Infinity (Recomendado)",
                url: line,
                isProxy: true
              },
              {
                name: "Servidor Direto",
                url: line,
                isProxy: false
              }
            ]
          });
          currentInfo = null;
        }
      }

      // Estatísticas das categorias
      const categoryCounts: Record<string, number> = {};
      parsedChannels.forEach(c => {
        categoryCounts[c.category] = (categoryCounts[c.category] || 0) + 1;
      });

      // Validação rápida: por padrão não bloqueia a resposta testando centenas de links (validateStreams = false)
      const validateStreams = req.body?.validateStreams === true; // padrão: false para resposta instantânea
      let onlineCount = 0;
      let offlineCount = 0;

      if (validateStreams && parsedChannels.length > 0) {
        // Probe com teto de canais e deadline total: validar lista de
        // milhares de canais segurava a requisição por horas e virava
        // amplificação contra hosts arbitrários da lista.
        const BATCH_SIZE = 12;
        const probeLimit = Math.min(parsedChannels.length, 500);
        const probeDeadlineAt = Date.now() + 30000;
        for (let i = 0; i < probeLimit && Date.now() < probeDeadlineAt; i += BATCH_SIZE) {
          const batch = parsedChannels.slice(i, i + BATCH_SIZE);
          await Promise.all(batch.map(async (channel) => {
            const streamUrl = channel.servers?.[0]?.url;
            if (!streamUrl) {
              channel.isOnline = false;
              channel.status = "offline";
              offlineCount++;
              return;
            }

            try {
              const parsedStream = new URL(streamUrl);
              if (parsedStream.protocol !== "http:" && parsedStream.protocol !== "https:") throw new Error();
              if (await isPrivateOrLocalHost(parsedStream.hostname)) {
                channel.isOnline = false;
                channel.status = "offline";
                channel.error = "IP privado ou não autorizado (Anti-SSRF)";
                offlineCount++;
                return;
              }
            } catch (e) {
              channel.isOnline = false;
              channel.status = "offline";
              channel.error = "URL inválida";
              offlineCount++;
              return;
            }

            const startTime = Date.now();
            try {
              const controller = new AbortController();
              const timeout = setTimeout(() => controller.abort(), 3500);

              const checkRes = await fetch(streamUrl, {
                method: "GET",
                // Redirect não é seguido: destino poderia ser host
                // privado sem revalidação anti-SSRF.
                redirect: "manual",
                signal: controller.signal,
                headers: {
                  "Range": "bytes=0-1024",
                  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                  "Accept": "*/*"
                }
              });
              clearTimeout(timeout);
              try { await checkRes.body?.cancel(); } catch {}
              const elapsed = Date.now() - startTime;

              // Considera ativo se respondeu 2xx ou 3xx ou se o content-type for mpegurl/video
              const contentType = checkRes.headers.get("content-type") || "";
              const isOk = (checkRes.status >= 200 && checkRes.status < 400) || contentType.includes("mpeg") || contentType.includes("video");

              if (isOk) {
                channel.isOnline = true;
                channel.status = "online";
                channel.responseTimeMs = elapsed;
                onlineCount++;
              } else {
                channel.isOnline = false;
                channel.status = "offline";
                channel.statusCode = checkRes.status;
                offlineCount++;
              }
            } catch (err: any) {
              channel.isOnline = false;
              channel.status = "offline";
              channel.error = err.name === "AbortError" ? "Tempo limite esgotado (timeout)" : "Link inacessível";
              offlineCount++;
            }
          }));
        }
      } else {
        // Se validação estiver desativada
        parsedChannels.forEach(c => {
          c.isOnline = true;
          c.status = "untested";
        });
        onlineCount = parsedChannels.length;
      }

      return res.json({
        success: true,
        total: parsedChannels.length,
        onlineCount,
        offlineCount,
        validated: validateStreams,
        categories: categoryCounts,
        channels: parsedChannels,
        sample: parsedChannels.slice(0, 10)
      });
    } catch (err: any) {
      if (err instanceof RedirectBlockedError) {
        return res.status(err.statusCode).json({ success: false, error: err.message });
      }
      console.error("[M3U Parser API Error]:", err.message);
      return res.status(500).json({ success: false, error: "Erro ao processar lista M3U" });
    }
  });

  // API 4: Proxy WatchPlay API (para obter opções de episódio e player sem bloqueio de CORS)
  // Usa v2.watchplay.shop diretamente para evitar 301 em v1 que converte POST em GET e descarta o body.
  router.all(["/api/watchplay-proxy-api", "/api/watchplay-proxy-api/api", "/api/watchplay-proxy", "/api/watchplay-proxy/api"], async (req, res) => {
    // Player Watch em origem opaca (CSP sandbox): Origin: null e
    // preflight pelo X-Requested-With do $.ajax. Sem ACAO a API interna
    // do player morria em CORS. Resposta já vem tokenizada; CORS não
    // libera nada que um cliente não-browser já não pudesse pedir.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With");
    if (req.method === "OPTIONS") return res.status(204).end();
    try {
      // Página do player: vira referer upstream e página do token,
      // pra re-assinatura saber onde assinar. Em origem opaca o
      // Referer vem truncado na origem (sem ?url=<página>), então o
      // guard fetch/XHR anexa wp=<effectiveTargetUrl> — validado
      // (isWatchProxyEntryUrl) ele vence; inválido/ausente cai pro
      // Referer de antes.
      const wp = typeof req.query.wp === "string" ? req.query.wp : "";
      const page = (wp && isWatchProxyEntryUrl(wp) ? wp : undefined)
        || deriveWatchPageFromReferer(req.headers.referer);
      const action = String((req.body as Record<string, string> | undefined)?.action || "");
      const upstreamRes = await fetch("https://v2.watchplay.shop/api", { signal: AbortSignal.timeout(15000),
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Referer": page || "https://v2.watchplay.shop/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
        body: new URLSearchParams(req.body as Record<string, string>),
      });
      const data = await readJsonWithCap(upstreamRes, 2 * 1024 * 1024);
      if (!data) return res.status(502).json({ errors: "1", message: "Resposta inválida" });
      // Playlist assinada do CDN do Watch não vai pro cliente: vira
      // token do proxy HLS (mesmo egress de quem assinou; 403 IP-bound).
      // EXCEÇÃO getPlayer (série): a URL vem CRUA, sem assinatura, e
      // quem assina é o player via action_secure_sign — rota que já
      // tokeniza com a página. Tokenizar a crua aqui (ainda mais sem
      // página) fazia o player assinar a URL do proxy e quebrava a
      // reprodução. URL já assinada (filme) continua tokenizada.
      return res.json(deepRewriteWatchStreamUrls(data, {
        page,
        onlySigned: action === "getPlayer",
        // Absolutiza o token: HLS nativo (Safari/iOS) resolveria o
        // relativo contra o <base> do Watch e tomava 404.
        origin: deriveWatchRequestOrigin(
          req.headers.host,
          req.headers["x-forwarded-proto"] as string | undefined,
          req.protocol,
        ),
      }));
    } catch (err: any) {
      console.error("[WatchPlay Proxy API Error]:", err.message);
      return res.status(500).json({ errors: "1", message: "Erro interno" });
    }
  });

  // Proxy de assets estáticos do WatchPlayer (/assets/artplayer.js, /assets/hls.min.js, /assets/myplayer.js, etc.)

export default router;
