import React from 'react';
import {
  Cast,
  X,
  Play,
  Pause,
  Volume1,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  PictureInPicture2,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  ListFilter,
} from 'lucide-react';
import type { LiveChannel } from '../../data/liveChannels';
import { ChannelLogo } from '../ChannelLogo';
import { LiveServerMenu, type LiveServerMenuProps } from './LiveServerMenu';
import { LiveQualityMenu, type LiveQualityMenuProps } from './LiveQualityMenu';

// Top/bottom bars do player ao vivo (presentacional: só props/callbacks).
// A gaveta de canais entra como children entre as duas barras, preservando
// a ordem original no DOM. O elemento de vídeo NÃO mora aqui.
// Extraído de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

interface LivePlayerControlsProps {
  channel: LiveChannel;
  showControls: boolean;
  hasError: boolean;
  streamHealth: 'online' | 'connecting' | 'error';
  isLoading: boolean;
  isPlaying: boolean;
  isBuffering: boolean;
  showChannelList: boolean;
  isMuted: boolean;
  volume: number;
  isFullscreen: boolean;
  showCastButton: boolean;
  /** Embed cross-origin: play/mudo/volume não são controláveis daqui. */
  isEmbedStream?: boolean;
  serverMenuProps: LiveServerMenuProps;
  /** Qualidade manual HLS; ausente/1 nível = menu não aparece. */
  qualityMenuProps?: LiveQualityMenuProps;
  onClose: () => void;
  onToggleChannelList: () => void;
  onPrevChannel: () => void;
  onTogglePlay: () => void;
  onNextChannel: () => void;
  onToggleMute: () => void;
  onVolumeChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onReloadStream: () => void;
  onOpenCast: () => void;
  onToggleMiniPlayer: () => void;
  onToggleFullscreen: () => void;
  children?: React.ReactNode;
}

