import React from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { isCamForItem, getAudioHint, getAudioHintVersion, getAvailabilitySnapshotVersion, subscribeAudioHints, subscribeAvailabilitySnapshot } from "../utils/mediaUtils";
import { resizeTmdbImageUrl, cardImageSize } from "../utils/tmdbImage";
import { audioBadgeLabel, resolveAudioHint } from "../services/availabilityHints";
import { triggerBysePrewarm, cancelBysePrewarm } from "../services/bysePrewarm";

const FALLBACK_POSTER = "https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=500&q=80";

const handlePosterError = (e: React.SyntheticEvent<HTMLImageElement, Event>, backdropUrl?: string) => {
  const target = e.currentTarget;
  if (backdropUrl && target.src !== backdropUrl) {
    target.src = backdropUrl;
  } else {
    target.onerror = null;
    target.src = FALLBACK_POSTER;
  }
};

function ContentRowInner({
  title,
  items,
  isTop10 = false,
  aspect = "landscape",
  startNumber = 1,
  onItemClick,
  badge,
  customHeader,
  entranceDelayMs = 0
}: {
  title: string,
  items: any[],
  isTop10?: boolean,
  aspect?: "landscape" | "portait" | "portrait",
  startNumber?: number,
  onItemClick?: (id: number, item?: any) => void,
  badge?: string,
  customHeader?: React.ReactNode,
  /** Stagger de entrada da fileira (teto aplicado aqui: 300ms). */
  entranceDelayMs?: number
}) {
  // Entrada animada só na primeira montagem com itens: troca de lista
  // depois (refresh/snapshot) não refaz o stagger nem pisca a fileira.
  const [animateEntrance, setAnimateEntrance] = React.useState(true);
  const entranceStartedRef = React.useRef(false);
  const hasItems = Boolean(items?.length);
  React.useEffect(() => {
    if (!hasItems || entranceStartedRef.current) return;
    entranceStartedRef.current = true;
    const timer = setTimeout(() => setAnimateEntrance(false), 950);
    return () => clearTimeout(timer);
  }, [hasItems]);
  const rowRef = React.useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = React.useState(false);
  const [canScrollRight, setCanScrollRight] = React.useState(true);

  // Controle de arrastar com mouse e touch (Drag-to-scroll 1:1 sem resistência de snap)
  const isMouseDownRef = React.useRef(false);
  const startXRef = React.useRef(0);
  const scrollLeftRef = React.useRef(0);
  const hasDraggedRef = React.useRef(false);
  const [isDragging, setIsDragging] = React.useState(false);

  // Touch handlers para mobile
  const touchStartXRef = React.useRef(0);
  const touchStartYRef = React.useRef(0);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartXRef.current = e.touches[0].clientX;
    touchStartYRef.current = e.touches[0].clientY;
    hasDraggedRef.current = false;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const dx = Math.abs(e.touches[0].clientX - touchStartXRef.current);
    const dy = Math.abs(e.touches[0].clientY - touchStartYRef.current);
    // Se o movimento for predominantemente horizontal, marcamos como drag
    if (dx > 8 && dx > dy) {
      hasDraggedRef.current = true;
    }
  };

  const handleTouchEnd = () => {
    if (hasDraggedRef.current) {
      // Bloqueia o evento de click sintético que o navegador mobile dispara logo após o touch
      setTimeout(() => {
        hasDraggedRef.current = false;
      }, 150);
    }
  };

  const scrollRafRef = React.useRef<number | null>(null);

  const updateScrollButtons = React.useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth < 640) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = rowRef.current;
      if (!el) return;
      const { scrollLeft, scrollWidth, clientWidth } = el;
      const nextLeft = scrollLeft > 15;
      const nextRight = scrollLeft < scrollWidth - clientWidth - 15;
      setCanScrollLeft((prev) => (prev === nextLeft ? prev : nextLeft));
      setCanScrollRight((prev) => (prev === nextRight ? prev : nextRight));
    });
  }, []);

  React.useEffect(() => {
    updateScrollButtons();
    const el = rowRef.current;
    if (!el) return;
    el.addEventListener("scroll", updateScrollButtons, { passive: true });
    window.addEventListener("resize", updateScrollButtons, { passive: true });
    return () => {
      el.removeEventListener("scroll", updateScrollButtons);
      window.removeEventListener("resize", updateScrollButtons);
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [items, updateScrollButtons]);

  const handleScroll = (direction: "left" | "right") => {
    if (!rowRef.current) return;
    const scrollAmount = rowRef.current.clientWidth * 0.75;
    rowRef.current.scrollBy({
      left: direction === "left" ? -scrollAmount : scrollAmount,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
    });
  };

  const dragCleanupRef = React.useRef<(() => void) | null>(null);

  React.useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  // Arraste com o mouse com listeners no window para movimentação contínua e natural
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !rowRef.current) return; // Apenas botão esquerdo
    dragCleanupRef.current?.();
    isMouseDownRef.current = true;
    hasDraggedRef.current = false;
    startXRef.current = e.clientX;
    scrollLeftRef.current = rowRef.current.scrollLeft;

    const onWindowMouseMove = (moveEvent: MouseEvent) => {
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
      window.removeEventListener("mousemove", onWindowMouseMove);
      window.removeEventListener("mouseup", onWindowMouseUp);
      dragCleanupRef.current = null;
    };

    const onWindowMouseUp = () => {
      cleanup();
      setIsDragging(false);
      setTimeout(() => {
        hasDraggedRef.current = false;
      }, 100);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onWindowMouseMove);
    window.addEventListener("mouseup", onWindowMouseUp);
  };

  // Fileira vazia (ex.: tudo filtrado no perfil criança) não mostra
  // nem o cabeçalho — header órfão vazava título da fileira pessoal.
  if (!items || items.length === 0) return null;

  return (
    <section
      className={`relative group/row cv-auto-row ${animateEntrance ? "pi-site-row-in" : ""}`}
      style={animateEntrance ? ({ "--pi-delay": `${Math.min(300, Math.max(0, entranceDelayMs))}ms` } as React.CSSProperties) : undefined}
    >
      {/* Cabeçalho da Seção com Título e Botões Redondos de Navegação */}
      <div className="flex items-center justify-between mb-4 md:mb-6 pl-2 pr-4">
        {customHeader ? (
          customHeader
        ) : title ? (
          <h2 className="text-xl md:text-2xl font-bold text-white border-l-4 border-orange-500 pl-2 flex items-center gap-2">
            <span>{title}</span>
            {badge && (
              <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-400 border border-orange-500/30">
                {badge}
              </span>
            )}
          </h2>
        ) : <div />}

        {/* Botões Redondinhos de Navegação no Topo Direito (Apenas Mouse/Pointer, ignorados pelo Controle Remoto TV) */}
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
      </div>

      {/* Carrossel de Itens com suporte a Mouse Drag e Touch Swipe */}
      <div 
        ref={rowRef}
        onMouseDown={handleMouseDown}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        style={{
          scrollSnapType: isDragging ? "none" : "x proximity",
          touchAction: "pan-y pan-x pinch-zoom"
        }}
        className={`flex gap-4 md:gap-6 overflow-x-auto overflow-y-hidden scrollbar-hide select-none ${
          isTop10 
            ? "pt-5 pb-8 md:pt-6 lg:pb-10 pl-6 md:pl-8 pr-6 md:pr-8 scroll-pl-6 scroll-pr-6 md:scroll-pl-8 md:scroll-pr-8" 
            : "pt-5 pb-8 pl-5 md:pl-6 pr-6 md:pr-8 scroll-pl-5 md:scroll-pl-6 scroll-pr-6 md:scroll-pr-8"
        } ${
          isDragging ? "cursor-grabbing" : "cursor-grab snap-x snap-proximity"
        }`}
      >
        {items.map((item, idx) => (
          <ContentCard
            key={`cr-${item.id || item.title}-${idx}`}
            item={item}
            idx={idx}
            startNumber={startNumber}
            isTop10={isTop10}
            aspect={aspect}
            onItemClick={onItemClick}
            hasDraggedRef={hasDraggedRef}
            animateEntrance={animateEntrance}
          />
        ))}
      </div>
    </section>
  );
}

