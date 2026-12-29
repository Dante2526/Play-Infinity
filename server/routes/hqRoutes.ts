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
 *
 * Aliases/coleções (hqCollections.ts): a busca de quadrinhos expande
 * variantes pt/EN do mesmo título (ex.: "Querida Becky" busca também
 * "Dear Becky") com dedupe canônico entre fontes e aponta a coleção
 * tocada; GET /api/hq/collections e /api/hq/collection/:slug são o
 * guia de ordem de leitura na mesma vitrine pública (gate
 * HQ_DISABLED vale; leitura segue só via ticket). Entrada sem fonte
 * é nomeada sem card falso (sourceStatus "no-source", item null).
 */
import express, { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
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
import {
  HqLibraryError,
  HqLibraryService,
  hqLibraryService,
} from "../services/hqLibrary";
import {
  buildHqCollection,
  canonicalHqTitleKey,
  collectionsForSearchQuery,
  expandHqSearchQueries,
  listHqCollections,
  matchHqSearchAliasGroups,
} from "../services/hqCollections";

type AuthorizeHqFn = (
  req: any,
  opts: { mode: "peek" | "activate"; trialEnabled?: boolean },
) => Promise<HqAuthResult>;

export interface HqRouteSettings {
  enabled: boolean;
  trialEnabled?: boolean;
  jonEnabled?: boolean;
  mangaEnabled?: boolean;
  kamiEnabled?: boolean;
  orangeEnabled?: boolean;
  oxeEnabled?: boolean;
  kitsuneEnabled?: boolean;
  flixEnabled?: boolean;
}

export interface HqRouterDeps {
  service?: HqNowService;
  providers?: HqProvidersService;
  library?: HqLibraryService;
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
  const match = /^(jon|manga|kami|orange|oxe|kitsune|flix):(.+)$/.exec(text);
  if (match && SLUG_PATTERN.test(match[2])) return `${match[1]}:${match[2]}`;
  const local = /^local:(comics|manga):(.+)$/.exec(text);
  if (local && SLUG_PATTERN.test(local[2])) return `local:${local[1]}:${local[2]}`;
  return null;
}

/** Id de capítulo: numérico | jon:<postId> | manga:<slug>:<chapterSlug>. */
function parseChapterId(raw: unknown): HqId | null {
  const text = String(raw ?? "").trim();
  const numeric = parsePositiveInt(text);
  if (numeric) return numeric;
  const jon = /^jon:(\d{1,12})$/.exec(text);
  if (jon) return `jon:${Number(jon[1])}`;
  const local = /^local:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(text);
  if (local) return `local:${local[1].toLowerCase()}`;
  const manga = /^(manga|kami|orange|oxe|kitsune|flix):([a-z0-9][a-z0-9-]{0,180}):([a-z0-9][a-z0-9._-]{0,180})$/.exec(text);
  if (manga && SLUG_PATTERN.test(manga[2]) && CHAPTER_SLUG_PATTERN.test(manga[3])) {
    return `${manga[1]}:${manga[2]}:${manga[3]}`;
  }
  return null;
}

function providerOfId(id: HqId): "hqnow" | "jon" | "mangalivre" | "kamisama" | "orangemanga" | "oxe" | "kitsune" | "mangaflix" | "local" {
  const text = String(id);
  if (text.startsWith("jon:")) return "jon";
  if (text.startsWith("manga:")) return "mangalivre";
  if (text.startsWith("kami:")) return "kamisama";
  if (text.startsWith("orange:")) return "orangemanga";
  if (text.startsWith("oxe:")) return "oxe";
  if (text.startsWith("kitsune:")) return "kitsune";
  if (text.startsWith("flix:")) return "mangaflix";
  if (text.startsWith("local:")) return "local";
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
  kamiHome: async () => { throw new HqUpstreamError('provedor não injetado'); },
  kamiSearch: async () => { throw new HqUpstreamError('provedor não injetado'); },
  orangeHome: async () => { throw new HqUpstreamError('provedor não injetado'); },
  orangeSearch: async () => { throw new HqUpstreamError('provedor não injetado'); },
  oxeHome: async () => { throw new HqUpstreamError('provedor não injetado'); },
  oxeSearch: async () => { throw new HqUpstreamError('provedor não injetado'); },
  kitsuneHome: async () => { throw new HqUpstreamError('provedor não injetado'); },
  kitsuneSearch: async () => { throw new HqUpstreamError('provedor não injetado'); },
  flixHome: async () => { throw new HqUpstreamError('provedor não injetado'); },
  flixSearch: async () => { throw new HqUpstreamError('provedor não injetado'); },
  getJonSeries: async () => {
    throw new HqUnavailableError("HQ não encontrada.", "HQ_NOT_FOUND");
  },
  getMangaSeries: async () => {
    throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
  },
  getKamiSeries: async () => {
    throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
  },
  getOrangeSeries: async () => {
    throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
  },
  getOxeSeries: async () => {
    throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
  },
  getKitsuneSeries: async () => {
    throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
  },
  getFlixSeries: async () => {
    throw new HqUnavailableError("Mangá não encontrado.", "HQ_NOT_FOUND");
  },
  getJonChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  getMangaChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  getKamiChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  getOrangeChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  getOxeChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  getKitsuneChapter: async () => {
    throw new HqUnavailableError("Capítulo indisponível.");
  },
  getFlixChapter: async () => {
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

const emptyLibrary = {
  listItems: () => [],
  search: () => [],
  findByCollectionKey: () => null,
  chapterCountByCollectionKey: () => 0,
  getSeries: () => { throw new HqUnavailableError("HQ não encontrada.", "HQ_NOT_FOUND"); },
  getChapter: () => { throw new HqUnavailableError("Capítulo indisponível."); },
  getPageImage: async () => { throw new HqUnavailableError("Página indisponível.", "HQ_PAGE_UNAVAILABLE"); },
  getCoverImage: async () => { throw new HqUnavailableError("Imagem indisponível.", "HQ_IMAGE_UNAVAILABLE"); },
} as unknown as HqLibraryService;

export function createHqRouter(deps: HqRouterDeps = {}): Router {
  const service = deps.service || hqNowService;
  const library = deps.library || (deps.service ? emptyLibrary : hqLibraryService);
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
    (req as any).hqKamiEnabled = true;
    (req as any).hqOrangeEnabled = true;
    (req as any).hqOxeEnabled = true;
    (req as any).hqKitsuneEnabled = true;
    (req as any).hqFlixEnabled = true;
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
      if (settings && settings.kamiEnabled === false) {
        (req as any).hqKamiEnabled = false;
      }
      if (settings && settings.orangeEnabled === false) {
        (req as any).hqOrangeEnabled = false;
      }
      if (settings && settings.oxeEnabled === false) {
        (req as any).hqOxeEnabled = false;
      }
      if (settings && settings.kitsuneEnabled === false) {
        (req as any).hqKitsuneEnabled = false;
      }
      if (settings && settings.flixEnabled === false) {
        (req as any).hqFlixEnabled = false;
      }
    } catch {
      /* fail-open */
    }
    next();
  });

  const trialEnabledOf = (req: Request): boolean => (req as any).hqTrialEnabled !== false;
  const jonEnabledOf = (req: Request): boolean => (req as any).hqJonEnabled !== false;
  const mangaEnabledOf = (req: Request): boolean => (req as any).hqMangaEnabled !== false;
  const kamiEnabledOf = (req: Request): boolean => (req as any).hqKamiEnabled !== false;
  const orangeEnabledOf = (req: Request): boolean => (req as any).hqOrangeEnabled !== false;
  const oxeEnabledOf = (req: Request): boolean => (req as any).hqOxeEnabled !== false;
  const kitsuneEnabledOf = (req: Request): boolean => (req as any).hqKitsuneEnabled !== false;
  const flixEnabledOf = (req: Request): boolean => (req as any).hqFlixEnabled !== false;

  /** Fonte desligada no painel: acesso direto é 503 honesto. */
  const providerDisabled = (req: Request, res: Response, id: HqId): boolean => {
    const provider = providerOfId(id);
    const disabled =
      (provider === "jon" && !jonEnabledOf(req)) ||
      (provider === "mangalivre" && !mangaEnabledOf(req)) ||
      (provider === "kamisama" && !kamiEnabledOf(req)) ||
      (provider === "orangemanga" && !orangeEnabledOf(req)) ||
      (provider === "oxe" && !oxeEnabledOf(req)) ||
      (provider === "kitsune" && !kitsuneEnabledOf(req)) ||
      (provider === "mangaflix" && !flixEnabledOf(req));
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
      // Biblioteca local não some porque as fontes externas caíram.
      const localOnly = library.listItems("comics");
      if (localOnly.length) {
        metadataCacheHeader(res, false);
        res.json({
          success: true,
          recent: localOnly.slice(0, 36),
          mostViewed: [],
          publishers: Object.entries(HQ_PUBLISHERS).map(([id, name]) => ({ id: Number(id), name })),
          degraded: true,
        });
        return;
      }
      handleError(res, hqResult.reason);
      return;
    }
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const localItems = library.listItems("comics");
    const jonStale = jonResult.status === "fulfilled" && jonResult.value.stale;
    if (hqResult.status === "rejected" && localItems.length) {
      metadataCacheHeader(res, jonStale);
      res.json({
        success: true,
        recent: mergeProviderItems(localItems, jonItems, 36),
        mostViewed: [],
        publishers: Object.entries(HQ_PUBLISHERS).map(([id, name]) => ({ id: Number(id), name })),
        degraded: true,
        ...(jonStale ? { stale: true } : {}),
      });
      return;
    }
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
    const mergedRecent = mergeProviderItems(localItems, mergeProviderItems(recent, jonItems, 36), 36);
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
    const localItems = library.listItems("comics").filter(
      (item: any) => String(item.publisherName || "").trim().toLowerCase() === HQ_PUBLISHERS[publisherId].toLowerCase(),
    );
    if (hqResult.status === "rejected" && jonResult.status === "rejected" && !localItems.length) {
      handleError(res, hqResult.reason);
      return;
    }
    const hqItems = hqResult.status === "fulfilled" ? hqResult.value.items : [];
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const merged = mergeProviderItems(localItems, mergeProviderItems(hqItems, jonItems));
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
    // Variantes pt/EN do mesmo título expandem a busca nas duas
    // fontes; o dedupe canônico (mergeProviderItems) impede o mesmo
    // item de voltar duas vezes com nomes diferentes.
    const queries = expandHqSearchQueries(q);
    const jonEnabled = jonEnabledOf(req);
    const attempts: { source: "hqnow" | "jon"; promise: Promise<{ items: HqItem[]; stale: boolean }> }[] = [];
    for (const query of queries) {
      attempts.push({ source: "hqnow", promise: service.search(query) });
      if (jonEnabled) attempts.push({ source: "jon", promise: providers.jonSearch(query, "comics") });
    }
    const results = await Promise.allSettled(attempts.map((attempt) => attempt.promise));
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<{ items: HqItem[]; stale: boolean }> =>
        result.status === "fulfilled",
    );
    if (!fulfilled.length && !queries.some((query) => library.search(query, "comics").length)) {
      const firstHqFailure = results[attempts.findIndex((attempt) => attempt.source === "hqnow")];
      handleError(res, (firstHqFailure as PromiseRejectedResult).reason);
      return;
    }
    const hqItems = attempts.flatMap((attempt, index) =>
      attempt.source === "hqnow" && results[index].status === "fulfilled"
        ? (results[index] as PromiseFulfilledResult<{ items: HqItem[]; stale: boolean }>).value.items
        : [],
    );
    const jonItems = attempts.flatMap((attempt, index) =>
      attempt.source === "jon" && results[index].status === "fulfilled"
        ? (results[index] as PromiseFulfilledResult<{ items: HqItem[]; stale: boolean }>).value.items
        : [],
    );
    const localItems = queries.flatMap((query) => library.search(query, "comics"));
    const stale = fulfilled.some((result) => result.value.stale);
    const degraded = results.some((result) => result.status === "rejected");
    // Título canônico procurado primeiro; resto mantém a ordem das fontes.
    const matchedKeys = new Set(matchHqSearchAliasGroups(q).map((group) => `alias:${group.key}`));
    const merged = mergeProviderItems(localItems, mergeProviderItems(hqItems, jonItems, 60), 60);
    const items = matchedKeys.size
      ? [
          ...merged.filter((item) => matchedKeys.has(canonicalHqTitleKey(item.name))),
          ...merged.filter((item) => !matchedKeys.has(canonicalHqTitleKey(item.name))),
        ]
      : merged;
    const collections = collectionsForSearchQuery(q);
    metadataCacheHeader(res, stale);
    res.json({
      success: true,
      items,
      ...(queries.length > 1 ? { expandedQueries: queries } : {}),
      ...(collections.length ? { collections } : {}),
      ...(stale ? { stale: true } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  });

  // ---- Coleções/guias de ordem de leitura (vitrine pública) ----
  router.get("/api/hq/collections", async (_req: Request, res: Response) => {
    metadataCacheHeader(res, false);
    res.json({ success: true, collections: listHqCollections((key) => library.chapterCountByCollectionKey(key) > 0) });
  });

  router.get("/api/hq/collection/:slug", async (req: Request, res: Response) => {
    const slug = String(req.params.slug ?? "").trim().toLowerCase();
    if (!SLUG_PATTERN.test(slug)) {
      sendError(res, 404, "HQ_COLLECTION_NOT_FOUND", "Coleção não encontrada.");
      return;
    }
    const collection = await buildHqCollection(
      slug,
      (id) => service.getSeries(id),
      (key) => {
        const item = library.findByCollectionKey(key);
        return item ? { item, chapterCount: library.chapterCountByCollectionKey(key) } : null;
      },
    );
    if (!collection) {
      sendError(res, 404, "HQ_COLLECTION_NOT_FOUND", "Coleção não encontrada.");
      return;
    }
    metadataCacheHeader(res, !!collection.stale);
    res.json({ success: true, collection });
  });

  // ---- Mangás: MangaLivre + categoria Mangás do Jon ----
  router.get("/api/hq/manga/home", async (req: Request, res: Response) => {
    const mangaPromise = mangaEnabledOf(req)
      ? providers.mangaHome()
      : Promise.reject(new Error("manga disabled"));
    const jonPromise = jonEnabledOf(req)
      ? providers.jonRecent("manga", 36)
      : Promise.reject(new Error("jon disabled"));
    const kamiPromise = kamiEnabledOf(req)
      ? providers.kamiHome()
      : Promise.reject(new Error("kami disabled"));
    const orangePromise = orangeEnabledOf(req)
      ? providers.orangeHome()
      : Promise.reject(new Error("orange disabled"));
    const oxePromise = oxeEnabledOf(req)
      ? providers.oxeHome()
      : Promise.reject(new Error("oxe disabled"));
    const kitsunePromise = kitsuneEnabledOf(req)
      ? providers.kitsuneHome()
      : Promise.reject(new Error("kitsune disabled"));
    const flixPromise = flixEnabledOf(req)
      ? providers.flixHome()
      : Promise.reject(new Error("flix disabled"));
    const [mangaResult, jonResult, kamiResult, orangeResult, oxeResult, kitsuneResult, flixResult] = await Promise.allSettled([
      mangaPromise, jonPromise, kamiPromise, orangePromise, oxePromise, kitsunePromise, flixPromise,
    ]);
    if (
      mangaResult.status === "rejected" &&
      jonResult.status === "rejected" &&
      kamiResult.status === "rejected" &&
      orangeResult.status === "rejected" &&
      oxeResult.status === "rejected" &&
      kitsuneResult.status === "rejected" &&
      flixResult.status === "rejected"
    ) {
      const localOnly = library.listItems("manga");
      if (localOnly.length) {
        metadataCacheHeader(res, false);
        res.json({ success: true, recent: localOnly.slice(0, 36), popular: [], degraded: true });
        return;
      }
      if (!mangaEnabledOf(req) && !jonEnabledOf(req) && !kamiEnabledOf(req) && !orangeEnabledOf(req) && !oxeEnabledOf(req) && !kitsuneEnabledOf(req) && !flixEnabledOf(req)) {
        metadataCacheHeader(res, false);
        res.json({ success: true, recent: [], popular: [], degraded: true });
        return;
      }
      // Primeira razão de fonte EFETIVAMENTE ligada: desligada gera
      // Error comum e handleError pintava 500 falso em vez de 502.
      const enabledReasons = [
        [mangaEnabledOf(req), mangaResult], [jonEnabledOf(req), jonResult],
        [kamiEnabledOf(req), kamiResult], [orangeEnabledOf(req), orangeResult],
        [oxeEnabledOf(req), oxeResult], [kitsuneEnabledOf(req), kitsuneResult],
        [flixEnabledOf(req), flixResult],
      ] as const;
      handleError(res, enabledReasons.find(([on]) => on)?.[1].status === "rejected"
        ? (enabledReasons.find(([on]) => on)![1] as PromiseRejectedResult).reason
        : mangaResult.reason);
      return;
    }
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const kami = kamiResult.status === "fulfilled" ? kamiResult.value : null;
    const orange = orangeResult.status === "fulfilled" ? orangeResult.value : null;
    const oxe = oxeResult.status === "fulfilled" ? oxeResult.value : null;
    const kitsune = kitsuneResult.status === "fulfilled" ? kitsuneResult.value : null;
    const flix = flixResult.status === "fulfilled" ? flixResult.value : null;
    const localItems = library.listItems("manga");
    const manga =
      mangaResult.status === "fulfilled"
        ? mangaResult.value
        : { recent: [] as HqItem[], popular: [] as HqItem[], stale: false, degraded: true };
    const stale =
      manga.stale ||
      (jonResult.status === "fulfilled" && jonResult.value.stale) ||
      !!kami?.stale ||
      !!orange?.stale ||
      !!oxe?.stale ||
      !!kitsune?.stale ||
      !!flix?.stale;
    const degraded =
      manga.degraded ||
      (mangaEnabledOf(req) && mangaResult.status === "rejected") ||
      (jonEnabledOf(req) && jonResult.status === "rejected") ||
      (kamiEnabledOf(req) && kamiResult.status === "rejected") ||
      (orangeEnabledOf(req) && orangeResult.status === "rejected") ||
      (oxeEnabledOf(req) && oxeResult.status === "rejected") ||
      (kitsuneEnabledOf(req) && kitsuneResult.status === "rejected") ||
      (flixEnabledOf(req) && flixResult.status === "rejected");
    metadataCacheHeader(res, stale);
    res.json({
      success: true,
      recent: mergeProviderItems(
        localItems,
        mergeProviderItems(
          manga.recent,
          mergeProviderItems(flix?.recent || [], mergeProviderItems(kami?.recent || [], mergeProviderItems(orange?.recent || [], mergeProviderItems(oxe?.recent || [], mergeProviderItems(kitsune?.recent || [], jonItems, 36), 36), 36), 36), 36),
          36,
        ),
        36,
      ),
      popular: mergeProviderItems(manga.popular, mergeProviderItems(flix?.popular || [], mergeProviderItems(kami?.popular || [], mergeProviderItems(orange?.popular || [], mergeProviderItems(oxe?.popular || [], kitsune?.popular || [], 36), 36), 36), 36), 36),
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
    const kamiPromise = kamiEnabledOf(req)
      ? providers.kamiSearch(q)
      : Promise.reject(new Error("kami disabled"));
    const orangePromise = orangeEnabledOf(req)
      ? providers.orangeSearch(q)
      : Promise.reject(new Error("orange disabled"));
    const oxePromise = oxeEnabledOf(req)
      ? providers.oxeSearch(q)
      : Promise.reject(new Error("oxe disabled"));
    const kitsunePromise = kitsuneEnabledOf(req)
      ? providers.kitsuneSearch(q)
      : Promise.reject(new Error("kitsune disabled"));
    const flixPromise = flixEnabledOf(req)
      ? providers.flixSearch(q)
      : Promise.reject(new Error("flix disabled"));
    const [mangaResult, jonResult, kamiResult, orangeResult, oxeResult, kitsuneResult, flixResult] = await Promise.allSettled([
      mangaPromise, jonPromise, kamiPromise, orangePromise, oxePromise, kitsunePromise, flixPromise,
    ]);
    if (
      mangaResult.status === "rejected" &&
      jonResult.status === "rejected" &&
      kamiResult.status === "rejected" &&
      orangeResult.status === "rejected" &&
      oxeResult.status === "rejected" &&
      kitsuneResult.status === "rejected" &&
      flixResult.status === "rejected"
    ) {
      const localOnly = library.search(q, "manga");
      if (localOnly.length) {
        metadataCacheHeader(res, false);
        res.json({ success: true, items: localOnly.slice(0, 60), degraded: true });
        return;
      }
      if (!mangaEnabledOf(req) && !jonEnabledOf(req) && !kamiEnabledOf(req) && !orangeEnabledOf(req) && !oxeEnabledOf(req) && !kitsuneEnabledOf(req) && !flixEnabledOf(req)) {
        metadataCacheHeader(res, false);
        res.json({ success: true, items: [], degraded: true });
        return;
      }
      const enabledReasons = [
        [mangaEnabledOf(req), mangaResult], [jonEnabledOf(req), jonResult],
        [kamiEnabledOf(req), kamiResult], [orangeEnabledOf(req), orangeResult],
        [oxeEnabledOf(req), oxeResult], [kitsuneEnabledOf(req), kitsuneResult],
        [flixEnabledOf(req), flixResult],
      ] as const;
      handleError(res, enabledReasons.find(([on]) => on)?.[1].status === "rejected"
        ? (enabledReasons.find(([on]) => on)![1] as PromiseRejectedResult).reason
        : mangaResult.reason);
      return;
    }
    const mangaItems = mangaResult.status === "fulfilled" ? mangaResult.value.items : [];
    const jonItems = jonResult.status === "fulfilled" ? jonResult.value.items : [];
    const kamiItems = kamiResult.status === "fulfilled" ? kamiResult.value.items : [];
    const orangeItems = orangeResult.status === "fulfilled" ? orangeResult.value.items : [];
    const oxeItems = oxeResult.status === "fulfilled" ? oxeResult.value.items : [];
    const kitsuneItems = kitsuneResult.status === "fulfilled" ? kitsuneResult.value.items : [];
    const flixItems = flixResult.status === "fulfilled" ? flixResult.value.items : [];
    const localItems = library.search(q, "manga");
    const stale =
      (mangaResult.status === "fulfilled" && mangaResult.value.stale) ||
      (jonResult.status === "fulfilled" && jonResult.value.stale) ||
      (kamiResult.status === "fulfilled" && kamiResult.value.stale) ||
      (orangeResult.status === "fulfilled" && orangeResult.value.stale) ||
      (oxeResult.status === "fulfilled" && oxeResult.value.stale) ||
      (kitsuneResult.status === "fulfilled" && kitsuneResult.value.stale) ||
      (flixResult.status === "fulfilled" && flixResult.value.stale);
    const degraded =
      (mangaEnabledOf(req) && mangaResult.status === "rejected") ||
      (jonEnabledOf(req) && jonResult.status === "rejected") ||
      (kamiEnabledOf(req) && kamiResult.status === "rejected") ||
      (orangeEnabledOf(req) && orangeResult.status === "rejected") ||
      (oxeEnabledOf(req) && oxeResult.status === "rejected") ||
      (kitsuneEnabledOf(req) && kitsuneResult.status === "rejected") ||
      (flixEnabledOf(req) && flixResult.status === "rejected");
    metadataCacheHeader(res, stale);
    res.json({
      success: true,
      items: mergeProviderItems(
        localItems,
        mergeProviderItems(mangaItems, mergeProviderItems(flixItems, mergeProviderItems(kamiItems, mergeProviderItems(orangeItems, mergeProviderItems(oxeItems, mergeProviderItems(kitsuneItems, jonItems, 60), 60), 60), 60), 60), 60),
        60,
      ),
      ...(stale ? { stale: true } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  });

  // Série HQ Now sem cache com upstream fora voltava 502 a cada clique
  // (log 2026-12-27, ids 3229/2219). Com o título conhecido (lista já
  // servida neste processo ou ?name= do card clicado), a mesma série
  // no Jon segura o detalhe — capítulos Jon leem pelo ticket normal.
  // Título só casa exato (canônico, ano ignorado): série errada nunca.
  const jonSeriesFallback = async (req: Request, id: number) => {
    if (!jonEnabledOf(req)) return null;
    const known = typeof service.getKnownSeriesName === "function"
      ? service.getKnownSeriesName(id)
      : null;
    const hinted = typeof req.query.name === "string" ? req.query.name.slice(0, 160).trim() : "";
    const title = known || hinted;
    if (!title) return null;
    const stripYear = (name: string) => name.replace(/\(\d{4}\)\s*$/, "").trim();
    const wanted = canonicalHqTitleKey(stripYear(title));
    if (!wanted) return null;
    const search = await providers.jonSearch(stripYear(title), "comics").catch(() => null);
    const candidate = search?.items.find(
      (item) => canonicalHqTitleKey(stripYear(item.name)) === wanted,
    );
    if (!candidate) return null;
    const slug = String(candidate.id).replace(/^jon:/, "");
    return providers.getJonSeries(slug).catch(() => null);
  };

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
        provider === "local"
          ? library.getSeries(String(id).split(":")[2], String(id).split(":")[1] as "comics" | "manga")
          : provider === "jon"
          ? await providers.getJonSeries(String(id).slice(4))
          : provider === "mangalivre"
            ? await providers.getMangaSeries(String(id).slice(6))
            : provider === "kamisama"
              ? await providers.getKamiSeries(String(id).slice(5))
              : provider === "orangemanga"
                ? await providers.getOrangeSeries(String(id).slice(7))
                : provider === "oxe"
                  ? await providers.getOxeSeries(String(id).slice(4))
                  : provider === "kitsune"
                    ? await providers.getKitsuneSeries(String(id).slice(8))
                    : provider === "mangaflix"
                      ? await providers.getFlixSeries(String(id).slice(5))
            : await service.getSeries(id as number);
      metadataCacheHeader(res, stale);
      res.json({ success: true, series, ...(stale ? { stale: true } : {}) });
    } catch (err) {
      if (typeof id === "number" && err instanceof HqUpstreamError) {
        const fallback = await jonSeriesFallback(req, id);
        if (fallback) {
          metadataCacheHeader(res, fallback.stale);
          res.json({
            success: true,
            series: fallback.series,
            degraded: true,
            fallback: { from: "hqnow", to: "jon" },
            ...(fallback.stale ? { stale: true } : {}),
          });
          return;
        }
      }
      handleError(res, err);
    }
  });

  /** Capítulo confirmado (com fallback Jon pro HQ Now) ou erro original. */
  async function resolveChapter(
    req: Request,
    chapterId: HqId,
  ): Promise<{ chapter: HqChapterInternal; fallback: boolean }> {
    const provider = providerOfId(chapterId);
    if (provider === "local") {
      return { chapter: library.getChapter(String(chapterId).slice(6)), fallback: false };
    }
    if (provider === "jon") {
      return { chapter: await providers.getJonChapter(Number(String(chapterId).slice(4))), fallback: false };
    }
    if (provider === "mangalivre" || provider === "kamisama" || provider === "orangemanga" || provider === "oxe" || provider === "kitsune" || provider === "mangaflix") {
      const [, slug, chapterSlug] = String(chapterId).split(":");
      const chapter =
        provider === "kamisama"
          ? await providers.getKamiChapter(slug, chapterSlug)
          : provider === "orangemanga"
            ? await providers.getOrangeChapter(slug, chapterSlug)
            : provider === "oxe"
              ? await providers.getOxeChapter(slug, chapterSlug)
              : provider === "kitsune"
                ? await providers.getKitsuneChapter(slug, chapterSlug)
                : provider === "mangaflix"
                  ? await providers.getFlixChapter(slug, chapterSlug)
            : await providers.getMangaChapter(slug, chapterSlug);
      return { chapter, fallback: false };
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
        providerOfId(chapterId) === "local"
          ? await library.getPageImage(String(chapterId).slice(6), page)
          : providerOfId(chapterId) === "hqnow"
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
        providerOfId(seriesId) === "local"
          ? await library.getCoverImage(
              String(seriesId).split(":")[2],
              String(seriesId).split(":")[1] as "comics" | "manga",
            )
          : providerOfId(seriesId) === "hqnow"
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

/**
 * Biblioteca própria (upload do admin): montado em /api/admin/*, atrás
 * do requireAdminAuth global do server.ts. Upload é corpo cru
 * (application/octet-stream) com metadados na query — sem multipart,
 * sem dependência nova; o arquivo é gravado em streaming num temporário
 * dentro de data/hq-library/.tmp e só então ingerido (extração valida
 * tudo antes de publicar). Nada aqui baixa de fonte externa.
 */
export function createHqLibraryAdminRouter(
  library: HqLibraryService = hqLibraryService,
): Router {
  const router = Router();

  router.get("/api/admin/hq-library", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      success: true,
      stats: library.stats(),
      chapters: library.listChapters().map((chapter) => ({
        id: chapter.id,
        seriesSlug: chapter.seriesSlug,
        seriesName: chapter.seriesName,
        kind: chapter.kind,
        chapterName: chapter.chapterName,
        number: chapter.number,
        order: chapter.order,
        collectionKey: chapter.collectionKey,
        format: chapter.format,
        originalName: chapter.originalName,
        pageCount: chapter.pages.length,
        totalBytes: chapter.totalBytes,
        uploadedAt: chapter.uploadedAt,
      })),
    });
  });

  router.post(
    "/api/admin/hq-library/upload",
    async (req: Request, res: Response) => {
      const query = req.query as Record<string, unknown>;
      const text = (key: string) => {
        const value = query[key];
        return typeof value === "string" ? value : "";
      };
      const numberOrNull = (key: string) => {
        const raw = text(key).trim();
        if (!raw) return null;
        const value = Number(raw);
        return Number.isFinite(value) ? value : null;
      };
      // Fase inicial dentro de try/catch: decodeURIComponent de header
      // malformado (% solto) lançava URIError e uploadTempDir() podia
      // rejeitar — no Express 4 rejeição fora de try pendura a
      // requisição sem resposta.
      let originalName = "capitulo.cbz";
      let maxUpload = 0;
      let uploadDir = "";
      let uploadPath = "";
      try {
        const rawHeaderName =
          typeof req.headers["x-file-name"] === "string"
            ? req.headers["x-file-name"]
            : "";
        let headerName = "";
        if (rawHeaderName) {
          try {
            headerName = decodeURIComponent(rawHeaderName);
          } catch {
            headerName = rawHeaderName; // fallback: texto cru do header
          }
        }
        originalName = headerName || text("originalName") || "capitulo.cbz";
        maxUpload = library.limitsPublic.maxUploadBytes;
        uploadDir = await library.uploadTempDir();
        uploadPath = path.join(uploadDir, "upload.bin");
      } catch (err) {
        if (err instanceof HqLibraryError) {
          sendError(res, err.status, err.code, err.message);
          return;
        }
        console.error("[hqLibrary] Erro inesperado ao preparar upload:", (err as any)?.message || err);
        sendError(res, 500, "HQ_LIBRARY_ERROR", "Erro interno ao preparar o upload.");
        return;
      }
      let received = 0;
      let tooLarge = false;
      let writeError: Error | null = null;
      try {
        const out = fs.createWriteStream(uploadPath, { mode: 0o600 });
        // Sem listener, erro de escrita (ENOSPC/permissão/IO) vira
        // uncaughtException e derruba o worker; drain/end também
        // penduravam pra sempre esperando evento que não vem.
        out.on("error", (err) => { writeError = err; });
        const waitDrain = () => new Promise<void>((resolve, reject) => {
          if (writeError) return reject(writeError);
          const cleanup = () => { out.off("drain", onDrain); out.off("error", onErr); out.off("close", onClose); };
          const onDrain = () => { cleanup(); resolve(); };
          const onErr = (err: Error) => { cleanup(); reject(err); };
          const onClose = () => { cleanup(); writeError ? reject(writeError) : resolve(); };
          out.once("drain", onDrain);
          out.once("error", onErr);
          out.once("close", onClose);
        });
        try {
          for await (const chunk of req as AsyncIterable<Buffer>) {
            if (writeError) throw writeError;
            received += chunk.length;
            if (received > maxUpload) {
              tooLarge = true;
              continue; // drena sem guardar
            }
            if (!out.write(chunk)) await waitDrain();
          }
          if (writeError) throw writeError;
        } finally {
          if (!out.destroyed && !out.writableEnded) {
            await new Promise<void>((resolve, reject) => {
              const cleanup = () => { out.off("error", onErr); out.off("close", onClose); };
              const onErr = (err: Error) => { cleanup(); reject(err); };
              const onClose = () => { cleanup(); writeError ? reject(writeError) : resolve(); };
              out.once("error", onErr);
              out.once("close", onClose);
              out.end(() => { cleanup(); writeError ? reject(writeError) : resolve(); });
            }).catch((err) => { writeError = writeError || err; });
          }
        }
        if (writeError) throw writeError;
      } catch {
        await fs.promises.rm(uploadDir, { recursive: true, force: true }).catch(() => undefined);
        if (writeError) {
          console.error("[hqLibrary] Erro de escrita no upload:", writeError.message);
          sendError(res, 500, "HQ_LIBRARY_ERROR", "Erro interno ao gravar o upload.");
        } else {
          sendError(res, 400, "HQ_LIBRARY_UPLOAD_ABORTED", "Upload interrompido.");
        }
        return;
      }
      if (tooLarge) {
        await fs.promises.rm(uploadDir, { recursive: true, force: true }).catch(() => undefined);
        sendError(
          res,
          413,
          "HQ_LIBRARY_TOO_LARGE",
          `Arquivo passa do teto de upload de ${Math.round(maxUpload / (1024 * 1024))} MB.`,
        );
        return;
      }
      try {
        const chapter = await library.ingest(await fs.promises.readFile(uploadPath), {
          seriesName: text("seriesName"),
          kind: text("kind") === "manga" ? "manga" : "comics",
          publisherName: text("publisherName") || null,
          synopsis: text("synopsis") || null,
          status: text("status") || null,
          chapterName: text("chapterName") || undefined,
          number: numberOrNull("number"),
          order: numberOrNull("order"),
          collectionKey: text("collectionKey") || null,
          originalName,
          uploadedBy:
            typeof (req as any).adminUser?.email === "string"
              ? (req as any).adminUser.email
              : null,
        });
        res.setHeader("Cache-Control", "no-store");
        res.status(201).json({
          success: true,
          chapter: {
            id: chapter.id,
            seriesId: `local:${chapter.kind}:${chapter.seriesSlug}`,
            seriesName: chapter.seriesName,
            chapterName: chapter.chapterName,
            pageCount: chapter.pages.length,
            totalBytes: chapter.totalBytes,
            format: chapter.format,
          },
          stats: library.stats(),
        });
      } catch (err) {
        if (err instanceof HqLibraryError) {
          sendError(res, err.status, err.code, err.message);
          return;
        }
        console.error("[hqLibrary] Erro inesperado:", (err as any)?.message || err);
        sendError(res, 500, "HQ_LIBRARY_ERROR", "Erro interno ao ingerir o arquivo.");
      } finally {
        await fs.promises.rm(uploadDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  );

  router.delete("/api/admin/hq-library/:id", async (req: Request, res: Response) => {
    try {
      const deleted = await library.deleteChapter(String(req.params.id || ""));
      if (!deleted) {
        sendError(res, 404, "HQ_LIBRARY_NOT_FOUND", "Capítulo da biblioteca não encontrado.");
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ success: true, stats: library.stats() });
    } catch (err) {
      if (err instanceof HqLibraryError) {
        sendError(res, err.status, err.code, err.message);
        return;
      }
      console.error("[hqLibrary] Erro inesperado ao excluir capítulo:", (err as any)?.message || err);
      sendError(res, 500, "HQ_LIBRARY_ERROR", "Erro interno ao excluir o capítulo.");
    }
  });

  return router;
}

export const hqLibraryAdminRouter = createHqLibraryAdminRouter();
