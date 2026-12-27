import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useBackInterceptor } from '../../hooks/useBackInterceptor';
import { Search, Tv, X } from 'lucide-react';
import { liveChannelMatchesSearch, type LiveChannel } from '../../data/liveChannels';
import { scrollWithinContainer } from '../../utils/scrollWithinContainer';

// Gaveta lateral de canais do player ao vivo (presentacional: só props/callbacks).
// Extraída de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).
// Abre focada/rolada no canal atual; lista grande ganha busca e render
// limitado em janela ao redor do canal atual (D-pad não atravessa
// centenas de botões nem o DOM monta a lista inteira).

interface LiveChannelDrawerProps {
  channel: LiveChannel;
  allChannels: LiveChannel[];
  isClosing?: boolean;
  onClose: () => void;
  onSelectChannel: (channel: LiveChannel) => void;
}

const DRAWER_WINDOW = 80;

export const LiveChannelDrawer: React.FC<LiveChannelDrawerProps> = ({
  channel,
  allChannels,
  isClosing = false,
  onClose,
  onSelectChannel,
}) => {
  // Voltar fecha só a gaveta de canais, não o player ao vivo.
  useBackInterceptor(true, onClose);
  const [query, setQuery] = useState('');
  const currentIndex = allChannels.findIndex((c) => c.id === channel.id);
  const [windowStart, setWindowStart] = useState(() =>
    Math.max(0, Math.min(currentIndex - DRAWER_WINDOW / 2, Math.max(0, allChannels.length - DRAWER_WINDOW))),
  );
  const [windowCount, setWindowCount] = useState(DRAWER_WINDOW);
  const currentButtonRef = useRef<HTMLButtonElement | null>(null);
  const showSearch = allChannels.length > 12;

  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) return allChannels;
    return allChannels.filter((c) => liveChannelMatchesSearch(c, q));
  }, [allChannels, query]);

  const visible = query.trim()
    ? filtered.slice(0, windowCount)
    : filtered.slice(windowStart, windowStart + windowCount);
  const hasBefore = !query.trim() && windowStart > 0;
  const hasAfter = query.trim()
    ? filtered.length > windowCount
    : windowStart + windowCount < filtered.length;

  // Abrir: rola até o canal atual e foca nele (teclado/D-pad já nasce
  // no canal que está tocando, não no topo da lista).
  useEffect(() => {
    const button = currentButtonRef.current;
    if (button) {
      scrollWithinContainer(button, { block: 'center' });
      button.focus({ preventScroll: true });
    }
    // Só na abertura da gaveta.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
{/* GAVETA LATERAL DE CANAIS RÁPIDA (QUICK CHANNEL SWITCHER) */}
<div className={`absolute top-16 right-4 md:right-6 bottom-20 w-80 max-w-[85vw] bg-black/95 border border-white/10 rounded-2xl p-3 z-40 flex flex-col shadow-2xl overflow-hidden ${isClosing ? 'pi-site-drawer-right-out' : 'animate-in fade-in slide-in-from-right-4 duration-200'}`}>
  <div className="flex items-center justify-between pb-2 mb-2 border-b border-white/10">
    <h4 className="text-white font-bold text-xs uppercase tracking-wider flex items-center gap-1.5">
      <Tv className="w-3.5 h-3.5 text-orange-500" /> Trocar de Canal
    </h4>
    <button
      type="button"
      onClick={onClose}
      aria-label="Fechar lista de canais"
      className="min-h-[44px] min-w-[44px] flex items-center justify-center text-neutral-300 hover:text-white p-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
    >
      <X className="w-3.5 h-3.5" />
    </button>
  </div>

  {showSearch && (
    <div className="relative mb-2">
      <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
      <input
        type="search"
        value={query}
        onChange={(e) => { setQuery(e.target.value); setWindowCount(DRAWER_WINDOW); }}
        onKeyDown={(e) => e.stopPropagation()}
        placeholder="Buscar canal..."
        aria-label="Buscar canal"
        className="w-full min-h-[44px] pl-9 pr-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-orange-500/60"
      />
    </div>
  )}

  <div className="flex-1 overflow-y-auto space-y-1.5 pr-1 custom-scrollbar">
    {hasBefore && (
      <button
        type="button"
        onClick={() => {
          setWindowStart((start) => Math.max(0, start - DRAWER_WINDOW));
          setWindowCount((count) => count + DRAWER_WINDOW);
        }}
        className="w-full min-h-[44px] rounded-xl bg-white/5 hover:bg-white/10 text-neutral-300 text-xs font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
      >
        Mostrar canais anteriores
      </button>
    )}
    {visible.length === 0 && (
      <p className="py-6 text-center text-xs text-neutral-400">Nenhum canal encontrado.</p>
    )}
    {visible.map((c) => {
      const isCurrent = c.id === channel.id;
      return (
        <button
          type="button"
          key={c.id}
          ref={isCurrent ? currentButtonRef : undefined}
          aria-current={isCurrent ? 'true' : undefined}
          aria-label={isCurrent ? `${c.name} (canal atual)` : `Assistir ${c.name}`}
          onClick={() => onSelectChannel(c)}
          className={`w-full min-h-[44px] flex items-center gap-3 p-2 rounded-xl text-left transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
            isCurrent
              ? 'bg-orange-600/20 border border-orange-500/50 text-orange-400'
              : 'hover:bg-white/5 text-neutral-300 hover:text-white border border-transparent'
          }`}
        >
          <div className="w-8 h-8 rounded-lg bg-neutral-900 border border-white/10 flex items-center justify-center shrink-0 overflow-hidden">
            {c.logo ? (
              <img src={c.logo} alt={c.name} className="w-6 h-6 object-contain" onError={(e) => { (e.target as HTMLElement).style.display = 'none'; }} />
            ) : (
              <Tv className="w-4 h-4 text-orange-500" />
            )}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold truncate leading-tight">{c.name}</p>
            <p className="text-[10px] text-neutral-400 truncate">{c.category}</p>
          </div>
          {isCurrent && (
            <span className="w-2 h-2 rounded-full bg-orange-500 animate-pulse shrink-0"></span>
          )}
        </button>
      );
    })}
    {hasAfter && (
      <button
        type="button"
        onClick={() => setWindowCount((count) => count + DRAWER_WINDOW)}
        className="w-full min-h-[44px] rounded-xl bg-white/5 hover:bg-white/10 text-neutral-300 text-xs font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
      >
        Mostrar mais canais
      </button>
    )}
  </div>
</div>
    </>
  );
};
