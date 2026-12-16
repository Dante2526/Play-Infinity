import React, { useRef, useState, useEffect, useCallback } from "react";
import { Play, ChevronLeft, ChevronRight, MoreVertical, Check, RotateCcw, Trash2, Info } from "lucide-react";
import { resizeTmdbImageUrl } from "../utils/tmdbImage";

// ---------------------------------------------------------------------------
// Regras de retomada das superfícies (card/hero/detalhes/busca/
// favoritos/downloads via openPlayer), puras e testáveis. A regra de
// concluído é a MESMA fonte única de playerProgressGuards/
// playbackHistory (isCompletedPosition): >=95% ou restam <60s com
// duração >=180s e >=50% assistido, ou marcador `completed`/créditos.
// (Não importa o serviço aqui p/ a fileira seguir leve/sem Firebase;
// os limiares abaixo espelham COMPLETED_* dos guards.)
// ---------------------------------------------------------------------------

/** Recuo na retomada fria: volta ~5s p/ recuperar o contexto da cena. */
export const RESUME_REWIND_SECONDS = 5;
/** Fileira "Continue Assistindo" só após ~30s realmente assistidos. */
export const CONTINUE_WATCHING_MIN_SECONDS = 30;
/** Teto de EXIBIÇÃO da fileira (= MAX_CONTINUE_WATCHING_ITEMS do store). */
export const CONTINUE_WATCHING_DISPLAY_LIMIT = 50;

export interface ResumeHistoryLike {
  id?: string | number;
  tmdbId?: number;
  imdbId?: string;
  type?: string;
  mediaType?: string;
  season?: number;
  episode?: number;
  currentTime?: number;
  duration?: number;
  progressPercent?: number;
  completed?: boolean;
  serverKey?: string;
}

function normalizeResumeType(type?: string): "movie" | "series" {
  const t = typeof type === "string" ? type.trim().toLowerCase() : "";
  return t === "series" || t === "tv" ? "series" : "movie";
}

/**
 * Episódio/filme concluído — mesmos limiares de isCompletedPosition
 * (playerProgressGuards): marcador `completed` (passou dos
 * créditos/fim) OU ≥95% assistido OU restam <60s com duração >=180s
 * e pelo menos metade assistida.
 */
export function isResumeCompleted(item?: ResumeHistoryLike | null): boolean {
  if (!item) return false;
  if (item.completed) return true;
  const currentTime = Number(item.currentTime) || 0;
  const duration = Number(item.duration) || 0;
  if (currentTime <= 0 || duration <= 0) return false;
  const percent = Number(item.progressPercent) || (currentTime / duration) * 100;
  if (percent >= 95) return true;
  if (duration >= 180 && percent >= 50 && duration - currentTime < 60) return true;
  return false;
}

export function resumeRemainingSeconds(item?: ResumeHistoryLike | null): number | null {
  if (!item) return null;
  const duration = Number(item.duration) || 0;
  const currentTime = Number(item.currentTime) || 0;
  if (duration <= 0 || currentTime < 0 || currentTime >= duration) return null;
  return Math.floor(duration - currentTime);
}

/** "32 min" / "1h 05min" / "menos de 1 min" — sem inventar duração. */
export function formatRemainingTime(seconds?: number | null): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return "menos de 1 min";
  const totalMinutes = Math.ceil(seconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m ? `${h}h ${String(m).padStart(2, "0")}min` : `${h}h`;
}

export function applyResumeRewind(currentTime?: number | null): number {
  const t = Number(currentTime) || 0;
  if (t <= 0) return 0;
  return Math.max(0, Math.floor(t) - RESUME_REWIND_SECONDS);
}

/** Entra na fileira só com ~30s assistidos (ou concluído: card vira próximo episódio). */
export function shouldShowInContinueWatching(item?: ResumeHistoryLike | null): boolean {
  if (!item) return false;
  if (isResumeCompleted(item)) return true;
  return (Number(item.currentTime) || 0) >= CONTINUE_WATCHING_MIN_SECONDS;
}

