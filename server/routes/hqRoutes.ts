/**
 * hqRoutes.ts — rotas /api/hq/* (quadrinhos HQ Now, MVP backend).
 *
 * Vitrine pública (home/publisher/busca/série/capa) + leitura gated:
 * POST /api/hq/chapter/:id/ticket exige Bearer Firebase de Plus ativo /
 * vitalício / admin verificado reutilizando authorizeDownloadTicketIssue
 * (a MESMA decisão do download — nenhuma regra divergente aqui).
 * Base = 403 PLUS_REQUIRED, sem auth = 401, falha ao confirmar plano =
 * 503, capítulo sem páginas/indisponível = 404 HQ_UNAVAILABLE no-store.
 * Páginas só via ticket amarrado ao capítulo; pictureUrl upstream nunca
 * aparece em resposta nenhuma.
 */
import { Router, Request, Response } from "express";
import { authorizeDownloadTicketIssue } from "../services/downloadAccess";
import {
  HQ_PUBLISHERS,
  HqImage,
  HqNowService,
  HqUnavailableError,
  HqUpstreamError,
  hqNowService,
} from "../services/hqNow";

type AuthorizeFn = (req: any) => Promise<
  | { ok: true; uid: string }
  | { ok: false; status: number; code: string; error: string }
>;

export interface HqRouterDeps {
  service?: HqNowService;
  authorize?: AuthorizeFn;
}

function parsePositiveInt(raw: unknown): number | null {
  const n = Number(String(raw ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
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

export function createHqRouter(deps: HqRouterDeps = {}): Router {
  const service = deps.service || hqNowService;
  const authorize: AuthorizeFn = deps.authorize || authorizeDownloadTicketIssue;
  const router = Router();

  router.get("/api/hq/home", async (_req: Request, res: Response) => {
    try {
      const { recent, mostViewed, stale, degraded } = await service.getHome();
      metadataCacheHeader(res, stale);
      res.json({
        success: true,
        recent,
        mostViewed,
        publishers: Object.entries(HQ_PUBLISHERS).map(([id, name]) => ({
          id: Number(id),
          name,
        })),
        ...(stale ? { stale: true } : {}),
        ...(degraded ? { degraded: true } : {}),
      });
    } catch (err) {
      handleError(res, err);
    }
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
    try {
      const { items, total, stale } = await service.getPublisher(publisherId, offset, limit);
      metadataCacheHeader(res, stale);
      res.json({
        success: true,
        publisher: { id: publisherId, name: HQ_PUBLISHERS[publisherId] },
        items,
        total,
        offset,
        limit,
        ...(stale ? { stale: true } : {}),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/hq/search", async (req: Request, res: Response) => {
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    if (q.length < 2) {
      metadataCacheHeader(res, false);
      res.json({ success: true, items: [] });
      return;
    }
    try {
      const { items, stale } = await service.search(q);
      metadataCacheHeader(res, stale);
      res.json({ success: true, items, ...(stale ? { stale: true } : {}) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/hq/series/:id", async (req: Request, res: Response) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      sendError(res, 400, "HQ_INVALID_ID", "HQ inválida.");
      return;
    }
    try {
      const { series, stale } = await service.getSeries(id);
      metadataCacheHeader(res, stale);
      res.json({ success: true, series, ...(stale ? { stale: true } : {}) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/hq/chapter/:id/ticket", async (req: Request, res: Response) => {
    const chapterId = parsePositiveInt(req.params.id);
    if (!chapterId) {
      sendError(res, 400, "HQ_INVALID_ID", "Capítulo inválido.");
      return;
    }
    // Gate primeiro: sem auth 401, base 403 PLUS_REQUIRED, falha de
    // plano 503 — exatamente o resultado da decisão do download.
    const auth: Awaited<ReturnType<AuthorizeFn>> = await authorize(req).catch(() => ({
      ok: false as const,
      status: 503,
      code: "DOWNLOAD_AUTH_UNAVAILABLE",
      error: "Não foi possível confirmar seu plano agora. Tente de novo em instantes.",
    }));
    if (!auth.ok) {
      const failure = auth as { status: number; code: string; error: string };
      sendError(res, failure.status, failure.code, failure.error);
      return;
    }
    try {
      const chapter = await service.getChapter(chapterId);
      const { ticket, expiresAt } = service.issueTicket(auth.uid, chapterId);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        success: true,
        ticket,
        expiresAt,
        chapter: {
          id: chapter.id,
          name: chapter.name,
          number: chapter.number,
          seriesId: chapter.seriesId,
          seriesName: chapter.seriesName,
          pageCount: chapter.pictures.length,
          pages: chapter.pictures.map(
            (_picture, index) =>
              `/api/hq/page/${chapterId}/${index + 1}?ticket=${encodeURIComponent(ticket)}`,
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
    const chapterId = parsePositiveInt(req.params.chapterId);
    const page = parsePositiveInt(req.params.page);
    if (!chapterId || !page) {
      sendError(res, 400, "HQ_INVALID_ID", "Página inválida.");
      return;
    }
    const ticket = typeof req.query.ticket === "string" ? req.query.ticket : "";
    if (!service.verifyTicket(ticket, chapterId)) {
      sendError(res, 401, "HQ_TICKET_INVALID", "Link de leitura expirado. Abra o capítulo novamente.");
      return;
    }
    try {
      const image = await service.getPageImage(chapterId, page);
      sendImage(req, res, image, "private, max-age=86400");
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/hq/cover/:seriesId", async (req: Request, res: Response) => {
    const seriesId = parsePositiveInt(req.params.seriesId);
    if (!seriesId) {
      sendError(res, 400, "HQ_INVALID_ID", "HQ inválida.");
      return;
    }
    try {
      const image = await service.getCoverImage(seriesId);
      sendImage(req, res, image, "public, max-age=86400, stale-while-revalidate=604800");
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}

export const hqRouter = createHqRouter();