// Selo de áudio só de hint confirmado (batch/snapshot); desconhecido = sem
// selo. Não é focável nem clicável: layout/mobile/TV foco intactos.
const AudioBadge = ({ item, className }: { item: any; className: string }) => {
  // Hint confirmado/snapshot chegam fora das props: assina as duas fontes
  // para o selo aparecer mesmo com o card memoizado.
  React.useSyncExternalStore(subscribeAudioHints, getAudioHintVersion, getAudioHintVersion);
  React.useSyncExternalStore(subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, getAvailabilitySnapshotVersion);
  const label = audioBadgeLabel(resolveAudioHint(getAudioHint(Number(item?.tmdbId || item?.id), item?.mediaType || item?.type), item?.audioHint, item?.audioHintAt));
  if (!label) return null;
  return (
    <span className={`absolute z-20 px-2 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow-md pointer-events-none ${label === 'Dublado'
      ? 'bg-emerald-500/95 text-black'
      : 'bg-black/85 text-neutral-200 border border-white/10'} ${className}`}>
      {label}
    </span>
  );
};

const ContentCardInner = ({ item, idx, startNumber, isTop10, aspect, onItemClick, hasDraggedRef, animateEntrance }: any) => {
  // Stagger só nos primeiros cards visíveis, delay com teto de 280ms:
  // card fora da tela não entra atrasado ao rolar, clique nunca espera.
  const entrance = animateEntrance && idx < 8;
  const prewarmCard = () => {
    if (hasDraggedRef.current) return;
    if ((navigator as any)?.connection?.saveData) return;
    if (item?.type === "live" || item?.isLive || item?.type === "anime" || item?.isAnime) return;
    const targetId = Number(item?.tmdbId || item?.id);
    if (!Number.isInteger(targetId) || targetId < 1) return;
    const isSeries = item?.mediaType === "series" || item?.type === "series" || item?.type === "tv";
    triggerBysePrewarm({
      id: targetId,
      type: isSeries ? "tv" : "movie",
      season: isSeries ? (Number(item?.season) || 1) : undefined,
      episode: isSeries ? (Number(item?.episodeNumber) || 1) : undefined,
      name: String(item?.title || ""),
      // TV: D-pad pausando em card nao vira discovery em cadeia competindo
      // com decode de capa; hover de mouse mantem 450ms.
      debounceMs: document.documentElement.classList.contains("is-smart-tv") ? 1200 : 450,
      priority: "low",
    });
  };
  return (
    <div 
      tabIndex={0} 
      role="button" 
      data-tv-focusable="true"
      onMouseEnter={prewarmCard}
      onMouseLeave={() => cancelBysePrewarm(false)}
      onFocus={(e) => {
        const el = e.currentTarget;
        // TV: o motor espacial (useSmartTV) já rola só quando o card
        // está na borda; recentralizar aqui a cada passo do D-pad
        // brigava com ele. Mouse/toque: focar não pode deslizar o card
        // para fora do cursor (o clique se perdia no vizinho/ancestral).
        // Só teclado (focus-visible) rola, e só o mínimo (nearest).
        if (el.dataset.tvFocused !== "true" && el.matches(":focus-visible")) {
          el.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          });
        }
        prewarmCard();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || (e as any).keyCode === 13) {
          e.preventDefault();
          onItemClick && onItemClick(item.id, item);
        }
      }}
      onClick={(e) => {
        if (hasDraggedRef.current) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        onItemClick && onItemClick(item.id, item);
      }} 
      style={entrance ? ({ "--pi-delay": `${Math.min(280, idx * 40)}ms` } as React.CSSProperties) : undefined}
      className={`snap-start shrink-0 relative group cursor-pointer transition-transform duration-300 motion-reduce:transition-none motion-safe:[@media(hover:hover)]:hover:scale-105 hover:z-20 origin-bottom outline-none ${
        isTop10 ? "rounded-2xl" : "rounded-xl"
      } ${entrance ? "pi-site-card-in" : ""}`}
    >
      {isTop10 ? (
        <div className="flex relative items-end w-[280px] md:w-[320px] h-[160px] md:h-[180px] rounded-2xl">
          {/* Bold background number */}
          <span className="absolute left-1 bottom-0 text-[80px] md:text-[100px] leading-none font-black text-neutral-600/80 group-hover:text-orange-500/90 group-focus:text-orange-500 group-[.tv-focused]:text-orange-500 z-0 tracking-tighter drop-shadow-[0_4px_12px_rgba(0,0,0,0.9)] select-none transition-colors duration-300">
            {idx + startNumber}
          </span>
          {/* Image */}
          <div className="relative w-[78%] md:w-[80%] ml-auto h-full rounded-xl overflow-hidden shadow-lg border border-neutral-800 group-hover:border-orange-500/50 group-focus:border-orange-500/50 transition-colors z-10">
             {isCamForItem(item) && (
               <span className="absolute top-2 right-2 z-20 px-2 py-0.5 rounded bg-amber-500 text-black font-black text-[10px] tracking-wider uppercase shadow-md flex items-center gap-1">
                 CAM
               </span>
             )}
             <AudioBadge item={item} className="bottom-2 right-2" />
             <img
               src={resizeTmdbImageUrl(item.backdropUrl || item.imageUrl, cardImageSize("w780", "w500"))}
               alt={item.title}
               draggable={false}
               className="w-full h-full object-cover pointer-events-none"
               loading="lazy"
               decoding="async"
               onError={(e) => handlePosterError(e, item.posterUrl || item.imageUrl)}
             />
             <div className="absolute inset-0 bg-gradient-to-t from-black/80 to-transparent pointer-events-none"></div>
             <span className="absolute bottom-3 left-3 font-bold text-lg md:text-xl text-white uppercase tracking-wider text-shadow pointer-events-none">
               {item.title}
             </span>
          </div>
        </div>
      ) : (
        <div className={`relative rounded-xl overflow-hidden shadow-lg border border-neutral-800 group-hover:border-orange-500/50 transition-colors 
          ${aspect === 'landscape' ? 'w-[240px] md:w-[300px] h-[135px] md:h-[170px]' : 'w-[160px] md:w-[200px] h-[240px] md:h-[300px]'}`}>
          {item.provider && (
            <span className="absolute top-2 left-2 z-20 px-2 py-0.5 rounded bg-black/85 text-neutral-200 font-bold text-[9px] tracking-wider uppercase border border-white/10 shadow-md">
              {item.provider}
            </span>
          )}
          <AudioBadge item={item} className={item.provider ? "top-8 left-2" : "top-2 left-2"} />
          {isCamForItem(item) && (
            <span className="absolute top-2 right-2 z-20 px-2 py-0.5 rounded bg-amber-500 text-black font-black text-[10px] tracking-wider uppercase shadow-md flex items-center gap-1">
              CAM
            </span>
          )}
          <img 
            src={resizeTmdbImageUrl(item.imageUrl, aspect === 'landscape' ? cardImageSize("w780", "w500") : cardImageSize("w500", "w342"))}
            alt={item.title} 
            draggable={false}
            className="w-full h-full object-cover motion-safe:[@media(hover:hover)]:group-hover:scale-110 transition-transform duration-500 motion-reduce:transition-none pointer-events-none" 
            loading="lazy" 
            decoding="async"
            onError={(e) => handlePosterError(e, resizeTmdbImageUrl(item.backdropUrl, "w500"))}
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/20 to-transparent pointer-events-none"></div>
          <span className={`absolute ${aspect === 'landscape' ? 'bottom-3 left-3' : 'bottom-4 inset-x-0 mx-4 text-center font-black'} uppercase text-white drop-shadow-lg pointer-events-none`}>
            {item.title}
          </span>
        </div>
      )}
    </div>
  );
};

