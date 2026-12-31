import React from "react";
import {
  Lock,
  Unlock,
  X,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  Scan,
  AudioLines,
  AudioWaveform,
} from "lucide-react";
import type { NetflixPlayerSkinProps } from "../NetflixPlayerSkin";
import type { usePlayerVoiceAssistant } from "../../hooks/usePlayerVoiceAssistant";
import { QualityBadge } from "./QualityBadge";

// Barra superior da skin (cadeado, título, PiP, voz, tela cheia, fechar).
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface SkinTopBarProps {
  controlsVisible: boolean;
  isLocked: boolean;
  isMiniPlayer: boolean;
  isFullscreen: boolean;
  isLocking: boolean;
  topTitleText: string;
  aspectRatio: NetflixPlayerSkinProps['aspectRatio'];
  onToggleAspectRatio: NetflixPlayerSkinProps['onToggleAspectRatio'];
  handleTogglePiP: () => void;
  voiceSupported: boolean;
  voiceAwake: boolean;
  voiceListening: boolean;
  voiceContinuous: boolean;
  triggerPushToTalk: ReturnType<typeof usePlayerVoiceAssistant>['triggerPushToTalk'];
  toggleContinuousMode: ReturnType<typeof usePlayerVoiceAssistant>['toggleContinuousMode'];
  isEffectiveExternal: boolean;
  needsNativeFullscreenPrompt: boolean;
  onRequestNativeFullscreen: NetflixPlayerSkinProps['onRequestNativeFullscreen'];
  onToggleFullscreen: NetflixPlayerSkinProps['onToggleFullscreen'];
  onClose: NetflixPlayerSkinProps['onClose'];
  handleLockScreen: () => void;
  /** Opcionais: badge de qualidade/CAM ao lado do título. */
  quality?: string | null;
  isCam?: boolean;
  /** Botão extra na fileira direita (ex.: Assistir junto), renderizado
   * antes de fullscreen/X com a mesma geometria dos demais ícones. */
  extraRight?: React.ReactNode;
  /** Toggle "Auto Próx." — só aparece no mobile (classes na skin),
   * antes do AJUSTAR; no desktop ele fica na barra inferior. */
  autoplayNextToggle?: React.ReactNode;
}

