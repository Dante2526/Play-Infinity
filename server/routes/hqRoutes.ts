/**
 * hqRoutes.ts — rotas /api/hq/* (quadrinhos + mangás).
 *
 * Fontes: HQ Now (id numérico, provider "hqnow", kind "comics"), Jon
 * (série jon:<seriesSlug>, capítulo jon:<catalogPostId>; reserva dos
 * quadrinhos e categoria Mangás na seção de mangás) e MangaLivre
 * (série manga:<slug>, capítulo manga:<slug>:<chapterSlug>). Item
 * sempre traz provider/kind. Ver hqNow.ts e hqProviders.ts.
 *
 * Vitrine pública (home/publisher/busca/manga home/busca/série/capa)
 * + leitura gated pela decisão de hqTrial.ts: Plus ativo/vitalício/
 * admin lê direto; quem está no teste geral de 30 min lê dentro do
 * mesmo relógio; cliente existente (base/legado/expirado) ativa UMA
 * janela HQ de 30 min ao clicar em ler/"quero ver" (POST
 * /api/hq/trial/activate ou o próprio ticket); pessoa nova sem teste
 * geral não ativa nada por HQ. GET /api/hq/trial/status só consulta,
 * nunca ativa. Ticket expira em min(6h, fim da janela/teste) e amarra
 * o id string do capítulo (numérico HQ Now intacto). Sem auth = 401,
 * sem direito = 403, falha ao confirmar acesso = 503, capítulo sem
 * páginas = 404 HQ_UNAVAILABLE no-store — e capítulo indisponível
 * NÃO queima a janela (ativação só depois de confirmar o capítulo).
 * Páginas só via ticket amarrado ao capítulo; URL upstream nunca
 * aparece em resposta nenhuma.
 *
 * Reserva Jon: home/busca/editora Marvel/DC fundem HQ Now + Jon com
 * dedupe de título+ano (HQ Now manda; Jon-only entra legível); se o
 * HQ Now cair, o Jon segura a vitrine (degraded:true honesto, stale
 * quando o cache vencido responde). Capítulo HQ Now indisponível ou
 * upstream fora com título/edição conhecidos tenta a mesma edição no
 * Jon (fallback:{from:"hqnow",to:"jon"}); sem título conhecido, o
 * erro original manda. HQ desligado pelo admin = 503 HQ_DISABLED em
 * todas as rotas; fonte desligada (jonEnabled/mangaEnabled=false) =
 * some das listas e 503 HQ_PROVIDER_DISABLED no acesso direto;
 * falha ao ler a config é fail-open.
 */
import { Router, Request, Response } from "express";
import { authorizeHqRead, type HqAuthResult } from "../services/hqTrial";
import {
  HQ_PUBLISHERS,
  HqChapterInternal,
  HqId,
  HqImage,
  HqItem,
  HqNowService,
  HqUnavailableError,
  HqUpstreamError,
  hqNowService,
} from "../services/hqNow";
import {
  HqProvidersService,
  hqProvidersService,
  mergeProviderItems,
} from "../services/hqProviders";
import { hqSettingsService } from "../services/hqSettings";

type AuthorizeHqFn = (
  req: any,
  opts: { mode: "peek" | "activate"; trialEnabled?: boolean },
) => Promise<HqAuthResult>;

export interface HqRouteSettings {
  enabled: boolean;
  trialEnabled?: boolean;
  jonEnabled?: boolean;
  mangaEnabled?: boolean;
}

export interface HqRouterDeps {
  service?: HqNowService;
  providers?: HqProvidersService;
  authorizeHq?: AuthorizeHqFn;
  /** Controle admin (hqSettings): só false explícito desliga. */
  getSettings?: () => Promise<HqRouteSettings>;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,180}$/;
const CHAPTER_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,180}$/;