export const ContentCard = React.memo(ContentCardInner, (prev, next) => {
  // Todo campo que o card lê entra na comparação: sem backdropUrl/tmdbId/
  // mediaType o memo segurava capa e selo antigos quando só eles mudavam.
  // O selo também lê o hint global confirmado, então compara o rótulo
  // resolvido, não só o audioHint embutido no item.
  const badgeOf = (item: any) => audioBadgeLabel(resolveAudioHint(
    getAudioHint(Number(item?.tmdbId || item?.id), item?.mediaType || item?.type), item?.audioHint, item?.audioHintAt));
  return prev.item.id === next.item.id &&
         prev.item.tmdbId === next.item.tmdbId &&
         prev.item.type === next.item.type &&
         prev.item.mediaType === next.item.mediaType &&
         prev.item.title === next.item.title &&
         prev.item.imageUrl === next.item.imageUrl &&
         prev.item.posterUrl === next.item.posterUrl &&
         prev.item.backdropUrl === next.item.backdropUrl &&
         prev.item.quality === next.item.quality &&
         prev.item.provider === next.item.provider &&
         prev.item.isAnime === next.item.isAnime &&
         prev.item.isLive === next.item.isLive &&
         prev.item.season === next.item.season &&
         prev.item.episodeNumber === next.item.episodeNumber &&
         badgeOf(prev.item) === badgeOf(next.item) &&
         isCamForItem(prev.item) === isCamForItem(next.item) &&
         prev.idx === next.idx &&
         prev.isTop10 === next.isTop10 &&
         prev.aspect === next.aspect &&
         prev.startNumber === next.startNumber &&
         prev.animateEntrance === next.animateEntrance &&
         prev.onItemClick === next.onItemClick;
});

export const ContentRow = React.memo(ContentRowInner, (prev, next) => {
  // Itens comparados elemento a elemento: filtros da Home (kids/morto)
  // criam array novo a cada render com os mesmos objetos — identidade do
  // array sozinha derrubava o memo de todas as fileiras a cada tick do
  // hero. Objeto trocado (capa/selo novos) continua re-renderizando.
  const sameItems = prev.items === next.items || (
    Array.isArray(prev.items) && Array.isArray(next.items) &&
    prev.items.length === next.items.length &&
    prev.items.every((item: any, i: number) => item === next.items[i] && isCamForItem(item) === isCamForItem(next.items[i]))
  );
  return prev.title === next.title &&
         sameItems &&
         prev.isTop10 === next.isTop10 &&
         prev.aspect === next.aspect &&
         prev.startNumber === next.startNumber &&
         prev.badge === next.badge &&
         prev.customHeader === next.customHeader &&
         prev.entranceDelayMs === next.entranceDelayMs &&
         prev.onItemClick === next.onItemClick;
});
