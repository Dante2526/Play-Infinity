import React, { useEffect, useRef } from 'react';
import { useBackInterceptor } from '../../hooks/useBackInterceptor';
import { Radio } from 'lucide-react';
import type { LiveChannel } from '../../data/liveChannels';
import type { EmbedServerStatus } from '../../hooks/useEmbedProbe';

// Seletor manual de servidores do player ao vivo (presentacional: só props/callbacks).
// Servidor 'dead' continua selecionável manualmente, com aviso no pai.
// Extraído de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

export interface LiveServerMenuProps {
  servers: LiveChannel['servers'];
  currentServer: LiveChannel['servers'][number] | undefined;
  selectedServerIndex: number;
  embedStatus: Record<number, EmbedServerStatus>;
  showServerMenu: boolean;
  onToggleMenu: () => void;
  onSelectServer: (index: number, isDead: boolean) => void;
}

export const LiveServerMenu: React.FC<LiveServerMenuProps> = ({
  servers,
  currentServer,
  selectedServerIndex,
  embedStatus,
  showServerMenu,
  onToggleMenu,
  onSelectServer,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = () => { if (showServerMenu) onToggleMenu(); };
  // Voltar fecha so o menu de servidor, nao o player ao vivo.
  useBackInterceptor(showServerMenu, closeMenu);
  useEffect(() => {
    if (!showServerMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) closeMenu();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
    // closeMenu le showServerMenu/onToggleMenu atuais via closure do efeito.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showServerMenu, onToggleMenu]);
  useEffect(() => {
    if (showServerMenu && (!servers || servers.length <= 1)) closeMenu();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showServerMenu, servers]);
  return (
    <>
{/* Seletor Manual de Servidores */}
{servers && servers.length > 1 && (
  <div ref={containerRef} className="relative shrink-0">
    <button
      type="button"
      aria-haspopup="menu"
      aria-expanded={showServerMenu}
      onClick={onToggleMenu}
      className={`flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer border shrink-0 ${
        showServerMenu ? 'bg-orange-600 text-white border-orange-500' : 'bg-white/5 hover:bg-white/10 text-neutral-300 border-white/5'
      }`}
      title="Escolher Servidor de Transmissão"
    >
      <Radio className="w-3.5 h-3.5 text-orange-400 shrink-0" />
      <span className="hidden md:inline">Servidor: </span>
      <span className="text-orange-400 max-w-[70px] sm:max-w-[110px] truncate">{currentServer?.name || `S${selectedServerIndex + 1}`}</span>
    </button>
    {showServerMenu && (
      <div className="absolute bottom-11 left-0 z-50 w-56 bg-black/95 border border-white/10 rounded-2xl p-1.5 shadow-2xl flex flex-col gap-1 animate-in fade-in slide-in-from-bottom-2 duration-150">
        <div className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider px-2 py-1 border-b border-white/10 flex items-center justify-between">
          <span>Opções de Servidor</span>
          <span className="text-[9px] text-neutral-500 normal-case tracking-normal font-medium">verde = online</span>
        </div>
        {servers
          .map((s, idx) => ({ s, idx }))
          .map(({ s, idx }) => {
            const status = embedStatus[idx];
            const isDead = status === 'dead';
            const isAlive = status === 'alive';
            const isProbing = status === 'probing';
            return (
              <button
                key={idx}
                type="button"
                onClick={() => onSelectServer(idx, isDead)}
                className={`flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-semibold text-left transition-all cursor-pointer ${
                  selectedServerIndex === idx
                    ? 'bg-orange-600 text-white'
                    : isDead
                      ? 'hover:bg-white/5 text-neutral-500 hover:text-neutral-400'
                      : 'hover:bg-white/10 text-neutral-300 hover:text-white'
                }`}
                title={isDead ? 'Sem sinal no momento' : isAlive ? 'Online' : isProbing ? 'Verificando...' : ''}
              >
              <span className={`truncate ${isDead && selectedServerIndex !== idx ? 'line-through opacity-60' : ''}`}>
                {s.name || `Servidor ${idx + 1}`}
              </span>
              <span className="flex items-center gap-1 ml-1.5 shrink-0">
                {isAlive && (
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${selectedServerIndex === idx ? 'bg-white' : 'bg-emerald-500'}`}
                    title="Online"
                  />
                )}
                {isProbing && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"
                    title="Verificando sinal..."
                  />
                )}
                {isDead && (
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${selectedServerIndex === idx ? 'bg-white/60' : 'bg-red-500'}`}
                    title="Sem sinal"
                  />
                )}
                {selectedServerIndex === idx && !status && (
                  <span className="w-1.5 h-1.5 rounded-full bg-white" />
                )}
              </span>
            </button>
          );
        })}
      </div>
    )}
  </div>
)}
    </>
  );
};