export function findHistoryEntry<T extends ResumeHistoryLike>(
  history: T[] | null | undefined,
  identifiers: { tmdbId?: string | number; imdbId?: string },
  mediaType?: "movie" | "series",
): T | null {
  if (!Array.isArray(history) || !history.length) return null;
  const tmdb = identifiers.tmdbId !== undefined && identifiers.tmdbId !== null && String(identifiers.tmdbId).trim() !== ""
    ? String(identifiers.tmdbId).trim()
    : "";
  const imdb = identifiers.imdbId ? String(identifiers.imdbId).trim() : "";
  if (!tmdb && !imdb) return null;
  return history.find((h) => {
    if (!h) return false;
    if (mediaType && normalizeResumeType(h.mediaType || h.type) !== mediaType) return false;
    const idMatches =
      (tmdb !== "" && ((h.tmdbId !== undefined && h.tmdbId !== null && String(h.tmdbId) === tmdb) ||
        (h.id !== undefined && h.id !== null && String(h.id) === tmdb))) ||
      (imdb !== "" && h.imdbId === imdb);
    return idMatches;
  }) || null;
}

export interface ResumeTarget {
  season?: number;
  episode?: number;
  initialTime?: number;
  serverKey?: string;
  kind: "resume" | "next-episode" | "explicit" | "fresh";
}

/**
 * Decide onde abrir sem posição explícita:
 * - initialTime explícito (inclusive 0 = "reassistir do início") é respeitado
 *   — abrir do zero só acontece assim, e nada aqui apaga o progresso salvo
 *   (quem grava é o player, ao tocar de verdade);
 * - pedido genérico (sem S/E, ou o T1E1 forçado por hero/busca/favoritos/
 *   CTA de detalhes) NÃO força T1E1 se há progresso: retoma o episódio
 *   salvo, ou aponta o próximo se o salvo está concluído;
 * - episódio específico diferente do salvo (grade/downloads) é escolha do
 *   usuário: abre ele do início (a grade passa posição explícita quando
 *   aquele episódio tem progresso próprio).
 * Rollover de temporada (último ep. concluído -> T+1:E1) exige contagem de
 * episódios: quem a tem (DetailsPage) passa explícito; aqui vai ep+1.
 */
export function resolveResumeTarget(
  history: ResumeHistoryLike | null | undefined,
  requested: {
    mediaType?: "movie" | "series";
    season?: number;
    episode?: number;
    initialTime?: number;
  },
): ResumeTarget {
  if (requested.initialTime !== undefined && requested.initialTime !== null) {
    return {
      season: requested.season,
      episode: requested.episode,
      initialTime: requested.initialTime > 0 ? applyResumeRewind(requested.initialTime) : 0,
      kind: "explicit",
    };
  }
  if (!history) {
    return { season: requested.season, episode: requested.episode, initialTime: undefined, kind: "fresh" };
  }
  const isSeries = normalizeResumeType(history.mediaType || history.type) === "series" || requested.mediaType === "series";
  if (!isSeries) {
    if (isResumeCompleted(history) || (Number(history.currentTime) || 0) <= 5) {
      return { season: undefined, episode: undefined, initialTime: undefined, kind: "fresh" };
    }
    return {
      season: undefined,
      episode: undefined,
      initialTime: applyResumeRewind(history.currentTime),
      serverKey: history.serverKey,
      kind: "resume",
    };
  }
  const histSeason = Number(history.season) || undefined;
  const histEpisode = Number(history.episode) || undefined;
  if (!histSeason || !histEpisode) {
    return { season: requested.season, episode: requested.episode, initialTime: undefined, kind: "fresh" };
  }
  const isGenericRequest =
    (!requested.season && !requested.episode) ||
    (requested.season === 1 && requested.episode === 1) ||
    (requested.season === histSeason && requested.episode === histEpisode);
  if (!isGenericRequest) {
    return { season: requested.season, episode: requested.episode, initialTime: undefined, kind: "fresh" };
  }
  if (isResumeCompleted(history)) {
    return {
      season: histSeason,
      episode: histEpisode + 1,
      initialTime: 0,
      serverKey: history.serverKey,
      kind: "next-episode",
    };
  }
  return {
    season: histSeason,
    episode: histEpisode,
    initialTime: (Number(history.currentTime) || 0) > 5 ? applyResumeRewind(history.currentTime) : 0,
    serverKey: history.serverKey,
    kind: "resume",
  };
}

