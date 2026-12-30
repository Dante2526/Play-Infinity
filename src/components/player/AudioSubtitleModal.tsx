import React, { useRef } from "react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import {
  MessageSquareText,
  Subtitles,
  X,
  Check,
  Volume2,
} from "lucide-react";
import type { NetflixPlayerSkinProps } from "../NetflixPlayerSkin";
import type { useSubtitleCues } from "../../hooks/useSubtitleCues";
import { SubtitleAppearanceControls } from "./SubtitleAppearanceControls";
import type { SubtitleAppearance } from "../../utils/subtitleAppearance";
import type { SubtitleScaleMode } from "../../utils/subtitleSync";
import { groupServersByAudio, bestServerForAudio } from "../../services/playerServers";

// Modal de áudio (servidores) e legendas, com sincronia.
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface AudioSubtitleModalProps {
  showAudioSubtitleModal: boolean;
  setShowAudioSubtitleModal: React.Dispatch<React.SetStateAction<boolean>>;
  isClosing?: boolean;
  onRequestClose?: () => void;
  displayAudioServers: NonNullable<NetflixPlayerSkinProps['serversList']>;
  serversLoading?: boolean;
  activeServerKey: string;
  onServerChange: NetflixPlayerSkinProps['onServerChange'];
  /** Guest de watch party: troca de servidor é do anfitrião. A skin já
   * passa onServerChange undefined pro guest; a prop é o sinal explícito
   * quando disponível. */
  watchPartyGuest?: boolean;
  selectedServerBtnRef: React.RefObject<HTMLButtonElement | null>;
  selectedSubtitle: ReturnType<typeof useSubtitleCues>['selectedSubtitle'];
  chooseSubtitle: ReturnType<typeof useSubtitleCues>['chooseSubtitle'];
  subtitleUrl: NetflixPlayerSkinProps['subtitleUrl'];
  subtitleAlternatives: NetflixPlayerSkinProps['subtitleAlternatives'];
  activeSubtitleIndex: number;
  onSelectSubtitleAlternative: NetflixPlayerSkinProps['onSelectSubtitleAlternative'];
  subtitleStatus: NetflixPlayerSkinProps['subtitleStatus'];
  onRetrySubtitle: NetflixPlayerSkinProps['onRetrySubtitle'];
  vttCues: ReturnType<typeof useSubtitleCues>['vttCues'];
  vttFetching: boolean;
  vttLoadFailed: boolean;
  subtitleOffset: number;
  updateSubtitleOffset: ReturnType<typeof useSubtitleCues>['updateSubtitleOffset'];
  /** Correção de drift (escala): modo atual + fps conhecido da legenda. */
  subtitleScaleMode?: SubtitleScaleMode;
  updateSubtitleScaleMode?: (mode: SubtitleScaleMode) => void;
  subtitleFpsMilli?: number | null;
  handleSnapSubtitleToSpeech: ReturnType<typeof useSubtitleCues>['handleSnapSubtitleToSpeech'];
  /** Opcionais: aparência da legenda controlada. Sem eles, o controle
   *  persiste sozinho e avisa a skin via evento (useSubtitleAppearance). */
  subtitleAppearance?: SubtitleAppearance;
  onSubtitleAppearanceChange?: (prefs: SubtitleAppearance) => void;
}

