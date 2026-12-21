/**
 * Rotas da camada de canais externos ("Saimo-style" — Live TV).
 *
 * GET /api/external-channel?name=<canal>[&format=json]
 *   Comportamento PADRÃO (sem format): res.redirect(302) para a playlist da
 *   melhor fonte viva — compatível com o LivePlayerModal (hls.js espera URL
 *   de playlist .m3u8, não JSON) e com o Sentinela (probeLiveStreamUrl segue
 *   o redirect e valida #EXTM3U).
 *
 *   Decisão de redirect (regra de Mixed Content — produção roda em
 *   https://play-infinity.stream e o navegador BLOQUEIA http:// direto):
 *     · fonte https:// SEM referer/agente → redirect DIRETO ao CDN
 *       (browser conecta direto; IP do VPS fora do caminho)
 *     · fonte http:// OU com referer/agente → redirect para
 *       /api/live-stream-proxy?url=<enc>&sig=<signProxyUrl(url)>[&referer=<enc>]
 *       (proxy assinado; a rota de proxy já faz anti-SSRF + reescrita de URIs
 *       dos segmentos, garantindo CORS same-origin para o player)
 *
 *   Com ?format=json → retorna { url, source, ... } sem redirect, onde url
 *   é o destino seguro (proxy assinado quando a fonte exige ou carrega
 *   credencial); a URL upstream nunca é devolvida ao cliente.
 *
 * POST /api/admin/external-sync-saimo   — sync manual do catálogo (admin-only)
 * GET  /api/admin/external-catalog      — estatísticas do catálogo (admin-only)
 *
 * Segurança (relatórios #8/#12): validação estrita de query via
 * externalValidation.ts; nome só é usado para lookup em memória; toda fonte
 * é validada anti-SSRF (isPrivateOrLocalHost) dentro do resolver ANTES de
 * qualquer fetch do servidor.
 */
import { Router } from "express";
import { validateExternalChannelName, validateExternalFormatParam } from "../utils/externalValidation";
import { clearExternalCatalogCache, resolveExternalChannel, externalCatalogStats, getExternalSourceDetails, getAllExternalSourceDetails, testExternalSource, probeAllSourcesForExternalChannel, recordExternalSelection, getPublicLiveChannels } from "../services/externalCatalog";
import { claimLiveRefreshCooldown, isLiveRetryRefreshQuery } from "../utils/liveHlsPlaylist";
import { handleEmbedPlayerRequest, probeEmbedPlayer } from "../services/embedPlayerProxy";
import { syncSaimoAllDeduped } from "../services/saimoCatalogScraper";
import { createOpaqueProxyToken } from "../utils/helpers";
import { getAdminDb } from "../firebaseAdmin";
import { requireAdminAuth } from "../middlewares/requireAdminAuth";
import { isLiveChannelBlocked, liveChannelIdentityKey } from "../../src/data/liveChannels";
import { BLOCKED_EXTERNAL_CHANNELS } from "../services/blockedLiveChannels";

const router = Router();

/** Cooldown/canal da invalidação de caches no retry (ver rota abaixo). */
const externalRetryRefreshAt = new Map<string, number>();
const EXTERNAL_RETRY_REFRESH_COOLDOWN_MS = 30 * 1000;

// ---------------------------------------------------------------------------
// CORS espelhado do /api/live-stream-proxy (videoScrapers.ts): permite o app
// web (play-infinity.stream), o app Android (capacitor/ionic) e dev local.
// ---------------------------------------------------------------------------
function isAllowedViewerOrigin(origin: string): boolean {
  return (
    /^(https?:\/\/)?(localhost(:\d+)?|127\.0\.0\.1(:\d+)?)$/i.test(origin) ||
    /^capacitor:\/\/localhost$/i.test(origin) ||
    /^ionic:\/\/localhost$/i.test(origin) ||
    /^(https?:\/\/)?([a-zA-Z0-9-]+\.)*play-infinity\.stream$/i.test(origin) ||
    /^(https?:\/\/)?play-infinity-[a-zA-Z0-9-]+\.run\.app$/i.test(origin)
  );
}

