import React, {
  useCallback,
  useEffect,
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
  Loader2,
  Maximize,
  Minimize,
  Minus,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../services/firebase";
import { usePlusFeatureGate } from "../components/PlusDownloadGate";
import {
  listHqContinueReading,
  readHqProgress,
  upsertHqProgress,
  type HqProgressEntry,
  type HqProgressStore,
} from "../services/hqProgress";

type HqId = string | number;

interface HqItem {
  id: HqId;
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

interface HqChapterSummary {
  id: HqId;
  name: string;
  number?: string | number;
  readable: boolean;
}

interface HqSeries extends HqItem {
  chapters: HqChapterSummary[];
}

interface HqTicketResponse {
  success: true;
  ticket: string;
  expiresAt?: string | number;
  chapter: {
    id: HqId;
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
  coverUrl?: string;
  uid: string | null;
  profileId: string;
  initialPage: number;
}

type PublisherTab = "marvel" | "dc";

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

function findPublisher(publishers: HqPublisher[], tab: PublisherTab): HqPublisher | undefined {
  return publishers.find((publisher) => {
    const name = String(publisher.name || "").toLowerCase();
    return tab === "marvel" ? name.includes("marvel") : /\bdc\b/.test(name) || name.includes("dc comics");
  });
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

function ComicCard({ item, onOpen }: { item: HqItem; onOpen: (item: HqItem) => void }) {
  const unavailable = item.available === false;
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      className="group w-full min-w-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded-2xl cursor-pointer"
      aria-label={`${item.name}${unavailable ? " — indisponível para leitura" : ""}`}
    >
      <div className="relative aspect-[2/3] overflow-hidden rounded-2xl border border-white/10 bg-neutral-900 shadow-lg">
        {item.coverUrl ? (
          <img
            src={item.coverUrl}
            alt={`Capa de ${item.name}`}
            loading="lazy"
            referrerPolicy="no-referrer"
            className={`h-full w-full object-cover transition duration-300 motion-reduce:transition-none group-hover:scale-[1.03] ${unavailable ? "opacity-55 grayscale" : ""}`}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-purple-950 to-neutral-900 text-purple-300">
            <BookOpen className="h-10 w-10" />
          </div>
        )}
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
          {item.publisherName || "Quadrinhos"}{unavailable ? " · sem leitura no momento" : ""}
        </p>
      </div>
    </button>
  );
}

function ComicRow({
  title,
  items,
  onOpen,
}: {
  title: string;
  items: HqItem[];
  onOpen: (item: HqItem) => void;
}) {
  if (items.length === 0) return null;
  return (
    <section aria-label={title} className="mt-9">
      <h2 className="mb-4 text-xl font-black tracking-tight text-white sm:text-2xl">{title}</h2>
      <div className="-mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:-mx-6 sm:px-6 lg:-mx-10 lg:px-10">
        {items.map((item) => (
          <div key={itemKey(item)} className="w-[31vw] min-w-[104px] max-w-[168px] shrink-0 snap-start sm:w-[168px]">
            <ComicCard item={item} onOpen={onOpen} />
          </div>
        ))}
      </div>
    </section>
  );
}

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
  const [isFullscreen, setIsFullscreen] = useState(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Array<HTMLElement | null>>([]);
  const pinchRef = useRef<{ distance: number; zoom: number } | null>(null);
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null);
  const initialScrollDoneRef = useRef(false);

  const clampZoom = useCallback((value: number) => Math.min(3, Math.max(1, value)), []);

  useEffect(() => {
    setCurrentPage(Math.min(Math.max(0, session.initialPage), Math.max(0, pageCount - 1)));
    setZoom(1);
    setPageErrors({});
    pageRefs.current = [];
    initialScrollDoneRef.current = false;
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.ticket.chapter.id]);

  useEffect(() => {
    overlayRef.current?.focus({ preventScroll: true });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onFullscreen = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("fullscreenchange", onFullscreen);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, []);

  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;
  useEffect(() => {
    onPageChangeRef.current(currentPage, pageCount);
  }, [currentPage, pageCount]);

  useEffect(() => {
    // Pré-carrega as próximas 3 páginas sem travar a página atual.
    for (let index = currentPage + 1; index <= Math.min(pageCount - 1, currentPage + 3); index += 1) {
      const image = new Image();
      image.referrerPolicy = "no-referrer";
      image.src = pages[index];
    }
  }, [currentPage, pageCount, pages]);

  useEffect(() => {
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
  }, [pageCount, session.ticket.chapter.id]);

  useEffect(() => {
    if (initialScrollDoneRef.current || session.initialPage <= 0) return;
    initialScrollDoneRef.current = true;
    const timer = window.setTimeout(() => {
      pageRefs.current[session.initialPage]?.scrollIntoView({ block: "start" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [session.initialPage]);

  const scrollByScreen = useCallback((direction: 1 | -1) => {
    const root = scrollRef.current;
    if (!root) return;
    root.scrollBy({ top: direction * root.clientHeight * 0.85, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (["ArrowDown", "ArrowRight", "PageDown", " "].includes(event.key)) {
        event.preventDefault();
        scrollByScreen(1);
      } else if (["ArrowUp", "ArrowLeft", "PageUp"].includes(event.key)) {
        event.preventDefault();
        scrollByScreen(-1);
      } else if (event.key === "+" || event.key === "=") {
        setZoom((value) => clampZoom(value + 0.25));
      } else if (event.key === "-") {
        setZoom((value) => clampZoom(value - 0.25));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clampZoom, onClose, scrollByScreen]);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await overlayRef.current?.requestFullscreen();
    } catch {
      // Alguns navegadores/TVs não liberam tela cheia; a leitura continua.
    }
  };

  const touchDistance = (touches: React.TouchList) => {
    const [a, b] = [touches[0], touches[1]];
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  };

  return (
    <div
      ref={overlayRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`Lendo ${chapter.seriesName || "Quadrinho"}, ${chapterLabel(chapter)}`}
      className="fixed inset-0 z-[90] flex flex-col bg-black text-white outline-none"
    >
      <header
        className="z-10 flex items-center gap-2 border-b border-white/10 bg-black/95 px-3 pb-2 sm:px-5"
        style={{
          paddingTop: "calc(var(--pi-safe-top, 0px) + 0.5rem)",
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
          <p className="truncate text-sm font-black sm:text-base">{chapter.seriesName || "Quadrinho"}</p>
          <p className="truncate text-xs text-neutral-400">
            {chapterLabel(chapter)} · página {pageCount ? currentPage + 1 : 0} de {pageCount}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1" aria-label="Zoom do leitor">
          <button type="button" aria-label="Diminuir zoom" onClick={() => setZoom((v) => clampZoom(v - 0.25))} className="rounded-full bg-white/10 p-2.5 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
            <Minus className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Voltar zoom para 100%" onClick={() => setZoom(1)} className="min-w-14 rounded-full bg-white/10 px-2 py-2 text-xs font-black hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" aria-label="Aumentar zoom" onClick={() => setZoom((v) => clampZoom(v + 0.25))} className="rounded-full bg-white/10 p-2.5 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
            <Plus className="h-4 w-4" />
          </button>
          <button type="button" aria-label={isFullscreen ? "Sair da tela cheia" : "Tela cheia"} onClick={() => void toggleFullscreen()} className="hidden rounded-full bg-white/10 p-2.5 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer sm:block">
            {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
          </button>
          <button type="button" aria-label="Fechar leitor" onClick={onClose} className="rounded-full bg-white/10 p-2.5 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div
        ref={scrollRef}
        tabIndex={0}
        aria-label="Páginas do capítulo. Use as setas ou PageDown para rolar."
        className="min-h-0 flex-1 overflow-auto overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-orange-400"
        style={{ touchAction: "pan-x pan-y" }}
        onDoubleClick={() => setZoom((value) => (value > 1 ? 1 : 2))}
        onTouchStart={(event) => {
          if (event.touches.length === 2) {
            pinchRef.current = { distance: touchDistance(event.touches), zoom };
          }
        }}
        onTouchMove={(event) => {
          if (event.touches.length === 2 && pinchRef.current) {
            const ratio = touchDistance(event.touches) / Math.max(1, pinchRef.current.distance);
            setZoom(clampZoom(pinchRef.current.zoom * ratio));
          }
        }}
        onTouchEnd={(event) => {
          if (event.touches.length < 2) pinchRef.current = null;
          if (event.changedTouches.length !== 1 || event.touches.length !== 0) return;
          const touch = event.changedTouches[0];
          const now = Date.now();
          const last = lastTapRef.current;
          if (last && now - last.at < 320 && Math.hypot(touch.clientX - last.x, touch.clientY - last.y) < 40) {
            setZoom((value) => (value > 1 ? 1 : 2));
            lastTapRef.current = null;
          } else {
            lastTapRef.current = { at: now, x: touch.clientX, y: touch.clientY };
          }
        }}
      >
        <div
          className="mx-auto flex flex-col items-center"
          style={{ width: `${zoom * 100}%`, maxWidth: zoom === 1 ? "920px" : "none" }}
        >
          {pages.map((url, index) => {
            const retry = pageErrors[index] || 0;
            const failed = retry < 0;
            return (
              <figure
                key={`${chapter.id}-${index}`}
                ref={(node) => { pageRefs.current[index] = node; }}
                data-page={index}
                className="relative w-full shrink-0 bg-neutral-950"
                aria-label={`Página ${index + 1} de ${pageCount}`}
              >
                {failed ? (
                  <div className="flex aspect-[2/3] w-full flex-col items-center justify-center gap-3 border-y border-white/10 px-6 text-center">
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
                    alt={`${chapter.seriesName || "Quadrinho"}, ${chapterLabel(chapter)}, página ${index + 1}`}
                    loading={index <= currentPage + 3 ? "eager" : "lazy"}
                    referrerPolicy="no-referrer"
                    draggable={false}
                    onError={() => setPageErrors((current) => ({ ...current, [index]: -(Math.abs(retry) + 1) }))}
                    className="block aspect-[2/3] w-full select-none bg-neutral-900 object-contain"
                  />
                )}
                <figcaption className="sr-only">Página {index + 1} de {pageCount}</figcaption>
              </figure>
            );
          })}
        </div>
      </div>

      <footer
        className="z-10 flex items-center justify-between gap-2 border-t border-white/10 bg-black/95 px-3 pt-2 sm:px-5"
        style={{
          paddingBottom: "calc(var(--pi-safe-bottom, 0px) + 0.5rem)",
          paddingLeft: "calc(var(--pi-safe-left, 0px) + 0.75rem)",
          paddingRight: "calc(var(--pi-safe-right, 0px) + 0.75rem)",
        }}
      >
        <button
          type="button"
          disabled={!session.ticket.previousChapterId || openingChapter}
          onClick={() => session.ticket.previousChapterId && onOpenChapter(session.ticket.previousChapterId)}
          className="inline-flex min-h-11 items-center gap-1 rounded-full bg-white/10 px-3 py-2 text-sm font-bold enabled:hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
        >
          <ChevronLeft className="h-5 w-5" /> Anterior
        </button>
        <span className="text-xs font-bold text-neutral-400" aria-live="polite">
          {openingChapter ? "Abrindo capítulo…" : `${pageCount ? currentPage + 1 : 0} / ${pageCount}`}
        </span>
        <button
          type="button"
          disabled={!session.ticket.nextChapterId || openingChapter}
          onClick={() => session.ticket.nextChapterId && onOpenChapter(session.ticket.nextChapterId)}
          className="inline-flex min-h-11 items-center gap-1 rounded-full bg-orange-600 px-3 py-2 text-sm font-bold enabled:hover:bg-orange-500 disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 cursor-pointer"
        >
          Próximo <ChevronRight className="h-5 w-5" />
        </button>
      </footer>
    </div>
  );
}

export function ComicsPage({
  profileId,
  isKids,
  onBack,
}: {
  profileId: string;
  isKids: boolean;
  onBack?: () => void;
}) {
  const { guard, gateModal, openOffer } = usePlusFeatureGate({
    ariaLabel: "Leitura de quadrinhos exclusiva do Plano Plus",
    titlePrefix: "Ler quadrinhos é do",
    description: (
      <>
        A vitrine é para todo mundo conhecer. Para abrir os capítulos e ler aqui no Play Infinity,
        você precisa do <strong className="text-zinc-200">Plano Plus ou vitalício</strong>.
      </>
    ),
    perk: "Plus também libera downloads, um 2º perfil e 2 telas em perfis diferentes",
    icon: "book",
  });

  const [uid, setUid] = useState<string | null>(() => auth.currentUser?.uid ?? null);
  const [home, setHome] = useState<HqHomeResponse | null>(null);
  const [homeLoading, setHomeLoading] = useState(true);
  const [homeError, setHomeError] = useState<string | null>(null);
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
  const [selectedSeries, setSelectedSeries] = useState<HqSeries | null>(null);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [reader, setReader] = useState<ReaderSession | null>(null);
  const [openingChapter, setOpeningChapter] = useState(false);
  const [readerNotice, setReaderNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<HqProgressStore>({});

  const homeSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const publisherSeqRef = useRef<Record<PublisherTab, number>>({ marvel: 0, dc: 0 });
  const scopeRef = useRef({ uid, profileId });
  const firstScopeRef = useRef(true);

  useEffect(() => onAuthStateChanged(auth, (user) => setUid(user?.uid ?? null)), []);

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

  const loadHome = useCallback(async () => {
    if (isKids) return;
    const seq = ++homeSeqRef.current;
    setHomeLoading(true);
    setHomeError(null);
    try {
      const data = await fetchHq<HqHomeResponse>("/api/hq/home");
      if (seq !== homeSeqRef.current) return;
      const publishers = asArray<HqPublisher>(data.publishers);
      setHome({
        success: true,
        recent: dedupeItems(asArray<HqItem>(data.recent)),
        mostViewed: dedupeItems(asArray<HqItem>(data.mostViewed)),
        publishers,
        stale: data.stale === true,
      });
      if (!findPublisher(publishers, "marvel") && findPublisher(publishers, "dc")) {
        setActiveTab("dc");
      }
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

  const loadPublisher = useCallback(async (tab: PublisherTab, append: boolean) => {
    if (isKids || !home) return;
    const publisher = findPublisher(home.publishers, tab);
    if (!publisher) {
      setPublisherStates((current) => ({
        ...current,
        [tab]: { ...emptyPublisherState(), loaded: true },
      }));
      return;
    }
    const current = publisherStates[tab];
    if (append && (current.loading || current.loadingMore || current.items.length >= current.total)) return;
    const offset = append ? current.items.length : 0;
    const seq = ++publisherSeqRef.current[tab];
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
        `/api/hq/publisher/${encodeURIComponent(String(publisher.id))}?offset=${offset}&limit=${PAGE_LIMIT}`,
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
    }
  }, [home, isKids, publisherStates]);

  useEffect(() => {
    if (!home || publisherStates[activeTab].loaded || publisherStates[activeTab].loading) return;
    void loadPublisher(activeTab, false);
  }, [activeTab, home, loadPublisher, publisherStates]);

  useEffect(() => {
    if (isKids) return;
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
  }, [isKids, query, searchNonce]);

  const openSeries = useCallback(async (item: HqItem) => {
    if (isKids) return;
    const seq = ++detailSeqRef.current;
    setDetailLoadingId(String(item.id));
    setDetailError(null);
    setReaderNotice(null);
    try {
      const data = await fetchHq<{ success: true; series: HqSeries }>(
        `/api/hq/series/${encodeURIComponent(String(item.id))}`,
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
      if (seq === detailSeqRef.current) setDetailLoadingId(null);
    }
  }, [isKids]);

  const requestChapter = useCallback(async (chapterId: HqId, coverUrl?: string, fallback?: { seriesId?: HqId; seriesName?: string }) => {
    if (isKids || openingChapter) return;
    const capturedUid = auth.currentUser?.uid ?? null;
    const capturedProfileId = profileId;
    setOpeningChapter(true);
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
      const seriesName = data.chapter.seriesName || fallback?.seriesName || "Quadrinho";
      const saved = stored[String(seriesId)];
      const initialPage = saved?.chapterId === String(data.chapter.id) && !saved.completed
        ? saved.page
        : 0;
      setProgress(stored);
      setReader({
        ticket: { ...data, chapter: { ...data.chapter, seriesId, seriesName, pages, pageCount: pages.length } },
        coverUrl,
        uid: capturedUid,
        profileId: capturedProfileId,
        initialPage,
      });
    } catch (error) {
      if (error instanceof HqApiError && error.status === 403) {
        // O servidor é a autoridade final do plano: mesmo com o gate
        // local liberado, um 403 abre o mesmo card Plus.
        openOffer();
        setReaderNotice("A leitura deste capítulo é exclusiva do Plano Plus ou vitalício.");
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
      setOpeningChapter(false);
    }
  }, [isKids, openOffer, openingChapter, profileId]);

  const openChapter = useCallback((chapterId: HqId, coverUrl?: string, fallback?: { seriesId?: HqId; seriesName?: string }) => {
    if (isKids) return;
    guard(() => requestChapter(chapterId, coverUrl, fallback));
  }, [guard, isKids, requestChapter]);

  const saveReaderProgress = useCallback((page: number, pageCount: number) => {
    if (!reader || pageCount <= 0) return;
    if (reader.uid !== uid || reader.profileId !== profileId) return;
    const { chapter } = reader.ticket;
    const entry: HqProgressEntry = {
      seriesId: String(chapter.seriesId),
      seriesName: chapter.seriesName || "Quadrinho",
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
    } catch {
      // Sem storage, a leitura segue; só não guarda o progresso.
    }
  }, [profileId, reader, uid]);

  const continueReading = useMemo(() => listHqContinueReading(progress), [progress]);
  const publisherState = publisherStates[activeTab];
  const activePublisher = home ? findPublisher(home.publishers, activeTab) : undefined;
  const searching = query.trim().length >= 2;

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
        {selectedSeries ? (
          <section aria-label={`Detalhes de ${selectedSeries.name}`}>
            <button
              type="button"
              onClick={() => setSelectedSeries(null)}
              className="mb-6 inline-flex min-h-11 items-center gap-2 rounded-full bg-white/10 px-4 py-2.5 text-sm font-bold hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
            >
              <ArrowLeft className="h-5 w-5" /> Voltar aos quadrinhos
            </button>

            <div className="flex flex-col gap-6 sm:flex-row sm:gap-8">
              <div className="mx-auto w-44 shrink-0 sm:mx-0 sm:w-56">
                <div className="aspect-[2/3] overflow-hidden rounded-3xl border border-white/10 bg-neutral-900 shadow-2xl">
                  {selectedSeries.coverUrl ? (
                    <img src={selectedSeries.coverUrl} alt={`Capa de ${selectedSeries.name}`} referrerPolicy="no-referrer" className="h-full w-full object-cover" />
                  ) : (
                    <div className="flex h-full items-center justify-center text-purple-300"><BookOpen className="h-14 w-14" /></div>
                  )}
                </div>
              </div>
              <div className="min-w-0 flex-1 text-center sm:text-left">
                <p className="text-xs font-black uppercase tracking-[0.2em] text-orange-400">
                  {selectedSeries.publisherName || "Quadrinhos"}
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
                  <Crown className="h-4 w-4" /> Leitura exclusiva Plus/vitalício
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
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {selectedSeries.chapters.map((chapter) => {
                  const readable = chapter.readable === true && selectedSeries.available !== false;
                  const saved = progress[String(selectedSeries.id)];
                  const isCurrent = saved?.chapterId === String(chapter.id) && !saved.completed;
                  return (
                    <button
                      key={String(chapter.id)}
                      type="button"
                      disabled={!readable || openingChapter}
                      onClick={() => openChapter(chapter.id, selectedSeries.coverUrl, { seriesId: selectedSeries.id, seriesName: selectedSeries.name })}
                      className="flex min-h-14 items-center gap-3 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-left transition enabled:hover:border-orange-500/50 enabled:hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                      aria-label={`${chapterLabel(chapter)}${readable ? "" : " — indisponível"}`}
                    >
                      <BookOpen className={`h-5 w-5 shrink-0 ${readable ? "text-orange-400" : "text-neutral-500"}`} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-bold text-white">{chapterLabel(chapter)}</span>
                        <span className="block text-xs text-neutral-400">
                          {readable
                            ? isCurrent
                              ? `Continuar da página ${saved.page + 1}`
                              : "Ler capítulo"
                            : "Indisponível"}
                        </span>
                      </span>
                      {openingChapter && readable ? <Loader2 className="h-5 w-5 animate-spin text-orange-400" /> : <ChevronRight className="h-5 w-5 shrink-0 text-neutral-500" />}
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
                  <h1 className="text-3xl font-black uppercase tracking-tighter sm:text-5xl">Quadrinhos</h1>
                </div>
                <p className="mt-3 max-w-2xl text-sm leading-relaxed text-neutral-400 sm:text-base">
                  Explore Marvel e DC. A vitrine é aberta para todos os planos; a leitura dos capítulos é exclusiva do Plus/vitalício.
                </p>
              </div>
              <label className="relative block w-full md:max-w-sm">
                <span className="sr-only">Buscar quadrinhos</span>
                <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-neutral-500" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Buscar série ou personagem…"
                  className="min-h-12 w-full rounded-full border border-white/10 bg-white/5 py-3 pl-12 pr-11 text-base text-white outline-none placeholder:text-neutral-500 focus:border-orange-500/60 focus:ring-2 focus:ring-orange-500/30"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Limpar busca"
                    onClick={() => setQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-2 text-neutral-400 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </label>
            </header>

            {home?.stale && !searching && (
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
                <h2 className="mb-4 text-xl font-black sm:text-2xl">Resultados para “{query.trim()}”</h2>
                {searchLoading ? (
                  <SkeletonCards />
                ) : searchError ? (
                  <ErrorBox message={searchError} onRetry={() => setSearchNonce((value) => value + 1)} />
                ) : searchItems && searchItems.length > 0 ? (
                  <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                    {searchItems.map((item) => <div key={itemKey(item)}><ComicCard item={item} onOpen={openSeries} /></div>)}
                  </div>
                ) : (
                  <div className="rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                    Nenhum quadrinho encontrado para essa busca.
                  </div>
                )}
              </section>
            ) : homeLoading && !home ? (
              <div className="mt-9"><SkeletonCards /></div>
            ) : homeError && !home ? (
              <div className="mt-9"><ErrorBox message={homeError} onRetry={() => void loadHome()} /></div>
            ) : home ? (
              <>
                {continueReading.length > 0 && (
                  <section aria-label="Continuar lendo" className="mt-9">
                    <h2 className="mb-4 text-xl font-black sm:text-2xl">Continuar lendo</h2>
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {continueReading.map((entry) => (
                        <button
                          key={entry.seriesId}
                          type="button"
                          disabled={openingChapter}
                          onClick={() => openChapter(entry.chapterId, entry.coverUrl, { seriesId: entry.seriesId, seriesName: entry.seriesName })}
                          className="flex min-h-24 items-center gap-4 rounded-3xl border border-white/10 bg-white/5 p-3 text-left transition hover:border-orange-500/50 hover:bg-white/10 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
                        >
                          <span className="h-20 w-14 shrink-0 overflow-hidden rounded-xl bg-neutral-900">
                            {entry.coverUrl ? (
                              <img src={entry.coverUrl} alt="" referrerPolicy="no-referrer" className="h-full w-full object-cover" />
                            ) : (
                              <span className="flex h-full items-center justify-center text-purple-300"><BookOpen className="h-6 w-6" /></span>
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="line-clamp-2 text-sm font-black text-white">{entry.seriesName}</span>
                            <span className="mt-1 block truncate text-xs text-neutral-400">
                              {entry.chapterName} · página {entry.page + 1} de {entry.pageCount}
                            </span>
                            <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-white/10">
                              <span
                                className="block h-full rounded-full bg-orange-500"
                                style={{ width: `${Math.min(100, Math.max(2, ((entry.page + 1) / entry.pageCount) * 100))}%` }}
                              />
                            </span>
                          </span>
                          {openingChapter ? <Loader2 className="h-5 w-5 shrink-0 animate-spin text-orange-400" /> : <ChevronRight className="h-5 w-5 shrink-0 text-neutral-500" />}
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                <ComicRow title="Novidades" items={home.recent} onOpen={openSeries} />
                <ComicRow title="Mais lidos" items={home.mostViewed} onOpen={openSeries} />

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

                  {!activePublisher ? (
                    <div className="rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                      Catálogo {activeTab === "marvel" ? "Marvel" : "DC"} indisponível no momento.
                    </div>
                  ) : publisherState.loading && publisherState.items.length === 0 ? (
                    <SkeletonCards />
                  ) : publisherState.error && publisherState.items.length === 0 ? (
                    <ErrorBox message={publisherState.error} onRetry={() => void loadPublisher(activeTab, false)} />
                  ) : publisherState.items.length === 0 ? (
                    <div className="rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                      Nenhuma série {activePublisher.name} disponível agora.
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                        {publisherState.items.map((item) => <div key={itemKey(item)}><ComicCard item={item} onOpen={openSeries} /></div>)}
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

                {home.recent.length === 0 && home.mostViewed.length === 0 && home.publishers.length === 0 && (
                  <div className="mt-9 rounded-3xl border border-white/10 bg-white/5 px-5 py-10 text-center text-sm text-neutral-400">
                    Nenhum quadrinho disponível no catálogo agora.
                  </div>
                )}
              </>
            ) : null}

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

      {reader && (
        <Reader
          session={reader}
          openingChapter={openingChapter}
          onClose={() => setReader(null)}
          onPageChange={saveReaderProgress}
          onOpenChapter={(chapterId) => openChapter(chapterId, reader.coverUrl, { seriesId: reader.ticket.chapter.seriesId ?? undefined, seriesName: reader.ticket.chapter.seriesName || undefined })}
        />
      )}
      {gateModal}
    </main>
  );
}

export default ComicsPage;