/** URL de playback offline (blob web / arquivo nativo via Capacitor). */
export function isOfflinePlaybackUrl(url?: string | null): boolean {
  if (!url) return false;
  return url.startsWith("blob:") ||
    url.startsWith("capacitor://") ||
    url.startsWith("file://") ||
    /^https?:\/\/localhost\/_capacitor_file_\//.test(url);
}

/**
 * Retomada de um arquivo OFFLINE já escolhido: o blob é de UM
 * episódio/filme específico, então a regra genérica de
 * resolveResumeTarget nunca pode trocar o S/E aqui — episódio baixado
 * concluído avançava p/ o próximo mantendo o blob do anterior (tocava
 * o E1 rotulado E2 e gravava progresso no E2), e S1E1 baixado com o
 * ponteiro do histórico no E5 abria o blob do E1 na posição do E5.
 * Posição só retoma se o histórico é do MESMO episódio e não concluiu;
 * concluído/outro episódio recomeça o arquivo escolhido do início.
 */
export function resolveOfflineResumeTarget(
  history: ResumeHistoryLike | null | undefined,
  requested: {
    mediaType?: "movie" | "series";
    season?: number;
    episode?: number;
    initialTime?: number;
  },
): ResumeTarget {
  if (requested.initialTime !== undefined && requested.initialTime !== null) {
    return {
      season: requested.season,
      episode: requested.episode,
      initialTime: requested.initialTime > 0 ? applyResumeRewind(requested.initialTime) : 0,
      kind: "explicit",
    };
  }
  const isSeries = requested.mediaType === "series" ||
    normalizeResumeType(history?.mediaType || history?.type) === "series";
  if (!isSeries) {
    const resumable = history && !isResumeCompleted(history) &&
      (Number(history.currentTime) || 0) > 5;
    return {
      season: undefined,
      episode: undefined,
      initialTime: resumable ? applyResumeRewind(history.currentTime) : 0,
      kind: resumable ? "resume" : "fresh",
    };
  }
  const season = requested.season || Number(history?.season) || 1;
  const episode = requested.episode || Number(history?.episode) || 1;
  const sameEpisode = !!history &&
    Number(history.season) === season &&
    Number(history.episode) === episode;
  const resumable = sameEpisode && !isResumeCompleted(history) &&
    (Number(history?.currentTime) || 0) > 5;
  return {
    season,
    episode,
    initialTime: resumable ? applyResumeRewind(history?.currentTime) : 0,
    kind: resumable ? "resume" : "fresh",
  };
}

interface ContinueWatchingItem {
  id: string | number;
  title: string;
  episode?: string;
  progress?: number;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  playerUrl?: string;
  currentTime?: number;
  duration?: number;
  mediaType?: "movie" | "series";
  season?: number;
  episodeNumber?: number;
  quality?: string;
  isCam?: boolean;
  isAnime?: boolean;
  serverKey?: string;
  tmdbId?: number;
  imdbId?: string;
  /** Título do episódio (quando o histórico o tiver) e rótulos do card. */
  episodeTitle?: string;
  remainingLabel?: string;
  isNextEpisode?: boolean;
  [key: string]: any;
}

/**
 * Item de catálogo p/ abrir a página de detalhes a partir do card.
 * O item da fileira usa `mediaType` (não `type`) e pode não ter
 * `genres` — passar cru faria a DetailsPage tratar filme como série
 * e o gate kids perder classificação/adult. Mesmo padrão do
 * historyToCatalogItem do histórico.
 */
export function continueWatchingDetailsItem(item: ContinueWatchingItem) {
  const type = item.mediaType === "series" || (item as any).type === "series" ? "series" : "movie";
  return {
    ...item,
    id: Number(item.tmdbId || item.id) || 0,
    tmdbId: item.tmdbId,
    imdbId: item.imdbId,
    title: item.title,
    imageUrl: item.posterUrl || item.imageUrl || item.backdropUrl || "",
    posterUrl: item.posterUrl,
    backdropUrl: item.backdropUrl,
    type,
    genres: Array.isArray((item as any).genres) ? (item as any).genres : [],
    certification: (item as any).certification,
    adult: (item as any).adult,
    playerUrl: item.playerUrl,
    isAnime: item.isAnime,
  };
}