function applyViewerCors(req: { headers: { origin?: string } }, res: import("express").Response): void {
  const origin = req.headers.origin as string | undefined;
  if (origin) {
    if (isAllowedViewerOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}

// ---------------------------------------------------------------------------
// GET /api/external-channel?name=<canal>[&format=json]
// ---------------------------------------------------------------------------
router.get("/api/external-channel", async (req, res) => {
  applyViewerCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();

  try {
    const nameValidation = validateExternalChannelName(req.query.name);
    if (!nameValidation.ok) {
      return res.status(400).json({ success: false, error: nameValidation.error });
    }
    const formatValidation = validateExternalFormatParam(req.query.format);
    if (!formatValidation.ok) {
      return res.status(400).json({ success: false, error: formatValidation.error });
    }

    const retryRaw = req.query.retry;
    if (retryRaw !== undefined && (typeof retryRaw !== "string" || !/^\d{1,6}$/.test(retryRaw))) {
      return res.status(400).json({ success: false, error: "Retry inválido." });
    }
    const retry = Number(retryRaw || 0);
    res.setHeader("Cache-Control", "no-store");

    // Retry (`retry=N`/`&_cb=` do liveStreamUrl) já rotacionava entre
    // fontes vivas, mas o probe positivo cacheado (3 min) e o catálogo
    // em arquivo cacheado (5 min) faziam a rotação repetir a fonte de
    // token expirado como "viva". Invalida os caches p/ re-sondar de
    // verdade — com cooldown de 30s/canal p/ retry arbitrário não
    // virar martelo de probe upstream (dentro da janela, rotação
    // normal sobre o resultado da invalidação recente).
    if ((retry > 0 || isLiveRetryRefreshQuery(req.query as Record<string, unknown>)) &&
        claimLiveRefreshCooldown(
          externalRetryRefreshAt,
          nameValidation.value!.toLowerCase(),
          Date.now(),
          EXTERNAL_RETRY_REFRESH_COOLDOWN_MS,
        )) {
      clearExternalCatalogCache();
    }

    // Deadline 4.5s (default do resolver é 7s): o orçamento do cliente precisa
    // cobrir a cadeia INTEIRA — resolver + redirect 302 + proxy re-buscando a
    // playlist upstream (timeout 8s no /api/live-stream-proxy). A Sentinela
    // (12s) e o teste de conexão do painel (12s) só cabem a cadeia se o
    // resolver devolver rápido. Com 4.5s: 1 batch de 4 fontes (playlist 3s +
    // segmento 1.5s em paralelo) completa; se houver fonte viva no batch 1,
    // retorna em ~4.5s. O player (hls.js) tem timeouts próprios de fragmento
    // e não depende deste orçamento.
    const resolved = await resolveExternalChannel(nameValidation.value!, { deadlineMs: 8000, batch: 6, probeTimeoutMs: 3500, retry });
    if (!resolved) {
      return res.status(502).json({
        success: false,
        error: "Canal não encontrado no catálogo externo ou sem fontes utilizáveis.",
      });
    }

    recordExternalSelection(resolved.channelName, resolved.url);

    // Regra de Mixed Content / cabeçalhos custom:
    // http:// (bloqueado pelo browser em página https) ou referer/agente
    // exigidos → encapsular no proxy interno assinado.
    const lowerUrl = resolved.url.toLowerCase();
    // URL com credencial embutida (padrão Xtream /live/<user>/<pass>/ ou
    // parâmetros de autenticação) nunca vai direto ao cliente: sempre proxy.
    let hasEmbeddedCredential = false;
    try {
      const parsed = new URL(resolved.url);
      hasEmbeddedCredential =
        /\/live\/[^/]+\/[^/]+\//i.test(parsed.pathname) ||
        ["username", "password", "pass", "auth"].some((k) => parsed.searchParams.has(k));
    } catch { hasEmbeddedCredential = true; }
    const needsProxy =
      lowerUrl.startsWith("http://") ||
      lowerUrl.includes("offthesun.net") ||
      hasEmbeddedCredential ||
      !!resolved.referer ||
      !!resolved.agente;

    let target: string;
    if (needsProxy) {
      // Location RELATIVO (RFC 7231 permite URI-reference): cada cliente
      // resolve contra a origem que já usou —
      //   browser:  https://play-infinity.stream/api/live-stream-proxy (sem
      //             mixed content, TLS certo)
      //   Sentinela/teste do painel: http://127.0.0.1:3000/api/live-stream-proxy
      //             (porta HTTP do Express, sem tentativa de TLS)
      // Bug que este fix fecha: com URL absoluta montada como
      // `${NODE_ENV=production ? https}://${req.get("host")}`, a sondagem
      // interna da Sentinela (http://127.0.0.1:3000) recebia
      // Location: https://127.0.0.1:3000/... — TLS numa porta HTTP puro →
      // "wrong version number" → painel acusava "fora do ar" mesmo com o
      // canal tocando. (O nginx também não repassa X-Forwarded-Proto, então
      // detecção por header não era opção.) hls.js e fetch do Node seguem
      // redirects relativos nativamente.
      const params = new URLSearchParams();
      // Token opaco cifrado: a URL upstream (credencial Xtream/token)
      // não aparece no Location nem no format=json.
      params.set("tok", createOpaqueProxyToken(resolved.url));
      if (resolved.referer) params.set("referer", resolved.referer);
      if (resolved.agente) params.set("agente", resolved.agente);
      target = `/api/live-stream-proxy?${params.toString()}`;
    } else {
      target = resolved.url;
    }

    // Log sem credenciais: hostname + índice da fonte (fontes Xtream têm
    // usuario/senha no path — nunca logar a URL completa).
    try {
      const host = new URL(resolved.url).hostname;
      console.log(
        `[external] canal="${resolved.channelName}" (req="${nameValidation.value}") fonte #${resolved.fonteIndex + 1} host=${host} ${needsProxy ? "→ proxy assinado" : "→ direto"}`
      );
    } catch {
      console.log(`[external] canal="${resolved.channelName}" fonte #${resolved.fonteIndex + 1} ${needsProxy ? "→ proxy assinado" : "→ direto"}`);
    }

    if (formatValidation.value === "json") {
      return res.json({
        success: true,
        url: target,
        source: "external",
        channel: resolved.channelName,
        fonteIndex: resolved.fonteIndex,
        quality: resolved.qualidade || null,
        needsProxy,
      });
    }

    res.setHeader("Cache-Control", "no-store");
    return res.redirect(302, target);
  } catch (err: any) {
    console.error("[external] Erro na rota /api/external-channel:", err?.message || err);
    return res.status(500).json({ success: false, error: "Erro interno ao resolver canal externo." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/external-sync-saimo — sync manual (montada sob /api/admin,
// que já exige requireAdminAuth no server.ts)
// ---------------------------------------------------------------------------
router.post("/api/admin/external-sync-saimo", async (_req, res) => {
  try {
    const result = await syncSaimoAllDeduped();
    if (!result.success) {
      return res.status(502).json({ success: false, error: result.error || "Falha no sync Saimo." });
    }
    return res.json({
      success: true,
      channelsCount: result.channelsCount,
      fontesCount: result.fontesCount,
      basesCount: result.basesCount,
      skippedBases: result.skippedBases,
      durationMs: result.durationMs,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: "Erro interno no sync." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/external-catalog — estatísticas (admin-only)
// ---------------------------------------------------------------------------
router.get("/api/admin/external-catalog", (_req, res) => {
  try {
    const stats = externalCatalogStats();
    return res.json({ success: true, ...stats });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: "Erro interno." });
  }
});

let activeSourceTests = 0;

// Bloqueados (Firestore system_settings/live_channels) com cache curto:
// a rota pública NÃO entrega canal bloqueado/removido pelo Byte — antes
// o filtro era só no cliente e qualquer consumidor da API via o canal
// oculto. Falha de leitura usa o último valor conhecido (nunca libera
// tudo por erro transitório depois de já ter lido uma vez).
let blockedIdsCache: { ids: string[]; at: number } | null = null;
async function loadBlockedChannelIds(): Promise<string[]> {
  if (blockedIdsCache && Date.now() - blockedIdsCache.at < 30_000) return blockedIdsCache.ids;
  const db = getAdminDb();
  if (!db) return blockedIdsCache?.ids || [];
  try {
    // Deadline curto: catálogo não pode pendurar esperando o Firestore.
    const snap = await Promise.race([
      db.collection("system_settings").doc("live_channels").get(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout lendo bloqueados")), 3000)),
    ]);
    const ids = snap.exists && Array.isArray(snap.data()?.blockedChannelIds)
      ? snap.data().blockedChannelIds.filter((id: unknown) => typeof id === "string")
      : [];
    blockedIdsCache = { ids, at: Date.now() };
    return ids;
  } catch (err: any) {
    console.warn("[live-channels] Falha ao ler bloqueados:", err?.message || err);
    return blockedIdsCache?.ids || [];
  }
}
// Lista estática de mortos confirmados também casa por identidade:
// rename do sync ("Globo HD" -> "Globo") não ressuscita canal bloqueado.
const BLOCKED_STATIC_KEYS = new Set(
  Array.from(BLOCKED_EXTERNAL_CHANNELS, (name) => liveChannelIdentityKey(name)).filter(Boolean)
);

router.get('/api/live-channels', async (req, res) => {
  const includeBlocked = req.query.includeBlocked === '1' || req.query.includeBlocked === 'true';
  if (includeBlocked) {
    // Catálogo completo (com bloqueados) é só do painel admin, que
    // precisa enxergar o canal oculto para poder restaurar.
    const authorized = await new Promise<boolean>((resolve) => {
      void requireAdminAuth(req as any, res as any, () => resolve(true)).then(() => {
        if (res.headersSent) resolve(false);
      });
    });
    if (!authorized) return;
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({ success: true, channels: getPublicLiveChannels() });
  }
  const blockedIds = await loadBlockedChannelIds();
  const channels = getPublicLiveChannels().filter(
    (ch) =>
      !isLiveChannelBlocked(ch, blockedIds) &&
      // Só externo (saimo-*): canal estático curado homônimo a um nome
      // da lista (ex.: BM&C News) é substituto intencional, não ressurreição.
      !(ch.id.startsWith('saimo-') && BLOCKED_STATIC_KEYS.has(liveChannelIdentityKey(ch.name)))
  );
  res.setHeader('Cache-Control', 'public, max-age=60');
  return res.json({ success: true, channels });
});
// Player embed sanitizado das fontes MinhaTela: mata popunder/pop-ups,
// remove detectores de sandbox e adapta o layout da página deles ao
// player do Play Infinity (ver server/services/embedPlayerProxy.ts).
router.get('/api/embed-player', (req, res) => {
  void handleEmbedPlayerRequest(req, res);
});

// Probe de vida de um embed (fontes MinhaTela): devolve JSON
// { alive, hasPlayer, sizeBytes, fallback, status } sem servir o HTML.
// Usado pelo LivePlayerModal para saber quais servidores embed realmente
// carregam um player antes de setar o iframe src — sem isso, o user clica
// num servidor morto e o iframe fica preto sem feedback (sandbox cross-origin
// bloqueia acesso ao contentDocument). Reaproveita o cache 5min/400 do proxy.
router.get('/api/embed-probe', async (req, res) => {
  applyViewerCors(req, res);
  const raw = typeof req.query.url === 'string' ? req.query.url : '';
  if (!raw) {
    res.status(400).set('Cache-Control', 'no-store').json({ error: 'missing url' });
    return;
  }
  try {
    const result = await probeEmbedPlayer(raw);
    res.status(200)
      .set('Cache-Control', 'public, max-age=300')
      .json(result);
  } catch (err) {
    res.status(500).set('Cache-Control', 'no-store').json({
      error: 'probe_failed',
    });
  }
});
router.get('/api/admin/external-sources', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.all === '1' || req.query.all === 'true') {
    return res.json({ success: true, channels: getAllExternalSourceDetails() });
  }
  const name = validateExternalChannelName(req.query.name);
  if (!name.ok) return res.status(400).json({ success: false, error: name.error });
  const details = getExternalSourceDetails(name.value!);
  if (!details) return res.status(404).json({ success: false, error: 'Canal ausente no catálogo externo.' });
  return res.json({ success: true, ...details });
});
router.post('/api/admin/external-source-test', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const name = validateExternalChannelName(req.body?.name);
  const index = req.body?.index;
  if (!name.ok || !Number.isInteger(index) || index < 0) {
    return res.status(400).json({ success: false, error: 'Canal ou índice inválido.' });
  }
  if (activeSourceTests >= 3) return res.status(429).json({ success: false, error: 'Há testes em andamento. Tente novamente.' });
  activeSourceTests++;
  try {
    const result = await testExternalSource(name.value!, index);
    if (!result) return res.status(404).json({ success: false, error: 'Fonte não encontrada.' });
    return res.json({ success: true, ...result });
  } catch {
    return res.status(502).json({ success: false, error: 'Não foi possível verificar a fonte.' });
  } finally { activeSourceTests--; }
});


router.post('/api/admin/external-channel-probe-all', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const name = validateExternalChannelName(req.body?.name);
  if (!name.ok) {
    return res.status(400).json({ success: false, error: name.error });
  }
  try {
    const result = await probeAllSourcesForExternalChannel(name.value!);
    if (!result) {
      return res.status(404).json({ success: false, error: 'Canal ausente no catálogo externo.' });
    }
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(502).json({ success: false, error: 'Não foi possível sondar as fontes do canal.' });
  }
});

export default router;