export const LivePlayerControls: React.FC<LivePlayerControlsProps> = ({
  channel,
  showControls,
  hasError,
  streamHealth,
  isLoading,
  isPlaying,
  isBuffering,
  showChannelList,
  isMuted,
  volume,
  isFullscreen,
  showCastButton,
  isEmbedStream = false,
  serverMenuProps,
  qualityMenuProps,
  onClose,
  onToggleChannelList,
  onPrevChannel,
  onTogglePlay,
  onNextChannel,
  onToggleMute,
  onVolumeChange,
  onReloadStream,
  onOpenCast,
  onToggleMiniPlayer,
  onToggleFullscreen,
  children,
}) => {
  return (
    <>
{/* CONTROLES SUPERIORES (TOP BAR) */}
    <div 
inert={!showControls}
className={`absolute top-0 left-0 w-full p-3 sm:p-4 md:p-6 flex justify-between items-center bg-gradient-to-b from-black/90 via-black/40 to-transparent transition-opacity duration-300 z-30 ${
  showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
}`}
    >
<div className="flex items-center gap-2 sm:gap-3 min-w-0">
  <button
    onClick={onClose}
    className="p-2 sm:p-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white transition-all backdrop-blur-md cursor-pointer border border-white/10 shrink-0"
    title="Voltar aos canais"
  >
    <ChevronLeft className="w-4 h-4 sm:w-5 sm:h-5" />
  </button>

  <ChannelLogo
    channel={channel}
    size="sm"
    className="h-7 sm:h-8 min-w-[40px] max-w-[70px] sm:max-w-[90px] bg-black/40 px-1.5 py-1 rounded border border-white/10 shrink-0"
  />

  <div className="min-w-0">
    <div className="flex items-center gap-2">
      <h2 className="text-white font-bold text-sm sm:text-base md:text-lg drop-shadow truncate max-w-[110px] xs:max-w-[160px] sm:max-w-xs md:max-w-md">{channel.name}</h2>
    </div>
    {(channel.description || channel.currentProgram) && (
      <p className="text-[11px] sm:text-xs text-neutral-300 truncate max-w-[110px] xs:max-w-[160px] sm:max-w-xs md:max-w-md drop-shadow">
        Descrição do canal: {channel.description || channel.currentProgram}
      </p>
    )}
  </div>
</div>

<div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
  {/* Status do stream (Flutuante Centralizado em telas médias+) */}
  <div className="hidden sm:flex absolute top-16 md:top-6 left-1/2 -translate-x-1/2 items-center gap-1.5 px-3 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/10 text-xs text-neutral-300 pointer-events-none">
    <span className={`w-2 h-2 rounded-full ${
      hasError || streamHealth === 'error' ? 'bg-red-500' :
      (isLoading && !isPlaying) ? 'bg-yellow-500 animate-pulse' :
      isBuffering ? 'bg-yellow-500 animate-pulse' :
      'bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.8)]'
    }`}></span>
    <span>
      {hasError || streamHealth === 'error' ? 'Sem Sinal' :
       (isLoading && !isPlaying) ? 'Sintonizando...' :
       isBuffering ? 'Ajustando Buffer...' :
       'Sinal Estável'}
    </span>
  </div>

  {/* Botão Guia de Canais Rápido */}
  <button
    onClick={onToggleChannelList}
    className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-semibold backdrop-blur-md border transition-all cursor-pointer shrink-0 ${
      showChannelList ? 'bg-orange-600 text-white border-orange-500' : 'bg-black/60 hover:bg-black/80 text-neutral-200 border-white/10'
    }`}
  >
    <ListFilter className="w-3.5 h-3.5 shrink-0" />
    <span className="hidden md:inline">Guia de Canais</span>
  </button>

  {/* Botão Fechar */}
  <button
    onClick={onClose}
    className="p-2 sm:p-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white transition-all backdrop-blur-md cursor-pointer border border-white/10 shrink-0"
    title="Fechar"
  >
    <X className="w-4 h-4 sm:w-5 sm:h-5" />
  </button>
</div>
    </div>
      {children}
{/* CONTROLES INFERIORES (BOTTOM BAR) */}
    <div 
inert={!showControls}
className={`absolute bottom-0 left-0 w-full px-4 pt-4 md:px-6 md:pt-6 bg-gradient-to-t from-black/95 via-black/60 to-transparent transition-opacity duration-300 z-30 ${
  showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
}`}
style={{ paddingBottom: 'max(1.75rem, env(safe-area-inset-bottom, 1.75rem))' }}
    >
<div className="flex items-center justify-between gap-1 sm:gap-4 max-w-5xl mx-auto w-full">
  {/* Lado Esquerdo: Play, Vol, Próximo/Anterior */}
  <div className="flex items-center gap-1 sm:gap-2 md:gap-3 shrink min-w-0">
    <button
      onClick={onPrevChannel}
      className="p-1.5 sm:p-2 rounded-xl bg-white/5 hover:bg-white/15 text-neutral-300 hover:text-white transition-all cursor-pointer shrink-0"
      title="Canal Anterior (Seta Esquerda)"
    >
      <ChevronLeft className="w-4 h-4 sm:w-5 sm:h-5" />
    </button>

    <button
      onClick={onTogglePlay}
      disabled={isEmbedStream}
      className="p-2 sm:p-3 rounded-full bg-orange-600 hover:bg-orange-500 text-white transition-all shadow-lg shadow-orange-600/40 hover:scale-105 cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:scale-100"
      title={isEmbedStream ? 'Play/pausa pelo player da fonte (embed)' : isPlaying ? 'Pausar' : 'Reproduzir'}
    >
      {isPlaying ? <Pause className="w-4 h-4 sm:w-5 sm:h-5 fill-white" /> : <Play className="w-4 h-4 sm:w-5 sm:h-5 fill-white ml-0.5" />}
    </button>

    <button
      onClick={onNextChannel}
      className="p-1.5 sm:p-2 rounded-xl bg-white/5 hover:bg-white/15 text-neutral-300 hover:text-white transition-all cursor-pointer shrink-0"
      title="Próximo Canal (Seta Direita)"
    >
      <ChevronRight className="w-4 h-4 sm:w-5 sm:h-5" />
    </button>

    {/* Controle de Volume Aprimorado */}
    <div className="flex items-center gap-1 sm:gap-2 ml-0.5 sm:ml-2 bg-white/5 hover:bg-white/10 px-1.5 sm:px-2.5 py-1.5 rounded-xl border border-white/5 transition-all shrink-0">
      <button
        onClick={onToggleMute}
        disabled={isEmbedStream}
        className="p-1 rounded-lg hover:bg-white/15 text-neutral-300 hover:text-white transition-all cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
        title={isEmbedStream ? 'Som pelo player da fonte (embed)' : isMuted || volume === 0 ? 'Desmutar (M)' : 'Mutar (M)'}
      >
        {isMuted || volume === 0 ? (
          <VolumeX className="w-4 h-4 sm:w-5 sm:h-5 text-red-400" />
        ) : volume < 0.5 ? (
          <Volume1 className="w-4 h-4 sm:w-5 sm:h-5 text-neutral-200" />
        ) : (
          <Volume2 className="w-4 h-4 sm:w-5 sm:h-5 text-white" />
        )}
      </button>

      <div className="hidden sm:flex items-center gap-2">
        <input
          type="range"
          min="0"
          max="1"
          step="0.01"
          disabled={isEmbedStream}
          value={isMuted ? 0 : volume}
          onChange={onVolumeChange}
          style={{
            background: `linear-gradient(to right, #ea580c ${isMuted ? 0 : Math.round(volume * 100)}%, #404040 ${isMuted ? 0 : Math.round(volume * 100)}%)`
          }}
          className="w-16 sm:w-20 md:w-32 accent-orange-500 cursor-pointer h-2 rounded-lg appearance-none transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          title={isEmbedStream ? 'Volume pelo player da fonte (embed)' : `Volume: ${isMuted ? 0 : Math.round(volume * 100)}% (Use ↑ e ↓ para ajustar)`}
        />

        <span className="text-xs font-bold text-neutral-300 min-w-[34px] text-right tabular-nums select-none">
          {isMuted ? '0%' : `${Math.round(volume * 100)}%`}
        </span>
      </div>
    </div>

    {/* Recarregar Stream */}
    <button
      onClick={onReloadStream}
      className="p-1.5 sm:p-2 rounded-xl bg-white/5 hover:bg-white/15 text-neutral-300 hover:text-white transition-all cursor-pointer shrink-0"
      title="Sincronizar / Recarregar Transmissão Ao Vivo"
    >
      <RotateCcw className="w-4 h-4" />
    </button>

    <LiveServerMenu {...serverMenuProps} />
    {qualityMenuProps && <LiveQualityMenu {...qualityMenuProps} />}
  </div>

  {/* Lado Direito: PiP, Fullscreen */}
  <div className="flex items-center gap-1 sm:gap-2 shrink-0">
    {showCastButton && (
      <button type="button" onClick={onOpenCast}
        aria-label="Transmitir canal para TV" title="Transmitir canal para TV"
        className="p-1.5 sm:p-2 rounded-xl bg-white/5 hover:bg-white/15 text-neutral-300 hover:text-white transition-all cursor-pointer shrink-0">
        <Cast className="w-4 h-4 sm:w-5 sm:h-5" />
      </button>
    )}
    {/* Mini Player Flutuante (arrastável, continua tocando em qualquer página do app) */}
    <button
      onClick={onToggleMiniPlayer}
      className="p-1.5 sm:p-2 rounded-xl bg-white/5 hover:bg-white/15 text-neutral-300 hover:text-white transition-all cursor-pointer shrink-0"
      title="Mini Player Flutuante"
    >
      <PictureInPicture2 className="w-4 h-4" />
    </button>

    {/* Tela Cheia */}
    <button
      onClick={onToggleFullscreen}
      className="p-1.5 sm:p-2 rounded-xl bg-white/5 hover:bg-white/15 text-neutral-300 hover:text-white transition-all cursor-pointer shrink-0"
      title={isFullscreen ? 'Sair da Tela Cheia' : 'Tela Cheia (F)'}
    >
      {isFullscreen ? <Minimize className="w-4 h-4 sm:w-5 sm:h-5" /> : <Maximize className="w-4 h-4 sm:w-5 sm:h-5" />}
    </button>
  </div>
</div>
    </div>
    </>
  );
};