interface ContinueWatchingRowProps {
  items: ContinueWatchingItem[];
  /** Rótulo da fileira (padrão "Continue Assistindo"); a fileira pessoal
   *  "Pra terminar em ~30 min" reusa o mesmo card/play/menu. */
  title?: string;
  onPlay?: (
    title: string,
    playerUrl?: string,
    mediaType?: "movie" | "series",
    tmdbId?: number,
    imdbId?: string,
    season?: number,
    episodeNumber?: number,
    quality?: string,
    isCam?: boolean,
    currentTime?: number,
    autoFullscreen?: boolean,
    imageUrl?: string,
    backdropUrl?: string,
    posterUrl?: string,
    isAnime?: boolean,
    serverKey?: string
  ) => void;
  onItemClick?: (id: number | string, item?: ContinueWatchingItem) => void;
  onRemoveItem: (e: React.MouseEvent | React.TouchEvent, item: ContinueWatchingItem) => void;
  /** Menu do card: marcar episódio como assistido (padrão watchedEpisodes). */
  onMarkWatched?: (item: ContinueWatchingItem) => void;
  onPosterError: (e: React.SyntheticEvent<HTMLImageElement, Event>, fallbackUrl?: string) => void;
}

function ContinueWatchingRowInner({
  items,
  title = "Continue Assistindo",
  onPlay,
  onItemClick,
  onRemoveItem,
  onMarkWatched,
  onPosterError,
}: ContinueWatchingRowProps) {
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

  useEffect(() => {
    if (!openMenuKey) return;
    const close = () => setOpenMenuKey(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [openMenuKey]);
  const rowRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [scrollProgress, setScrollProgress] = useState(0);
  const [thumbRatio, setThumbRatio] = useState(0.25);
  const [isDragging, setIsDragging] = useState(false);

  const isMouseDownRef = useRef(false);
  const startXRef = useRef(0);
  const scrollLeftRef = useRef(0);
  const hasDraggedRef = useRef(false);

  const scrollRafRef = useRef<number | null>(null);

  // Calcula limites de rolagem e proporção do indicador.
  // rAF: evento de scroll dispara várias vezes por frame durante o
  // scroll suave/arraste e cada um re-renderizava a fileira inteira.
  const updateScrollStateNow = () => {
    if (!rowRef.current) return;
    const { scrollLeft, scrollWidth, clientWidth } = rowRef.current;
    const maxScroll = scrollWidth - clientWidth;

    if (maxScroll <= 2) {
      setHasOverflow(false);
      setCanScrollLeft(false);
      setCanScrollRight(false);
      setScrollProgress(0);
      return;
    }

    setHasOverflow(true);
    setCanScrollLeft(scrollLeft > 6);
    setCanScrollRight(scrollLeft < maxScroll - 6);

    const progress = Math.min(1, Math.max(0, scrollLeft / maxScroll));
    setScrollProgress(progress);

    // Largura relativa do indicador slim (entre 18% e 45% da trilha)
    const ratio = Math.max(0.18, Math.min(0.45, clientWidth / scrollWidth));
    setThumbRatio(ratio);
  };

  const updateScrollState = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      updateScrollStateNow();
    });
  }, []);


  useEffect(() => {
    updateScrollState();
    const el = rowRef.current;
    if (!el) return;

    el.addEventListener("scroll", updateScrollState, { passive: true });
    window.addEventListener("resize", updateScrollState);

    return () => {
      el.removeEventListener("scroll", updateScrollState);
      window.removeEventListener("resize", updateScrollState);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, [items.length, updateScrollState]);

  // Navegação suave pelos botões do topo direito
  const handleScroll = (direction: "left" | "right") => {
    if (!rowRef.current) return;
    const scrollAmount = rowRef.current.clientWidth * 0.75;
    rowRef.current.scrollBy({
      left: direction === "left" ? -scrollAmount : scrollAmount,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };

  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  // Arraste fluido com o mouse (Mouse Drag no Desktop)
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !rowRef.current) return;
    dragCleanupRef.current?.();
    isMouseDownRef.current = true;
    hasDraggedRef.current = false;
    startXRef.current = e.clientX;
    scrollLeftRef.current = rowRef.current.scrollLeft;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isMouseDownRef.current || !rowRef.current) return;
      const dx = moveEvent.clientX - startXRef.current;
      if (Math.abs(dx) > 6) {
        hasDraggedRef.current = true;
        setIsDragging(true);
      }
      rowRef.current.scrollLeft = scrollLeftRef.current - dx;
    };

    const cleanup = () => {
      isMouseDownRef.current = false;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      dragCleanupRef.current = null;
    };

    const onMouseUp = () => {
      cleanup();
      setIsDragging(false);
      setTimeout(() => {
        hasDraggedRef.current = false;
      }, 80);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const playItem = (item: ContinueWatchingItem, initialTime?: number) => {
    if (!onPlay) {
      // Sem onPlay (perfil kids): card abre detalhes, onde o gate de
      // classificação decide — item normalizado (type/genres/cert).
      const details = continueWatchingDetailsItem(item);
      onItemClick?.(details.id, details as any);
      return;
    }
    // Sem fallback mockado: usa só o que o histórico tem. Sem posição
    // explícita, o openPlayer consulta o histórico e resolve a retomada.
    onPlay(
      item.title,
      item.playerUrl,
      item.mediaType || "movie",
      item.tmdbId,
      item.imdbId,
      item.season,
      item.episodeNumber,
      item.quality,
      item.isCam,
      initialTime,
      true, // Auto-fullscreen imediato
      item.imageUrl,
      item.backdropUrl,
      item.posterUrl,
      Boolean(item.isAnime),
      item.serverKey
    );
  };

  const handleCardClick = (item: ContinueWatchingItem) => {
    if (hasDraggedRef.current) return;
    setOpenMenuKey(null);
    // Próximo episódio (concluído) abre do início dele; em andamento passa a
    // posição salva (openPlayer aplica o recuo de ~5s da retomada fria).
    playItem(item, item.isNextEpisode ? 0 : item.currentTime);
  };

  if (!items.length) return null;

  return (
    <section className="relative group/row my-4 sm:my-6">
      {/* Cabeçalho da Seção com Título e Botões Redondos de Navegação (Padrão Netflix) */}
      <div className="flex items-center justify-between mb-3 sm:mb-4 pl-2 pr-4 sm:pr-6">
        <h2 className="text-xl md:text-2xl font-bold text-white border-l-4 border-orange-500 pl-2">
          {title}
        </h2>

        {/* Botões redondos de navegação para PC/TV (Ocultos no mobile) */}
        {hasOverflow && (
          <div className="hidden sm:flex items-center gap-2">
            <button
              type="button"
              tabIndex={-1}
              data-no-tv-focus="true"
              onClick={() => handleScroll("left")}
              disabled={!canScrollLeft}
              className={`w-9 h-9 rounded-full flex items-center justify-center transition-all border ${
                canScrollLeft
                  ? "bg-neutral-800/90 hover:bg-orange-600 text-white border-white/15 hover:border-orange-500 hover:scale-110 cursor-pointer shadow-lg active:scale-95"
                  : "bg-neutral-900/40 text-neutral-600 border-white/5 cursor-not-allowed opacity-30"
              }`}
              aria-label="Rolar para a esquerda"
              title="Anterior"
            >
              <ChevronLeft className="w-5 h-5 stroke-[2.2]" />
            </button>

            <button
              type="button"
              tabIndex={-1}
              data-no-tv-focus="true"
              onClick={() => handleScroll("right")}
              disabled={!canScrollRight}
              className={`w-9 h-9 rounded-full flex items-center justify-center transition-all border ${
                canScrollRight
                  ? "bg-neutral-800/90 hover:bg-orange-600 text-white border-white/15 hover:border-orange-500 hover:scale-110 cursor-pointer shadow-lg active:scale-95"
                  : "bg-neutral-900/40 text-neutral-600 border-white/5 cursor-not-allowed opacity-30"
              }`}
              aria-label="Rolar para a direita"
              title="Próximo"
            >
              <ChevronRight className="w-5 h-5 stroke-[2.2]" />
            </button>
          </div>
        )}
      </div>

      {/* Carrossel de Cards com scrollbar nativa 100% oculta */}
      <div
        ref={rowRef}
        onMouseDown={handleMouseDown}
        style={{
          touchAction: "pan-y pan-x pinch-zoom",
        }}
        className={`flex gap-4 md:gap-6 overflow-x-auto overflow-y-hidden scrollbar-hide select-none pt-2 pb-4 pl-5 pr-8 sm:pl-6 sm:pr-10 scroll-pl-5 scroll-pr-8 sm:scroll-pl-6 sm:scroll-pr-10 ${
          isDragging ? "cursor-grabbing" : "cursor-grab snap-x snap-proximity"
        }`}
        tabIndex={0}
        role="region"
        aria-label={`${title} — role para ver mais títulos`}
      >
        {items.map((item, idx) => (
          <div
            key={`cw-${item.id}-${idx}`}
            tabIndex={0}
            role="button"
            data-tv-focusable="true"
            onFocus={(e) => {
              const el = e.currentTarget;
              // Idem ContentRow: TV rola pelo motor espacial; clique/
              // toque não desliza o card sob o cursor; teclado rola o mínimo.
              if (el.dataset.tvFocused !== "true" && el.matches(":focus-visible")) {
                el.scrollIntoView({
                  block: "nearest",
                  inline: "nearest",
                  behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
                });
              }
            }}
            onClick={() => handleCardClick(item)}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
                e.preventDefault();
                handleCardClick(item);
              }
            }}
            className="snap-start shrink-0 relative group cursor-pointer w-[270px] sm:w-[300px] md:w-[320px] h-[155px] sm:h-[170px] md:h-[180px] rounded-xl overflow-hidden shadow-lg border border-neutral-800/80 hover:border-orange-500/60 transition-all outline-none"
          >
            <img
              src={resizeTmdbImageUrl(item.imageUrl, "w780")}
              alt={item.title}
              className="w-full h-full object-cover motion-safe:[@media(hover:hover)]:group-hover:scale-105 transition-transform duration-500 motion-reduce:transition-none"
              loading="lazy"
              decoding="async"
              onError={(e) => onPosterError(e, item.backdropUrl)}
            />
            <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/40 to-transparent pointer-events-none" />

            {/* Menu do card (hitbox >= 44x44px): reassistir/marcar/remover */}
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                const key = `cw-${item.id}-${idx}`;
                setOpenMenuKey((prev) => (prev === key ? null : key));
              }}
              title="Opções"
              aria-label={`Opções de ${item.title}`}
              aria-haspopup="menu"
              aria-expanded={openMenuKey === `cw-${item.id}-${idx}`}
              className="absolute top-1 right-1 z-30 w-11 h-11 flex items-center justify-center opacity-100 sm:opacity-0 sm:[@media(hover:hover)]:group-hover:opacity-100 sm:group-focus-within:opacity-100 sm:group-[.tv-focused]:opacity-100 focus-visible:opacity-100 transition-opacity duration-200 cursor-pointer group/menu"
            >
              <span className="w-8 h-8 rounded-full bg-black/80 group-hover/menu:bg-orange-600 text-white flex items-center justify-center backdrop-blur-md border border-white/20 transition-all duration-200 group-active/menu:scale-95 shadow-xl">
                <MoreVertical className="w-4 h-4 text-white" />
              </span>
            </button>
            {openMenuKey === `cw-${item.id}-${idx}` && (
              <div
                role="menu"
                aria-label={`Opções de ${item.title}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className="absolute top-12 right-2 z-40 w-52 rounded-xl bg-neutral-900/95 backdrop-blur-md border border-white/15 shadow-2xl py-1.5 text-sm"
              >
                {onItemClick && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenuKey(null);
                      const details = continueWatchingDetailsItem(item);
                      onItemClick(details.id, details as any);
                    }}
                    className="w-full min-h-[44px] flex items-center gap-2.5 px-3.5 text-left text-neutral-200 hover:bg-white/10 cursor-pointer"
                  >
                    <Info className="w-4 h-4 shrink-0" /> Ver detalhes
                  </button>
                )}
                {!item.isNextEpisode && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setOpenMenuKey(null); playItem(item, 0); }}
                    className="w-full min-h-[44px] flex items-center gap-2.5 px-3.5 text-left text-neutral-200 hover:bg-white/10 cursor-pointer"
                  >
                    <RotateCcw className="w-4 h-4 shrink-0" /> Reassistir do início
                  </button>
                )}
                {onMarkWatched && item.mediaType === "series" && item.season && item.episodeNumber && !item.isNextEpisode && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setOpenMenuKey(null); onMarkWatched(item); }}
                    className="w-full min-h-[44px] flex items-center gap-2.5 px-3.5 text-left text-neutral-200 hover:bg-white/10 cursor-pointer"
                  >
                    <Check className="w-4 h-4 shrink-0" /> Marcar como assistido
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={(e) => { setOpenMenuKey(null); onRemoveItem(e, item); }}
                  className="w-full min-h-[44px] flex items-center gap-2.5 px-3.5 text-left text-red-300 hover:bg-red-500/15 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4 shrink-0" /> Remover da lista
                </button>
              </div>
            )}

            {/* Play Overlay */}
            <div className="absolute inset-0 flex items-center justify-center opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 group-[.tv-focused]:opacity-100 transition-opacity motion-reduce:transition-none bg-black/25 pointer-events-none">
              <div className="w-7 h-7 sm:w-8 sm:h-8 bg-orange-600/95 rounded-full flex items-center justify-center backdrop-blur-sm transform scale-90 [@media(hover:hover)]:group-hover:scale-100 group-focus-within:scale-100 group-[.tv-focused]:scale-100 transition-transform motion-reduce:transition-none shadow-[0_0_12px_rgba(234,88,12,0.6)]">
                <Play className="w-3 h-3 sm:w-3.5 sm:h-3.5 fill-white text-white ml-0.5" />
              </div>
            </div>

            {/* Metadados e Barra de Progresso do Card */}
            <div className="absolute bottom-3 left-3 right-3 sm:bottom-4 sm:left-4 sm:right-4 pointer-events-none">
              <div className="flex justify-between items-end mb-2">
                <div className="truncate mr-2 min-w-0">
                  <h3 className="font-bold text-white text-sm sm:text-base md:text-lg drop-shadow-md truncate">
                    {item.title}
                  </h3>
                  {item.episode && (
                    <p className="text-neutral-300 text-xs mt-0.5 drop-shadow-md truncate">
                      {item.episode}
                      {item.episodeTitle ? ` • ${item.episodeTitle}` : ""}
                    </p>
                  )}
                </div>
                {item.remainingLabel ? (
                  <span className="text-[11px] font-mono text-orange-400 shrink-0 font-bold ml-1 whitespace-nowrap">
                    {item.remainingLabel}
                  </span>
                ) : item.progress !== undefined && !item.isNextEpisode ? (
                  <span className="text-[11px] font-mono text-orange-400 shrink-0 font-bold ml-1">
                    {item.progress}%
                  </span>
                ) : null}
              </div>

              {/* Progress Bar do Vídeo */}
              <div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                <div
                  className="h-full bg-orange-500 transition-[width] duration-300 motion-reduce:transition-none shadow-[0_0_8px_rgba(234,88,12,0.8)]"
                  style={{ width: `${item.progress || 0}%` }}
                />
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Indicador Slim Minimalista de 2.5px (Substitui a barra feia do Windows) */}
      {hasOverflow && (
        <div className="px-5 sm:px-6 pt-1 flex items-center justify-start">
          <div className="w-36 sm:w-48 md:w-56 h-[3px] bg-white/10 rounded-full overflow-hidden relative shadow-inner">
            <div
              className="h-full bg-gradient-to-r from-orange-500 to-amber-500 rounded-full"
              style={{
                width: `${thumbRatio * 100}%`,
                transform: `translateX(${(scrollProgress * (1 - thumbRatio) / thumbRatio) * 100}%)`,
              }}
            />
          </div>
        </div>
      )}
    </section>
  );
}

export const ContinueWatchingRow = React.memo(ContinueWatchingRowInner);