export const SkinTopBar = React.memo(function SkinTopBar({
  controlsVisible,
  isLocked,
  isMiniPlayer,
  isFullscreen,
  isLocking,
  topTitleText,
  aspectRatio,
  onToggleAspectRatio,
  handleTogglePiP,
  voiceSupported,
  voiceAwake,
  voiceListening,
  voiceContinuous,
  triggerPushToTalk,
  toggleContinuousMode,
  isEffectiveExternal,
  needsNativeFullscreenPrompt,
  onRequestNativeFullscreen,
  onToggleFullscreen,
  onClose,
  handleLockScreen,
  quality,
  isCam,
  extraRight,
  autoplayNextToggle,
}: SkinTopBarProps) {
  return (
    <>
  {/* ========================================================
      1. BARRA SUPERIOR (HEADER EXATO DA NETFLIX)
      Centro: Título + Badge CAM | Direita: Tela Cheia + X
      ======================================================== */}
  {!isMiniPlayer && (
    <div
      className={`absolute top-0 left-0 right-0 z-20 px-3 sm:px-6 pt-[calc(max(0.625rem,var(--pi-safe-top))+var(--pi-overscan,0px))] sm:pt-[calc(max(1rem,var(--pi-safe-top))+var(--pi-overscan,0px))] [padding-left:calc(max(0.75rem,var(--pi-safe-left))+var(--pi-overscan,0px))] [padding-right:calc(max(0.75rem,var(--pi-safe-right))+var(--pi-overscan,0px))] flex items-center justify-between gap-2 sm:gap-4 transition-all duration-300 ${
        controlsVisible && !isLocked ? "opacity-100 translate-y-0 pointer-events-auto" : "opacity-0 -translate-y-4 pointer-events-none"
      }`}
    >
    {/* Esquerda: Cadeado (Lock) — só ícone, canto superior esquerdo, apenas em tela cheia */}
    {isFullscreen ? (
      <button
        onClick={handleLockScreen}
        title="Bloquear controles da tela"
        aria-label="Bloquear controles da tela"
        className="group min-w-[44px] min-h-[44px] flex items-center justify-center text-white/90 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black shrink-0"
      >
        {isLocking ? (
          <Lock className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.7] text-orange-500 scale-110 transition-transform animate-pulse motion-reduce:animate-none shrink-0" />
        ) : (
          <Unlock className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.7] text-white/80 group-hover:text-white transition-transform group-hover:scale-110 shrink-0" />
        )}
      </button>
    ) : (
      <div className="w-11 pointer-events-none" aria-hidden="true"></div>
    )}

    {/* Centro: Título formatado S1:E1 "Pilot" com Centralização Absoluta Perfeita.
        No mobile (largura <640px OU altura ≤500px — celular em paisagem
        passa de 640px de largura, mas continua sem espaço no topo) o
        título sai daqui e vai pra baixo, acima da barra de progresso
        (opção 3 escolhida pelo Near em 2026-12-26): topo só com botões,
        sem título por cima deles. Badges acompanham o título lá embaixo. */}
    <div className="absolute left-1/2 -translate-x-1/2 top-2.5 sm:top-4 bottom-0 flex items-center justify-center pointer-events-none max-w-[50%] sm:max-w-[65%] px-2 z-10 gap-2 max-sm:hidden [@media(max-height:500px)]:hidden">
      <span className="text-white text-xs sm:text-sm md:text-base font-semibold tracking-wide drop-shadow truncate block text-center">
        {topTitleText}
      </span>
      <QualityBadge quality={quality} isCam={isCam} className="hidden xs:inline-flex" />
      {isEffectiveExternal && (
        <span className="hidden xs:inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 shadow-sm shrink-0">
          Controles Nativos
        </span>
      )}
    </div>

    {/* Direita: Botão Aspect Ratio (Apenas em Tela Cheia) + Botão PiP + Botão Girar Tela + Botão Tela Cheia + Botão Fechar X */}
    <div className="flex items-center justify-end gap-1 sm:gap-2 ml-auto z-20">
      {/* Auto Próx. ANTES do AJUSTAR no mobile (inversão pedida pelo
          Near em 2026-12-31; no desktop o toggle do topo é display:none). */}
      {autoplayNextToggle}

      {/* Botão Aspect Ratio (Zoom / Preencher / Esticar) - Exibido exclusivamente em TELA CHEIA */}
      {isFullscreen && onToggleAspectRatio && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onToggleAspectRatio();
          }}
          className={`min-h-[44px] min-w-[44px] justify-center p-1.5 sm:p-2 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-full hover:bg-white/10 flex items-center gap-1 ${
            aspectRatio === "cover"
              ? "text-orange-400 bg-orange-500/20"
              : aspectRatio === "stretch"
              ? "text-amber-400 bg-amber-500/20"
              : "text-white/90 hover:text-white"
          }`}
          aria-label={`Proporção da tela: ${aspectRatio === "cover" ? "Preencher (Zoom)" : aspectRatio === "stretch" ? "Esticar" : "Ajustar (Padrão)"}. Toque para trocar`}
          title={`Proporção: ${
            aspectRatio === "cover" ? "Preencher (Zoom)" : aspectRatio === "stretch" ? "Esticar" : "Ajustar (Padrão)"
          }`}
        >
          <Scan className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.8]" />
          <span className="text-[10px] font-bold hidden sm:inline uppercase tracking-tight">
            {aspectRatio === "cover" ? "Zoom" : aspectRatio === "stretch" ? "Esticar" : "Ajustar"}
          </span>
        </button>
      )}

      {/* Botão Picture-in-Picture (Mini-Player Flutuante) */}
      <button
        onClick={(e) => {
          e.stopPropagation();
          handleTogglePiP();
        }}
        className={`min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 sm:p-2 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-full hover:bg-white/10 ${
          isMiniPlayer ? "text-orange-400 bg-orange-500/20" : "text-white/90 hover:text-white"
        }`}
        title={isMiniPlayer ? "Restaurar Player Normal" : "Mini-Player Flutuante (Picture-in-Picture)"}
        aria-label={isMiniPlayer ? "Restaurar player normal" : "Mini-player flutuante (picture-in-picture)"}
        aria-pressed={isMiniPlayer}
      >
        <PictureInPicture2 className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.8]" />
      </button>

      {/* Botão Assistente de Voz Infinity com Ícones & Animações Premium */}
      {voiceSupported && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            // Clique sempre (re)aciona a escuta: clicar de novo com o
            // assistente acordado desligava tudo (e persistia desligado),
            // aí chamar "Infinity" não respondia nem mostrava overlay.
            // Ligar/desligar é o menu de contexto / toque longo abaixo.
            triggerPushToTalk();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleContinuousMode();
          }}
          className={`p-1.5 sm:p-2 transition-all duration-300 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-full relative flex items-center justify-center min-h-[44px] min-w-[44px] ${
            voiceAwake
              ? "text-amber-300 border border-orange-500/70 bg-gradient-to-r from-orange-600/40 via-amber-600/35 to-orange-600/40 shadow-[0_0_20px_rgba(249,115,22,0.65)] scale-105"
              : "text-white/90 hover:text-white hover:bg-white/10"
          }`}
          aria-pressed={voiceAwake || voiceContinuous}
          aria-label={
            voiceAwake
              ? "Ouvindo comando de voz. Clique para desativar"
              : voiceContinuous && voiceListening
              ? "Falar comando de voz ou dizer Infinity"
              : "Ativar assistente de voz"
          }
          title={
            voiceAwake
              ? "Ouvindo comando agora! (Clique para desativar o assistente de voz)"
              : voiceContinuous && voiceListening
              ? 'Clique para falar um comando ou diga "Infinity" (Botão direito: Desativar)'
              : "Clique para ativar e falar comando de voz"
          }
        >
          {voiceAwake ? (
            <div className="relative flex items-center justify-center">
              <AudioWaveform className="w-5 h-5 sm:w-6 sm:h-6 text-orange-400 stroke-[2.2] animate-pulse motion-reduce:animate-none" />
              <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-emerald-400 animate-ping motion-reduce:animate-none" />
              <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-emerald-400" />
            </div>
          ) : voiceContinuous ? (
            <div className="relative flex items-center justify-center">
              <AudioLines className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
              <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-emerald-400/90" />
            </div>
          ) : (
            <AudioLines className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
          )}
        </button>
      )}

      {/* Botão de Transmitir removido e movido para a interface principal (DetailsPage) */}

      {isFullscreen && needsNativeFullscreenPrompt && onRequestNativeFullscreen && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRequestNativeFullscreen();
          }}
          className="p-1.5 sm:p-2 text-orange-400 hover:text-orange-300 bg-orange-500/15 hover:bg-orange-500/25 border border-orange-500/40 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-full min-h-[44px] min-w-[44px] flex items-center justify-center"
          title="Ativar Tela Cheia Real do Navegador (F)"
          aria-label="Ativar Tela Cheia Real do Navegador"
        >
          <Maximize2 className="w-5 h-5 sm:w-6 sm:h-6 stroke-[2]" />
        </button>
      )}

      {extraRight}

      <button
        onClick={(e) => {
          e.stopPropagation();
          onToggleFullscreen();
        }}
        className="p-1.5 sm:p-2 text-white/90 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-full hover:bg-white/10 min-h-[44px] min-w-[44px] flex items-center justify-center"
        title={isFullscreen ? "Sair da Tela Cheia / Widescreen (F)" : "Tela Cheia / Modo Widescreen (F)"}
        aria-label={isFullscreen ? "Sair da tela cheia" : "Tela cheia"}
      >
        {isFullscreen ? (
          <Minimize2 className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
        ) : (
          <Maximize2 className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
        )}
      </button>

      <button
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-label="Fechar reprodutor"
        className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 sm:p-2 text-white/90 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-full hover:bg-white/10"
        title="Fechar (Esc)"
      >
        <X className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
      </button>
    </div>
  </div>
  )}
    </>
  );
});
