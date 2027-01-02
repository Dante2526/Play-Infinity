import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Crown,
  ListOrdered,
  Loader2,
  MessageCircle,
  Minus,
  Plus,
  RefreshCw,
  Rows3,
  Search,
  Trash2,
  Columns3,
  X,
} from "lucide-react";
import { onAuthStateChanged } from "firebase/auth";
import { Capacitor } from "@capacitor/core";
import { StatusBar } from "../utils/statusBar";
import { ConfirmModal } from "../components/ConfirmModal";
import { auth } from "../services/firebase";
import { usePlusFeatureGate } from "../components/PlusDownloadGate";
import { startTrial } from "../hooks/useSubscription";
import {
  clearHqProgress,
  listHqContinueReading,
  readHqProgress,
  readHqReaderMode,
  removeHqProgress,
  upsertHqProgress,
  writeHqReaderMode,
  type HqReaderMode,
  type HqProgressEntry,
  type HqProgressStore,
} from "../services/hqProgress";
import {
  HQ_PROGRESS_UPDATED_EVENT,
  fetchHqProgressFromCloud,
  flushHqProgressCloud,
  markHqProgressDirty,
} from "../services/hqProgressSync";
import {
  captureFocalPoint,
  displayedImageRect,
  focalScrollDelta,
  type FocalPoint,
  type FocalRect,
} from "../services/hqReaderZoom";
import {
  balloonIndexAt,
  balloonStorageKey,
  balloonTapZone,
  type BalloonTapZone,
  detectBalloonsInImage,
  moveBalloon,
  parseStoredBalloons,
  manualBalloonAt,
  type HqBalloon,
} from "../services/hqBalloonMode";
import { HqBalloonFocus, HqBalloonReorder } from "../components/HqBalloonMode";

type HqId = string | number;
/** Fonte do item: HQ Now (quadrinhos) ou Jon/MangaLivre (mangás). */
type HqProvider = "hqnow" | "jon" | "mangalivre" | "kamisama" | "orangemanga" | "oxe" | "kitsune" | "mangaflix" | "local";
type HqKind = "comics" | "manga";
/** Seção da vitrine: Quadrinhos | Mangás. */
type HqSection = HqKind;

interface HqItem {
  id: HqId;
  provider?: HqProvider;
  kind?: HqKind;
  name: string;
  publisherId?: HqId;
  publisherName?: string | null;
  status?: string | number | null;
  available: boolean;
  coverUrl?: string;
  synopsis?: string;
  updatedChapters?: number | string | unknown[];
}

interface HqPublisher {
  id: HqId;
  name: string;
  total?: number;
}

interface HqHomeResponse {
  success: true;
  recent: HqItem[];
  mostViewed: HqItem[];
  publishers: HqPublisher[];
  stale?: boolean;
}

/** GET /api/hq/manga/home — fileiras de mangá (sem editoras). */
interface MangaHomeResponse {
  success: true;
  recent: HqItem[];
  popular: HqItem[];
  stale?: boolean;
}

interface HqCollectionEntry {
  order: number;
  key: string;
  title: string;
  titlePt: string | null;
  role: "principal" | "spin-off";
  expectedChapters: number;
  note: string;
  sourceStatus: "available" | "no-source" | "unavailable";
  available: boolean;
  seriesId: HqId | null;
  chapterCount: number | null;
  item: HqItem | null;
}

interface HqCollection {
  slug: string;
  title: string;
  description: string;
  entries: HqCollectionEntry[];
  availableEntries: number;
  missingEntries: number;
}

interface HqChapterSummary {
  /** Quadrinho: id numérico. Mangá: string "jon:..." / "manga:...". */
  id: HqId;
  provider?: HqProvider;
  kind?: HqKind;
  name: string;
  number?: string | number;
  readable: boolean;
}

interface HqSeries extends HqItem {
  chapters: HqChapterSummary[];
}

type HqAccessKind =
  | "plus"
  | "vitalicio"
  | "general-trial"
  | "hq-trial"
  | "hq-trial-available"
  | "hq-trial-used"
  | "general-trial-available"
  | "trial-exhausted"
  | "trial-disabled"
  | "no-doc";

interface HqTrialStatus {
  trialEnabled: boolean;
  kind: HqAccessKind | null;
  allowed: boolean;
  canActivate: boolean;
  accessUntil: number | null;
  activatedNow?: boolean;
}

interface HqTicketResponse {
  success: true;
  ticket: string;
  expiresAt?: string | number;
  access?: {
    kind: HqAccessKind;
    accessUntil: number | null;
    activatedNow: boolean;
  };
  chapter: {
    id: HqId;
    provider?: HqProvider;
    kind?: HqKind;
    name: string;
    number?: string | number;
    seriesId: HqId | null;
    seriesName: string | null;
    pageCount: number;
    pages: string[];
  };
  previousChapterId?: HqId | null;
  nextChapterId?: HqId | null;
}

interface ReaderSession {
  ticket: HqTicketResponse;
  /** Seção conhecida ao abrir (série/progresso/seção atual): ticket Jon sem kind não vira mangá pelo prefixo. */
  kind?: HqKind;
  coverUrl?: string;
  uid: string | null;
  profileId: string;
  initialPage: number;
  /** Fim do teste (ms) quando a leitura é temporária; null = Plus/vitalício. */
  accessUntil: number | null;
  accessKind: HqAccessKind | null;
}

function formatRemaining(untilMs: number, nowMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil((untilMs - nowMs) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function formatClock(untilMs: number): string {
  return new Date(untilMs).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

type PublisherTab = "marvel" | "dc";

// Ids conhecidos do backend (HQ_PUBLISHERS): a editora busca em paralelo
// com a home, sem esperar a home responder pra descobrir o id.
const PUBLISHER_IDS: Record<PublisherTab, number> = { marvel: 3, dc: 1 };
const PUBLISHER_NAMES: Record<PublisherTab, string> = {
  marvel: "Marvel Comics",
  dc: "DC Comics",
};

interface PublisherState {
  items: HqItem[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  loaded: boolean;
}

const PAGE_LIMIT = 24;
const emptyPublisherState = (): PublisherState => ({
  items: [],
  total: 0,
  loading: false,
  loadingMore: false,
  error: null,
  loaded: false,
});

class HqApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function fetchHq<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(init?.headers || {}),
      },
    });
  } catch {
    throw new HqApiError("Não consegui falar com o servidor de quadrinhos. Confira sua conexão e tente de novo.", 0);
  }

  let data: any = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || data?.success === false) {
    throw new HqApiError(
      typeof data?.error === "string" && data.error
        ? data.error
        : "Não consegui carregar os quadrinhos agora.",
      response.status,
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  return data as T;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value : [];
}

function itemKey(item: HqItem): string {
  return String(item.id);
}

function dedupeItems(items: HqItem[]): HqItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = itemKey(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Mangá pelo contrato (kind/provider) ou pelo prefixo do id string. Kind manda: comics da fonte jon continua quadrinho. */
function isMangaRef(ref: { id?: HqId; provider?: HqProvider; kind?: HqKind } | null | undefined): boolean {
  if (!ref) return false;
  if (ref.kind === "comics") return false;
  if (ref.kind === "manga" || ref.provider === "mangalivre" || ref.provider === "kamisama" || ref.provider === "orangemanga" || ref.provider === "oxe" || ref.provider === "kitsune" || ref.provider === "mangaflix") return true;
  const id = String(ref.id ?? "");
  return id.startsWith("jon:") || id.startsWith("manga:") || id.startsWith("kami:") || id.startsWith("orange:") || id.startsWith("oxe:") || id.startsWith("kitsune:") || id.startsWith("flix:") || id.startsWith("local:manga:");
}

function sectionOfId(id: HqId): HqSection {
  return isMangaRef({ id }) ? "manga" : "comics";
}

/** Kind persistido manda; entrada antiga sem kind cai no prefixo do id. */
function sectionOfEntry(entry: HqProgressEntry): HqSection {
  return entry.kind ?? sectionOfId(entry.seriesId);
}

function chapterLabel(chapter: { name?: string; number?: string | number }): string {
  if (chapter.name) return chapter.name;
  return chapter.number != null ? `Capítulo ${chapter.number}` : "Capítulo";
}

function SkeletonCards() {
  return (
    <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6" aria-label="Carregando quadrinhos">
      {Array.from({ length: 12 }).map((_, index) => (
        <div key={index} className="animate-pulse motion-reduce:animate-none">
          <div className="aspect-[2/3] rounded-2xl bg-white/10" />
          <div className="mt-2 h-3 rounded bg-white/10" />
          <div className="mt-1.5 h-3 w-2/3 rounded bg-white/5" />
        </div>
      ))}
    </div>
  );
}

function ErrorBox({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="rounded-3xl border border-red-500/30 bg-red-500/10 px-5 py-6 text-center">
      <AlertCircle className="mx-auto mb-3 h-8 w-8 text-red-300" />
      <p className="mx-auto max-w-md text-sm leading-relaxed text-red-100">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-bold text-black transition hover:bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
      >
        <RefreshCw className="h-4 w-4" /> Tentar de novo
      </button>
    </div>
  );
}

/** Capa com placeholder honesto: sem URL ou erro de carga nunca
 *  vira imagem quebrada (card, detalhe e continuar lendo). */
function CoverImage({ src, alt, className, iconClassName, priority = false }: {
  src?: string; alt: string; className?: string; iconClassName?: string; priority?: boolean;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-purple-950 to-neutral-900 text-purple-300">
        <BookOpen className={iconClassName || "h-10 w-10"} />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : "low"}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(src)}
      className={className || "h-full w-full object-cover"}
    />
  );
}

const ComicCard = React.memo(function ComicCard({
  item,
  onOpen,
  priority = false,
}: {
  item: HqItem;
  onOpen: (item: HqItem) => void;
  priority?: boolean;
}) {
  const unavailable = item.available === false;
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      className="group w-full min-w-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded-2xl cursor-pointer"
      aria-label={`${item.name}${unavailable ? " — indisponível para leitura" : ""}`}
    >
      <div className="relative aspect-[2/3] overflow-hidden rounded-2xl border border-white/10 bg-neutral-900 shadow-lg">
        <CoverImage
          src={item.coverUrl}
          alt={`Capa de ${item.name}`}
          priority={priority}
          className={`h-full w-full object-cover transition duration-300 motion-reduce:transition-none group-hover:scale-[1.03] ${unavailable ? "opacity-55 grayscale" : ""}`}
        />
        {unavailable ? (
          <span className="absolute left-2 top-2 rounded-full bg-black/85 px-2 py-1 text-[10px] font-black uppercase tracking-wide text-amber-200">
            Indisponível
          </span>
        ) : typeof item.updatedChapters === "number" && item.updatedChapters > 0 ? (
          <span className="absolute left-2 top-2 rounded-full bg-orange-600 px-2 py-1 text-[10px] font-black uppercase tracking-wide text-white">
            +{item.updatedChapters} cap.
          </span>
        ) : null}
      </div>
      <div className="px-0.5 pt-2">
        <p className="line-clamp-2 min-h-10 text-sm font-bold leading-5 text-white">{item.name}</p>
        <p className="truncate text-xs text-neutral-400">
          {item.publisherName || (isMangaRef(item) ? "Mangá" : "Quadrinhos")}{unavailable ? " · sem leitura no momento" : ""}
        </p>
      </div>
    </button>
  );
});

const ComicRow = React.memo(function ComicRow({
  title,
  items,
  onOpen,
  priorityCount = 0,
}: {
  title: string;
  items: HqItem[];
  onOpen: (item: HqItem) => void;
  priorityCount?: number;
}) {
  if (items.length === 0) return null;
  return (
    <section aria-label={title} className="mt-9">
      <h2 className="mb-4 text-xl font-black tracking-tight text-white sm:text-2xl">{title}</h2>
      {/* scroll-px igual ao px: sem ele o snap-start do 1º card alinha na
          borda do container e rola o padding pra fora — fileira cortada à
          esquerda no PC (print do Near). Mesmo padrão ContentRow/Continue. */}
      <div className="-mx-4 flex snap-x snap-proximity gap-3 overflow-x-auto px-4 pb-2 scroll-px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:-mx-6 sm:px-6 sm:scroll-px-6 lg:-mx-10 lg:px-10 lg:scroll-px-10">
        {items.map((item, index) => (
          <div
            key={itemKey(item)}
            className="w-[31vw] min-w-[104px] max-w-[168px] shrink-0 snap-start sm:w-[168px]"
          >
            <ComicCard item={item} onOpen={onOpen} priority={index < priorityCount} />
          </div>
        ))}
      </div>
    </section>
  );
});