function parsePositiveInt(raw: unknown): number | null {
  const n = Number(String(raw ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Id de série: numérico HQ Now | jon:<seriesSlug> | manga:<slug>. */
function parseSeriesId(raw: unknown): HqId | null {
  const text = String(raw ?? "").trim();
  const numeric = parsePositiveInt(text);
  if (numeric) return numeric;
  const match = /^(jon|manga):(.+)$/.exec(text);
  if (match && SLUG_PATTERN.test(match[2])) return `${match[1]}:${match[2]}`;
  return null;
}

/** Id de capítulo: numérico | jon:<postId> | manga:<slug>:<chapterSlug>. */
function parseChapterId(raw: unknown): HqId | null {
  const text = String(raw ?? "").trim();
  const numeric = parsePositiveInt(text);
  if (numeric) return numeric;
  const jon = /^jon:(\d{1,12})$/.exec(text);
  if (jon) return `jon:${Number(jon[1])}`;
  const manga = /^manga:([a-z0-9][a-z0-9-]{0,180}):([a-z0-9][a-z0-9._-]{0,180})$/.exec(text);
  if (manga && SLUG_PATTERN.test(manga[1]) && CHAPTER_SLUG_PATTERN.test(manga[2])) {
    return `manga:${manga[1]}:${manga[2]}`;
  }
  return null;
}

function providerOfId(id: HqId): "hqnow" | "jon" | "mangalivre" {
  const text = String(id);
  if (text.startsWith("jon:")) return "jon";
  if (text.startsWith("manga:")) return "mangalivre";
  return "hqnow";
}

function sendError(res: Response, status: number, code: string, error: string): void {
  res.setHeader("Cache-Control", "no-store");
  res.status(status).json({ success: false, code, error });
}

function sendUpstreamError(res: Response): void {
  sendError(res, 502, "HQ_UPSTREAM_UNAVAILABLE", "Catálogo de HQ indisponível no momento. Tente de novo em instantes.");
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof HqUnavailableError) {
    sendError(res, 404, err.code, err.message);
    return;
  }
  if (err instanceof HqUpstreamError) {
    sendUpstreamError(res);
    return;
  }
  console.error("[hqRoutes] Erro inesperado:", (err as any)?.message || err);
  sendError(res, 500, "HQ_INTERNAL_ERROR", "Erro interno ao carregar HQ.");
}

function metadataCacheHeader(res: Response, stale: boolean): void {
  res.setHeader(
    "Cache-Control",
    stale ? "public, max-age=0, must-revalidate" : "public, max-age=60, stale-while-revalidate=300",
  );
}

function sendImage(req: Request, res: Response, image: HqImage, cacheControl: string): void {
  res.setHeader("Content-Type", image.contentType);
  res.setHeader("Content-Length", String(image.buffer.length));
  res.setHeader("ETag", image.etag);
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("X-Content-Type-Options", "nosniff");
  // SVG upstream não executa script na nossa origem em navegação direta.
  res.setHeader("Content-Security-Policy", "sandbox");
  if (req.headers["if-none-match"] === image.etag) {
    res.status(304).end();
    return;
  }
  res.status(200).end(image.buffer);
}

/** Sem providers injetados junto de um service injetado (teste
 *  hermético), Jon/MangaLivre rejeitam em vez de bater na
 *  rede real; o router de produção usa o singleton. */
const emptyProviders = {
  jonRecent: async () => { throw new HqUpstreamError('provedor não injetado'); },
  jonPublisher: async () => { throw new HqUpstreamError('provedor não injetado'); },
  jonSearch: async () => { throw new HqUpstreamError('provedor não injetado'); },
  mangaHome: async () => { throw new HqUpstreamError('provedor não injetado'); },
  mangaSearch: async () => { throw new HqUpstreamError('provedor não injetado'); },
  getJonSeries: async () => {
    throw new HqUnavailableError("HQ não encontrada.", "HQ_NOT_FOUND");
  },
  getMangaSeries: async () => {
    throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
  },
  getJonChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  getMangaChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  findJonChapterByTitle: async () => null,
  getPageImage: async () => {
    throw new HqUnavailableError("Página indisponível.", "HQ_PAGE_UNAVAILABLE");
  },
  getCoverImage: async () => {
    throw new HqUnavailableError("Imagem indisponível.", "HQ_IMAGE_UNAVAILABLE");
  },
} as unknown as HqProvidersService;

export function createHqRouter(deps: HqRouterDeps = {}): Router {
  const service = deps.service || hqNowService;
  const providers = deps.providers || (deps.service ? emptyProviders : hqProvidersService);
  const authorizeHq: AuthorizeHqFn = deps.authorizeHq || authorizeHqRead;
  const getSettings = deps.getSettings || (() => hqSettingsService.getSettings());
  const router = Router();

  // Interruptor do admin (system_settings/hq_settings): desligado =
  // 503 HQ_DISABLED honesto em TODA rota /api/hq/* (vitrine, ticket,
  // página e capa — nem ticket já emitido lê com HQ desligado).
  // Fail-open: erro ao ler a config nunca bloqueia quem pagou.
  router.use("/api/hq", async (req: Request, res: Response, next: () => void) => {
    // Fail-open também pro teste/fontes: config ilegível = tudo ligado.
    (req as any).hqTrialEnabled = true;
    (req as any).hqJonEnabled = true;
    (req as any).hqMangaEnabled = true;
    try {
      const settings = await getSettings();
      if (settings && settings.enabled === false) {
        sendError(res, 503, "HQ_DISABLED", "Os quadrinhos estão temporariamente indisponíveis.");
        return;
      }
      if (settings && settings.trialEnabled === false) {
        (req as any).hqTrialEnabled = false;
      }
      if (settings && settings.jonEnabled === false) {
        (req as any).hqJonEnabled = false;
      }
      if (settings && settings.mangaEnabled === false) {
        (req as any).hqMangaEnabled = false;
      }
    } catch {
      /* fail-open */
    }
    next();
  });

  const trialEnabledOf = (req: Request): boolean => (req as any).hqTrialEnabled !== false;
  const jonEnabledOf = (req: Request): boolean => (req as any).hqJonEnabled !== false;
  const mangaEnabledOf = (req: Request): boolean => (req as any).hqMangaEnabled !== false;

  /** Fonte desligada no painel: acesso direto é 503 honesto. */
  const providerDisabled = (req: Request, res: Response, id: HqId): boolean => {
    const provider = providerOfId(id);
    const disabled =
      (provider === "jon" && !jonEnabledOf(req)) ||
      (provider === "mangalivre" && !mangaEnabledOf(req));
    if (disabled) {
      sendError(res, 503, "HQ_PROVIDER_DISABLED", "Esta fonte está temporariamente indisponível.");
    }
    return disabled;
  };

  const authUnavailable = (): HqAuthResult => ({
    ok: false,
    canActivate: false,
    status: 503,
    code: "HQ_AUTH_UNAVAILABLE",
    error: "Não foi possível confirmar seu acesso agora. Tente de novo em instantes.",
  });

  const authorize = (req: Request, mode: "peek" | "activate"): Promise<HqAuthResult> =>
    authorizeHq(req, { mode, trialEnabled: trialEnabledOf(req) }).catch(authUnavailable);

  // Estado do teste pra vitrine/popup (nunca ativa): kind + janela.
  // Negado também é 200 aqui — é consulta de estado, não tentativa de
  // leitura; só 401/503 são erro.
  router.get("/api/hq/trial/status", async (req: Request, res: Response) => {
    const auth = await authorize(req, "peek");
    if (!auth.ok && (auth as any).status !== 403) {
      sendError(res, (auth as any).status, (auth as any).code, (auth as any).error);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      success: true,
      trialEnabled: trialEnabledOf(req),
      kind: auth.kind ?? null,
      allowed: auth.ok,
      canActivate: auth.ok ? false : auth.canActivate,
      accessUntil: auth.ok ? (auth as any).accessUntil : null,
    });
  });

  // "Quero ver" (popup/vitrine): ativa a janela única se elegível.
  // Idempotente e sem efeito pra Plus/vitalício/teste geral/pessoa
  // nova — o kind devolvido diz a verdade pra UI.
  router.post("/api/hq/trial/activate", async (req: Request, res: Response) => {
    const auth = await authorize(req, "activate");
    if (!auth.ok && (auth as any).status !== 403) {
      sendError(res, (auth as any).status, (auth as any).code, (auth as any).error);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      success: true,
      trialEnabled: trialEnabledOf(req),
      kind: auth.kind ?? null,
      allowed: auth.ok,
      canActivate: auth.ok ? false : auth.canActivate,
      accessUntil: auth.ok ? (auth as any).accessUntil : null,
      activatedNow: auth.ok ? (auth as any).activatedNow : false,
    });
  });

  router.get("/api/hq/home", async (req: Request, res: Response) => {
    const jonPromise = jonEnabledOf(req)
      ? providers.jonRecent("comics", 36)
      : Promise.reject(new Error("jon disabled"));
    const [hqResult, jonResult] = await Promise.allSettled([service.getHome(), jonPromise]);
    if (hqResult.status === "rejected" && jonResult.status === "rejected") {
      handleError(res, hqResult.reason);
      return;
    }
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const jonStale = jonResult.status === "fulfilled" && jonResult.value.stale;
    if (hqResult.status === "rejected") {
      // Reserva segura a vitrine; "mais vistos" sem dado real some.
      metadataCacheHeader(res, jonStale);
      res.json({
        success: true,
        recent: jonItems,
        mostViewed: [],
        publishers: Object.entries(HQ_PUBLISHERS).map(([id, name]) => ({ id: Number(id), name })),
        degraded: true,
        ...(jonStale ? { stale: true } : {}),
      });
      return;
    }
    const { recent, mostViewed, stale, degraded } = hqResult.value;
    const mergedRecent = mergeProviderItems(recent, jonItems, 36);
    const mergedMost = mergeProviderItems(mostViewed, jonItems, 24);
    const anyStale = stale || jonStale;
    metadataCacheHeader(res, anyStale);
    res.json({
      success: true,
      recent: mergedRecent,
      mostViewed: mostViewed.length ? mergedMost : [],
      publishers: Object.entries(HQ_PUBLISHERS).map(([id, name]) => ({
        id: Number(id),
        name,
      })),
      ...(anyStale ? { stale: true } : {}),
      ...(degraded || (jonEnabledOf(req) && jonResult.status === "rejected")
        ? { degraded: true }
        : {}),
    });
  });

  router.get("/api/hq/publisher/:id", async (req: Request, res: Response) => {
    const publisherId = parsePositiveInt(req.params.id);
    if (!publisherId || !HQ_PUBLISHERS[publisherId]) {
      sendError(res, 400, "HQ_PUBLISHER_UNSUPPORTED", "Editora não suportada no momento.");
      return;
    }
    const offsetRaw = Number(req.query.offset ?? 0);
    const limitRaw = Number(req.query.limit ?? 60);
    const offset = Number.isFinite(offsetRaw) ? Math.min(Math.max(Math.floor(offsetRaw), 0), 100000) : 0;
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 200) : 60;
    const jonPromise = jonEnabledOf(req)
      ? providers.jonPublisher(publisherId)
      : Promise.reject(new Error("jon disabled"));
    const hqCatalogPromise =
      typeof service.getPublisherCatalog === "function"
        ? service.getPublisherCatalog(publisherId)
        : service.getPublisher(publisherId, 0, 200).then(({ items, stale }) => ({ items, stale }));
    const [hqResult, jonResult] = await Promise.allSettled([hqCatalogPromise, jonPromise]);
    if (hqResult.status === "rejected" && jonResult.status === "rejected") {
      handleError(res, hqResult.reason);
      return;
    }
    const hqItems = hqResult.status === "fulfilled" ? hqResult.value.items : [];
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const merged = mergeProviderItems(hqItems, jonItems);
    const stale =
      (hqResult.status === "fulfilled" && hqResult.value.stale) ||
      (jonResult.status === "fulfilled" && jonResult.value.stale);
    const degraded =
      hqResult.status === "rejected" || (jonEnabledOf(req) && jonResult.status === "rejected");
    metadataCacheHeader(res, stale);
    res.json({
      success: true,
      publisher: { id: publisherId, name: HQ_PUBLISHERS[publisherId] },
      items: merged.slice(offset, offset + limit),
      total: merged.length,
      offset,
      limit,
      ...(stale ? { stale: true } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  });

  router.get("/api/hq/search", async (req: Request, res: Response) => {
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    if (q.length < 2) {
      metadataCacheHeader(res, false);
      res.json({ success: true, items: [] });
      return;
    }
    const jonPromise = jonEnabledOf(req)
      ? providers.jonSearch(q, "comics")
      : Promise.reject(new Error("jon disabled"));
    const [hqResult, jonResult] = await Promise.allSettled([service.search(q), jonPromise]);
    if (hqResult.status === "rejected" && jonResult.status === "rejected") {
      handleError(res, hqResult.reason);
      return;
    }
    const hqItems = hqResult.status === "fulfilled" ? hqResult.value.items : [];
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const stale =
      (hqResult.status === "fulfilled" && hqResult.value.stale) ||
      (jonResult.status === "fulfilled" && jonResult.value.stale);
    const degraded =
      hqResult.status === "rejected" || (jonEnabledOf(req) && jonResult.status === "rejected");
    metadataCacheHeader(res, stale);
    res.json({
      success: true,
      items: mergeProviderItems(hqItems, jonItems, 60),
      ...(stale ? { stale: true } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  });

  // ---- Mangás: MangaLivre + categoria Mangás do Jon ----
  router.get("/api/hq/manga/home", async (req: Request, res: Response) => {
    const mangaPromise = mangaEnabledOf(req)
      ? providers.mangaHome()
      : Promise.reject(new Error("manga disabled"));
    const jonPromise = jonEnabledOf(req)
      ? providers.jonRecent("manga", 36)
      : Promise.reject(new Error("jon disabled"));
    const [mangaResult, jonResult] = await Promise.allSettled([mangaPromise, jonPromise]);
    if (mangaResult.status === "rejected" && jonResult.status === "rejected") {
      if (!mangaEnabledOf(req) && !jonEnabledOf(req)) {
        metadataCacheHeader(res, false);
        res.json({ success: true, recent: [], popular: [], degraded: true });
        return;
      }
      handleError(res, mangaEnabledOf(req) ? mangaResult.reason : jonResult.reason);
      return;
    }
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const manga =
      mangaResult.status === "fulfilled"
        ? mangaResult.value
        : { recent: [] as HqItem[], popular: [] as HqItem[], stale: false, degraded: true };
    const stale =
      manga.stale || (jonResult.status === "fulfilled" && jonResult.value.stale);
    const degraded =
      manga.degraded ||
      (mangaEnabledOf(req) && mangaResult.status === "rejected") ||
      (jonEnabledOf(req) && jonResult.status === "rejected");
    metadataCacheHeader(res, stale);
    res.json({
      success: true,
      recent: mergeProviderItems(manga.recent, jonItems, 36),
      popular: manga.popular,
      ...(stale ? { stale: true } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  });

  router.get("/api/hq/manga/search", async (req: Request, res: Response) => {
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    if (q.length < 2) {
      metadataCacheHeader(res, false);
      res.json({ success: true, items: [] });
      return;
    }
    const mangaPromise = mangaEnabledOf(req)
      ? providers.mangaSearch(q)
      : Promise.reject(new Error("manga disabled"));
    const jonPromise = jonEnabledOf(req)
      ? providers.jonSearch(q, "manga")
      : Promise.reject(new Error("jon disabled"));
    const [mangaResult, jonResult] = await Promise.allSettled([mangaPromise, jonPromise]);
    if (mangaResult.status === "rejected" && jonResult.status === "rejected") {
      if (!mangaEnabledOf(req) && !jonEnabledOf(req)) {
        metadataCacheHeader(res, false);
        res.json({ success: true, items: [], degraded: true });
        return;
      }
      handleError(res, mangaEnabledOf(req) ? mangaResult.reason : jonResult.reason);
      return;
    }
    const mangaItems = mangaResult.status === "fulfilled" ? mangaResult.value.items : [];
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const stale =
      (mangaResult.status === "fulfilled" && mangaResult.value.stale) ||
      (jonResult.status === "fulfilled" && jonResult.value.stale);
    const degraded =
      (mangaEnabledOf(req) && mangaResult.status === "rejected") ||
      (jonEnabledOf(req) && jonResult.status === "rejected");
    metadataCacheHeader(res, stale);
    res.json({
      success: true,
      items: mergeProviderItems(mangaItems, jonItems, 60),
      ...(stale ? { stale: true } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  });

  router.get("/api/hq/series/:id", async (req: Request, res: Response) => {
    const id = parseSeriesId(req.params.id);
    if (id === null) {
      sendError(res, 400, "HQ_INVALID_ID", "HQ inválida.");
      return;
    }
    if (providerDisabled(req, res, id)) return;
    try {
      const provider = providerOfId(id);
      const { series, stale } =
        provider === "jon"
          ? await providers.getJonSeries(String(id).slice(4))
          : provider === "mangalivre"
            ? await providers.getMangaSeries(String(id).slice(6))
            : await service.getSeries(id as number);
      metadataCacheHeader(res, stale);
      res.json({ success: true, series, ...(stale ? { stale: true } : {}) });
    } catch (err) {
      handleError(res, err);
    }
  });

  /** Capítulo confirmado (com fallback Jon pro HQ Now) ou erro original. */
  async function resolveChapter(
    req: Request,
    chapterId: HqId,
  ): Promise<{ chapter: HqChapterInternal; fallback: boolean }> {
    const provider = providerOfId(chapterId);
    if (provider === "jon") {
      return { chapter: await providers.getJonChapter(Number(String(chapterId).slice(4))), fallback: false };
    }
    if (provider === "mangalivre") {
      const [, slug, chapterSlug] = String(chapterId).split(":");
      return { chapter: await providers.getMangaChapter(slug, chapterSlug), fallback: false };
    }
    try {
      return { chapter: await service.getChapter(chapterId as number), fallback: false };
    } catch (err) {
      // Indisponível/upstream com título+edição conhecidos: mesma
      // edição no Jon segura a leitura. Sem título conhecido ou sem
      // edição no Jon, o erro original é a verdade.
      const recoverable = err instanceof HqUnavailableError || err instanceof HqUpstreamError;
      const meta =
        recoverable && typeof service.getKnownChapterMeta === "function"
          ? service.getKnownChapterMeta(chapterId as number)
          : null;
      if (meta && jonEnabledOf(req)) {
        const fallbackChapter = await providers
          .findJonChapterByTitle(meta.seriesName, meta.number)
          .catch(() => null);
        if (fallbackChapter) return { chapter: fallbackChapter, fallback: true };
      }
      throw err;
    }
  }

  router.post("/api/hq/chapter/:id/ticket", async (req: Request, res: Response) => {
    const chapterId = parseChapterId(req.params.id);
    if (chapterId === null) {
      sendError(res, 400, "HQ_INVALID_ID", "Capítulo inválido.");
      return;
    }
    if (providerDisabled(req, res, chapterId)) return;
    // Gate em duas fases: peek decide sem gravar; capítulo
    // indisponível (404/502) não queima a janela única — a ativação
    // só grava depois que o capítulo confirmou páginas.
    const peek = await authorize(req, "peek");
    if (!peek.ok && !peek.canActivate) {
      sendError(res, (peek as any).status, (peek as any).code, (peek as any).error);
      return;
    }
    try {
      const { chapter, fallback } = await resolveChapter(req, chapterId);
      const auth = peek.ok ? peek : await authorize(req, "activate");
      if (!auth.ok) {
        sendError(res, (auth as any).status, (auth as any).code, (auth as any).error);
        return;
      }
      const effectiveChapterId = chapter.id;
      const { ticket, expiresAt } = service.issueTicket(auth.uid, effectiveChapterId, auth.accessUntil);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        success: true,
        ticket,
        expiresAt,
        access: {
          kind: auth.kind,
          accessUntil: auth.accessUntil,
          activatedNow: auth.activatedNow,
        },
        ...(fallback ? { fallback: { from: "hqnow", to: "jon" } } : {}),
        chapter: {
          id: chapter.id,
          provider: chapter.provider,
          kind: chapter.kind,
          name: chapter.name,
          number: chapter.number,
          seriesId: chapter.seriesId,
          seriesName: chapter.seriesName,
          pageCount: chapter.pictures.length,
          pages: chapter.pictures.map(
            (_picture, index) =>
              `/api/hq/page/${encodeURIComponent(String(effectiveChapterId))}/${index + 1}?ticket=${encodeURIComponent(ticket)}`,
          ),
        },
        previousChapterId: chapter.previousChapterId,
        nextChapterId: chapter.nextChapterId,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/hq/page/:chapterId/:page", async (req: Request, res: Response) => {
    const chapterId = parseChapterId(req.params.chapterId);
    const page = parsePositiveInt(req.params.page);
    if (chapterId === null || !page) {
      sendError(res, 400, "HQ_INVALID_ID", "Página inválida.");
      return;
    }
    if (providerDisabled(req, res, chapterId)) return;
    const ticket = typeof req.query.ticket === "string" ? req.query.ticket : "";
    const claims = service.verifyTicket(ticket, chapterId);
    if (!claims) {
      sendError(res, 401, "HQ_TICKET_INVALID", "Link de leitura expirado. Abra o capítulo novamente.");
      return;
    }
    try {
      const image =
        providerOfId(chapterId) === "hqnow"
          ? await service.getPageImage(chapterId as number, page)
          : await providers.getPageImage(String(chapterId), page);
      // Cache do navegador não passa do vencimento do ticket: página
      // do teste de 30 min não segue legível do cache depois da janela.
      const maxAge = Math.max(0, Math.min(86400, Math.floor((claims.expiresAt - Date.now()) / 1000)));
      sendImage(req, res, image, `private, max-age=${maxAge}`);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/hq/cover/:seriesId", async (req: Request, res: Response) => {
    const seriesId = parseSeriesId(req.params.seriesId);
    if (seriesId === null) {
      sendError(res, 400, "HQ_INVALID_ID", "HQ inválida.");
      return;
    }
    if (providerDisabled(req, res, seriesId)) return;
    try {
      const image =
        providerOfId(seriesId) === "hqnow"
          ? await service.getCoverImage(seriesId as number)
          : await providers.getCoverImage(String(seriesId));
      sendImage(req, res, image, "public, max-age=86400, stale-while-revalidate=604800");
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}

export const hqRouter = createHqRouter();
