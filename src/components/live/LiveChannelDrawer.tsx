import React from 'react';
import { useBackInterceptor } from '../../hooks/useBackInterceptor';
import { Tv, X } from 'lucide-react';
import type { LiveChannel } from '../../data/liveChannels';

// Gaveta lateral de canais do player ao vivo (presentacional: só props/callbacks).
// Extraída de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

interface LiveChannelDrawerProps {
  channel: LiveChannel;
  allChannels: LiveChannel[];
  onClose: () => void;
  onSelectChannel: (channel: LiveChannel) => void;
}

export const LiveChannelDrawer: React.FC<LiveChannelDrawerProps> = ({
  channel,
  allChannels,
  onClose,
  onSelectChannel,
}) => {
  // Voltar fecha só a gaveta de canais, não o player ao vivo.
  useBackInterceptor(true, onClose);
  return (
    <>
{/* GAVETA LATERAL DE CANAIS RÁPIDA (QUICK CHANNEL SWITCHER) */}
<div className="absolute top-16 right-4 md:right-6 bottom-20 w-80 max-w-[85vw] bg-black/90 backdrop-blur-xl border border-white/10 rounded-2xl p-3 z-40 flex flex-col shadow-2xl overflow-hidden animate-in fade-in slide-in-from-right-4 duration-200">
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

  <div className="flex-1 overflow-y-auto space-y-1.5 pr-1 custom-scrollbar">
    {allChannels.map((c) => {
      const isCurrent = c.id === channel.id;
      return (
        <button
          type="button"
          key={c.id}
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
  </div>
</div>
    </>
  );
};