function Reader({
  session,
  openingChapter,
  onClose,
  onPageChange,
  onOpenChapter,
}: {
  session: ReaderSession;
  openingChapter: boolean;
  onClose: () => void;
  onPageChange: (page: number, pageCount: number) => void;
  onOpenChapter: (chapterId: HqId) => void;
}) {
  const { chapter } = session.ticket;
  const pages = useMemo(
    () => asArray<string>(chapter.pages).filter(Boolean),
    [chapter.pages],
  );
  const pageCount = pages.length || Math.max(0, Number(chapter.pageCount) || 0);
  const [currentPage, setCurrentPage] = useState(() =>
    Math.min(Math.max(0, session.initialPage), Math.max(0, pageCount - 1)),
  );
  const [zoom, setZoom] = useState(1);
  const [pageErrors, setPageErrors] = useState<Record<number, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [mode, setMode] = useState<HqReaderMode>(() => {
    try {
      return readHqReaderMode(window.localStorage, session.uid, session.profileId);
    } catch {
      return "vertical";
    }
  });
  const [controlsVisible, setControlsVisible] = useState(true);
  const [turnDirection, setTurnDirection] = useState<1 | -1>(1);
  const [turnSeq, setTurnSeq] = useState(0);
  const [dragX, setDragX] = useState(0);
  // Modo balão: zoom no balão de fala, ordem de leitura e
  // reorganizar (igual ao app de referência do Near). Detecção nos
  // pixels da página; toque fora de balão achado cria um manual.
  const [balloonMode, setBalloonMode] = useState(false);
  const [balloons, setBalloons] = useState<HqBalloon[]>([]);
  const [balloonIndex, setBalloonIndex] = useState(0);
  const [balloonFocus, setBalloonFocus] = useState(false);
  const [balloonReorder, setBalloonReorder] = useState(false);
  const [balloonScanning, setBalloonScanning] = useState(false);
  const balloonModeRef = useRef(false);
  balloonModeRef.current = balloonMode;
  const balloonCacheRef = useRef(new Map<number, HqBalloon[]>());
  const balloonPendingRef = useRef<"first" | "last" | null>(null);
  const balloonScanSeqRef = useRef(0);
  const balloonTapPendingRef = useRef<{ page: number; fx: number; fy: number; zone: BalloonTapZone } | null>(null);

  useEffect(() => {
    if (!session.accessUntil) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [session.accessUntil]);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Array<HTMLElement | null>>([]);
  const pinchRef = useRef<{
    distance: number;
    zoom: number;
    focal: FocalPoint | null;
  } | null>(null);
  // Foco pendente: aplicado no useLayoutEffect do zoom, DEPOIS que o
  // layout novo existe. Aplicar em rAF logo após o setZoom corria o
  // risco de medir/rolar com o layout velho — o scroll era clampado
  // no máximo antigo (em 100% horizontal, zero) e o zoom grudava no
  // canto em vez de focar onde os dedos estavam.
  const pendingFocalRef = useRef<{
    focal: FocalPoint;
    centerX: number;
    centerY: number;
    mode: HqReaderMode;
    chapterId: HqId;
    targetZoom: number;
  } | null>(null);
  // Sequência do foco pendente: pinça que vai e volta ao zoom
  // commitado no mesmo lote (2 -> 2,1 -> 2) faz o React sofrer
  // bailout no setZoom (estado final igual) e o useLayoutEffect
  // chaveado só por [zoom] nunca rodava — o pendente ficava preso e
  // o pan seguinte aplicava foco velho ou nenhum. O seq muda a cada
  // foco agendado e força o layout effect a julgar o pendente no
  // layout final, mesmo com bailout do zoom.
  const [focalSeq, setFocalSeq] = useState(0);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const horizontalPageRef = useRef<HTMLElement | null>(null);
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const suppressClickUntilRef = useRef(0);
  const swipeRef = useRef<{ x: number; y: number; at: number; pointerId: number } | null>(null);
  const touchStartRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const controlsTimerRef = useRef<number | null>(null);
  const initialScrollDoneRef = useRef(false);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const chapterIdRef = useRef(chapter.id);
  chapterIdRef.current = chapter.id;
  const dragXRef = useRef(dragX);
  dragXRef.current = dragX;

  const clampZoom = useCallback((value: number) => Math.min(3, Math.max(1, value)), []);

  // Retângulo do conteúdo de fato exibido, em coordenadas de tela:
  // horizontal mede a imagem dentro da folha (letterbox do
  // object-contain em 100% fora da conta); vertical mede a coluna
  // sem o padding fixo do topo/fundo, que não escala com o zoom.
  const focalRect = useCallback((): FocalRect | null => {
    if (modeRef.current === "horizontal") {
      const figure = horizontalPageRef.current;
      if (!figure) return null;
      const img = figure.querySelector("img");
      const box = (img ?? figure).getBoundingClientRect();
      const rect = img
        ? displayedImageRect(box, img.naturalWidth, img.naturalHeight)
        : { left: box.left, top: box.top, width: box.width, height: box.height };
      // Swipe em andamento desloca o palco: o retângulo focal é o
      // do conteúdo SEM o arrasto (pós-snap, que é onde o foco vai
      // ser aplicado). Quem captura precisa descontar o mesmo
      // arrasto do centro dos dedos (captureFocalAt) — retângulo
      // sem arrasto com centro arrastado contava o dragX duas
      // vezes e o zoom focava dragX/width ao lado do ponto real.
      return { ...rect, left: rect.left - dragXRef.current };
    }
    const column = contentRef.current;
    if (!column) return null;
    const rect = column.getBoundingClientRect();
    const style = window.getComputedStyle(column);
    const padTop = Number.parseFloat(style.paddingTop) || 0;
    const padBottom = Number.parseFloat(style.paddingBottom) || 0;
    return {
      left: rect.left,
      top: rect.top + padTop,
      width: rect.width,
      height: Math.max(1, rect.height - padTop - padBottom),
    };
  }, []);

  // Captura na mesma convenção do focalRect (conteúdo sem arrasto):
  // o centro dos dedos/toque está sobre o conteúdo ARRASTADO, então
  // desconta o dragX dele antes de virar fração. O centro guardado
  // no pendente continua o de tela (alvo pós-snap do applyFocal).
  const captureFocalAt = useCallback((clientX: number, clientY: number) => {
    const dragOffset = modeRef.current === "horizontal" ? dragXRef.current : 0;
    return captureFocalPoint(focalRect(), clientX - dragOffset, clientY);
  }, [focalRect]);

  const applyFocal = useCallback((pending: NonNullable<typeof pendingFocalRef.current>) => {
    const root = scrollRef.current;
    if (!root) return;
    const { dx, dy } = focalScrollDelta(focalRect(), pending.focal, pending.centerX, pending.centerY);
    root.scrollLeft += dx;
    root.scrollTop += dy;
  }, [focalRect]);

  // Zoom ancorado num ponto da tela (toque duplo, botões, teclado):
  // captura a fração do conteúdo sob o ponto e agenda o foco pra
  // depois do layout novo. Sem mudança de zoom, nada fica pendente
  // pra vazar pro próximo zoom alheio.
  const queueZoomWithFocal = useCallback((
    nextZoom: number,
    pending: NonNullable<typeof pendingFocalRef.current>,
  ) => {
    pendingFocalRef.current = pending;
    setZoom(nextZoom);
    setFocalSeq((value) => value + 1);
  }, []);

  const zoomAtPoint = useCallback((nextZoomRaw: number, clientX: number, clientY: number) => {
    const nextZoom = clampZoom(nextZoomRaw);
    if (nextZoom === zoomRef.current && !pendingFocalRef.current) return;
    const focal = captureFocalAt(clientX, clientY);
    if (!focal) {
      pendingFocalRef.current = null;
      setZoom(nextZoom);
      return;
    }
    queueZoomWithFocal(nextZoom, {
      focal, centerX: clientX, centerY: clientY,
      mode: modeRef.current, chapterId: chapterIdRef.current, targetZoom: nextZoom,
    });
  }, [captureFocalAt, clampZoom, queueZoomWithFocal]);

  // Zoom vigente p/ gesto novo: alvo pendente ainda não commitado
  // vence o zoom renderizado. Clique/tecla rápido (dois +0,25 antes
  // do re-render) calculava os dois sobre o mesmo zoomRef e o
  // segundo passo se perdia; toque duplo idem (não alternava).
  const effectiveZoom = useCallback(
    () => pendingFocalRef.current?.targetZoom ?? zoomRef.current,
    [],
  );

  const zoomBy = useCallback((delta: number) => {
    const root = scrollRef.current;
    if (!root) {
      pendingFocalRef.current = null;
      setZoom((value) => clampZoom(value + delta));
      return;
    }
    const rect = root.getBoundingClientRect();
    zoomAtPoint(effectiveZoom() + delta, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }, [clampZoom, effectiveZoom, zoomAtPoint]);

  useLayoutEffect(() => {
    const pending = pendingFocalRef.current;
    if (!pending) return;
    // Pendente de zoom ainda não commitado (fila à frente deste
    // render) espera o próximo: aplicar agora mediria layout velho.
    if (pending.targetZoom !== zoom) return;
    pendingFocalRef.current = null;
    if (pending.mode !== modeRef.current || pending.chapterId !== chapterIdRef.current) return;
    applyFocal(pending);
  }, [zoom, focalSeq, applyFocal]);

  const showControls = useCallback(() => {
    setControlsVisible(true);
    if (controlsTimerRef.current) window.clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = window.setTimeout(() => setControlsVisible(false), 3500);
  }, []);

  useEffect(() => {
    showControls();
    return () => {
      if (controlsTimerRef.current) window.clearTimeout(controlsTimerRef.current);
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
    };
  }, [showControls, session.ticket.chapter.id]);

  useEffect(() => {
    if (openingChapter) showControls();
  }, [openingChapter, showControls]);

  const changeMode = useCallback((next: HqReaderMode) => {
    pendingFocalRef.current = null;
    pinchRef.current = null;
    setMode(next);
    setDragX(0);
    showControls();
    try {
      writeHqReaderMode(window.localStorage, session.uid, session.profileId, next);
    } catch {
      // Sem storage, o modo vale só nesta leitura.
    }
  }, [session.profileId, session.uid, showControls]);

  useEffect(() => {
    pendingFocalRef.current = null;
    pinchRef.current = null;
    setCurrentPage(Math.min(Math.max(0, session.initialPage), Math.max(0, pageCount - 1)));
    setZoom(1);
    setPageErrors({});
    setDragX(0);
    // Capítulo novo: a função balão continua ligada se estava (pedido
    // do Near 2027-01-02), mas a página abre normal — balão ampliado
    // só depois do toque. Toque pendente/scan do capítulo anterior
    // não podem abrir o zoom aqui.
    setBalloons([]);
    setBalloonIndex(0);
    setBalloonFocus(false);
    setBalloonReorder(false);
    setBalloonScanning(false);
    balloonCacheRef.current.clear();
    balloonPendingRef.current = null;
    balloonTapPendingRef.current = null;
    balloonScanSeqRef.current += 1;
    pageRefs.current = [];
    initialScrollDoneRef.current = false;
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.ticket.chapter.id]);

  useEffect(() => {
    overlayRef.current?.focus({ preventScroll: true });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // App instalado: status bar some durante toda a leitura (plugin
    // nativo já usado pelo player de vídeo) e volta ao fechar. O
    // reforço periódico cobre a barra transitória que fica "presa"
    // depois de puxar as notificações.
    let enforceTimer: number | null = null;
    if (Capacitor.isNativePlatform()) {
      void StatusBar.hide().catch(() => undefined);
      enforceTimer = window.setInterval(() => {
        void StatusBar.hide().catch(() => undefined);
      }, 2500);
    }
    return () => {
      document.body.style.overflow = previousOverflow;
      if (enforceTimer) window.clearInterval(enforceTimer);
      if (Capacitor.isNativePlatform()) void StatusBar.show().catch(() => undefined);
    };
  }, []);

  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;
  useEffect(() => {
    onPageChangeRef.current(currentPage, pageCount);
  }, [currentPage, pageCount]);

  useEffect(() => {
    // Pré-carrega vizinhas sem travar a página atual: vertical olha
    // pra frente, horizontal pros dois lados da folha.
    const indexes = mode === "horizontal"
      ? [currentPage - 1, currentPage + 1, currentPage + 2]
      : [currentPage + 1, currentPage + 2, currentPage + 3];
    for (const index of indexes) {
      if (index < 0 || index > pageCount - 1 || !pages[index]) continue;
      const image = new Image();
      image.referrerPolicy = "no-referrer";
      image.src = pages[index];
    }
  }, [currentPage, mode, pageCount, pages]);

  useEffect(() => {
    if (mode !== "vertical") return;
    const root = scrollRef.current;
    if (!root || pageCount === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!visible) return;
        const page = Number((visible.target as HTMLElement).dataset.page);
        if (Number.isFinite(page)) setCurrentPage(page);
      },
      { root, threshold: [0.35, 0.55, 0.75] },
    );
    pageRefs.current.forEach((node) => node && observer.observe(node));
    return () => observer.disconnect();
  }, [mode, pageCount, session.ticket.chapter.id]);

  useEffect(() => {
    if (mode !== "vertical" || initialScrollDoneRef.current || session.initialPage <= 0) return;
    initialScrollDoneRef.current = true;
    const timer = window.setTimeout(() => {
      pageRefs.current[session.initialPage]?.scrollIntoView({ block: "start" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [mode, session.initialPage]);

  // Trocar pra vertical no meio do capítulo cai na mesma página.
  const previousModeRef = useRef(mode);
  useEffect(() => {
    if (previousModeRef.current === mode) return;
    previousModeRef.current = mode;
    pendingFocalRef.current = null;
    setZoom(1);
    setDragX(0);
    if (mode === "vertical") {
      const timer = window.setTimeout(() => {
        pageRefs.current[currentPageRef.current]?.scrollIntoView({ block: "start" });
      }, 60);
      return () => window.clearTimeout(timer);
    }
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
  }, [mode]);

  const goToPage = useCallback((next: number) => {
    const clamped = Math.min(Math.max(0, next), Math.max(0, pageCount - 1));
    if (clamped === currentPageRef.current) return;
    pendingFocalRef.current = null;
    pinchRef.current = null;
    setTurnDirection(clamped > currentPageRef.current ? 1 : -1);
    setTurnSeq((value) => value + 1);
    setCurrentPage(clamped);
    setDragX(0);
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
  }, [pageCount]);

  const scrollByScreen = useCallback((direction: 1 | -1) => {
    if (modeRef.current === "horizontal" && zoomRef.current <= 1) {
      goToPage(currentPageRef.current + direction);
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    root.scrollBy({ top: direction * root.clientHeight * 0.85, behavior: "smooth" });
  }, [goToPage]);

  // --- Modo balão ---
  const balloonRtl = session.kind === "manga" || chapter.kind === "manga";
  const persistBalloons = useCallback((page: number, list: HqBalloon[]) => {
    balloonCacheRef.current.set(page, list);
    try {
      window.localStorage.setItem(
        balloonStorageKey(session.uid, session.profileId, chapter.id, page),
        JSON.stringify(list),
      );
    } catch {
      // Sem storage, a ordem vale nesta leitura.
    }
  }, [chapter.id, session.profileId, session.uid]);

  const applyBalloons = useCallback((page: number, list: HqBalloon[]) => {
    setBalloons(list);
    const pendingTap = balloonTapPendingRef.current;
    if (pendingTap && pendingTap.page === page) {
      balloonTapPendingRef.current = null;
      const hit = balloonIndexAt(list, pendingTap.fx, pendingTap.fy);
      // Direita começa no primeiro, esquerda volta pro último da
      // página; acertar um balão abre direto nele.
      setBalloonIndex(hit >= 0 ? hit : pendingTap.zone === "left" ? Math.max(0, list.length - 1) : 0);
      setBalloonFocus(true);
      return;
    }
    if (balloonPendingRef.current === "last") setBalloonIndex(Math.max(0, list.length - 1));
    else if (balloonPendingRef.current === "first") setBalloonIndex(0);
    else setBalloonIndex((value) => Math.min(value, Math.max(0, list.length - 1)));
    balloonPendingRef.current = null;
  }, []);

  const loadBalloons = useCallback(async (page: number) => {
    const src = pages[page];
    if (!src) { applyBalloons(page, []); return; }
    {
      const cached = balloonCacheRef.current.get(page);
      if (cached) { applyBalloons(page, cached); return; }
      try {
        const stored = parseStoredBalloons(window.localStorage.getItem(
          balloonStorageKey(session.uid, session.profileId, chapter.id, page),
        ));
        if (stored) {
          balloonCacheRef.current.set(page, stored);
          applyBalloons(page, stored);
          return;
        }
      } catch {
        // Storage indisponível: escaneia.
      }
    }
    const seq = ++balloonScanSeqRef.current;
    // Marcadores/contagem da página anterior não vazam pra nova
    // enquanto ela escaneia (a página nova abre normal, sem zoom).
    setBalloons([]);
    setBalloonScanning(true);
    const detected = await detectBalloonsInImage(src, balloonRtl);
    if (seq !== balloonScanSeqRef.current) return;
    setBalloonScanning(false);
    const list = detected ?? [];
    balloonCacheRef.current.set(page, list);
    applyBalloons(page, list);
  }, [applyBalloons, balloonRtl, chapter.id, pages, session.profileId, session.uid]);

  useEffect(() => {
    if (!balloonMode) return;
    void loadBalloons(currentPage);
  }, [balloonMode, currentPage, loadBalloons]);

  const toggleBalloonMode = useCallback(() => {
    setBalloonMode((value) => {
      if (value) {
        setBalloonFocus(false);
        setBalloonReorder(false);
      }
      return !value;
    });
    showControls();
  }, [showControls]);

  const goBalloonPage = useCallback((page: number, pending: "first" | "last") => {
    if (page < 0 || page > pageCount - 1) return;
    // Página nova abre normal (pedido do Near 2027-01-02): a função
    // continua ligada, mas o balão ampliado não vem junto — amplia
    // só quando tocar. O pending só posiciona o índice (primeiro/
    // último) pra quando o toque abrir.
    setBalloonFocus(false);
    balloonPendingRef.current = pending;
    if (modeRef.current === "horizontal") {
      goToPage(page);
    } else {
      setCurrentPage(page);
      window.setTimeout(() => {
        pageRefs.current[page]?.scrollIntoView({ block: "start" });
      }, 60);
    }
    showControls();
  }, [goToPage, pageCount, showControls]);

  const nextBalloon = useCallback(() => {
    if (balloonScanning) return; // toque durante a busca não pula a página
    showControls();
    if (balloonIndex < balloons.length - 1) {
      setBalloonIndex(balloonIndex + 1);
      setBalloonFocus(true);
    } else if (currentPage < pageCount - 1) {
      goBalloonPage(currentPage + 1, "first");
    }
  }, [balloonIndex, balloonScanning, balloons.length, currentPage, goBalloonPage, pageCount, showControls]);

  const prevBalloon = useCallback(() => {
    if (balloonScanning) return; // idem nextBalloon: não pula página no scan
    showControls();
    if (balloonIndex > 0) {
      setBalloonIndex(balloonIndex - 1);
      setBalloonFocus(true);
    } else if (currentPage > 0) {
      goBalloonPage(currentPage - 1, "last");
    }
  }, [balloonIndex, balloonScanning, currentPage, goBalloonPage, showControls]);

  const handleBalloonTap = useCallback((clientX: number, clientY: number) => {
    // Zonas da tela (pedido do Near): direita avança/começa,
    // esquerda volta e meio só fecha o zoom (no HqBalloonFocus).
    // Fora do zoom, acertar um balão abre direto nele em qualquer
    // zona; meio fora de balão não começa nem fecha o modo.
    const zone = balloonTapZone(clientX, window.innerWidth);
    const startSequence = (hit: number) => {
      if (balloons.length === 0) {
        if (balloonScanning) {
          if (zone !== "center") {
            balloonTapPendingRef.current = { page: currentPageRef.current, fx: -1, fy: -1, zone };
            setBalloonFocus(true);
          }
        } else if (zone === "right") {
          nextBalloon();
        } else if (zone === "left") {
          prevBalloon();
        }
      } else if (hit >= 0) {
        setBalloonIndex(hit);
        setBalloonFocus(true);
      } else if (zone === "right") {
        // Lateral/fora da página na direita: começa do mesmo jeito.
        setBalloonIndex(Math.min(balloonIndex, balloons.length - 1));
        setBalloonFocus(true);
      } else if (zone === "left") {
        prevBalloon();
      }
      showControls();
    };
    const candidates = modeRef.current === "horizontal"
      ? [{ page: currentPageRef.current, node: horizontalPageRef.current }]
      : pageRefs.current.map((node, page) => ({ page, node }));
    for (const { page, node } of candidates) {
      if (!node) continue;
      const img = node.querySelector("img");
      if (!img) continue;
      const box = img.getBoundingClientRect();
      const rect = displayedImageRect(
        { left: box.left, top: box.top, width: box.width, height: box.height },
        img.naturalWidth,
        img.naturalHeight,
      );
      if (clientX < rect.left || clientX > rect.left + rect.width ||
          clientY < rect.top || clientY > rect.top + rect.height) continue;
      const fx = (clientX - rect.left) / rect.width;
      const fy = (clientY - rect.top) / rect.height;
      if (page !== currentPageRef.current) {
        balloonTapPendingRef.current = { page, fx, fy, zone };
        setCurrentPage(page);
        return;
      }
      if (balloonReorder) {
        // Nesse modo, tocar na página adiciona balão manual ali —
        // é a saída quando todos foram apagados (o painel promete
        // isso; antes ninguém chamava manualBalloonAt). Fora do
        // reorganizar, toque fora de balão continua sem criar nada.
        const manual = manualBalloonAt(fx, fy, `manual-${Date.now()}`);
        const next = [...balloons, manual];
        persistBalloons(currentPageRef.current, next);
        setBalloons(next);
        setBalloonIndex(next.length - 1);
        showControls();
        return;
      }
      startSequence(balloonIndexAt(balloons, fx, fy));
      return;
    }
    startSequence(-1);
  }, [balloonIndex, balloonReorder, balloonScanning, balloons, nextBalloon, persistBalloons, prevBalloon, showControls]);
  const balloonTapRef = useRef(handleBalloonTap);
  balloonTapRef.current = handleBalloonTap;


  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      showControls();
      if (event.key === "Escape" && balloonReorder) {
        event.preventDefault();
        setBalloonReorder(false);
      } else if (event.key === "Escape" && balloonFocus) {
        event.preventDefault();
        setBalloonFocus(false);
      } else if (event.key === "Escape" && balloonMode) {
        event.preventDefault();
        setBalloonMode(false);
      } else if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (balloonMode && ["ArrowRight", "ArrowDown", "PageDown", " "].includes(event.key)) {
        event.preventDefault();
        nextBalloon();
      } else if (balloonMode && ["ArrowLeft", "ArrowUp", "PageUp"].includes(event.key)) {
        event.preventDefault();
        prevBalloon();
      } else if (["ArrowDown", "ArrowRight", "PageDown", " "].includes(event.key)) {
        event.preventDefault();
        scrollByScreen(1);
      } else if (["ArrowUp", "ArrowLeft", "PageUp"].includes(event.key)) {
        event.preventDefault();
        scrollByScreen(-1);
      } else if (event.key === "+" || event.key === "=") {
        zoomBy(0.25);
      } else if (event.key === "-") {
        zoomBy(-0.25);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [balloonFocus, balloonMode, balloonReorder, nextBalloon, onClose, prevBalloon, scrollByScreen, showControls, zoomBy]);

  // Pinça de verdade: listener nativo NÃO passivo. O onTouchMove do
  // React é passivo no Chrome e o scroll nativo roubava o gesto de
  // dois dedos antes do zoom aplicar — era o "pinch não funciona".
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const distance = (touches: TouchList) =>
      Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      event.preventDefault();
      const centerX = (event.touches[0].clientX + event.touches[1].clientX) / 2;
      const centerY = (event.touches[0].clientY + event.touches[1].clientY) / 2;
      pinchRef.current = {
        distance: Math.max(1, distance(event.touches)),
        // Base é o alvo pendente se houver: pinça logo após botão/
        // toque duplo ainda não commitado não volta ao zoom velho.
        zoom: effectiveZoom(),
        // Ponto do conteúdo entre os dedos ao começar: é ele que
        // fica entre os dedos o gesto inteiro, onde quer que estejam.
        focal: captureFocalAt(centerX, centerY),
      };
      swipeRef.current = null;
      setDragX(0);
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 2 || !pinchRef.current) return;
      event.preventDefault();
      const pinch = pinchRef.current;
      const nextZoom = clampZoom(pinch.zoom * (distance(event.touches) / pinch.distance));
      if (!pinch.focal) {
        pendingFocalRef.current = null;
        setZoom(nextZoom);
        return;
      }
      // Centro ATUAL dos dedos: pinça que anda pela tela arrasta o
      // conteúdo junto (pan de dois dedos), não ancora no ponto
      // onde o gesto começou.
      const pending = {
        focal: pinch.focal,
        centerX: (event.touches[0].clientX + event.touches[1].clientX) / 2,
        centerY: (event.touches[0].clientY + event.touches[1].clientY) / 2,
        mode: modeRef.current,
        chapterId: chapterIdRef.current,
        targetZoom: nextZoom,
      };
      if (nextZoom === zoomRef.current &&
          (!pendingFocalRef.current || pendingFocalRef.current.targetZoom === zoomRef.current)) {
        // Zoom não mudou (pan puro ou teto/piso) e nenhum layout novo
        // está a caminho: foco aplica na hora. Pendente preso de
        // bailout anterior (target já commitado) é substituído por
        // este, nunca aplicado depois com centro velho.
        pendingFocalRef.current = null;
        applyFocal(pending);
        return;
      }
      // Zoom muda — ou voltou ao commitado com render na fila
      // (bailout): agenda com seq, o layout effect julga no layout
      // final mesmo se o estado do zoom não mudar no commit.
      queueZoomWithFocal(nextZoom, pending);
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) pinchRef.current = null;
    };
    const onGesture = (event: Event) => event.preventDefault();
    root.addEventListener("touchstart", onTouchStart, { passive: false });
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    root.addEventListener("touchend", onTouchEnd);
    root.addEventListener("touchcancel", onTouchEnd);
    root.addEventListener("gesturestart", onGesture);
    root.addEventListener("gesturechange", onGesture);
    return () => {
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("touchcancel", onTouchEnd);
      root.removeEventListener("gesturestart", onGesture);
      root.removeEventListener("gesturechange", onGesture);
    };
  }, [applyFocal, captureFocalAt, clampZoom, effectiveZoom, queueZoomWithFocal]);

  const handleTap = useCallback((x: number, y: number) => {
    if (balloonModeRef.current) {
      balloonTapRef.current(x, y);
      return;
    }
    const now = Date.now();
    const last = lastTapRef.current;
    if (last && now - last.at < 320 && Math.hypot(x - last.x, y - last.y) < 40) {
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
      lastTapRef.current = null;
      zoomAtPoint(effectiveZoom() > 1 ? 1 : 2, x, y);
      showControls();
      return;
    }
    lastTapRef.current = { at: now, x, y };
    if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
    singleTapTimerRef.current = window.setTimeout(() => {
      // Toque simples: controles somem/voltam (status bar segue oculta).
      setControlsVisible((visible) => {
        if (!visible) {
          if (controlsTimerRef.current) window.clearTimeout(controlsTimerRef.current);
          controlsTimerRef.current = window.setTimeout(() => setControlsVisible(false), 3500);
        }
        return !visible;
      });
    }, 280);
  }, [effectiveZoom, showControls, zoomAtPoint]);

  const renderPage = (index: number, horizontal: boolean) => {
    const url = pages[index];
    if (!url) return null;
    const retry = pageErrors[index] || 0;
    const failed = retry < 0;
    return (
      <figure
        key={`${chapter.id}-${index}${horizontal ? `-${turnSeq}` : ""}`}
        ref={horizontal
          ? (node) => { horizontalPageRef.current = node; }
          : (node) => { pageRefs.current[index] = node; }}
        data-page={index}
        className={`relative shrink-0 bg-neutral-950 ${
          horizontal
            ? `pi-hq-leaf mx-auto ${turnSeq > 0 ? (turnDirection === 1 ? "pi-hq-page-next" : "pi-hq-page-prev") : ""} ${zoom <= 1 ? "h-full" : ""}`
            : "w-full"
        }`}
        // Largura contínua: o teto de 920px escala junto do zoom.
        // Antes ele sumia ao passar de 100% e, em tela larga, um
        // beliscão mínimo saltava a página de 920px pra largura
        // inteira da tela de uma vez.
        style={horizontal ? { width: `min(${zoom * 100}%, ${zoom * 920}px)` } : undefined}
        aria-label={`Página ${index + 1} de ${pageCount}`}
      >
        {failed ? (
          <div className={`flex w-full flex-col items-center justify-center gap-3 border-y border-white/10 px-6 text-center ${horizontal && zoom <= 1 ? "h-full" : "aspect-[2/3]"}`}>
            <AlertCircle className="h-8 w-8 text-amber-300" />
            <p className="text-sm text-neutral-300">A página {index + 1} não carregou.</p>
            <button
              type="button"
              onClick={() => setPageErrors((current) => ({ ...current, [index]: Math.abs(retry) + 1 }))}
              className="inline-flex min-h-11 items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-bold text-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
            >
              <RefreshCw className="h-4 w-4" /> Recarregar página
            </button>
          </div>
        ) : (
          <img
            key={retry}
            src={retry > 0 ? `${url}${url.includes("?") ? "&" : "?"}retry=${retry}` : url}
            alt={`${chapter.seriesName || "Leitura"}, ${chapterLabel(chapter)}, página ${index + 1}`}
            loading={horizontal || index <= currentPage + 3 ? "eager" : "lazy"}
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() => setPageErrors((current) => ({ ...current, [index]: -(Math.abs(retry) + 1) }))}
            className={`block w-full select-none bg-neutral-900 object-contain ${
              horizontal && zoom <= 1 ? "h-full" : "aspect-[2/3]"
            }`}
          />
        )}
        {balloonMode && index === currentPage && (!horizontal || zoom > 1) && balloons.map((balloon, balloonPos) => (
          <button
            key={balloon.id}
            type="button"
            aria-label={`Ampliar balão ${balloonPos + 1}`}
            onClick={() => { setBalloonIndex(balloonPos); if (!balloonReorder) setBalloonFocus(true); showControls(); }}
            className={`absolute z-10 flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-xs font-black text-white shadow-lg ring-2 focus-visible:outline-none focus-visible:ring-orange-300 cursor-pointer ${balloonPos === balloonIndex && balloonFocus ? "bg-orange-600 ring-white" : "bg-red-600/92 ring-white/80"}`}
            style={{ left: `${(balloon.x + balloon.w / 2) * 100}%`, top: `${(balloon.y + balloon.h / 2) * 100}%` }}
          >
            {balloonPos + 1}
          </button>
        ))}
        <figcaption className="sr-only">Página {index + 1} de {pageCount}</figcaption>
      </figure>
    );
  };

  const controlsClass = controlsVisible
    ? "visible translate-y-0 opacity-100"
    : "invisible pointer-events-none opacity-0";
  // Status bar oculta pode zerar o inset nativo, mas o furo da câmera
  // continua lá: piso de 2.25rem desce os botões pra baixo dele nos
  // dois modos, sem depender só do env()/var do aparelho.
  const readerTopInset =
    "max(var(--pi-safe-top, 0px), env(safe-area-inset-top, 0px), 2.25rem)";

  return (
    <div
      ref={overlayRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`Lendo ${chapter.seriesName || "Leitura"}, ${chapterLabel(chapter)}`}
      className="fixed inset-0 z-[90] flex flex-col bg-black text-white outline-none"
    >
      <header
        className={`absolute inset-x-0 top-0 z-20 flex items-center gap-2 border-b border-white/10 bg-black/90 px-3 pb-2 backdrop-blur transition duration-300 motion-reduce:transition-none sm:px-5 ${controlsClass} ${controlsVisible ? "" : "-translate-y-3"}`}
        style={{
          paddingTop: `calc(${readerTopInset} + 0.5rem)`,
          paddingLeft: "calc(var(--pi-safe-left, 0px) + 0.75rem)",
          paddingRight: "calc(var(--pi-safe-right, 0px) + 0.75rem)",
        }}
      >
        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full bg-white/10 px-3 py-2 text-sm font-bold hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
          aria-label="Fechar leitor e voltar"
        >
          <ArrowLeft className="h-5 w-5" /> <span className="hidden sm:inline">Voltar</span>
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-black sm:text-base">{chapter.seriesName || "Leitura"}</p>
          <p className="truncate text-xs text-neutral-400">
            {chapterLabel(chapter)} · página {pageCount ? currentPage + 1 : 0} de {pageCount}
            {session.accessUntil ? (
              <span className="font-bold text-amber-300">
                {" "}· teste: restam {formatRemaining(session.accessUntil, nowMs)}
              </span>
            ) : null}
          </p>
        </div>
        <button
          type="button"
          aria-pressed={balloonMode}
          aria-label="Modo balão: ampliar balões de fala"
          title="Modo balão"
          onClick={toggleBalloonMode}
          className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-2.5 py-2 text-xs font-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer ${balloonMode ? "bg-orange-600 text-white" : "bg-white/10 hover:bg-white/20"}`}
        >
          <MessageCircle className="h-4 w-4" /> <span className="hidden lg:inline">Balão</span>
        </button>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Modo de leitura">
          <button
            type="button"
            aria-pressed={mode === "vertical"}
            aria-label="Leitura vertical"
            title="Vertical"
            onClick={() => changeMode("vertical")}
            className={`inline-flex min-h-11 items-center gap-1.5 rounded-full px-2.5 py-2 text-xs font-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer ${mode === "vertical" ? "bg-orange-600 text-white" : "bg-white/10 hover:bg-white/20"}`}
          >
            <Rows3 className="h-4 w-4" /> <span className="hidden lg:inline">Vertical</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === "horizontal"}
            aria-label="Leitura horizontal, virando a folha"
            title="Horizontal"
            onClick={() => changeMode("horizontal")}
            className={`inline-flex min-h-11 items-center gap-1.5 rounded-full px-2.5 py-2 text-xs font-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer ${mode === "horizontal" ? "bg-orange-600 text-white" : "bg-white/10 hover:bg-white/20"}`}
          >
            <Columns3 className="h-4 w-4" /> <span className="hidden lg:inline">Horizontal</span>
          </button>
          {balloonMode && (
            <button
              type="button"
              aria-label="Reorganizar ordem dos balões"
              title="Reorganizar balões"
              disabled={balloons.length === 0}
              onClick={() => { setBalloonFocus(false); setBalloonReorder(true); showControls(); }}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-2 text-xs font-black enabled:hover:bg-white/20 disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
            >
              <ListOrdered className="h-4 w-4" /> <span className="hidden lg:inline">Reorganizar</span>
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1" aria-label="Zoom do leitor">
          <button type="button" aria-label="Diminuir zoom" onClick={() => { zoomBy(-0.25); showControls(); }} className="rounded-full bg-white/10 p-2.5 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
            <Minus className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Voltar zoom para 100%" onClick={() => { zoomBy(1 - effectiveZoom()); showControls(); }} className="hidden min-w-14 rounded-full bg-white/10 px-2 py-2 text-xs font-black hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer sm:block">
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" aria-label="Aumentar zoom" onClick={() => { zoomBy(0.25); showControls(); }} className="rounded-full bg-white/10 p-2.5 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
            <Plus className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Fechar leitor" onClick={onClose} className="rounded-full bg-white/10 p-2.5 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div
        ref={scrollRef}
        tabIndex={0}
        aria-label={mode === "horizontal"
          ? "Página do capítulo. Deslize para o lado, toque nas bordas ou use as setas para virar a folha."
          : "Páginas do capítulo. Use as setas ou PageDown para rolar."}
        // overflow-anchor desligado: a âncora automática do browser
        // reajustava o scroll quando as páginas cresciam no zoom e
        // brigava com o foco da pinça, pulando pra pontos dela.
        className={`relative min-h-0 flex-1 overscroll-contain [overflow-anchor:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-orange-400 ${
          mode === "horizontal" ? "pi-hq-leaf-stage" : ""
        } ${mode === "horizontal" && zoom <= 1 ? "overflow-hidden" : "overflow-auto"}`}
        style={{ touchAction: mode === "horizontal" && zoom <= 1 ? "none" : "pan-x pan-y" }}
        onPointerDown={(event) => {
          if (balloonMode || mode !== "horizontal" || zoom > 1 || event.pointerType === "mouse" && event.button !== 0) return;
          swipeRef.current = { x: event.clientX, y: event.clientY, at: Date.now(), pointerId: event.pointerId };
        }}
        onPointerMove={(event) => {
          const swipe = swipeRef.current;
          if (!swipe || swipe.pointerId !== event.pointerId) return;
          const dx = event.clientX - swipe.x;
          const dy = event.clientY - swipe.y;
          if (Math.abs(dx) > Math.abs(dy)) setDragX(Math.max(-160, Math.min(160, dx)));
        }}
        onPointerUp={(event) => {
          const swipe = swipeRef.current;
          swipeRef.current = null;
          if (!swipe || swipe.pointerId !== event.pointerId) return;
          const dx = event.clientX - swipe.x;
          const dy = event.clientY - swipe.y;
          const elapsed = Math.max(1, Date.now() - swipe.at);
          setDragX(0);
          if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4 || Math.abs(dx) > 24 && Math.abs(dx) / elapsed > 0.35 && Math.abs(dx) > Math.abs(dy) * 1.4) {
            suppressClickUntilRef.current = Date.now() + 350;
            goToPage(currentPageRef.current + (dx < 0 ? 1 : -1));
          }
        }}
        onPointerCancel={() => { swipeRef.current = null; setDragX(0); }}
        onClick={(event) => {
          if (Date.now() < suppressClickUntilRef.current) return;
          if ((event.target as HTMLElement).closest("button")) return;
          handleTap(event.clientX, event.clientY);
        }}
        onTouchStart={(event) => {
          if (event.touches.length === 1) {
            touchStartRef.current = { x: event.touches[0].clientX, y: event.touches[0].clientY, at: Date.now() };
          }
        }}
        onTouchEnd={(event) => {
          // Clique sintético do toque não pode contar o toque de novo.
          suppressClickUntilRef.current = Date.now() + 350;
          if (event.changedTouches.length !== 1 || event.touches.length !== 0) return;
          const touch = event.changedTouches[0];
          const start = touchStartRef.current;
          touchStartRef.current = null;
          if (start && (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 14 || Date.now() - start.at > 500)) return;
          if ((event.target as HTMLElement).closest("button")) return;
          handleTap(touch.clientX, touch.clientY);
        }}
      >
        {mode === "horizontal" ? (
          <div
            className="box-border h-full px-2 sm:px-6"
            style={{
              transform: dragX ? `translateX(${dragX}px) rotateY(${dragX / 14}deg)` : undefined,
              paddingTop: `calc(5.5rem + ${readerTopInset})`,
              paddingBottom: "calc(5.5rem + var(--pi-safe-bottom, 0px))",
            }}
          >
            {renderPage(currentPage, true)}
          </div>
        ) : (
          <div
            ref={contentRef}
            className="mx-auto flex flex-col items-center"
            style={{
              width: `min(${zoom * 100}%, ${zoom * 920}px)`,
              paddingTop: `calc(5.5rem + ${readerTopInset})`,
              paddingBottom: "calc(5.5rem + var(--pi-safe-bottom, 0px))",
            }}
          >
            {pages.map((_, index) => renderPage(index, false))}
          </div>
        )}
        {mode === "horizontal" && zoom <= 1 && !balloonMode && (
          <>
            <button
              type="button"
              aria-label="Página anterior"
              disabled={currentPage <= 0}
              onClick={() => { if (Date.now() >= suppressClickUntilRef.current) goToPage(currentPage - 1); }}
              className="absolute inset-y-0 left-0 z-10 flex w-[18%] items-center justify-start pl-2 opacity-0 transition focus-visible:opacity-100 focus-visible:outline-none disabled:pointer-events-none cursor-pointer"
            >
              <span className="rounded-full bg-black/70 p-2"><ChevronLeft className="h-6 w-6" /></span>
            </button>
            <button
              type="button"
              aria-label="Próxima página"
              disabled={currentPage >= pageCount - 1}
              onClick={() => { if (Date.now() >= suppressClickUntilRef.current) goToPage(currentPage + 1); }}
              className="absolute inset-y-0 right-0 z-10 flex w-[18%] items-center justify-end pr-2 opacity-0 transition focus-visible:opacity-100 focus-visible:outline-none disabled:pointer-events-none cursor-pointer"
            >
              <span className="rounded-full bg-black/70 p-2"><ChevronRight className="h-6 w-6" /></span>
            </button>
          </>
        )}
      </div>

      {balloonMode && !balloonFocus && !balloonReorder && (
        <div className="pointer-events-none absolute inset-x-0 bottom-24 z-20 flex justify-center px-3" role="group" aria-label="Modo balão">
          <div className="flex max-w-full flex-wrap items-center justify-center gap-2 rounded-full bg-black/88 px-3 py-2 shadow-2xl ring-1 ring-white/15 backdrop-blur">
            <span className="text-xs font-black text-white" aria-live="polite">
              {balloonScanning
                ? "Procurando balões…"
                : balloons.length > 0
                  ? `${balloons.length} balões · direita avança · esquerda volta · meio fecha`
                  : "Direita avança · esquerda volta · meio fecha"}
            </span>
          </div>
        </div>
      )}

      <footer
        className={`absolute inset-x-0 bottom-0 z-20 border-t border-white/10 bg-black/90 px-3 pt-2 backdrop-blur transition duration-300 motion-reduce:transition-none sm:px-5 ${controlsClass} ${controlsVisible ? "" : "translate-y-3"}`}
        style={{
          paddingBottom: "calc(var(--pi-safe-bottom, 0px) + 0.5rem)",
          paddingLeft: "calc(var(--pi-safe-left, 0px) + 0.75rem)",
          paddingRight: "calc(var(--pi-safe-right, 0px) + 0.75rem)",
        }}
      >
        <div className="mb-2 h-1 w-full overflow-hidden rounded-full bg-white/10" aria-hidden="true">
          <div
            className="h-full rounded-full bg-orange-500 transition-[width] duration-300 motion-reduce:transition-none"
            style={{ width: `${pageCount ? ((currentPage + 1) / pageCount) * 100 : 0}%` }}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            disabled={session.ticket.previousChapterId == null || session.ticket.previousChapterId === "" || openingChapter}
            onClick={() => session.ticket.previousChapterId != null && session.ticket.previousChapterId !== "" && onOpenChapter(session.ticket.previousChapterId)}
            className="inline-flex min-h-11 items-center gap-1 rounded-full bg-white/10 px-3 py-2 text-sm font-bold enabled:hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
          >
            <ChevronLeft className="h-5 w-5" /> Anterior
          </button>
          <span className="flex items-center gap-1 text-xs font-bold text-neutral-400" aria-live="polite">
            {mode === "horizontal" && (
              <button type="button" aria-label="Página anterior" disabled={currentPage <= 0} onClick={() => goToPage(currentPage - 1)} className="rounded-full bg-white/10 p-2 disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
                <ChevronLeft className="h-4 w-4" />
              </button>
            )}
            {openingChapter ? "Abrindo capítulo…" : `${pageCount ? currentPage + 1 : 0} / ${pageCount}`}
            {mode === "horizontal" && (
              <button type="button" aria-label="Próxima página" disabled={currentPage >= pageCount - 1} onClick={() => goToPage(currentPage + 1)} className="rounded-full bg-white/10 p-2 disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
                <ChevronRight className="h-4 w-4" />
              </button>
            )}
          </span>
          <button
            type="button"
            disabled={session.ticket.nextChapterId == null || session.ticket.nextChapterId === "" || openingChapter}
            onClick={() => session.ticket.nextChapterId != null && session.ticket.nextChapterId !== "" && onOpenChapter(session.ticket.nextChapterId)}
            className="inline-flex min-h-11 items-center gap-1 rounded-full bg-orange-600 px-3 py-2 text-sm font-bold enabled:hover:bg-orange-500 disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 cursor-pointer"
          >
            Próximo <ChevronRight className="h-5 w-5" />
          </button>
        </div>
      </footer>

      {balloonMode && balloonFocus && !balloonReorder && pages[currentPage] && (
        <HqBalloonFocus
          src={pages[currentPage]}
          balloons={balloons}
          index={Math.min(balloonIndex, Math.max(0, balloons.length - 1))}
          page={currentPage}
          pageCount={pageCount}
          scanning={balloonScanning}
          onPrev={prevBalloon}
          onNext={nextBalloon}
          onClose={() => setBalloonFocus(false)}
        />
      )}
      {balloonMode && balloonReorder && pages[currentPage] && (
        <HqBalloonReorder
          src={pages[currentPage]}
          balloons={balloons}
          index={balloonIndex}
          onSelect={(itemIndex) => setBalloonIndex(itemIndex)}
          onMove={(from, to) => {
            const next = moveBalloon(balloons, from, to);
            persistBalloons(currentPage, next);
            setBalloons(next);
            setBalloonIndex(to);
          }}
          onRemove={(itemIndex) => {
            const next = balloons.filter((_, pos) => pos !== itemIndex);
            persistBalloons(currentPage, next);
            setBalloons(next);
            setBalloonIndex(Math.max(0, Math.min(balloonIndex, next.length - 1)));
          }}
          onClose={() => setBalloonReorder(false)}
        />
      )}
    </div>
  );
}

export function ComicsPage({
  profileId,
  isKids,
  onBack,
  onReaderOpenChange,
}: {
  profileId: string;
  isKids: boolean;
  onBack?: () => void;
  onReaderOpenChange?: (open: boolean) => void;
}) {
  // O card Plus é só a oferta pós-teste/403: clicar em ler NÃO passa
  // mais por gate local — o servidor decide (Plus/vitalício direto,
  // teste geral no mesmo relógio, janela HQ única do cliente
  // existente) e o 403 dele abre este card.
  const { gateModal, openOffer } = usePlusFeatureGate({
    ariaLabel: "Leitura de quadrinhos e mangás exclusiva do Plano Plus",
    titlePrefix: "Ler quadrinhos e mangás é do",
    description: (
      <>
        Seu teste de leitura acabou ou já foi usado. Para continuar lendo os capítulos
        aqui no Play Infinity, você precisa do{" "}
        <strong className="text-zinc-200">Plano Plus ou vitalício</strong>.
      </>
    ),
    perk: "Plus também libera downloads, um 2º perfil e 2 telas em perfis diferentes",
    icon: "book",
  });

  const [uid, setUid] = useState<string | null>(() => auth.currentUser?.uid ?? null);
  const [section, setSection] = useState<HqSection>("comics");
  const [home, setHome] = useState<HqHomeResponse | null>(null);
  const [homeLoading, setHomeLoading] = useState(true);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [boysGuide, setBoysGuide] = useState<HqCollection | null>(null);
  const [activeTab, setActiveTab] = useState<PublisherTab>("marvel");
  const [publisherStates, setPublisherStates] = useState<Record<PublisherTab, PublisherState>>({
    marvel: emptyPublisherState(),
    dc: emptyPublisherState(),
  });
  const [query, setQuery] = useState("");
  const [searchItems, setSearchItems] = useState<HqItem[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchNonce, setSearchNonce] = useState(0);
  // Mangás: home e busca próprias (endpoint separado, sem editoras).
  const [mangaHome, setMangaHome] = useState<MangaHomeResponse | null>(null);
  const [mangaHomeLoading, setMangaHomeLoading] = useState(false);
  const [mangaHomeError, setMangaHomeError] = useState<string | null>(null);
  const [mangaQuery, setMangaQuery] = useState("");
  const [mangaSearchItems, setMangaSearchItems] = useState<HqItem[] | null>(null);
  const [mangaSearchLoading, setMangaSearchLoading] = useState(false);
  const [mangaSearchError, setMangaSearchError] = useState<string | null>(null);
  const [mangaSearchNonce, setMangaSearchNonce] = useState(0);
  const [selectedSeries, setSelectedSeries] = useState<HqSeries | null>(null);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [reader, setReader] = useState<ReaderSession | null>(null);
  const onReaderOpenChangeRef = useRef(onReaderOpenChange);
  onReaderOpenChangeRef.current = onReaderOpenChange;
  // Nav global some enquanto lê (o overlay sozinho perdia pro stacking
  // context da página); fechar/desmontar restaura. Toque só traz os
  // controles do próprio leitor, nunca a navbar por cima da folha.
  useEffect(() => {
    onReaderOpenChangeRef.current?.(Boolean(reader));
  }, [reader]);
  useEffect(() => () => onReaderOpenChangeRef.current?.(false), []);
  const [openingChapterId, setOpeningChapterId] = useState<string | null>(null);
  const openingChapter = openingChapterId !== null;
  const [confirmRemove, setConfirmRemove] = useState<
    { type: "one"; entry: HqProgressEntry } | { type: "all" } | null
  >(null);
  const [readerNotice, setReaderNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<HqProgressStore>({});
  const [trialStatus, setTrialStatus] = useState<HqTrialStatus | null>(null);
  const [trialBusy, setTrialBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const trialSeqRef = useRef(0);

  const homeSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const detailLoadingRef = useRef<string | null>(null);
  const searchSeqRef = useRef(0);
  const mangaHomeSeqRef = useRef(0);
  const mangaSearchSeqRef = useRef(0);
  const publisherSeqRef = useRef<Record<PublisherTab, number>>({ marvel: 0, dc: 0 });
  const publisherInflightRef = useRef<Set<PublisherTab>>(new Set());
  const scopeRef = useRef({ uid, profileId });
  const firstScopeRef = useRef(true);

  useEffect(() => onAuthStateChanged(auth, (user) => setUid(user?.uid ?? null)), []);

  const switchSection = useCallback((next: HqSection) => {
    setSection((current) => {
      if (current !== next) {
        setSelectedSeries(null);
        setDetailError(null);
        setReaderNotice(null);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (isKids) {
      setReader(null);
      setSelectedSeries(null);
      return;
    }
    try {
      setProgress(readHqProgress(window.localStorage, uid, profileId));
    } catch {
      setProgress({});
    }
    if (!uid) return;
    // Continuar lendo sincronizado: baixa/mescla o da nuvem (cache
    // de 10min no serviço; quota estourada = local vale) e relê.
    let cancelled = false;
    void fetchHqProgressFromCloud(uid, profileId).then(() => {
      if (cancelled) return;
      try {
        setProgress(readHqProgress(window.localStorage, uid, profileId));
      } catch {}
    });
    // Progresso feito em outro aparelho (snapshot do App) entra sem
    // reabrir a página.
    const onRemoteProgress = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.uid !== uid || detail?.profileId !== profileId) return;
      try {
        setProgress(readHqProgress(window.localStorage, uid, profileId));
      } catch {}
    };
    window.addEventListener(HQ_PROGRESS_UPDATED_EVENT, onRemoteProgress);
    return () => {
      cancelled = true;
      window.removeEventListener(HQ_PROGRESS_UPDATED_EVENT, onRemoteProgress);
      // Sair de Quadrinhos não espera o throttle de 15s do push.
      void flushHqProgressCloud(uid, profileId);
    };
  }, [isKids, profileId, uid]);

  useEffect(() => {
    if (firstScopeRef.current) {
      firstScopeRef.current = false;
      scopeRef.current = { uid, profileId };
      return;
    }
    if (scopeRef.current.uid !== uid || scopeRef.current.profileId !== profileId) {
      scopeRef.current = { uid, profileId };
      // Leitura aberta não atravessa troca de conta/perfil.
      setReader(null);
      setReaderNotice(null);
    }
  }, [profileId, uid]);

  // Estado do teste vem do servidor (nunca ativa): banner só promete
  // o que a conta realmente tem. Falha = sem banner; clicar num
  // capítulo continua decidindo no servidor.
  const loadTrialStatus = useCallback(async () => {
    if (isKids) return;
    const user = auth.currentUser;
    if (!user) {
      setTrialStatus(null);
      return;
    }
    const seq = ++trialSeqRef.current;
    try {
      const token = await user.getIdToken();
      const data = await fetchHq<HqTrialStatus & { success: true }>("/api/hq/trial/status", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (seq !== trialSeqRef.current || auth.currentUser?.uid !== user.uid) return;
      setTrialStatus(data);
    } catch {
      if (seq === trialSeqRef.current) setTrialStatus(null);
    }
  }, [isKids]);

  useEffect(() => {
    setTrialStatus(null);
    void loadTrialStatus();
  }, [loadTrialStatus, uid]);

  // Contagem do banner enquanto a janela/teste está ativo.
  useEffect(() => {
    if (!trialStatus?.accessUntil) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [trialStatus?.accessUntil]);

  // Janela acabou na vitrine: banner vira "teste usado" sozinho,
  // sem prometer tempo que não existe mais.
  useEffect(() => {
    if (trialStatus?.accessUntil && nowMs >= trialStatus.accessUntil) {
      void loadTrialStatus();
    }
  }, [loadTrialStatus, nowMs, trialStatus?.accessUntil]);

  const activateHqTrial = useCallback(async () => {
    if (isKids || trialBusy) return;
    const user = auth.currentUser;
    if (!user) return;
    setTrialBusy(true);
    setReaderNotice(null);
    try {
      const token = await user.getIdToken();
      const data = await fetchHq<HqTrialStatus & { success: true }>("/api/hq/trial/activate", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{}",
      });
      if (auth.currentUser?.uid !== user.uid) return;
      setTrialStatus(data);
      if (data.activatedNow && data.accessUntil) {
        setReaderNotice(`Teste de 30 minutos ativado: leia até às ${formatClock(data.accessUntil)}. Escolha um capítulo!`);
      }
    } catch (error) {
      setReaderNotice(error instanceof Error ? error.message : "Não consegui ativar o teste agora.");
    } finally {
      setTrialBusy(false);
    }
  }, [isKids, trialBusy]);

  const activateGeneralTrial = useCallback(async () => {
    if (isKids || trialBusy) return;
    setTrialBusy(true);
    setReaderNotice(null);
    try {
      // Teste GERAL (o mesmo dos filmes), não janela HQ isolada: os
      // quadrinhos leem dentro desse relógio.
      const ok = await startTrial();
      if (!ok) {
        setReaderNotice("Não consegui ativar seu teste de 30 minutos agora. Tente de novo em instantes.");
      }
      await loadTrialStatus();
    } finally {
      setTrialBusy(false);
    }
  }, [isKids, loadTrialStatus, trialBusy]);

  const loadHome = useCallback(async () => {
    if (isKids) return;
    const seq = ++homeSeqRef.current;
    setHomeLoading(true);
    setHomeError(null);
    try {
      const data = await fetchHq<HqHomeResponse>("/api/hq/home");
      if (seq !== homeSeqRef.current) return;
      setHome({
        success: true,
        recent: dedupeItems(asArray<HqItem>(data.recent)),
        mostViewed: dedupeItems(asArray<HqItem>(data.mostViewed)),
        publishers: asArray<HqPublisher>(data.publishers),
        stale: data.stale === true,
      });
    } catch (error) {
      if (seq !== homeSeqRef.current) return;
      setHomeError(error instanceof Error ? error.message : "Não consegui carregar os quadrinhos agora.");
    } finally {
      if (seq === homeSeqRef.current) setHomeLoading(false);
    }
  }, [isKids]);

  useEffect(() => {
    void loadHome();
  }, [loadHome]);

  // Guia de ordem de leitura The Boys: spin-off enviado pelo admin
  // (biblioteca própria) entra clicável; sem fonte aparece nomeado.
  useEffect(() => {
    if (isKids) return;
    let cancelled = false;
    fetchHq<{ success: true; collection: HqCollection }>("/api/hq/collection/the-boys")
      .then((data) => {
        if (!cancelled && data.collection) setBoysGuide(data.collection);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isKids]);

  const loadMangaHome = useCallback(async () => {
    if (isKids) return;
    const seq = ++mangaHomeSeqRef.current;
    setMangaHomeLoading(true);
    setMangaHomeError(null);
    try {
      const data = await fetchHq<MangaHomeResponse>("/api/hq/manga/home");
      if (seq !== mangaHomeSeqRef.current) return;
      setMangaHome({
        success: true,
        recent: dedupeItems(asArray<HqItem>(data.recent)),
        popular: dedupeItems(asArray<HqItem>(data.popular)),
        stale: data.stale === true,
      });
    } catch (error) {
      if (seq !== mangaHomeSeqRef.current) return;
      setMangaHomeError(error instanceof Error ? error.message : "Não consegui carregar os mangás agora.");
    } finally {
      if (seq === mangaHomeSeqRef.current) setMangaHomeLoading(false);
    }
  }, [isKids]);

  useEffect(() => {
    if (isKids || section !== "manga" || mangaHome || mangaHomeLoading || mangaHomeError) return;
    void loadMangaHome();
  }, [isKids, loadMangaHome, mangaHome, mangaHomeError, mangaHomeLoading, section]);

  const loadPublisher = useCallback(async (tab: PublisherTab, append: boolean) => {
    if (isKids || publisherInflightRef.current.has(tab)) return;
    const current = publisherStates[tab];
    if (append && (current.loading || current.loadingMore || current.items.length >= current.total)) return;
    const offset = append ? current.items.length : 0;
    const seq = ++publisherSeqRef.current[tab];
    publisherInflightRef.current.add(tab);
    setPublisherStates((state) => ({
      ...state,
      [tab]: {
        ...state[tab],
        loading: !append,
        loadingMore: append,
        error: null,
      },
    }));
    try {
      const data = await fetchHq<{ success: true; publisher: HqPublisher; items: HqItem[]; total: number }>(
        `/api/hq/publisher/${PUBLISHER_IDS[tab]}?offset=${offset}&limit=${PAGE_LIMIT}`,
      );
      if (seq !== publisherSeqRef.current[tab]) return;
      const incoming = asArray<HqItem>(data.items);
      setPublisherStates((state) => ({
        ...state,
        [tab]: {
          items: dedupeItems(append ? [...state[tab].items, ...incoming] : incoming),
          total: Number(data.total) || incoming.length,
          loading: false,
          loadingMore: false,
          error: null,
          loaded: true,
        },
      }));
    } catch (error) {
      if (seq !== publisherSeqRef.current[tab]) return;
      setPublisherStates((state) => ({
        ...state,
        [tab]: {
          ...state[tab],
          loading: false,
          loadingMore: false,
          loaded: true,
          error: error instanceof Error ? error.message : "Não consegui carregar esta editora agora.",
        },
      }));
    } finally {
      publisherInflightRef.current.delete(tab);
    }
  }, [isKids, publisherStates]);

  // Editora ativa em paralelo com a home (ids conhecidos 3/1): a grade
  // Marvel não espera mais a home responder pra começar a buscar.
  useEffect(() => {
    if (isKids || section !== "comics" || publisherStates[activeTab].loaded || publisherStates[activeTab].loading) return;
    void loadPublisher(activeTab, false);
  }, [activeTab, isKids, loadPublisher, publisherStates, section]);

  useEffect(() => {
    if (isKids || section !== "comics") return;
    const term = query.trim();
    const seq = ++searchSeqRef.current;
    if (term.length < 2) {
      setSearchItems(null);
      setSearchLoading(false);
      setSearchError(null);
      return;
    }
    setSearchLoading(true);
    setSearchError(null);
    const timer = window.setTimeout(async () => {
      try {
        const data = await fetchHq<{ success: true; items: HqItem[] }>(
          `/api/hq/search?q=${encodeURIComponent(term)}`,
        );
        if (seq !== searchSeqRef.current) return;
        setSearchItems(dedupeItems(asArray<HqItem>(data.items)));
      } catch (error) {
        if (seq !== searchSeqRef.current) return;
        setSearchItems([]);
        setSearchError(error instanceof Error ? error.message : "Não consegui buscar agora.");
      } finally {
        if (seq === searchSeqRef.current) setSearchLoading(false);
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [isKids, query, searchNonce, section]);

  useEffect(() => {
    if (isKids || section !== "manga") return;
    const term = mangaQuery.trim();
    const seq = ++mangaSearchSeqRef.current;
    if (term.length < 2) {
      setMangaSearchItems(null);
      setMangaSearchLoading(false);
      setMangaSearchError(null);
      return;
    }
    setMangaSearchLoading(true);
    setMangaSearchError(null);
    const timer = window.setTimeout(async () => {
      try {
        const data = await fetchHq<{ success: true; items: HqItem[] }>(
          `/api/hq/manga/search?q=${encodeURIComponent(term)}`,
        );
        if (seq !== mangaSearchSeqRef.current) return;
        setMangaSearchItems(dedupeItems(asArray<HqItem>(data.items)));
      } catch (error) {
        if (seq !== mangaSearchSeqRef.current) return;
        setMangaSearchItems([]);
        setMangaSearchError(error instanceof Error ? error.message : "Não consegui buscar mangás agora.");
      } finally {
        if (seq === mangaSearchSeqRef.current) setMangaSearchLoading(false);
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [isKids, mangaQuery, mangaSearchNonce, section]);

  const openSeries = useCallback(async (item: HqItem) => {
    if (isKids) return;
    // Clique repetido na mesma série enquanto carrega não dispara
    // outra requisição (era uma fileira de 502 no console quando o
    // upstream caía); série diferente continua podendo abrir.
    if (detailLoadingRef.current === String(item.id)) return;
    detailLoadingRef.current = String(item.id);
    const seq = ++detailSeqRef.current;
    setDetailLoadingId(String(item.id));
    setDetailError(null);
    setReaderNotice(null);
    try {
      const nameHint = item.name ? `?name=${encodeURIComponent(item.name.slice(0, 160))}` : "";
      const data = await fetchHq<{ success: true; series: HqSeries }>(
        `/api/hq/series/${encodeURIComponent(String(item.id))}${nameHint}`,
      );
      if (seq !== detailSeqRef.current) return;
      if (!data.series) throw new HqApiError("Esta série não foi encontrada.", 404);
      setSelectedSeries({
        ...item,
        ...data.series,
        chapters: asArray<HqChapterSummary>(data.series.chapters),
      });
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (error) {
      if (seq !== detailSeqRef.current) return;
      setDetailError(
        error instanceof HqApiError && error.status === 404
          ? "Esta série saiu do catálogo ou não foi encontrada."
          : error instanceof Error
            ? error.message
            : "Não consegui abrir esta série agora.",
      );
    } finally {
      if (detailLoadingRef.current === String(item.id)) detailLoadingRef.current = null;
      if (seq === detailSeqRef.current) setDetailLoadingId(null);
    }
  }, [isKids]);

  const requestChapter = useCallback(async (chapterId: HqId, coverUrl?: string, fallback?: { seriesId?: HqId; seriesName?: string; kind?: HqKind }) => {
    if (isKids || openingChapterId !== null) return;
    const capturedUid = auth.currentUser?.uid ?? null;
    const capturedProfileId = profileId;
    // Spinner só no item clicado: guarda o id, não um booleano global
    // (o booleano acendia o spinner em todos os cards/capítulos).
    setOpeningChapterId(String(chapterId));
    setReaderNotice(null);
    try {
      const user = auth.currentUser;
      if (!user) {
        throw new HqApiError("Entre na sua conta para ler este capítulo.", 401);
      }
      const token = await user.getIdToken();
      const data = await fetchHq<HqTicketResponse>(
        `/api/hq/chapter/${encodeURIComponent(String(chapterId))}/ticket`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        },
      );
      const pages = asArray<string>(data.chapter?.pages).filter(Boolean);
      if (!data.chapter || pages.length === 0) {
        throw new HqApiError("Este capítulo está sem páginas legíveis no momento.", 503);
      }
      if ((auth.currentUser?.uid ?? null) !== capturedUid || scopeRef.current.profileId !== capturedProfileId) {
        return;
      }
      let stored: HqProgressStore = {};
      try {
        stored = readHqProgress(window.localStorage, capturedUid, capturedProfileId);
      } catch {
        stored = {};
      }
      const seriesId = data.chapter.seriesId ?? fallback?.seriesId ?? data.chapter.id;
      const seriesName = data.chapter.seriesName || fallback?.seriesName || "Leitura";
      const saved = stored[String(seriesId)];
      const initialPage = saved?.chapterId === String(data.chapter.id) && !saved.completed
        ? saved.page
        : 0;
      setProgress(stored);
      // Kind resolvido uma vez: ticket/fallback mandam; provider de
      // mangá conhecido decide mesmo fora da seção de origem; jon sem
      // kind é ambíguo pelo prefixo, então vale a seção de origem.
      const resolvedKind = data.chapter.kind ?? fallback?.kind ??
        (isMangaRef({ provider: data.chapter.provider }) ? "manga"
          : data.chapter.provider === "hqnow" ? "comics"
          : String(seriesId).startsWith("local:manga:") ? "manga"
          : String(seriesId).startsWith("local:") ? "comics"
          : section);
      setReader({
        kind: resolvedKind,
        ticket: { ...data, chapter: { ...data.chapter, kind: resolvedKind, seriesId, seriesName, pages, pageCount: pages.length } },
        coverUrl,
        uid: capturedUid,
        profileId: capturedProfileId,
        initialPage,
        accessUntil: data.access?.accessUntil ?? null,
        accessKind: data.access?.kind ?? null,
      });
      if (data.access?.activatedNow && data.access.accessUntil) {
        setReaderNotice(
          `Teste de 30 minutos ativado: leia até às ${formatClock(data.access.accessUntil)}. Depois, a leitura é do Plano Plus ou vitalício.`,
        );
      }
      void loadTrialStatus();
    } catch (error) {
      if (error instanceof HqApiError && error.status === 403) {
        // Servidor negou (teste usado/expirado/desligado): leitor
        // fecha e o card Plus pergunta se quer assinar. Pessoa nova
        // com teste geral disponível não vê card Plus: o banner
        // oferece ativar o teste geral, sem janela HQ isolada.
        setReader(null);
        void loadTrialStatus();
        if (error.code === "HQ_GENERAL_TRIAL_AVAILABLE") {
          setReaderNotice(error.message);
        } else {
          openOffer();
          setReaderNotice(error.message || "A leitura deste capítulo é exclusiva do Plano Plus ou vitalício.");
        }
      } else if (error instanceof HqApiError && error.status === 401) {
        setReaderNotice("Sua sessão expirou ou você não está logado. Entre de novo para ler.");
      } else if (error instanceof HqApiError && error.status === 404) {
        setReaderNotice("Este capítulo não foi encontrado ou saiu do catálogo.");
      } else if (error instanceof HqApiError && error.status === 503) {
        setReaderNotice(error.message || "A leitura está temporariamente indisponível. Tente de novo em instantes.");
      } else {
        setReaderNotice(error instanceof Error ? error.message : "Não consegui abrir este capítulo agora.");
      }
    } finally {
      setOpeningChapterId(null);
    }
  }, [isKids, loadTrialStatus, openOffer, openingChapterId, profileId, section]);

  const openChapter = useCallback((chapterId: HqId, coverUrl?: string, fallback?: { seriesId?: HqId; seriesName?: string; kind?: HqKind }) => {
    if (isKids) return;
    // Sem gate local: clicar em ler é o gatilho — o servidor libera
    // Plus/teste geral, ativa a janela única do cliente existente ou
    // responde 403 (card Plus). Kids nunca chega aqui.
    void requestChapter(chapterId, coverUrl, fallback);
  }, [isKids, requestChapter]);

  // Fim da janela/teste com o leitor aberto: fecha na hora (ticket
  // também vence no servidor) e o card Plus pergunta se quer assinar.
  const readerAccessUntil = reader?.accessUntil ?? null;
  const readerAccessKind = reader?.accessKind ?? null;
  useEffect(() => {
    if (!readerAccessUntil) return;
    const delay = readerAccessUntil - Date.now();
    const expire = () => {
      setReader(null);
      openOffer();
      setReaderNotice(
        readerAccessKind === "general-trial"
          ? "Seu teste grátis de 30 minutos acabou. Para continuar lendo, assine o Plano Plus ou vitalício."
          : "Seu teste de 30 minutos de leitura acabou. Para continuar lendo, assine o Plano Plus ou vitalício.",
      );
      void loadTrialStatus();
    };
    if (delay <= 0) {
      expire();
      return;
    }
    const timer = window.setTimeout(expire, delay);
    return () => window.clearTimeout(timer);
  }, [loadTrialStatus, openOffer, readerAccessKind, readerAccessUntil]);

  const saveReaderProgress = useCallback((page: number, pageCount: number) => {
    if (!reader || pageCount <= 0) return;
    if (reader.uid !== uid || reader.profileId !== profileId) return;
    const { chapter } = reader.ticket;
    const entry: HqProgressEntry = {
      seriesId: String(chapter.seriesId),
      kind: chapter.kind ?? reader.kind ?? (isMangaRef({ id: chapter.seriesId ?? undefined, provider: chapter.provider, kind: chapter.kind }) ? "manga" : "comics"),
      seriesName: chapter.seriesName || "Leitura",
      coverUrl: reader.coverUrl,
      chapterId: String(chapter.id),
      chapterName: chapterLabel(chapter),
      chapterNumber: chapter.number,
      page,
      pageCount,
      updatedAt: Date.now(),
      completed: page >= pageCount - 1,
    };
    try {
      setProgress(upsertHqProgress(window.localStorage, reader.uid, reader.profileId, entry));
      // Sync nuvem com throttle (15s): virar página não vira escrita
      // por página no Firestore.
      markHqProgressDirty(reader.uid, reader.profileId);
    } catch {
      // Sem storage, a leitura segue; só não guarda o progresso.
    }
  }, [profileId, reader, uid]);

  const continueReading = useMemo(
    () => listHqContinueReading(progress).filter((entry) => sectionOfEntry(entry) === section),
    [progress, section],
  );

  const applyConfirmRemove = useCallback(() => {
    if (!confirmRemove) return;
    try {
      setProgress(
        confirmRemove.type === "one"
          ? removeHqProgress(window.localStorage, uid, profileId, confirmRemove.entry.seriesId)
          : clearHqProgress(
              window.localStorage,
              uid,
              profileId,
              (entry) => sectionOfEntry(entry) === section,
            ),
      );
      // Remoção atravessa aparelhos (tombstone) sem esperar throttle.
      markHqProgressDirty(uid, profileId, { immediate: true });
    } catch {
      // Sem storage, nada a remover neste aparelho.
    }
    setConfirmRemove(null);
  }, [confirmRemove, profileId, section, uid]);
  const publisherState = publisherStates[activeTab];
  const activePublisher: HqPublisher = {
    id: PUBLISHER_IDS[activeTab],
    name: PUBLISHER_NAMES[activeTab],
  };
  const searching = section === "manga" ? mangaQuery.trim().length >= 2 : query.trim().length >= 2;
  const isMangaSection = section === "manga";
  const activeQuery = isMangaSection ? mangaQuery : query;
  const setActiveQuery = isMangaSection ? setMangaQuery : setQuery;
  const activeSearchItems = isMangaSection ? mangaSearchItems : searchItems;
  const activeSearchLoading = isMangaSection ? mangaSearchLoading : searchLoading;
  const activeSearchError = isMangaSection ? mangaSearchError : searchError;
  const retryActiveSearch = () =>
    isMangaSection ? setMangaSearchNonce((v) => v + 1) : setSearchNonce((v) => v + 1);

  // Defesa em profundidade: App esconde/redirect, mas a página em si
  // nunca busca nem mostra HQ no perfil Kids.
  if (isKids) return null;

  return (
    <main
      className="relative z-20 flex-1 bg-[#0a0a0a] px-4 pb-32 pt-[calc(var(--pi-safe-top,0px)+5.5rem)] text-white sm:px-6 lg:px-10 lg:pb-16 lg:pt-32"
      style={{
        paddingLeft: "calc(var(--pi-safe-left, 0px) + 1rem)",
        paddingRight: "calc(var(--pi-safe-right, 0px) + 1rem)",
      }}
    >
      <div className="mx-auto w-full max-w-7xl">
        {trialStatus && trialStatus.kind !== "plus" && trialStatus.kind !== "vitalicio" && (
          <section
            aria-label="Teste de leitura de quadrinhos e mangás"
            className="mb-8 flex flex-col gap-3 rounded-3xl border border-purple-500/30 bg-purple-500/10 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="text-sm leading-relaxed text-purple-100">
              {trialStatus.kind === "hq-trial-available" && (
                <>Você pode <strong>testar a leitura por 30 minutos, uma vez</strong>. O teste
                começa ao tocar em Quero ver ou ao abrir um capítulo.</>
              )}
              {(trialStatus.kind === "hq-trial" || trialStatus.kind === "general-trial") &&
                trialStatus.accessUntil && (
                  <>Teste ativo até às <strong>{formatClock(trialStatus.accessUntil)}</strong> —
                  restam <strong>{formatRemaining(trialStatus.accessUntil, nowMs)}</strong>.
                  Escolha um capítulo e boa leitura!</>
                )}
              {trialStatus.kind === "general-trial-available" && (
                <>Você ainda tem seu <strong>teste grátis de 30 minutos</strong>: ative ele e leia
                os quadrinhos dentro do mesmo teste.</>
              )}
              {(trialStatus.kind === "hq-trial-used" || trialStatus.kind === "trial-exhausted") && (
                <>Seu teste de leitura já foi usado. A leitura dos capítulos é do{" "}
                <strong>Plano Plus ou vitalício</strong>.</>
              )}
              {trialStatus.kind === "trial-disabled" && (
                <>O teste de leitura está <strong>desligado no momento</strong>. A leitura é
                do Plano Plus ou vitalício.</>
              )}
              {trialStatus.kind === "no-doc" && (
                <>A leitura dos capítulos é do <strong>Plano Plus ou vitalício</strong>.</>
              )}
            </p>
            {trialStatus.kind === "hq-trial-available" && (
              <button
                type="button"
                disabled={trialBusy}
                onClick={() => void activateHqTrial()}
                className="inline-flex min-h-12 shrink-0 items-center justify-center gap-2 rounded-full bg-purple-600 px-6 py-3 text-sm font-black text-white transition hover:bg-purple-500 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-300 cursor-pointer"
              >
                {trialBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <BookOpen className="h-4 w-4" />}
                Quero ver — testar 30 minutos
              </button>
            )}
            {trialStatus.kind === "general-trial-available" && (
              <button
                type="button"
                disabled={trialBusy}
                onClick={() => void activateGeneralTrial()}
                className="inline-flex min-h-12 shrink-0 items-center justify-center gap-2 rounded-full bg-purple-600 px-6 py-3 text-sm font-black text-white transition hover:bg-purple-500 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-300 cursor-pointer"
              >
                {trialBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <BookOpen className="h-4 w-4" />}
                Ativar teste de 30 minutos
              </button>
            )}
            {(trialStatus.kind === "hq-trial-used" ||
              trialStatus.kind === "trial-exhausted" ||
              trialStatus.kind === "trial-disabled") && (
              <button
                type="button"
                onClick={openOffer}
                className="inline-flex min-h-12 shrink-0 items-center justify-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-black text-black transition hover:bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-300 cursor-pointer"
              >
                <Crown className="h-4 w-4" /> Conhecer o Plus
              </button>
            )}
          </section>
        )}
        {selectedSeries ? (
          <section aria-label={`Detalhes de ${selectedSeries.name}`}>
            <button
              type="button"
              onClick={() => setSelectedSeries(null)}
              className="mb-6 inline-flex min-h-11 items-center gap-2 rounded-full bg-white/10 px-4 py-2.5 text-sm font-bold hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
            >
              <ArrowLeft className="h-5 w-5" /> {isMangaRef(selectedSeries) ? "Voltar aos mangás" : "Voltar aos quadrinhos"}
            </button>

            <div className="flex flex-col gap-6 sm:flex-row sm:gap-8">
              <div className="mx-auto w-44 shrink-0 sm:mx-0 sm:w-56">
                <div className="aspect-[2/3] overflow-hidden rounded-3xl border border-white/10 bg-neutral-900 shadow-2xl">
                  <CoverImage src={selectedSeries.coverUrl} alt={`Capa de ${selectedSeries.name}`} iconClassName="h-14 w-14" priority />
                </div>
              </div>
              <div className="min-w-0 flex-1 text-center sm:text-left">
                <p className="text-xs font-black uppercase tracking-[0.2em] text-orange-400">
                  {selectedSeries.publisherName || (isMangaRef(selectedSeries) ? "Mangá" : "Quadrinhos")}
                </p>
                <h1 className="mt-2 break-words text-3xl font-black tracking-tight sm:text-5xl">{selectedSeries.name}</h1>
                {typeof selectedSeries.status === "string" && selectedSeries.status.trim() && (
                  <p className="mt-3 text-sm font-semibold text-neutral-400">{selectedSeries.status}</p>
                )}
                {selectedSeries.synopsis ? (
                  <p className="mx-auto mt-5 max-w-3xl whitespace-pre-line text-sm leading-relaxed text-neutral-300 sm:mx-0 sm:text-base">
                    {selectedSeries.synopsis}
                  </p>
                ) : (
                  <p className="mt-5 text-sm text-neutral-500">Sinopse não informada para esta série.</p>
                )}
                <div className="mt-6 inline-flex items-center gap-2 rounded-full border border-purple-500/30 bg-purple-500/10 px-4 py-2 text-sm font-bold text-purple-200">
                  <Crown className="h-4 w-4" /> Leitura Plus/vitalício — ou no teste de 30 minutos
                </div>
                {selectedSeries.available === false && (
                  <div role="status" className="mt-5 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-left text-sm text-amber-100">
                    Esta série está <strong>indisponível para leitura no momento</strong>. Os capítulos abaixo não serão abertos até o catálogo confirmar páginas legíveis.
                  </div>
                )}
              </div>
            </div>

            {readerNotice && (
              <div role="alert" className="mt-6 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
                {readerNotice}
              </div>
            )}

            <h2 className="mb-4 mt-10 text-2xl font-black">Capítulos</h2>
            {selectedSeries.chapters.length === 0 ? (
              <div className="rounded-3xl border border-white/10 bg-white/5 px-5 py-8 text-center text-sm text-neutral-400">
                Nenhum capítulo listado para esta série no momento.
              </div>
            ) : (
              <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {selectedSeries.chapters.map((chapter) => {
                  const readable = chapter.readable === true && selectedSeries.available !== false;
                  const saved = progress[String(selectedSeries.id)];
                  const isCurrent = saved?.chapterId === String(chapter.id) && !saved.completed;
                  return (
                    <button
                      key={String(chapter.id)}
                      type="button"
                      disabled={!readable || openingChapter}
                      onClick={() => openChapter(chapter.id, selectedSeries.coverUrl, { seriesId: selectedSeries.id, seriesName: selectedSeries.name, kind: chapter.kind ?? selectedSeries.kind })}
                      className="flex min-h-14 w-full min-w-0 max-w-full items-center gap-3 overflow-hidden rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-left transition enabled:hover:border-orange-500/50 enabled:hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                      aria-label={`${chapterLabel(chapter)}${readable ? "" : " — indisponível"}`}
                    >
                      <BookOpen className={`h-5 w-5 shrink-0 ${readable ? "text-orange-400" : "text-neutral-500"}`} />
                      <span className="min-w-0 flex-1 overflow-hidden">
                        <span className="block break-words text-sm font-bold leading-snug text-white [overflow-wrap:anywhere]">{chapterLabel(chapter)}</span>
                        <span className="block text-xs text-neutral-400">
                          {readable
                            ? isCurrent
                              ? `Continuar da página ${saved.page + 1}`
                              : "Ler capítulo"
                            : "Indisponível"}
                        </span>
                      </span>
                      {openingChapterId === String(chapter.id) ? <Loader2 className="h-5 w-5 animate-spin text-orange-400" /> : <ChevronRight className="h-5 w-5 shrink-0 text-neutral-500" />}
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        ) : (
          <>
            <header className="flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
              <div>
                <div className="flex items-center gap-3">
                  <span className="rounded-2xl border border-purple-500/30 bg-purple-500/15 p-2.5 text-purple-300">
                    <BookOpen className="h-6 w-6" />
                  </span>
                  <h1 className="text-3xl font-black uppercase tracking-tighter sm:text-5xl">
                    {isMangaSection ? "Mangás" : "Quadrinhos"}
                  </h1>
                </div>
                <p className="mt-3 max-w-2xl text-sm leading-relaxed text-neutral-400 sm:text-base">
                  {isMangaSection
                    ? "Explore os mangás em atualização e os mais populares. A vitrine é aberta para todos os planos; a leitura é do Plus/vitalício, de quem está no teste grátis de 30 minutos e do cliente que ativar seu teste único de leitura."
                    : "Explore Marvel e DC. A vitrine é aberta para todos os planos; a leitura é do Plus/vitalício, de quem está no teste grátis de 30 minutos e do cliente que ativar seu teste único de leitura."}
                </p>
                <div role="tablist" aria-label="Seção de leitura" className="mt-5 inline-flex rounded-full border border-white/10 bg-white/5 p-1">
                  {([["comics", "Quadrinhos"], ["manga", "Mangás"]] as Array<[HqSection, string]>).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={section === value}
                      onClick={() => switchSection(value)}
                      className={`min-h-11 rounded-full px-5 py-2 text-sm font-black transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer ${
                        section === value ? "bg-orange-600 text-white" : "text-neutral-300 hover:bg-white/10 hover:text-white"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <label className="relative block w-full md:max-w-sm">
                <span className="sr-only">{isMangaSection ? "Buscar mangás" : "Buscar quadrinhos"}</span>
                <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-neutral-500" />
                <input
                  type="search"
                  value={activeQuery}
                  onChange={(event) => setActiveQuery(event.target.value)}
                  placeholder={isMangaSection ? "Buscar mangá…" : "Buscar série ou personagem…"}
                  className="min-h-12 w-full rounded-full border border-white/10 bg-white/5 py-3 pl-12 pr-11 text-base text-white outline-none placeholder:text-neutral-500 focus:border-orange-500/60 focus:ring-2 focus:ring-orange-500/30"
                />
                {activeQuery && (
                  <button
                    type="button"
                    aria-label="Limpar busca"
                    onClick={() => setActiveQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-2 text-neutral-400 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </label>
            </header>

            {(isMangaSection ? mangaHome?.stale : home?.stale) && !searching && (
              <p role="status" className="mt-5 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-100/90">
                Catálogo exibido da última atualização conhecida; alguns títulos podem ter mudado.
              </p>
            )}
            {detailError && (
              <div role="alert" className="mt-5 rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
                {detailError}
              </div>
            )}
            {readerNotice && (
              <div role="alert" className="mt-5 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
                {readerNotice}
              </div>
            )}
            {detailLoadingId && (
              <p role="status" className="mt-5 inline-flex items-center gap-2 text-sm font-semibold text-neutral-300">
                <Loader2 className="h-4 w-4 animate-spin text-orange-400" /> Abrindo série…
              </p>
            )}

            {searching ? (
              <section aria-label="Resultados da busca" className="mt-9">
                <h2 className="mb-4 text-xl font-black sm:text-2xl">Resultados para “{activeQuery.trim()}”</h2>
                {activeSearchLoading ? (
                  <SkeletonCards />
                ) : activeSearchError ? (
                  <ErrorBox message={activeSearchError} onRetry={retryActiveSearch} />
                ) : activeSearchItems && activeSearchItems.length > 0 ? (
                  <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                    {activeSearchItems.map((item, index) => (
                      <div key={itemKey(item)} className="[content-visibility:auto] [contain-intrinsic-size:auto_300px]">
                        <ComicCard item={item} onOpen={openSeries} priority={index < 6} />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                    {isMangaSection ? "Nenhum mangá encontrado para essa busca." : "Nenhum quadrinho encontrado para essa busca."}
                  </div>
                )}
              </section>
            ) : (
              <>
                {continueReading.length > 0 && (
                  <section aria-label="Continuar lendo" className="mt-9">
                    <div className="mb-4 flex items-center justify-between gap-3">
                      <h2 className="text-xl font-black sm:text-2xl">Continuar lendo</h2>
                      <button
                        type="button"
                        onClick={() => setConfirmRemove({ type: "all" })}
                        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full bg-white/5 px-3.5 py-2 text-xs font-bold text-neutral-300 transition hover:bg-red-500/15 hover:text-red-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" /> Limpar histórico
                      </button>
                    </div>
                    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {continueReading.map((entry) => (
                        <div
                          key={entry.seriesId}
                          className="relative flex min-h-24 w-full min-w-0 max-w-full items-stretch overflow-hidden rounded-3xl border border-white/10 bg-white/5 transition hover:border-orange-500/50 hover:bg-white/10"
                        >
                          <button
                            type="button"
                            disabled={openingChapter}
                            onClick={() => openChapter(entry.chapterId, entry.coverUrl, { seriesId: entry.seriesId, seriesName: entry.seriesName, kind: entry.kind })}
                            className="flex min-w-0 flex-1 items-center gap-3 p-3 text-left disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-orange-400 cursor-pointer sm:gap-4"
                            aria-label={`Continuar ${entry.seriesName}, ${entry.chapterName}, página ${entry.page + 1} de ${entry.pageCount}`}
                          >
                            <span className="h-20 w-14 shrink-0 overflow-hidden rounded-xl bg-neutral-900">
                              <CoverImage src={entry.coverUrl} alt="" iconClassName="h-6 w-6" />
                            </span>
                            <span className="min-w-0 flex-1 overflow-hidden">
                              <span className="block break-words text-sm font-black leading-snug text-white [overflow-wrap:anywhere]">{entry.seriesName}</span>
                              <span className="mt-1 block break-words text-xs leading-snug text-neutral-400 [overflow-wrap:anywhere]">
                                {entry.chapterName}
                              </span>
                              <span className="mt-0.5 block text-xs text-neutral-500">
                                Página {entry.page + 1} de {entry.pageCount}
                              </span>
                              <span className="mt-2 block h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                                <span
                                  className="block h-full rounded-full bg-orange-500"
                                  style={{ width: `${Math.min(100, Math.max(2, ((entry.page + 1) / entry.pageCount) * 100))}%` }}
                                />
                              </span>
                            </span>
                            {openingChapterId === String(entry.chapterId) ? <Loader2 className="h-5 w-5 shrink-0 animate-spin text-orange-400" /> : <ChevronRight className="h-5 w-5 shrink-0 text-neutral-500" />}
                          </button>
                          <button
                            type="button"
                            aria-label={`Remover ${entry.seriesName} do Continuar lendo`}
                            title="Remover do Continuar lendo"
                            disabled={openingChapterId === String(entry.chapterId)}
                            onClick={() => setConfirmRemove({ type: "one", entry })}
                            className="flex w-11 shrink-0 items-start justify-center pt-3 text-neutral-500 transition hover:bg-red-500/15 hover:text-red-200 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-orange-400 cursor-pointer"
                          >
                            <X className="h-5 w-5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {isMangaSection ? (
                  mangaHomeLoading && !mangaHome ? (
                    <div className="mt-9"><SkeletonCards /></div>
                  ) : mangaHomeError && !mangaHome ? (
                    <div className="mt-9"><ErrorBox message={mangaHomeError} onRetry={() => void loadMangaHome()} /></div>
                  ) : mangaHome ? (
                    <>
                      <ComicRow title="Recentes" items={mangaHome.recent} onOpen={openSeries} priorityCount={6} />
                      <ComicRow title="Populares" items={mangaHome.popular} onOpen={openSeries} />
                      {mangaHome.recent.length === 0 && mangaHome.popular.length === 0 && (
                        <div className="mt-9 rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                          Nenhum mangá disponível no catálogo agora.
                        </div>
                      )}
                    </>
                  ) : null
                ) : (
                  <>
                {homeLoading && !home ? (
                  <div className="mt-9"><SkeletonCards /></div>
                ) : homeError && !home ? (
                  <div className="mt-9"><ErrorBox message={homeError} onRetry={() => void loadHome()} /></div>
                ) : home ? (
                  <>
                                        {boysGuide && (
                      <section aria-label="Guia de leitura The Boys" className="mt-9">
                        <h2 className="mb-2 text-xl font-black sm:text-2xl">Guia de leitura: The Boys</h2>
                        <p className="mb-4 max-w-3xl text-sm leading-relaxed text-neutral-400">{boysGuide.description}</p>
                        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {boysGuide.entries.map((entry) => {
                            const clickable = entry.available && entry.item;
                            return (
                              <button
                                key={entry.key}
                                type="button"
                                disabled={!clickable || detailLoadingId !== null}
                                onClick={() => entry.item && void openSeries(entry.item)}
                                className="flex min-h-24 w-full min-w-0 max-w-full items-center gap-3 overflow-hidden rounded-3xl border border-white/10 bg-white/5 p-3 text-left transition enabled:hover:border-orange-500/50 enabled:hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                              >
                                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-600/20 text-sm font-black text-orange-300">
                                  {entry.order}
                                </span>
                                <span className="min-w-0 flex-1 overflow-hidden">
                                  <span className="block break-words text-sm font-black leading-snug text-white [overflow-wrap:anywhere]">
                                    {entry.title}
                                    {entry.titlePt ? <span className="font-semibold text-neutral-400"> · {entry.titlePt}</span> : null}
                                  </span>
                                  <span className="mt-1 block break-words text-xs leading-snug text-neutral-400 [overflow-wrap:anywhere]">{entry.note}</span>
                                  <span className="mt-1 block text-xs font-semibold text-neutral-500">
                                    {entry.available
                                      ? `${entry.chapterCount ?? entry.expectedChapters} capítulo(s) — tocar pra abrir`
                                      : entry.sourceStatus === "no-source"
                                        ? "Ainda sem fonte de leitura aqui"
                                        : "Fonte indisponível no momento"}
                                  </span>
                                </span>
                                {clickable ? <ChevronRight className="h-5 w-5 shrink-0 text-neutral-500" /> : null}
                              </button>
                            );
                          })}
                        </div>
                      </section>
                    )}
                    <ComicRow title="Novidades" items={home.recent} onOpen={openSeries} priorityCount={6} />
                    <ComicRow title="Mais lidos" items={home.mostViewed} onOpen={openSeries} />
                  </>
                ) : null}

                <section aria-label="Quadrinhos por editora" className="mt-11">
                  <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                    <h2 className="text-xl font-black sm:text-2xl">Por editora</h2>
                    <div role="tablist" aria-label="Editora" className="flex rounded-full border border-white/10 bg-white/5 p-1">
                      {(["marvel", "dc"] as PublisherTab[]).map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          role="tab"
                          aria-selected={activeTab === tab}
                          onClick={() => setActiveTab(tab)}
                          className={`min-h-11 rounded-full px-5 py-2 text-sm font-black transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer ${
                            activeTab === tab ? "bg-orange-600 text-white" : "text-neutral-300 hover:bg-white/10 hover:text-white"
                          }`}
                        >
                          {tab === "marvel" ? "Marvel" : "DC"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {publisherState.error && publisherState.items.length === 0 ? (
                    <ErrorBox message={publisherState.error} onRetry={() => void loadPublisher(activeTab, false)} />
                  ) : (!publisherState.loaded || publisherState.loading) && publisherState.items.length === 0 ? (
                    <SkeletonCards />
                  ) : publisherState.items.length === 0 ? (
                    <div className="rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                      Nenhuma série {activePublisher.name} disponível agora.
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                        {publisherState.items.map((item, index) => (
                          <div key={itemKey(item)} className="[content-visibility:auto] [contain-intrinsic-size:auto_300px]">
                            <ComicCard item={item} onOpen={openSeries} priority={index < 3} />
                          </div>
                        ))}
                      </div>
                      {publisherState.error && (
                        <p role="alert" className="mt-5 rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
                          {publisherState.error}
                        </p>
                      )}
                      {publisherState.items.length < publisherState.total && (
                        <div className="mt-7 text-center">
                          <button
                            type="button"
                            disabled={publisherState.loadingMore}
                            onClick={() => void loadPublisher(activeTab, true)}
                            className="inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-black text-black transition hover:bg-neutral-200 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                          >
                            {publisherState.loadingMore ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                            Carregar mais ({publisherState.items.length} de {publisherState.total})
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </section>

                {home && home.recent.length === 0 && home.mostViewed.length === 0 && publisherState.loaded && publisherState.items.length === 0 && (
                  <div className="mt-9 rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                    Nenhum quadrinho disponível no catálogo agora.
                  </div>
                )}
                  </>
                )}
              </>
            )}

            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="mt-10 inline-flex min-h-11 items-center gap-2 rounded-full bg-white/10 px-4 py-2.5 text-sm font-bold hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer lg:hidden"
              >
                <ArrowLeft className="h-5 w-5" /> Voltar
              </button>
            )}
          </>
        )}
      </div>

      <ConfirmModal
        isOpen={confirmRemove !== null}
        title={confirmRemove?.type === "all" ? "Limpar histórico de leitura?" : "Remover do Continuar lendo?"}
        message={confirmRemove?.type === "all"
          ? `Todo o histórico de ${section === "manga" ? "mangás" : "quadrinhos"} deste perfil sai do Continuar lendo. A outra seção não é tocada.`
          : confirmRemove?.type === "one"
            ? `"${confirmRemove.entry.seriesName}" sai do Continuar lendo e perde a página salva neste perfil.`
            : ""}
        confirmText={confirmRemove?.type === "all" ? "Limpar histórico" : "Remover"}
        cancelText="Cancelar"
        variant="danger"
        iconType="trash"
        onConfirm={applyConfirmRemove}
        onCancel={() => setConfirmRemove(null)}
      />
      {reader && (
        <Reader
          session={reader}
          openingChapter={openingChapter}
          onClose={() => setReader(null)}
          onPageChange={saveReaderProgress}
          onOpenChapter={(chapterId) => openChapter(chapterId, reader.coverUrl, { seriesId: reader.ticket.chapter.seriesId ?? undefined, seriesName: reader.ticket.chapter.seriesName || undefined, kind: reader.kind })}
        />
      )}
      {gateModal}
    </main>
  );
}

export default ComicsPage;