export const AudioSubtitleModal = React.memo(function AudioSubtitleModal({
  showAudioSubtitleModal,
  setShowAudioSubtitleModal,
  isClosing = false,
  onRequestClose,
  displayAudioServers,
  serversLoading = false,
  activeServerKey,
  onServerChange,
  watchPartyGuest = false,
  selectedServerBtnRef,
  selectedSubtitle,
  chooseSubtitle,
  subtitleUrl,
  subtitleAlternatives,
  activeSubtitleIndex,
  onSelectSubtitleAlternative,
  subtitleStatus,
  onRetrySubtitle,
  vttCues,
  vttFetching,
  vttLoadFailed,
  subtitleOffset,
  updateSubtitleOffset,
  subtitleScaleMode = "auto",
  updateSubtitleScaleMode,
  subtitleFpsMilli,
  handleSnapSubtitleToSpeech,
  subtitleAppearance,
  onSubtitleAppearanceChange,
}: AudioSubtitleModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // Sem onServerChange (guest: a skin zera o handler) a lista continua
  // visível, mas a troca fica desabilitada com explicação —
  // clique no-op silencioso parecia botão quebrado.
  const serverChangeDisabled = watchPartyGuest || !onServerChange;
  // Troca de idioma (Near, 2026-12-30): servidores agrupados por áudio
  // provado; botões Dublado/Legendado só quando os DOIS têm servidor
  // confirmado neste conteúdo — tocar no outro troca direto pro
  // melhor servidor daquele áudio (onServerChange preserva a posição
  // e dá play, como a troca manual de servidor). Sem prova dos dois,
  // nenhum botão de idioma inventado.
  const audioGroups = groupServersByAudio(displayAudioServers);
  const activeAudio = displayAudioServers.find(srv => srv.key === activeServerKey)?.audio;
  const provenAudios = (['dub', 'leg'] as const).filter(audio => bestServerForAudio(displayAudioServers, audio));
  const showAudioToggle = !serversLoading && provenAudios.length === 2;
  const closeModal = onRequestClose ?? (() => setShowAudioSubtitleModal(false));
  // Escape/Voltar TV fecha só este modal (trap gerenciado), nunca o player.
  useFocusTrap(dialogRef, {
    active: showAudioSubtitleModal,
    initialFocus: selectedServerBtnRef.current ?? undefined,
    onEscape: closeModal,
  });
  return (
    <>
  {/* ========================================================
      MODAL: AUDIO & SUBTITLES (NETFLIX STYLE)
      ======================================================== */}
  {showAudioSubtitleModal && (
    <div
      onClick={(e) => {
        e.stopPropagation();
        closeModal();
      }}
      className={`absolute inset-0 z-50 bg-black/90 flex items-center justify-center p-4 [padding-top:max(1rem,env(safe-area-inset-top))] [padding-bottom:max(1rem,env(safe-area-inset-bottom))] [padding-left:max(1rem,env(safe-area-inset-left))] [padding-right:max(1rem,env(safe-area-inset-right))] ${isClosing ? "pi-site-backdrop-out" : "animate-in fade-in duration-200"} pointer-events-auto motion-reduce:animate-none`}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Áudio, servidor e legendas"
        onClick={(e) => e.stopPropagation()}
        className={`w-full max-w-sm sm:max-w-lg bg-[#161616] border border-neutral-800 rounded-2xl p-4 sm:p-5 shadow-2xl text-white space-y-3 sm:space-y-4 ${isClosing ? "pi-site-modal-out" : "animate-in zoom-in-95 duration-200"} pointer-events-auto max-h-[90%] overflow-y-auto motion-reduce:animate-none`}
      >
        {/* Cabeçalho */}
        <div className="flex items-center justify-between border-b border-neutral-800 pb-2 sm:pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-white">
              <MessageSquareText className="w-4 h-4 stroke-[2]" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white leading-tight">Áudio + Servidor</h3>
              <p className="text-xs text-neutral-400">Escolha o servidor e o idioma de reprodução</p>
            </div>
          </div>
          <button
            onClick={closeModal}
            aria-label="Fechar áudio e legendas"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 rounded-full hover:bg-neutral-800 text-neutral-400 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
            title="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
          {/* Coluna de Áudio */}
          <div className="space-y-2">
            <h4 className="text-xs uppercase font-bold text-neutral-400 tracking-wider flex items-center gap-1.5 px-0.5">
              <Volume2 className="w-3.5 h-3.5 text-neutral-400" />
              Áudio / Servidor
            </h4>
            {serverChangeDisabled && !serversLoading && (
              <p role="note" className="text-[11px] text-neutral-400 px-0.5">
                Você está como convidado — o anfitrião controla o servidor.
              </p>
            )}
            {showAudioToggle && (
              <div role="group" aria-label="Idioma do áudio" className="grid grid-cols-2 gap-1.5">
                {provenAudios.map((audio) => {
                  const isActiveAudio = activeAudio === audio;
                  const target = bestServerForAudio(displayAudioServers, audio);
                  return (
                    <button
                      key={audio}
                      disabled={serverChangeDisabled}
                      aria-pressed={isActiveAudio}
                      aria-label={isActiveAudio
                        ? `Áudio ${audio === 'dub' ? 'dublado' : 'legendado'}, atual`
                        : `Trocar para áudio ${audio === 'dub' ? 'dublado' : 'legendado'}`}
                      onClick={() => { if (!serverChangeDisabled && !isActiveAudio && target) onServerChange?.(target.key); }}
                      className={`min-h-[44px] px-3 py-2 rounded-xl text-xs sm:text-sm flex items-center justify-center gap-1.5 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black border ${serverChangeDisabled ? "opacity-60 cursor-not-allowed" : "cursor-pointer"} ${
                        isActiveAudio
                          ? "bg-white text-black font-bold border-white shadow-lg shadow-white/20"
                          : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                      }`}
                    >
                      {audio === 'dub' ? 'Dublado' : 'Legendado'}
                      {isActiveAudio && <Check className="w-4 h-4 text-black shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
            <div role="radiogroup" aria-label="Servidores de áudio" aria-busy={serversLoading} aria-disabled={serverChangeDisabled || undefined} className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
              {serversLoading ? (
                <>
                  {[0, 1, 2, 3].map((i) => (
                    <div
                      key={i}
                      aria-hidden="true"
                      className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-white/5 border border-white/10 animate-pulse motion-reduce:animate-none flex items-center"
                    >
                      <div className="h-3 w-2/3 bg-white/10 rounded-md" />
                    </div>
                  ))}
                  <p role="status" aria-live="polite" className="text-[11px] text-neutral-400 px-0.5 pt-0.5">Verificando servidores…</p>
                </>
              ) : displayAudioServers.length === 0 ? (
                <p role="status" className="text-[11px] text-neutral-400 px-0.5 pt-0.5">
                  Nenhum servidor confirmado com este conteúdo no momento.
                </p>
              ) : audioGroups.map((group) => (
                <div key={group.audio} role="group" aria-label={group.label} className="space-y-1.5">
                  {audioGroups.length > 1 && (
                    <p aria-hidden="true" className="text-[10px] uppercase font-bold text-neutral-500 tracking-wider px-0.5 pt-1">
                      {group.label}
                    </p>
                  )}
                  {group.servers.map((srv) => {
                const isSelected = activeServerKey === srv.key;
                // Item só com nome + áudio provado curto. Seletor só
                // lista confirmado (Near, 2026-12-25): sem item
                // "Não confirmado" — ou tem, ou não aparece.
                const audioLabel = srv.audio === 'dub' ? 'Dublado' : srv.audio === 'leg' ? 'Legendado' : null;
                const serverName = srv.label || srv.name || srv.key;
                return (
                  <button
                    key={srv.key}
                    role="radio"
                    disabled={serverChangeDisabled}
                    aria-disabled={serverChangeDisabled || undefined}
                    aria-checked={isSelected}
                    aria-label={`Servidor ${serverName}${audioLabel ? `, ${audioLabel}` : ""}${isSelected ? ", selecionado" : ""}`}
                    ref={isSelected ? selectedServerBtnRef : null}
                    onClick={() => { if (!serverChangeDisabled) onServerChange?.(srv.key); }}
                    className={`w-full min-h-[44px] text-left px-3.5 py-2 rounded-xl text-xs sm:text-sm flex items-center justify-between transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black border ${serverChangeDisabled ? "opacity-60 cursor-not-allowed" : "cursor-pointer"} ${
                      isSelected
                        ? "bg-white text-black font-bold border-white shadow-lg shadow-white/20"
                        : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                    }`}
                  >
                    <span className="font-medium truncate pr-2 min-w-0">
                      {serverName}
                      {audioLabel && (
                        <span className={`font-normal ${isSelected ? "text-black/70" : "text-neutral-400"}`}>
                          {` • ${audioLabel}`}
                        </span>
                      )}
                    </span>
                    {isSelected && <Check className="w-4 h-4 text-black shrink-0" />}
                  </button>
                );
                  })}
                </div>
              ))}
            </div>
          </div>

          {/* Coluna de Legendas */}
          <div className="space-y-2 min-w-0">
            <div className="flex items-center justify-between gap-2 px-0.5">
              <h4 className="text-xs uppercase font-bold text-neutral-400 tracking-wider flex items-center gap-1.5">
                <Subtitles className="w-3.5 h-3.5 text-neutral-400" />
                Legendas
              </h4>
              {(subtitleStatus === 'loading' || vttFetching) ? (
                <span role="status" aria-live="polite" className="text-[10px] text-neutral-400 font-medium">Buscando...</span>
              ) : vttCues.length > 0 && !vttLoadFailed ? (
                <span role="status" aria-live="polite" className="text-[10px] text-emerald-400 font-semibold">PT-BR pronta</span>
              ) : (subtitleStatus === 'unavailable' || vttLoadFailed) ? (
                <span role="status" aria-live="polite" className="text-[10px] text-amber-400/90 font-medium">Indisponível</span>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <button
                aria-pressed={selectedSubtitle === "on"}
                aria-label="Legenda ativada"
                onClick={() => chooseSubtitle("on")}
                className={`w-full min-h-[44px] text-left px-4 py-3 rounded-xl text-xs sm:text-sm flex items-center justify-between transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black border relative ${
                  selectedSubtitle === "on"
                    ? "bg-gradient-to-r from-emerald-500/10 to-emerald-500/5 text-emerald-400 font-bold border-emerald-500/50 shadow-lg shadow-emerald-500/10"
                    : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                }`}
              >
                <span>Ativada</span>
                {selectedSubtitle === "on" && <Check className="w-4 h-4 shrink-0 text-emerald-400" />}
              </button>

              <button
                aria-pressed={selectedSubtitle === "off"}
                aria-label="Legenda desativada"
                onClick={() => chooseSubtitle("off")}
                className={`w-full min-h-[44px] text-left px-4 py-3 rounded-xl text-xs sm:text-sm flex items-center justify-between transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black border relative ${
                  selectedSubtitle === "off"
                    ? "bg-gradient-to-r from-rose-500/10 to-rose-500/5 text-rose-400 font-bold border-rose-500/50 shadow-lg shadow-rose-500/10"
                    : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                }`}
              >
                <span>Desativada</span>
                {selectedSubtitle === "off" && <Check className="w-4 h-4 shrink-0 text-rose-400" />}
              </button>

              {selectedSubtitle === "on" && (
                <div className="mt-3 pt-3 border-t border-white/10">
                  <SubtitleAppearanceControls
                    value={subtitleAppearance}
                    onChange={onSubtitleAppearanceChange}
                  />
                </div>
              )}

              {selectedSubtitle === "on" && (!subtitleUrl || vttLoadFailed) && subtitleStatus !== 'loading' && !vttFetching && (
                <div className="mt-2 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-300 space-y-2">
                  <p className="leading-snug">Legenda PT-BR não encontrada para este título.</p>
                  {onRetrySubtitle && (
                    <button
                      onClick={onRetrySubtitle}
                      className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-200 text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                    >
                      Tentar buscar novamente
                    </button>
                  )}
                </div>
              )}

              {/* Controles de Sincronia de Legenda */}
              {selectedSubtitle === "on" && subtitleUrl && !vttLoadFailed && (
                <div className="mt-4 pt-3 border-t border-white/10 space-y-2.5">
                  {subtitleAlternatives.length > 1 && onSelectSubtitleAlternative && (
                    <div>
                      <p className="text-[10px] text-neutral-400 font-medium uppercase tracking-wide mb-1.5">
                        Versão da legenda ({activeSubtitleIndex + 1} de {subtitleAlternatives.length})
                      </p>
                      <div className="flex flex-col gap-1.5">
                        {subtitleAlternatives.map((alt, idx) => (
                          <button
                            key={alt.url}
                            aria-pressed={idx === activeSubtitleIndex}
                            aria-label={`Versão da legenda ${alt.label}`}
                            onClick={() => {
                              // Offset é POR VERSÃO: trocar restaura o
                              // salvo da versão nova (useSubtitleCues).
                              // Zerar aqui apagava o offset da versão
                              // atual E o da temporada ao só trocar.
                              onSelectSubtitleAlternative(idx);
                            }}
                            className={`w-full min-h-[44px] px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-left border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black ${
                              idx === activeSubtitleIndex
                                ? "bg-emerald-500/15 border-emerald-500/50 text-emerald-300"
                                : "bg-white/5 hover:bg-white/10 border-white/10 text-neutral-300"
                            }`}
                          >
                            {alt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] text-neutral-400 font-medium uppercase tracking-wide">
                      Ajuste da legenda ({(subtitleOffset > 0 ? "+" : "") + subtitleOffset.toFixed(1).replace(".", ",")}s)
                    </p>
                    {subtitleOffset !== 0 && (
                      <button
                        onClick={() => updateSubtitleOffset(0)}
                        aria-label="Voltar o ajuste da legenda para zero"
                        className="min-h-[44px] min-w-[44px] text-[10px] text-orange-400 hover:text-orange-300 font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black px-1.5 py-0.5"
                      >
                        Zerar
                      </button>
                    )}
                  </div>

                  <button
                    onClick={handleSnapSubtitleToSpeech}
                    className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 text-xs font-bold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                    title="Acerta a legenda com a fala que está começando agora"
                  >
                    Acertar com a fala agora
                  </button>

                  <div className="grid grid-cols-4 gap-1.5">
                    <button
                      aria-label="Atrasar legenda em 1 segundo"
                      onClick={() => updateSubtitleOffset(prev => prev - 1)}
                      className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                      title="Atrasar a legenda em 1 segundo"
                    >
                      -1s
                    </button>
                    <button
                      aria-label="Atrasar legenda em 0,2 segundo"
                      onClick={() => updateSubtitleOffset(prev => prev - 0.2)}
                      className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                      title="Atrasar a legenda um pouquinho"
                    >
                      -0,2s
                    </button>
                    <button
                      aria-label="Adiantar legenda em 0,2 segundo"
                      onClick={() => updateSubtitleOffset(prev => prev + 0.2)}
                      className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                      title="Adiantar a legenda um pouquinho"
                    >
                      +0,2s
                    </button>
                    <button
                      aria-label="Adiantar legenda em 1 segundo"
                      onClick={() => updateSubtitleOffset(prev => prev + 1)}
                      className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                      title="Adiantar a legenda em 1 segundo"
                    >
                      +1s
                    </button>
                  </div>
                  {updateSubtitleScaleMode && (
                    <div>
                      <p className="text-[10px] text-neutral-400 font-medium uppercase tracking-wide mb-1">
                        Legenda sai do tempo aos poucos?
                        {subtitleScaleMode === "auto" && (subtitleFpsMilli === 25000 || subtitleFpsMilli === 24000)
                          ? " Correção ligada."
                          : ""}
                      </p>
                      <p className="text-[10px] text-neutral-500 leading-tight mb-1.5">
                        Deixe no Automático. Só mude se ela for atrasando ou adiantando cada vez mais.
                      </p>
                      <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="Correção quando a legenda sai do tempo aos poucos">
                        {([
                          ["auto", "Automático"],
                          ["25-to-23976", "Correção 1"],
                          ["24-to-23976", "Correção 2"],
                          ["none", "Nenhuma"],
                        ] as Array<[SubtitleScaleMode, string]>).map(([mode, label]) => (
                          <button
                            key={mode}
                            role="radio"
                            aria-checked={subtitleScaleMode === mode}
                            aria-label={`Legenda sai do tempo aos poucos: ${label}`}
                            onClick={() => updateSubtitleScaleMode(mode)}
                            className={`min-h-[44px] px-1 py-1.5 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black ${
                              subtitleScaleMode === mode
                                ? "bg-emerald-500/15 border-emerald-500/50 text-emerald-300"
                                : "bg-white/5 hover:bg-white/10 border-white/10 text-neutral-300"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="text-[9px] text-neutral-500 text-center leading-tight">
                    Quando a pessoa começar a falar, toque em “Acertar com a fala agora”. Se ainda ficar um pouco fora, use −0,2s ou +0,2s.
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Botão de Fechar / Concluir */}
        <button
          onClick={() => setShowAudioSubtitleModal(false)}
          className="w-full min-h-[44px] py-2.5 bg-neutral-800 hover:bg-neutral-700 text-white text-xs sm:text-sm font-semibold rounded-xl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
        >
          Concluir
        </button>
      </div>
    </div>
  )}
    </>
  );
});
