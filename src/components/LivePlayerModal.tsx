import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import Hls from 'hls.js';
import {
  X,
  Play,
  Pause,
  VolumeX,
  Maximize2,
  RotateCcw,
  Tv,
  Settings,
  Radio,
  AlertCircle,
  Mic
} from 'lucide-react';
import { LiveChannel, dedupeLiveServers, decideLiveFreezeRecovery, resolveAdjacentChannelIndex } from '../data/liveChannels';
import { CastModal, controlCastMedia, endCastSession, getCastSessionState, reloadCastMedia, subscribeCastSession } from './CastModal';
import {
  liveQualityOptions, resolvePreferredLevelIndex, effectiveQualityHeight,
  loadLiveQualityPreference, saveLiveQualityPreference, initialAbrEstimateBps,
  playableLevelVerdict, liveQualityLabel, type LiveQualityOption,
} from '../services/liveQuality';
import { shouldClearLiveServerFailures } from '../services/playbackStartup';
import { deriveLiveStreamUrl } from '../services/liveStreamUrl';
import { fetchLiveCatalogue } from '../services/liveCatalogue';
import { startLiveDashEngine, resetLiveDashPlayer, pendingLiveDashDestroy, shouldHoldLiveWatchdog } from '../services/liveDashEngine';
import { Capacitor } from '@capacitor/core';
import { LiveChannelDrawer } from './live/LiveChannelDrawer';
import { LivePlayerControls } from './live/LivePlayerControls';
import { useEmbedProbe, type EmbedServerStatus } from '../hooks/useEmbedProbe';
import { useLiveVolume } from '../hooks/useLiveVolume';
import { useLiveMiniPlayer } from '../hooks/useLiveMiniPlayer';
import { useLiveFullscreen } from '../hooks/useLiveFullscreen';
import { registerBackInterceptor, shouldHandlePipEvent, shouldSuspendLiveEmbed } from '../utils/playerShellState';
import { getPipOwner } from '../utils/pipPlugin';
import { startVoiceCapture, isVoiceCaptureSupported, VoiceCaptureError, type VoiceCaptureHandle } from '../utils/voiceCapture';
import { parseBestLiveVoiceAlternative, type ParsedLiveVoiceCommand } from '../utils/liveVoiceCommands';
import { isMicrophonePermissionGranted, requestMicrophonePermission } from '../services/voicePermissionService';
import { resolveLiveMediaKey } from '../utils/smartTvKeys';
import { animatePlayerEntrance, animatePlayerExit, PLAYER_EXIT_DURATION_MS, prefersReducedMotion } from '../utils/playerExpandAnimation';

interface LivePlayerModalProps {
  channel: LiveChannel;
  allChannels: LiveChannel[];
  onClose: () => void;
  /**
   * true = troca aceita (kids/assinatura ok). Efeitos colaterais do
   * zap (reset de servidor, sair da suspensão/pausa, feedback de voz)
   * só acontecem após o aceite — rejeitado não pode despausar nem
   * anunciar sucesso do canal que não trocou.
   */
  onSelectChannel: (channel: LiveChannel) => boolean;
  onEditChannel?: (channel: LiveChannel) => void;
}

export const LivePlayerModal: React.FC<LivePlayerModalProps> = ({
  channel,
  allChannels,
  onClose,
  onSelectChannel,
  onEditChannel
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const [selectedServerIndex, setSelectedServerIndex] = useState<number>(0);
  const [refreshedServers, setRefreshedServers] = useState<{ channelId: string; servers: LiveChannel['servers'] } | null>(null);

  // Servidores idênticos (mesma URL/modo/embed) colapsam: "Servidor 2" nunca
  // é o mesmo stream do 1 disfarçado.
  const servers = useMemo(
    () => dedupeLiveServers(
      (refreshedServers?.channelId === channel.id ? refreshedServers.servers : channel.servers) || [],
    ),
    [channel.servers, channel.id, refreshedServers],
  );
  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const {
    isMuted,
    volume,
    applyUserVolume,
    toggleMute,
    handleVolumeChange,
    adjustVolume,
    setIsMuted,
  } = useLiveVolume(videoRef);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isBuffering, setIsBuffering] = useState<boolean>(false);
  const [hasError, setHasError] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [showControls, setShowControls] = useState<boolean>(true);
  const [showChannelList, setShowChannelList] = useState<boolean>(false);
  const [showCastModal, setShowCastModal] = useState<boolean>(false);
  // Cast Live ativo: TV é quem toca; local fica pausado e zap/troca de
  // servidor recarrega a mídia na TV (antes os dois tocavam e a TV
  // ficava no canal antigo).
  const [castActive, setCastActive] = useState<boolean>(() => {
    const session = getCastSessionState();
    return session.active && session.isLive;
  });
  const castActiveRef = useRef(castActive);
  castActiveRef.current = castActive;
  // Pausa intencional NA TV (item 6): zap/reload respeitam, controles
  // refletem o receiver. Erro/aviso da sessão aparecem no player.
  const [castPaused, setCastPaused] = useState<boolean>(() =>
    /^PAUSED$/i.test(getCastSessionState().playerState || ''));
  const castPausedRef = useRef(castPaused);
  castPausedRef.current = castPaused;
  const [castNotice, setCastNotice] = useState<string>('');
  // Servidores/token frescos do canal ativo (item 22): chegam via
  // prop (App atualiza o catálogo) e ficam PENDENTES sem interromper
  // o stream saudável; aplicam em reload/erro/zap.
  const pendingFreshServersRef = useRef<{ channelId: string; servers: LiveChannel['servers'] } | null>(null);
  const lastFreshApplyAtRef = useRef(0);
  const applyFreshServersRef = useRef<() => boolean>(() => false);
  const [showServerMenu, setShowServerMenu] = useState<boolean>(false);
  const [showQualityMenu, setShowQualityMenu] = useState<boolean>(false);
  const [streamHealth, setStreamHealth] = useState<'online' | 'connecting' | 'error'>('connecting');
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  // Embed suspenso em background: iframe desmontado (único jeito de
  // calar áudio cross-origin sem controle) até o usuário retomar.
  const [embedSuspended, setEmbedSuspended] = useState<boolean>(false);
  const freezeReloadsRef = useRef(0);
  const lastFreezeReloadAtRef = useRef(0);
  // Servidor único morto: reload com teto/backoff (nunca infinito).
  const singleServerReloadsRef = useRef(0);
  const lastSingleServerReloadAtRef = useRef(0);
  const singleServerReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Zerar o contador sem cancelar o backoff pendente deixava timer órfão:
  // disparava depois e derrubava canal já tocando (online/manual/estável).
  const clearSingleServerReloadTimer = () => {
    if (singleServerReloadTimerRef.current) {
      clearTimeout(singleServerReloadTimerRef.current);
      singleServerReloadTimerRef.current = null;
    }
  };
  // Embed 'dead' escolhido manualmente: auto-troca não desfaz na hora.
  const manualEmbedOverrideRef = useRef<number | null>(null);
  // Pausa intencional do usuário: recovery/online/watchdog nunca dão
  // play por cima dela (só toggle/voz/canal novo limpam).
  const userPausedRef = useRef(false);
  // Servidor escolhido manualmente neste canal: reconexão (online)
  // mantém a escolha em vez de voltar p/ o Servidor 1.
  const manualServerIndexRef = useRef<number | null>(null);
  // Troca automática adiada enquanto pausado/suspenso: aplica no play,
  // sem limpar a escolha manual nem dar play por cima da pausa.
  const pendingServerSwitchRef = useRef<string | null>(null);
  const switchToNextServerRef = useRef<(reason?: string) => void>(() => {});
  const channelIdRef = useRef(channel.id);
  channelIdRef.current = channel.id;
  const embedSuspendedAtRef = useRef(0);
  // Geração do resume embed (item 3, Varredura 2): o fetch do catálogo
  // após suspensão >5min leva até o deadline de 12s; sem geração, o
  // finally remontava o iframe em background se suspend() rodasse no
  // meio, duplicava o reload se resume() viesse 2x (suspendedMs já
  // zerado) e atualizava estado após zap/troca de servidor/unmount.
  // Toda suspensão, saída manual da suspensão, troca de
  // canal/servidor/embed e o cleanup incrementam a geração; o resume
  // captura seq+canal+índice e só conclui se ainda for o corrente.
  const embedResumeSeqRef = useRef(0);
  // Reload manual também busca o catálogo async: geração própria p/
  // reload novo/zap/unmount invalidarem o fetch anterior (o cast
  // recarregava com título/índice do canal anterior).
  const liveCatalogueReloadSeqRef = useRef(0);
  const modalDisposedRef = useRef(false);
  const selectedServerIndexRef = useRef(selectedServerIndex);
  selectedServerIndexRef.current = selectedServerIndex;
  // Última posição conhecida na lista (prev/next com canal fora da lista).
  const lastKnownChannelIndexRef = useRef(-1);
  // Navegação de canal p/ MediaSession do hook (handleNext/Prev nascem
  // abaixo; o ref é preenchido a cada render, depois das definições).
  const channelNavRef = useRef<{ next: () => void; previous: () => void } | null>(null);

  // Qualidade: preferência de altura salva (null = Auto/ABR), opções
  // reais do manifesto atual e altura em reprodução (rótulo honesto).
  const [preferredQualityHeight, setPreferredQualityHeight] = useState<number | null>(() => loadLiveQualityPreference());
  const preferredQualityRef = useRef(preferredQualityHeight);
  preferredQualityRef.current = preferredQualityHeight;
  const [qualityOptions, setQualityOptions] = useState<LiveQualityOption[]>([]);
  // Teto de codec do manifesto atual: autoLevelCapping so limita o ABR;
  // selecao manual (nextLevel) precisa do mesmo teto.
  const qualityCapIndexRef = useRef(-1);
  const [currentQualityHeight, setCurrentQualityHeight] = useState<number | null>(null);
  const activeResolutionLabel = liveQualityLabel({
    preferredHeight: preferredQualityHeight,
    currentHeight: currentQualityHeight,
    maxHeight: qualityOptions[0]?.height ?? null,
  });
  // Troca manual sem reiniciar: nextLevel vale do próximo fragmento,
  // sem flush/tela preta (currentLevel flusharia o buffer).
  const handleSelectQuality = useCallback((height: number | null) => {
    const saved = saveLiveQualityPreference(height);
    setPreferredQualityHeight(saved);
    preferredQualityRef.current = saved;
    const hls = hlsRef.current;
    if (hls) {
      const idx = resolvePreferredLevelIndex(hls.levels, saved);
      const cap = qualityCapIndexRef.current;
      try { hls.nextLevel = idx >= 0 && cap >= 0 ? Math.min(idx, cap) : idx; } catch {}
    }
  }, []);

  const controlsTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // Foco de teclado/TV dentro dos controles segura o auto-hide
  // (esconder embaixo do foco + inert jogava o foco p/ o body).
  const controlsFocusedRef = useRef<boolean>(false);
  const stallCountRef = useRef<number>(0);
  const lastStallTimeRef = useRef<number>(0);
  const failedServersRef = useRef<Set<number>>(new Set());

  // Aviso transitório sobre troca automática de servidor (ex.: áudio Dolby
  // AC-3 sem suporte) — pill escura no topo do player, some sozinha.
  const [serverNotice, setServerNotice] = useState<string>('');
  // Aviso de servidor (AC-3 etc.) não aparece sobre embed; aviso QUE É
  // sobre o embed (controle indisponível, servidor morto) aparece.
  const [serverNoticeOnEmbed, setServerNoticeOnEmbed] = useState<boolean>(false);
  const serverNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showServerNotice = useCallback((message: string, ms = 7000, onEmbed = false) => {
    setServerNotice(message);
    setServerNoticeOnEmbed(onEmbed);
    if (serverNoticeTimer.current) clearTimeout(serverNoticeTimer.current);
    serverNoticeTimer.current = setTimeout(() => setServerNotice(''), ms);
  }, []);

  // ─────────────────────────────────────────────────────────────────────────
  // Probe de vida dos servidores embed (fontes MinhaTela — isEmbed=true).
  //
  // O iframe usa sandbox sem allow-same-origin → origem opaca → o JS do
  // pai NÃO consegue ler o contentDocument do iframe. Ou seja: o player
  // não tem como detectar se o embed carregou um player real ou se caiu
  // num stub preto. A solução é um probe prévio via /api/embed-probe que
  // roda server-side, reusa o cache 5min do proxy sanitizador e devolve
  // { alive, hasPlayer } sem servir o HTML.
  //
  // Estado por servidor:
  //   undefined → ainda não probeado (ou não é embed)
  //   'probing' → probe em andamento
  //   'alive'   → probe disse que tem player
  //   'dead'    → probe disse que caiu no stub de fallback
  // ─────────────────────────────────────────────────────────────────────────
  const [embedStatus, setEmbedStatus] = useState<Record<number, EmbedServerStatus>>({});

  // Limpa o timer do aviso no desmonte do modal
  useEffect(() => {
    return () => {
      if (serverNoticeTimer.current) clearTimeout(serverNoticeTimer.current);
    };
  }, []);

  const liveEntranceAnimRef = useRef<Animation | null>(null);
  const liveExitAnimRef = useRef<Animation | null>(null);
  const liveCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [closingChannelDrawer, setClosingChannelDrawer] = useState(false);
  const channelDrawerCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const requestCloseChannelDrawer = useCallback(() => {
    if (channelDrawerCloseTimerRef.current) clearTimeout(channelDrawerCloseTimerRef.current);
    if (prefersReducedMotion()) {
      setClosingChannelDrawer(false);
      setShowChannelList(false);
      return;
    }
    setClosingChannelDrawer(true);
    channelDrawerCloseTimerRef.current = setTimeout(() => {
      channelDrawerCloseTimerRef.current = null;
      setClosingChannelDrawer(false);
      setShowChannelList(false);
    }, 180);
  }, []);

  const requestAnimatedLiveClose = useCallback(() => {
    if (liveCloseTimerRef.current) return;
    // Silencia áudio/embed na hora (0ms) enquanto o container faz fade/scale de saída.
    if (videoRef.current) {
      try { videoRef.current.pause(); } catch {}
    }
    embedSuspendedRef.current = true;
    setEmbedSuspended(true);
    const el = containerRef.current;
    if (el && !prefersReducedMotion()) {
      liveEntranceAnimRef.current?.cancel();
      liveExitAnimRef.current = animatePlayerExit(el);
      liveCloseTimerRef.current = setTimeout(() => {
        liveCloseTimerRef.current = null;
        liveExitAnimRef.current = null;
        onClose();
      }, PLAYER_EXIT_DURATION_MS);
      return;
    }
    onClose();
  }, [onClose]);

  useEffect(() => {
    if (containerRef.current && !prefersReducedMotion()) {
      liveEntranceAnimRef.current = animatePlayerEntrance(containerRef.current);
    }
    return () => {
      liveEntranceAnimRef.current?.cancel();
      liveExitAnimRef.current?.cancel();
      if (liveCloseTimerRef.current) clearTimeout(liveCloseTimerRef.current);
      if (channelDrawerCloseTimerRef.current) clearTimeout(channelDrawerCloseTimerRef.current);
    };
  }, []);

  const {
    isNativePiP,
    isMiniPlayer,
    miniPosition,
    isDragging,
    miniContainerRef,
    handleMiniHeaderPointerDown,
    handleMiniHeaderPointerMove,
    handleMiniHeaderPointerUp,
    handleClose,
    toggleInAppMiniPlayer,
    handleToggleMiniPlayer,
  } = useLiveMiniPlayer({
    videoRef,
    isPlaying,
    hasError,
    setIsPlaying,
    setIsFullscreen,
    isFullscreen,
    setShowChannelList,
    onClose: requestAnimatedLiveClose,
    channelTitle: channel.name,
    onUserPausedChange: (paused) => { userPausedRef.current = paused; },
    channelNavRef,
  });

  // Limpa histórico de falhas ao trocar de canal
  useEffect(() => {
    failedServersRef.current.clear();
    freezeReloadsRef.current = 0;
    lastFreezeReloadAtRef.current = 0;
    singleServerReloadsRef.current = 0;
    lastSingleServerReloadAtRef.current = 0;
    manualEmbedOverrideRef.current = null;
    manualServerIndexRef.current = null;
    pendingServerSwitchRef.current = null;
    userPausedRef.current = false;
    // Canal novo (inclusive embed->embed externo com mini aberto) nunca
    // herda a suspensão do anterior: o ajuste em fase de render limpa o
    // state, aqui limpam ref/timestamp p/ nenhum caminho (status do
    // efeito do player, resume longo) ler suspensão velha.
    embedSuspendedRef.current = false;
    embedSuspendedAtRef.current = 0;
    setEmbedSuspended(false);
    if (singleServerReloadTimerRef.current) {
      clearTimeout(singleServerReloadTimerRef.current);
      singleServerReloadTimerRef.current = null;
    }
  }, [channel.id]);

  // Desmonte: nenhum timer de reload pendente sobrevive ao modal e
  // nenhum fetch async (resume embed/reload/voz) conclui depois dele.
  // O setup limpa o disposed p/ a remontagem do StrictMode (dev) não
  // nascer morta.
  useEffect(() => {
    modalDisposedRef.current = false;
    return () => {
      modalDisposedRef.current = true;
      embedResumeSeqRef.current += 1;
      liveCatalogueReloadSeqRef.current += 1;
      if (singleServerReloadTimerRef.current) clearTimeout(singleServerReloadTimerRef.current);
    };
  }, []);

  // Auto-hide controls
  const resetControlsTimeout = useCallback(() => {
    if (controlsTimeoutRef.current) {
      clearTimeout(controlsTimeoutRef.current);
    }
    setShowControls(true);
    controlsTimeoutRef.current = setTimeout(() => {
      // Drawer/menu aberto segura os controles: esconder por baixo
      // deixava menu invisivel montado e fechava a gaveta na leitura.
      if (isPlaying && !isMiniPlayer && !showChannelList && !showServerMenu && !showQualityMenu && !controlsFocusedRef.current) {
        setShowControls(false);
      }
    }, 4000);
  }, [isPlaying, isMiniPlayer, showChannelList, showServerMenu, showQualityMenu]);

  useEffect(() => {
    resetControlsTimeout();
    return () => {
      if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    };
  }, [isPlaying, resetControlsTimeout]);

  // Notifica o app que o player ao vivo está aberto (para ocultar botões e controles flutuantes)
  useEffect(() => {
    document.body.classList.add('live-player-open');
    window.dispatchEvent(new CustomEvent('playinfinity:player_state', { detail: { isOpen: true } }));
    return () => {
      document.body.classList.remove('live-player-open');
      window.dispatchEvent(new CustomEvent('playinfinity:player_state', { detail: { isOpen: false } }));
    };
  }, []);

  // Função centralizada para alternar de servidor automaticamente em caso de queda ou erro
  const switchToNextServer = useCallback((reason?: string) => {
    // Cast ativo: quem toca é a TV, carregando a URL por conta própria.
    // Erro/timeout/codec do player LOCAL não prova nada sobre a TV e
    // trocar aqui recarregaria a mídia na TV à toa. Troca manual e zap
    // não passam por aqui e continuam valendo (a TV acompanha).
    if (castActiveRef.current) return;
    // Pausado/suspenso: adia a troca automática p/ o play. Trocar agora
    // recarregava/dava play por cima da pausa e apagava a escolha manual.
    if (userPausedRef.current || embedSuspendedRef.current) {
      pendingServerSwitchRef.current = reason || 'troca adiada';
      return;
    }
    // Item 22: erro pode ser token vencido — servidores frescos
    // pendentes aplicam primeiro (uma vez por janela); se o fresco
    // também falhar, a troca de servidor abaixo segue na lista nova.
    if (Date.now() - lastFreshApplyAtRef.current > 30_000
      && applyFreshServersRef.current()) {
      lastFreshApplyAtRef.current = Date.now();
      setIsLoading(true);
      setReloadNonce(prev => prev + 1);
      return;
    }
    if (servers.length <= 1) {
      // Servidor único morto NÃO recarrega para sempre: teto de 3
      // reloads com backoff crescente (mesma política do freeze) e
      // depois erro final com saída (tentar de novo / trocar de canal).
      const action = decideLiveFreezeRecovery({
        reloadsUsed: singleServerReloadsRef.current,
        lastReloadAt: lastSingleServerReloadAtRef.current,
        now: Date.now(),
        hasAlternative: false,
      });
      if (action === 'error') {
        console.warn(`[LivePlayer] Servidor único falhou repetidamente (${reason}). Parando reload automático.`);
        setHasError(true);
        setStreamHealth('error');
        setIsLoading(false);
        setIsBuffering(false);
        setErrorMessage('O único servidor desta emissora está fora do ar no momento. Tente novamente em instantes ou troque de canal.');
        return;
      }
      if (action === 'wait') {
        // Backoff entre reloads: agenda o próximo em vez de martelar.
        if (!singleServerReloadTimerRef.current) {
          const waitMs = Math.max(1000, 30000 * singleServerReloadsRef.current - (Date.now() - lastSingleServerReloadAtRef.current));
          console.log(`[LivePlayer] Servidor único falhou (${reason}). Novo reload em ${Math.round(waitMs / 1000)}s (backoff).`);
          setIsLoading(true);
          const fireSingleServerReload = () => {
            singleServerReloadTimerRef.current = null;
            // Cast entrou durante o backoff: reload local não roda
            // (ao encerrar o cast, a retomada remonta o player).
            if (castActiveRef.current) return;
            // Pausado/suspenso durante o backoff: reload remontava o
            // player por cima da pausa (spinner sobre vídeo parado) e
            // consumia o orçamento — rearma sem contar, igual aos
            // watchdogs do efeito do player; retomar decide.
            if (userPausedRef.current || embedSuspendedRef.current) {
              singleServerReloadTimerRef.current = setTimeout(fireSingleServerReload, 5000);
              return;
            }
            // Offline/escondido (fora do PiP): reload não prova nada
            // e consumiria o orçamento — rearma sem contar.
            if (shouldHoldLiveWatchdog({
              online: typeof navigator === 'undefined' || navigator.onLine !== false,
              hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
              inPip: typeof document !== 'undefined' && Boolean((document as any).pictureInPictureElement),
            })) {
              singleServerReloadTimerRef.current = setTimeout(fireSingleServerReload, 5000);
              return;
            }
            singleServerReloadsRef.current += 1;
            lastSingleServerReloadAtRef.current = Date.now();
            setReloadNonce(prev => prev + 1);
          };
          singleServerReloadTimerRef.current = setTimeout(fireSingleServerReload, waitMs);
        }
        return;
      }
      console.log(`[LivePlayer] Servidor único falhou (${reason}). Recarregando master playlist...`);
      singleServerReloadsRef.current += 1;
      lastSingleServerReloadAtRef.current = Date.now();
      setIsLoading(true);
      setReloadNonce(prev => prev + 1);
      return;
    }

    failedServersRef.current.add(selectedServerIndex);

    // Se todos os servidores deste canal já falharam, para de alternar e mostra mensagem clara com botão de recarregar
    if (failedServersRef.current.size >= servers.length) {
      console.warn(`[LivePlayer] Todos os ${servers.length} servidores do canal falharam.`);
      setHasError(true);
      setStreamHealth('error');
      setIsLoading(false);
      setErrorMessage('Todos os servidores disponíveis para esta emissora estão temporariamente fora do ar. Tente novamente em instantes.');
      return;
    }

    // Busca próximo servidor que ainda não falhou (prioriza fontes online que não estejam 'dead')
    let nextIdx = (selectedServerIndex + 1) % servers.length;
    let foundHealthy = false;
    for (let i = 0; i < servers.length; i++) {
      const candidate = (selectedServerIndex + 1 + i) % servers.length;
      if (!failedServersRef.current.has(candidate) && embedStatus[candidate] !== 'dead') {
        nextIdx = candidate;
        foundHealthy = true;
        break;
      }
    }
    if (!foundHealthy) {
      for (let i = 0; i < servers.length; i++) {
        const candidate = (selectedServerIndex + 1 + i) % servers.length;
        if (!failedServersRef.current.has(candidate)) {
          nextIdx = candidate;
          break;
        }
      }
    }

    console.log(`[LivePlayer] Alternando automaticamente de servidor (${servers[selectedServerIndex]?.name} -> ${servers[nextIdx]?.name}). Motivo: ${reason || 'queda ou erro'}`);
    manualServerIndexRef.current = null;
    setSelectedServerIndex(nextIdx);
  }, [servers, selectedServerIndex, embedStatus, embedSuspended]);
  switchToNextServerRef.current = switchToNextServer;

  // Recuperação automática em caso de queda e retorno de conexão com a internet
  useEffect(() => {
    const handleOnline = () => {
      // Pausado pelo usuário: reconectar não pode dar play nem recarregar
      // por cima da pausa — ele retoma quando quiser (toggle/reload).
      // Cast ativo idem: reconexão local não troca o servidor da TV.
      if (userPausedRef.current || castActiveRef.current) return;
      console.log('[LivePlayer] Conexão restaurada. Tentando reconectar transmissão...');
      failedServersRef.current.clear();
      freezeReloadsRef.current = 0;
      singleServerReloadsRef.current = 0;
      lastSingleServerReloadAtRef.current = 0;
      clearSingleServerReloadTimer();
      setHasError(false);
      setIsLoading(true);
      // Servidor manual continua sendo o escolhido; só sem escolha
      // manual a reconexão volta p/ o Servidor 1.
      if (manualServerIndexRef.current === null) setSelectedServerIndex(0);
      // Mesmo já estando no Servidor 1, remontar/recarregar de verdade:
      // sem o nonce, streamUrl não muda e o efeito do player não roda.
      setReloadNonce(prev => prev + 1);
    };

    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, []);

  // Troca de canal EXTERNA (página de TV/mini player aberto, sem passar
  // pelos handlers internos que resetavam o índice): servidor, status
  // de embed e erro do canal anterior NÃO vazam para o novo. Ajuste em
  // fase de render (padrão React) — re-renderiza antes do commit, sem
  // iniciar o stream do servidor errado e sem remontar o elemento de vídeo.
  const [serverChannelId, setServerChannelId] = useState<string>(channel.id);
  if (serverChannelId !== channel.id) {
    setServerChannelId(channel.id);
    setSelectedServerIndex(0);
    setEmbedStatus({});
    setHasError(false);
    setErrorMessage('');
    setIsLoading(true);
    setIsBuffering(false);
    setIsPlaying(true);
    setShowServerMenu(false);
    setStreamHealth('connecting');
    setQualityOptions([]);
    setCurrentQualityHeight(null);
    setEmbedSuspended(false);
  }

  // Determina a URL atual baseada no servidor selecionado e status de proxy
  const currentServer = servers[selectedServerIndex] || servers[0];
  const { proxyBase, streamUrl, isDashStream, isEmbedStream } = deriveLiveStreamUrl(
    currentServer,
    reloadNonce,
    Capacitor.isNativePlatform(),
  );

  // Sessão observável: encerramento externo (fechar player, logout,
  // kids removendo canal) reflete aqui sem badge fantasma. Erro e
  // aviso de legenda da sessão aparecem (itens 5/6); play/pause da TV
  // refletem nos controles.
  useEffect(() => subscribeCastSession((session) => {
    setCastActive(session.active && session.isLive);
    if (session.error) setCastNotice(session.error);
    else if (session.subtitleWarning) setCastNotice(session.subtitleWarning);
    if (session.active && session.isLive) {
      const paused = /^PAUSED$/i.test(session.playerState || '');
      setCastPaused(paused);
      setIsPlaying(!paused);
    } else {
      setCastPaused(false);
    }
  }), []);

  // Item 22: prop com servidores novos do MESMO canal fica pendente
  // (não interrompe o saudável); zap já nasce com a lista fresca da
  // gaveta. Aplicar = refreshedServers, que a memo de servers lê.
  const serversSignature = (list: LiveChannel['servers']) =>
    (list || []).map((s) => `${s.name}|${s.url}|${s.isEmbed ? 1 : 0}`).join('~');
  useEffect(() => {
    if (!channel.servers?.length) return;
    if (serversSignature(channel.servers) !== serversSignature(servers)) {
      pendingFreshServersRef.current = { channelId: channel.id, servers: channel.servers };
    }
    // servers é a lista aplicada; channel.servers, a fresca do App.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id, channel.servers]);
  const applyFreshServers = useCallback((): boolean => {
    const pending = pendingFreshServersRef.current;
    if (!pending || pending.channelId !== channelIdRef.current || !pending.servers?.length) {
      return false;
    }
    pendingFreshServersRef.current = null;
    setRefreshedServers({ channelId: pending.channelId, servers: pending.servers });
    return true;
  }, []);
  applyFreshServersRef.current = applyFreshServers;
  // Zap: pendente do canal anterior não vaza p/ o novo.
  useEffect(() => {
    if (pendingFreshServersRef.current
      && pendingFreshServersRef.current.channelId !== channel.id) {
      pendingFreshServersRef.current = null;
    }
  }, [channel.id]);

  // Com cast ativo o local NÃO toca: pausa na entrada/troca e barra
  // qualquer play automático (recovery/zap limpam userPausedRef).
  useEffect(() => {
    if (!castActive) return;
    // Local pausa; o estado play/pause exibido é o da TV.
    userPausedRef.current = castPausedRef.current;
    const video = videoRef.current;
    if (video && !video.paused) video.pause();
    setIsPlaying(!castPausedRef.current);
    if (!video) return;
    const keepPaused = () => {
      if (castActiveRef.current && !video.paused) video.pause();
    };
    video.addEventListener('play', keepPaused);
    return () => video.removeEventListener('play', keepPaused);
  }, [castActive, channel.id, streamUrl]);

  // Cast ativo não mantém HLS local baixando: ao entrar, para o load
  // da instância atual (zap/troca durante o cast nem cria outra — o
  // efeito do player retorna cedo); ao encerrar (botão, TV desconectou,
  // embed/DASH, falha de reload), remonta o player local na borda ao
  // vivo via nonce — sem isso o play local ficava sem fonte.
  const prevCastActiveRef = useRef(castActive);
  useEffect(() => {
    const wasCastActive = prevCastActiveRef.current;
    prevCastActiveRef.current = castActive;
    if (castActive) {
      try { hlsRef.current?.stopLoad(); } catch {}
      // Irmãos do HLS.js: DASH (Shaka segue baixando pausado) e HLS
      // nativo Safari (sem hlsRef; src vivo baixa em paralelo com a
      // TV) também param. Encerrar o cast remonta tudo via nonce +
      // castActive nas deps do efeito do player.
      const video = videoRef.current;
      if (video) {
        // _dashPlayer já pode ter saído no dispose do efeito do player
        // (cleanup roda antes deste efeito) com o destroy Shaka ainda
        // pendente: nesse caso NÃO cair no ramo nativo (removeAttribute
        // + load por cima do teardown) — a pendência no elemento é o
        // sinal de que era DASH, e encerrar o cast aguarda ela no
        // próximo attach.
        if ((video as any)._dashPlayer || pendingLiveDashDestroy(video)) void resetLiveDashPlayer(video);
        else if (!hlsRef.current && video.src) {
          try { video.removeAttribute('src'); video.load(); } catch {}
        }
      }
      return;
    }
    if (wasCastActive) {
      // Desconexão externa (TV/botão fora daqui): a pausa era do cast,
      // não do usuário. Limpar ANTES do reload — senão MANIFEST_PARSED/
      // watchdog retornam por userPausedRef e o local nunca retoma.
      userPausedRef.current = false;
      setReloadNonce((n) => n + 1);
    }
  }, [castActive]);

  // URL absoluta p/ o CastModal sem new URL no JSX: streamUrl vem do
  // catálogo/custom e inválido derrubava o render inteiro (tela preta).
  // Inválido => string vazia; o CastModal trata como sem link direto.
  const safeAbsoluteStreamUrl = (raw: string): string => {
    try { return new URL(raw, 'https://play-infinity.stream').href; } catch { return ''; }
  };

  // Zap/troca de servidor/resolução kids: TV acompanha a URL atual.
  // Servidor embed/DASH não é transmissível: encerra o cast em vez de
  // deixar a TV no canal/servidor anterior (inclusive custom adulto).
  const castReloadInFlightRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!castActive) return;
    if (isEmbedStream || isDashStream || !streamUrl) {
      void endCastSession();
      // Flip direto (não só via publish da sessão): sessão já morta
      // fora daqui não publica nada e castActive ficava true p/
      // sempre — iframe embed bloqueado/player local nunca remontava.
      setCastActive(false);
      userPausedRef.current = false;
      setIsPlaying(true);
      return;
    }
    let absoluteUrl = '';
    try {
      absoluteUrl = new URL(streamUrl, 'https://play-infinity.stream').href;
    } catch {
      return;
    }
    if (getCastSessionState().url === absoluteUrl) return;
    if (castReloadInFlightRef.current.has(absoluteUrl)) return;
    castReloadInFlightRef.current.add(absoluteUrl);
    // Race zap/fechar (item 4): retry só vale se canal/URL ainda
    // forem os atuais — retry do canal anterior não volta a TV p/ ele
    // depois do zap, nem ressuscita cast após fechar.
    const reloadChannelId = channel.id;
    const stillCurrent = () => castActiveRef.current
      && channelIdRef.current === reloadChannelId
      && getCastSessionState().active;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    void reloadCastMedia({ url: absoluteUrl, title: channel.name, isLive: true, autoplay: !embedSuspendedRef.current && !castPausedRef.current }).then((ok) => {
      if (ok || !stillCurrent()) {
        castReloadInFlightRef.current.delete(absoluteUrl);
        return;
      }
      // Uma nova tentativa espaçada; se a TV não aceitar, encerra a
      // sessão em vez de fingir sincronia com canal errado na TV.
      retryTimer = setTimeout(() => {
        if (!stillCurrent()) {
          castReloadInFlightRef.current.delete(absoluteUrl);
          return;
        }
        void reloadCastMedia({ url: absoluteUrl, title: channel.name, isLive: true, autoplay: !embedSuspendedRef.current && !castPausedRef.current }).then((retryOk) => {
          castReloadInFlightRef.current.delete(absoluteUrl);
          if (!retryOk && stillCurrent()) {
            void endCastSession();
            setCastActive(false);
            userPausedRef.current = false;
            const video = videoRef.current;
            if (video) void video.play().then(() => setIsPlaying(true)).catch(() => {});
          }
        });
      }, 2500);
    });
    return () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        castReloadInFlightRef.current.delete(absoluteUrl);
      }
    };
  }, [castActive, channel.id, channel.name, streamUrl, isEmbedStream, isDashStream]);

  const stopCastingAndResumeLocal = () => {
    void endCastSession();
    setCastActive(false);
    userPausedRef.current = false;
    const video = videoRef.current;
    if (video) void video.play().then(() => setIsPlaying(true)).catch(() => {});
    else setIsPlaying(true);
  };

  // Embed em background: sem <video> p/ pausar, o iframe seguia
  // tocando áudio escondido (tela bloqueada/Home sem PiP/aba oculta/
  // PiP dispensado/fone desconectado) e o botão pause do PiP nativo
  // era no-op. Suspender = desmontar o iframe; retomar = remontar na
  // borda ao vivo. Em PiP nativo/mini ele está visível: não suspende.
  const isNativePiPRef = useRef(isNativePiP);
  isNativePiPRef.current = isNativePiP;
  const isEmbedStreamRef = useRef(isEmbedStream);
  isEmbedStreamRef.current = isEmbedStream;
  const embedSuspendedRef = useRef(embedSuspended);
  embedSuspendedRef.current = embedSuspended;
  useEffect(() => {
    const suspend = () => {
      if (!isEmbedStreamRef.current) return;
      // Suspender invalida qualquer resume com fetch em andamento:
      // o finally dele não pode remontar o iframe em background.
      embedResumeSeqRef.current += 1;
      // Relógio da suspensão: resume em andamento já zerou o carimbo
      // com o iframe ainda desmontado — suspender de novo reinicia a
      // contagem (senão voltar >5min depois não re-buscava o catálogo).
      if (!embedSuspendedRef.current || !embedSuspendedAtRef.current) {
        embedSuspendedAtRef.current = Date.now();
      }
      embedSuspendedRef.current = true;
      setEmbedSuspended(true);
      setIsPlaying(false);
      // Suspensão é pausa intencional p/ o resto do modal: sem isto o
      // handler 'online' recarregava (nonce) e o efeito do player
      // marcava isPlaying=true com o iframe desmontado (auto-PiP/
      // MediaSession mentindo), e auto-troca p/ HLS em background
      // dava play escondido.
      userPausedRef.current = true;
    };
    const resume = () => {
      if (!embedSuspendedRef.current) return;
      const suspendedMs = embedSuspendedAtRef.current ? Date.now() - embedSuspendedAtRef.current : 0;
      embedSuspendedAtRef.current = 0;
      // Identidade deste resume: só conclui se nada o supersedeu —
      // suspend() (seq), saída manual da suspensão (embedSuspendedRef
      // já false, ex.: resume() 2x durante o fetch conclui na hora e
      // o finally velho não duplica o reload), zap (canal), troca de
      // servidor (índice) ou unmount (disposed). Sem guarda de
      // isEmbedStream no finish: se o catálogo fresco trocar
      // embed->HLS, concluir é o que limpa a pausa; a troca em si já
      // incrementa a geração no efeito abaixo.
      const resumeSeq = embedResumeSeqRef.current;
      const resumeChannelId = channelIdRef.current;
      const resumeServerIndex = selectedServerIndexRef.current;
      const isCurrentResume = () => !modalDisposedRef.current
        && embedResumeSeqRef.current === resumeSeq
        && embedSuspendedRef.current
        && channelIdRef.current === resumeChannelId
        && selectedServerIndexRef.current === resumeServerIndex;
      const finishResume = () => {
        if (!isCurrentResume()) return;
        embedSuspendedRef.current = false;
        setEmbedSuspended(false);
        setIsPlaying(true);
        userPausedRef.current = false;
        setReloadNonce((n) => n + 1);
        // Troca automática adiada na suspensão vale agora (no play).
        if (pendingServerSwitchRef.current) {
          const reason = pendingServerSwitchRef.current;
          pendingServerSwitchRef.current = null;
          switchToNextServerRef.current(reason);
        }
      };
      // Suspensão longa (MinhaTela): URL do catálogo pode ter expirado —
      // re-busca o canal antes de remontar; falha mantém a URL atual.
      if (suspendedMs > 5 * 60_000) {
        void fetchLiveCatalogue()
          .then((channels) => {
            // Fetch velho não aplica servidor fresco por cima de
            // suspensão nova/zap/troca/unmount (o finally é guardado
            // pelo mesmo isCurrentResume).
            if (!isCurrentResume() || !isEmbedStreamRef.current) return;
            const fresh = channels.find((c) => c.id === resumeChannelId);
            if (fresh?.servers?.length) {
              setRefreshedServers({ channelId: fresh.id, servers: fresh.servers });
            }
          })
          .catch(() => {})
          .finally(finishResume);
        return;
      }
      finishResume();
    };
    const onAppStopped = (e: Event) => {
      const inPip = Boolean((e as any)?.detail?.isPiP ?? (e as any)?.isPiP);
      if (shouldSuspendLiveEmbed({ isEmbed: isEmbedStreamRef.current, inPip })) suspend();
    };
    const onAudioNoisy = () => {
      if (shouldSuspendLiveEmbed({ isEmbed: isEmbedStreamRef.current, inPip: false })) suspend();
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') return;
      if (shouldSuspendLiveEmbed({ isEmbed: isEmbedStreamRef.current, inPip: isNativePiPRef.current })) suspend();
    };
    const onPipMode = (e: any) => {
      // Só o PiP do próprio Live afeta o embed (o do VOD, não).
      if (!shouldHandlePipEvent({ self: 'live', owner: getPipOwner(), eventSource: e?.detail?.source ?? e?.source })) return;
      const isPiP = Boolean(e?.detail?.isPiP ?? e?.isPiP);
      const dismissed = Boolean(e?.detail?.dismissed ?? e?.dismissed);
      if (isPiP) {
        // Entrou no PiP: visível. Desfaz suspensão espúria de um
        // visibilitychange que tenha chegado antes do pipModeChanged.
        resume();
      } else if (shouldSuspendLiveEmbed({ isEmbed: isEmbedStreamRef.current, inPip: false, dismissed })) {
        if (dismissed) suspend();
      }
    };
    const onPipControl = (e: any) => {
      if (!isEmbedStreamRef.current) return;
      if (!shouldHandlePipEvent({ self: 'live', owner: getPipOwner(), eventSource: e?.detail?.source ?? e?.source })) return;
      const action = e?.detail?.action ?? e?.action;
      if (action === 'pause') suspend();
      else if (action === 'play') resume();
      else if (action === 'toggle') {
        // Toggle sem estado real do iframe: usa a suspensão como estado.
        if (embedSuspendedRef.current) resume();
        else suspend();
      }
    };
    window.addEventListener('playinfinity:app_stopped', onAppStopped);
    window.addEventListener('playinfinity:audio_noisy', onAudioNoisy);
    window.addEventListener('pipModeChanged', onPipMode);
    window.addEventListener('pipControlAction', onPipControl);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('playinfinity:app_stopped', onAppStopped);
      window.removeEventListener('playinfinity:audio_noisy', onAudioNoisy);
      window.removeEventListener('pipModeChanged', onPipMode);
      window.removeEventListener('pipControlAction', onPipControl);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  // Trocar de canal/servidor ou embed<->não-embed invalida resume
  // com fetch em andamento (as guardas de identidade do resume
  // cobrem a janela até este efeito passivo rodar). Trocar p/
  // servidor não-embed (ou de canal) limpa a suspensão.
  useEffect(() => {
    embedResumeSeqRef.current += 1;
    if (!isEmbedStream) {
      embedSuspendedRef.current = false;
      setEmbedSuspended(false);
    }
  }, [isEmbedStream, channel.id, selectedServerIndex]);

  useEmbedProbe({
    channelId: channel.id,
    servers,
    proxyBase,
    currentServer,
    selectedServerIndex,
    embedStatus,
    setEmbedStatus,
    failedServersRef,
    showServerNotice,
    switchToNextServer,
    manualOverrideIndexRef: manualEmbedOverrideRef,
    castActive,
  });

  // Inicializa e carrega o stream com Hls.js com ABR 100% automático baseado na conexão
  useEffect(() => {
    let isMounted = true;
    setIsLoading(true);
    setHasError(false);
    setErrorMessage('');
    setStreamHealth('connecting');
    // Opções do servidor anterior não vazam: menu só com o manifesto novo.
    setQualityOptions([]);
    setCurrentQualityHeight(null);

    // Watchdogs segurados offline/escondido (fora do PiP): sem rede
    // ou com decode suspenso em background, freeze/timeout não prova
    // servidor morto — agir queimava a lista inteira. Recheck nos
    // timers e tick pulado nos intervalos reavaliam ao voltar.
    const watchdogHeld = () => shouldHoldLiveWatchdog({
      online: typeof navigator === 'undefined' || navigator.onLine !== false,
      hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
      inPip: isNativePiPRef.current,
    });

    // Embed primeiro: com iframe montado o elemento de vídeo não existe e o
    // retorno antecipado por video null deixava isLoading=true para
    // sempre ("Sintonizando..." eterno após pausar HLS e trocar p/ embed).
    if (isEmbedStream) {
      setStreamHealth("online");
      setIsLoading(false);
      setIsBuffering(false);
      // Suspenso (background/PiP pause) ou cast ativo (iframe nem
      // monta até o cast encerrar): não marcar tocando local.
      setIsPlaying(!embedSuspendedRef.current && !castActiveRef.current);
      return;
    }
    const video = videoRef.current;
    if (!video || !streamUrl) return;
    // Cast ativo: a TV toca; não criar Hls()/dash/src local consumindo
    // banda em paralelo. Zap/troca manual durante o cast só recarrega
    // a TV (efeito de cast); encerrar o cast remonta daqui via nonce.
    if (castActiveRef.current) {
      setIsLoading(false);
      setIsBuffering(false);
      setStreamHealth('online');
      setIsPlaying(false);
      return;
    }

    // Só esquece os servidores que falharam após reprodução estável
    // comprovada (fragmento bufferizado + currentTime avançando ~10s).
    // Limpar no MANIFEST_PARSED/loadedmetadata fazia servidores que entregam
    // o manifesto mas falham nos segmentos (ou no áudio AC-3) apagarem o
    // histórico, e o player alternava entre eles para sempre sem atingir
    // "todos falharam". Troca manual de canal/reload/online continuam
    // resetando como antes.
    let liveFragBuffered = false;
    let stableSince = 0;
    let stableStartTime = 0;
    let lastStableNote = 0;
    let liveFailuresCleared = false;
    const noteStableLivePlayback = (fragBufferedSignal = false) => {
      if (liveFailuresCleared) return;
      if (fragBufferedSignal) liveFragBuffered = true;
      const now = Date.now();
      if (video.paused) { stableSince = 0; return; }
      if (!stableSince || now - lastStableNote > 5000 || video.currentTime < stableStartTime) {
        stableSince = now;
        stableStartTime = video.currentTime;
      }
      lastStableNote = now;
      if (shouldClearLiveServerFailures({
        fragBuffered: liveFragBuffered,
        stablePlaybackMs: now - stableSince,
        currentTimeAdvancedSec: video.currentTime - stableStartTime,
        paused: video.paused,
        // Volume zerado também impede a guarda de AC-3 de rodar.
        muted: video.muted || video.volume === 0,
      })) {
        liveFailuresCleared = true;
        failedServersRef.current.clear();
        singleServerReloadsRef.current = 0;
        lastSingleServerReloadAtRef.current = 0;
        clearSingleServerReloadTimer();
      }
    };

    let recoveryTimeout: NodeJS.Timeout | null = null;
    const clearRecoveryTimeout = () => {
      if (recoveryTimeout) {
        clearTimeout(recoveryTimeout);
        recoveryTimeout = null;
      }
    };

    // Garante que o elemento inicie com volume no máximo (100%)
    applyUserVolume(video);

    // Destrói instância HLS prévia
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    // Destrói instância DASH (Shaka) prévia órfã. O destroy é
    // assíncrono: a pendência fica no elemento e o próximo attach
    // (startLiveDashEngine ou startHls) aguarda ela antes de anexar
    // no mesmo <video> — sem encadear, o teardown tardio vazava o
    // MediaSource/ClearKey velho ou derrubava o motor novo.
    void resetLiveDashPlayer(video);

    // Freeze/token expirado: 1 reload no mesmo servidor, depois troca com
    // backoff/teto — nunca reload infinito no servidor morto.
    const handleFreezeRecovery = (reason: string) => {
      if (!isMounted) return;
      const action = decideLiveFreezeRecovery({
        reloadsUsed: freezeReloadsRef.current,
        lastReloadAt: lastFreezeReloadAtRef.current,
        now: Date.now(),
        hasAlternative: servers.length > 1,
      });
      if (action === 'reload') {
        freezeReloadsRef.current += 1;
        lastFreezeReloadAtRef.current = Date.now();
        setIsLoading(true);
        setReloadNonce(prev => prev + 1);
      } else if (action === 'switch') {
        freezeReloadsRef.current = 0;
        lastFreezeReloadAtRef.current = 0;
        switchToNextServer(reason);
      } else if (action === 'error') {
        setHasError(true);
        setIsLoading(false);
        setIsBuffering(false);
        setStreamHealth('error');
        setErrorMessage('A transmissão travou repetidamente neste servidor.');
      }
      // 'wait': backoff entre reload e troca; próximo tick reavalia.
    };

    // Se for stream DASH (bolodechocolate), usa Shaka com ClearKey DRM
    // (motor em services/liveDashEngine; política de freeze/troca fica aqui)
    if (isDashStream) {
      const disposeDash = startLiveDashEngine({
        video,
        videoRef,
        streamUrl,
        proxyBase,
        reloadNonce,
        hasAlternative: servers.length > 1,
        freezeReloadsRef,
        userPausedRef,
        isInPipRef: isNativePiPRef,
        switchToNextServer,
        handleFreezeRecovery,
        noteStableLivePlayback,
        applyUserVolume,
        setIsBuffering,
        setIsLoading,
        setStreamHealth,
        setHasError,
        setErrorMessage,
        setIsMuted,
      });
      return () => {
        isMounted = false;
        disposeDash();
      };
    }

    const isIosDevice =
      typeof navigator !== 'undefined' &&
      (/iPad|iPhone|iPod/i.test(navigator.userAgent || '') ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
    const isSafariBrowser =
      typeof navigator !== 'undefined' &&
      /Safari/i.test(navigator.userAgent || '') &&
      !/Chrome|CriOS|Chromium|Android|Edg|OPR|FxiOS/i.test(navigator.userAgent || '');
    const preferNativeAppleHls =
      isIosDevice && Boolean(video.canPlayType('application/vnd.apple.mpegurl'));
    let hasConfirmedDecodableAudio = false;
    // Segmento em download: startLoad() do recovery de waiting aborta
    // o fragmento lento em voo e transforma stall curto em maior
    // (mesma razão do não-startLoad nos erros não-fatais abaixo).
    let fragInFlight = false;

    const startHls = () => {
      // Troca DASH→HLS (servidor/canal/fim de Cast): o destroy Shaka
      // do motor anterior pode estar pendente no elemento. Anexar o
      // HLS (attachMedia ou src nativo) por cima vazava o teardown
      // velho sobre o novo — adia o attach até a pendência resolver
      // (limitada no motor DASH, nunca trava a troca p/ sempre).
      // Cleanup durante a espera marca isMounted=false e o attach
      // adiado não acontece.
      const pendingDestroy = pendingLiveDashDestroy(video);
      if (pendingDestroy) {
        void pendingDestroy.then(() => { if (isMounted) startHls(); });
        return;
      }

      if (Hls.isSupported() && !preferNativeAppleHls) {
        // Configuração de Alta Resiliência Contínua (Anti-Travamento / Continuous Live Streaming)
        // ANTI-TELA-PRETA: ABR automático, buffers equilibrados, sem força de nível fixo
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          liveDurationInfinity: true,
          startLevel: -1,        // ABR automático — nunca forçar nível manualmente
          autoStartLoad: true,
          // Sem cap por tamanho do elemento: miniplayer/janela pequena
          // prendia o ABR em baixa ao voltar p/ tela cheia (VOD já usa
          // false em todos os wrappers). Banda manda, não o CSS.
          capLevelToPlayerSize: false,
          abrEwmaDefaultEstimate: initialAbrEstimateBps((navigator as any)?.connection?.downlink),
          abrBandWidthUpFactor: 0.85, // sobe de nível sem esperar o EWMA arrastar
          // Buffers maiores para TV ao vivo (evita stalls em redes instáveis)
          maxBufferLength: 60,
          maxMaxBufferLength: 120,
          backBufferLength: 10,
          // Live sync com janela mais curta = menos chance de flush total
          liveSyncDurationCount: 3,
          liveMaxLatencyDurationCount: 8,
          // watchdog mais conservador: não libera buffer de forma agressiva
          highBufferWatchdogPeriod: 5,
          maxBufferHole: 0.3,
          nudgeMaxRetry: 10,
          nudgeOffset: 0.2,
          manifestLoadingTimeOut: 25000,
          manifestLoadingMaxRetry: 8,
          levelLoadingTimeOut: 25000,
          levelLoadingMaxRetry: 8,
          fragLoadingTimeOut: 30000,
          fragLoadingMaxRetry: 20,
          fragLoadingRetryDelay: 800,
          fragLoadingMaxRetryTimeout: 35000,
        });

        hlsRef.current = hls;
        hls.loadSource(streamUrl);
        hls.attachMedia(video);

        const clearLoadingState = () => {
          if (!isMounted) return;
          setIsLoading(false);
          setIsBuffering(false);
        };

        // DETECÇÃO DE ÁUDIO NÃO-DECODIFICÁVEL: fontes Saimo (ex.: Servidor 1
        // do Premiere) usam áudio Dolby AC-3/E-AC-3 5.1 — navegadores NÃO
        // decodificam AC-3 via MSE/hls.js (o vídeo toca SEM SOM; o hls.js
        // degrada removendo a track de áudio). O codec aparece em dois
        // lugares: declarado no master (MANIFEST_PARSED) ou descoberto no
        // demux do segmento TS (BUFFER_CODECS — caso do Saimo, cujo master
        // não declara CODECS). Se NENHUM codec de áudio for suportado neste
        // aparelho: canal com múltiplos servidores → avança automaticamente
        // para o próximo (embeds MinhaTela tocam com áudio AAC) com aviso
        // visível; servidor único → avisa e segue mudo (vídeo ao menos funciona).
        const audioVerdict = { manifest: false, demux: false };
        const checkAudioCodecSupport = (codecs: Iterable<string>, origin: string): boolean => {
          const list = Array.from(codecs).filter(Boolean);
          if (list.length === 0) return false;
          // No iPhone/iPad (iOS 17.1+), window.MediaSource é undefined e o Safari usa ManagedMediaSource.
          // Se apenas window.MediaSource fosse lido, mediaSourceCtor?.isTypeSupported retornaria undefined
          // e !!undefined viraria false para TODOS os codecs (inclusive AAC mp4a.40.2).
          const mediaSourceCtor =
            (window as any).MediaSource ||
            (window as any).ManagedMediaSource ||
            (window as any).WebKitMediaSource;
          const canDecodeAudio = (codec: string) => {
            try {
              const normalized = codec.trim();
              if (/^mp4a\.(40|6[79b])/i.test(normalized)) return true;
              if (typeof mediaSourceCtor?.isTypeSupported !== 'function') return true;
              return !!mediaSourceCtor?.isTypeSupported?.(`audio/mp4; codecs="${codec}"`);
            } catch {
              return true; // sem MSE confiável p/ testar — não decide nada
            }
          };
          if (list.some(canDecodeAudio)) {
            hasConfirmedDecodableAudio = true;
            return false;
          }
          const codecList = list.join(', ');
          console.warn(`[LivePlayer] Áudio não suportado neste aparelho (${codecList}, detectado via ${origin}) — o vídeo ficaria mudo.`);
          if (servers.length > 1) {
            showServerNotice('Este servidor usa áudio Dolby (AC-3) que este aparelho não reproduz — mudando de servidor...');
            // Pequeno delay para o aviso ser visto antes do switch resetar o player.
            setTimeout(() => {
              if (isMounted) switchToNextServer(`áudio ${codecList} sem suporte neste aparelho`);
            }, 500);
          } else {
            // Servidor único: sem pra onde ir — avisa e toca mudo (vídeo ao menos funciona).
            showServerNotice('Este servidor usa áudio Dolby (AC-3) que este aparelho não reproduz — transmissão sem som.', 15000);
          }
          return true;
        };

        hls.on(Hls.Events.MANIFEST_LOADED, () => {
          if (!isMounted) return;
        });

        // Codec descoberto no DEMUX do segmento (BUFFER_CODECS dispara quando
        // o buffer é inicializado com o codec real da track de áudio).
        hls.on(Hls.Events.BUFFER_CODECS, (_event, data) => {
          if (!isMounted || audioVerdict.demux) return;
          const tracks = (data as any)?.tracks || (data as any) || {};
          const audioTrack = tracks?.audio;
          const videoTrack = tracks.video;
          const audiovideoTrack = tracks.audiovideo;

          const sniffed = new Set<string>();
          if (typeof audioTrack?.codec === 'string' && audioTrack.codec) sniffed.add(audioTrack.codec);
          if (typeof audioTrack?.levelCodec === 'string') {
            for (const c of audioTrack.levelCodec.split(',')) {
              if (c && c.trim()) sniffed.add(c.trim());
            }
          }

          if (sniffed.size > 0) {
            audioVerdict.demux = true;
            checkAudioCodecSupport(sniffed, 'demux');
            return;
          }

          // Se o segmento inicializou vídeo mas nenhuma track de áudio decodificável:
          // Fontes Saimo (ex.: Servidor 1 do SporTV/Premiere) usam áudio AC-3.
          // Quando !typeSupported.ac3, o TSDemuxer do hls.js descarta o áudio (audioPid=-1)
          // e o remuxer gera APENAS videoTrack, sem tracks.audio e sem audiovideo.
          if (videoTrack && !audioTrack && !audiovideoTrack && (hls.audioTracks?.length ?? 0) === 0) {
            audioVerdict.demux = true;
            console.warn('[LivePlayer] BUFFER_CODECS contém vídeo mas nenhuma track de áudio decodificável (áudio AC-3 descartado pelo TSDemuxer).');
            checkAudioCodecSupport(['ac-3'], 'demux (áudio descartado/sem suporte)');
          }
        });

        hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
          if (!isMounted) return;
          // Manifesto sozinho não prova reprodução: NÃO limpar as falhas
          // aqui (ver noteStableLivePlayback).

          // ANTI-TELA-PRETA: NUNCA forçar currentLevel (flush = tela
          // preta). Preferência manual entra por nextLevel (próximo
          // fragmento); Auto deixa o ABR escolher.
          const levels = data?.levels || [];
          // Codec declarado sem suporte (HEVC/AV1/AC-3 via MSE): teto
          // do ABR no maior nível decodificável; nenhum decodificável
          // troca de servidor com aviso verdadeiro em vez de tela
          // preta em loop de recoverMediaError.
          const mediaSourceCtor =
            (window as any).MediaSource || (window as any).ManagedMediaSource || (window as any).WebKitMediaSource;
          const verdict = playableLevelVerdict(levels, (codec, kind) => {
            if (kind === 'audio' && /^mp4a\.(40|6[79b])/i.test(codec)) return true;
            if (typeof mediaSourceCtor?.isTypeSupported !== 'function') return null;
            try {
              return !!mediaSourceCtor.isTypeSupported(
                `${kind === 'video' ? 'video' : 'audio'}/mp4; codecs="${codec}"`,
              );
            } catch { return null; }
          });
          if (verdict.allUnsupported) {
            const codecList = verdict.unsupportedCodecs.join(', ');
            if (servers.length > 1) {
              showServerNotice(`Este servidor usa codec (${codecList}) que este aparelho não reproduz — mudando de servidor...`);
              setTimeout(() => {
                if (isMounted) switchToNextServer(`codec ${codecList} sem suporte neste aparelho`);
              }, 500);
            } else {
              setHasError(true);
              setIsLoading(false);
              setIsBuffering(false);
              setStreamHealth('error');
              setErrorMessage(`Este canal usa um codec de vídeo/áudio (${codecList}) que este aparelho não reproduz.`);
            }
            return;
          }
          qualityCapIndexRef.current = verdict.capIndex;
          // Menu so com niveis decodificaveis: nao oferecer 1080p HEVC
          // em aparelho que so decodifica ate 720p AVC.
          setQualityOptions(liveQualityOptions(
            verdict.capIndex >= 0 ? levels.slice(0, verdict.capIndex + 1) : levels,
          ));
          if (verdict.capIndex >= 0) {
            try { hls.autoLevelCapping = verdict.capIndex; } catch {}
          }
          const preferredIndex = resolvePreferredLevelIndex(levels, preferredQualityRef.current);
          if (preferredIndex >= 0) {
            // Preferência acima do teto decodificável não fura o cap.
            try { hls.nextLevel = verdict.capIndex >= 0 ? Math.min(preferredIndex, verdict.capIndex) : preferredIndex; } catch {}
          }

          // Codec declarado no master (quando existe) — veredito imediato.
          if (!audioVerdict.manifest) {
            audioVerdict.manifest = true;
            const declared = new Set<string>();
            for (const lvl of data?.levels || []) {
              if (typeof lvl?.audioCodec !== 'string') continue;
              for (const c of lvl.audioCodec.split(',')) {
                if (c && c.trim()) declared.add(c.trim());
              }
            }
            if (declared.size > 0 && checkAudioCodecSupport(declared, 'manifesto')) {
              return; // vai trocar de servidor — não dá play num stream que ficaria mudo
            }
          }

          // Assegura volume inicial
          applyUserVolume(video);
          if (userPausedRef.current) { clearLoadingState(); return; }

          const playPromise = video.play();
          if (playPromise !== undefined) {
            playPromise.then(() => {
              if (isMounted) {
                if (!video.paused) setIsPlaying(true);
                clearLoadingState();
              }
            }).catch((err) => {
              // Pausa do usuário com play() pendente também rejeita:
              // retry mudo desfaria a pausa dele. Só autoplay bloqueado
              // (NotAllowedError, sem pausa intencional) cai no mudo —
              // AbortError (load/pause/seek interrompeu) e
              // NotSupportedError não podem mutar o canal p/ sempre.
              if (userPausedRef.current || err?.name !== 'NotAllowedError') { clearLoadingState(); return; }
              // Se o navegador bloquear autoplay com som (política Chrome/Mobile), inicia em mudo
              video.muted = true;
              setIsMuted(true);
              video.play().then(() => {
                if (isMounted) {
                  if (!video.paused) setIsPlaying(true);
                  clearLoadingState();
                }
              }).catch(() => {});
            });
          }
        });

        hls.on(Hls.Events.LEVEL_LOADED, () => {
          if (!isMounted) return;
        });

        hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          if (!isMounted) return;
          const level = hls.levels[data.level];
          setCurrentQualityHeight(level?.height ? Math.round(level.height) : null);
        });

        let networkErrorCount = 0;
        let mediaErrorCount = 0;

        hls.on(Hls.Events.FRAG_LOADING, () => {
          fragInFlight = true;
          if (!isMounted) return;
        });

        hls.on(Hls.Events.FRAG_LOADED, () => {
          fragInFlight = false;
          if (!isMounted) return;
          clearRecoveryTimeout();
          recoveryTimeout = setTimeout(() => {
            if (!isMounted) return;
            if (networkErrorCount > 0 || mediaErrorCount > 0) {
              console.log('[LivePlayer] Conexão estável. Resetando contadores de erro cumulativos.');
            }
            networkErrorCount = 0;
            mediaErrorCount = 0;
          }, 15000);
        });

        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          fragInFlight = false;
          if (!isMounted) return;
          // Somente agora temos vídeo real adicionado ao buffer de reprodução
          noteStableLivePlayback(true);
          setStreamHealth('online');
          setIsLoading(false);
          setIsBuffering(false);
        });

        hls.on(Hls.Events.BUFFER_APPENDED, () => {
          if (!isMounted) return;
          setStreamHealth('online');
          setIsLoading(false);
          setIsBuffering(false);
        });

        hls.on(Hls.Events.ERROR, (_event, data) => {
          // Erro encerra o download em voo (retry interno rearma via
          // FRAG_LOADING): sem isto o recovery de waiting nunca mais
          // chamaria startLoad neste servidor.
          fragInFlight = false;
          if (!isMounted) return;
          // Cast ativo: erro da instância local parada não religa o
          // download nem troca o servidor da TV.
          if (castActiveRef.current) return;
          clearRecoveryTimeout();
          
          if (data.fatal) {
            // Offline, erro de rede não prova servidor morto: contar/
            // trocar aqui queimava a lista inteira sem rede. O handler
            // 'online' remonta via nonce ao reconectar. Erro de mídia/
            // parsing segue agindo (veredito do stream, não da rede).
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR
              && typeof navigator !== 'undefined' && navigator.onLine === false) return;
            console.warn('[LivePlayer HLS Fatal Error]:', data.type, data.details);
            
            // Atalho para erros fatais que não recuperam com startLoad()/recoverMediaError():
            // - levelParsingError: proxy devolveu HTML em vez de m3u8 (Xtream 404 ou página de login)
            // - manifestParsingError: idem, mestre inválido
            // - levelLoadError: falha ao carregar variante após manifesto mestre válido
            // Para esses, hls.startLoad() só vai re-fazer a mesma requisição falha em loop.
            // Trocar de servidor imediatamente — sem contar 6 retries.
            const unrecoverableDetails = [
              Hls.ErrorDetails.LEVEL_PARSING_ERROR,
              Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
              (Hls.ErrorDetails as any).MANIFEST_PARSING_ERROR,
              (Hls.ErrorDetails as any).LEVEL_LOAD_ERROR,
              (Hls.ErrorDetails as any).MANIFEST_LOAD_TIMEOUT,
            ];
            if (unrecoverableDetails.includes(data.details)) {
              console.warn(`[LivePlayer] Erro fatal não-recuperável (${data.details}), alternando para próximo servidor imediatamente...`);
              switchToNextServer(`erro fatal ${data.details}`);
              return;
            }
            
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                networkErrorCount += 1;
                if (networkErrorCount <= 6) {
                  console.log(`[LivePlayer] Recuperando erro de rede HLS silenciosamente (${networkErrorCount}/6)...`);
                  hls.startLoad();
                } else {
                  console.log('[LivePlayer] Servidor instável ou desconectado, alternando automaticamente para próximo servidor...');
                  switchToNextServer('erro de rede hls');
                }
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                mediaErrorCount += 1;
                if (mediaErrorCount === 1) {
                  console.log('[LivePlayer] Recuperando erro de mídia HLS silenciosamente...');
                  hls.recoverMediaError();
                } else if (mediaErrorCount <= 6) {
                  hls.startLoad();
                } else {
                  console.log('[LivePlayer] Erro de mídia persistente, alternando para próximo servidor...');
                  switchToNextServer('erro de midia persistente');
                }
                break;
              default:
                switchToNextServer('erro fatal hls');
                break;
            }
          } else if (
            data.details === Hls.ErrorDetails.BUFFER_APPEND_ERROR ||
            data.details === (Hls.ErrorDetails as any).BUFFER_APPENDING_ERROR
          ) {
            // Erro de decode/append repetido (troca de codec no meio,
            // segmento corrompido): 1 recover, depois troca — nunca
            // ignorar p/ sempre com a imagem congelada.
            mediaErrorCount += 1;
            if (mediaErrorCount === 1) {
              try { hls.recoverMediaError(); } catch {}
            } else if (mediaErrorCount > 3) {
              switchToNextServer('erro de decode repetido');
            }
          }
          // Não-fatal (BUFFER_STALLED/NUDGE_ON_STALL/SEEK_OVER_HOLE/
          // HOLE): NÃO chamar startLoad() — ele aborta o segmento em
          // download e transforma micro-stall em stall maior. O nudge
          // interno do hls.js resolve; stall persistente segue nos
          // healers com prazo (recoveryAttemptTimer/frozenFrame).
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        // Reprodução HLS nativa do Safari / WebKit iOS (decodifica AAC e Dolby AC-3/E-AC-3 em hardware)
        hasConfirmedDecodableAudio = true;
        video.src = streamUrl;
        try {
          video.load();
        } catch {}
        
        const handleNativeLoadedMetadata = () => {
          if (!isMounted) return;
          // Metadados sozinhos não provam reprodução: NÃO limpar as falhas
          // aqui (ver noteStableLivePlayback).
          setIsLoading(false);
          setIsBuffering(false);
          setStreamHealth('online');

          applyUserVolume(video);
          if (userPausedRef.current) return;
          const playPromise = video.play();
          if (playPromise !== undefined) {
            playPromise.catch((err) => {
              if (userPausedRef.current || err?.name !== 'NotAllowedError') return; // pausa dele/AbortError, não autoplay bloqueado
              video.muted = true;
              setIsMuted(true);
              video.play().catch(() => {});
            });
          }
        };

        const handleNativeError = () => {
          if (!isMounted) return;
          // Offline idem HLS.js: não queima servidor sem rede; o
          // handler 'online' remonta via nonce ao reconectar.
          if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
          switchToNextServer('erro nativo video');
        };

        // Salva referência no elemento de vídeo temporariamente para facilitar o cleanup no unmount
        (video as any)._nativeMetaHandler = handleNativeLoadedMetadata;
        (video as any)._nativeErrorHandler = handleNativeError;

        video.addEventListener('loadedmetadata', handleNativeLoadedMetadata);
        video.addEventListener('error', handleNativeError);
      } else {
        setIsLoading(false);
        setHasError(true);
        setStreamHealth('error');
        setErrorMessage('Seu navegador não suporta reprodução direta HLS.');
      }
    };

    startHls();

    // Watchdog de sintonia inicial: força tentativa de disparo de playback (autoplay) aos 2.5s sem esconder o spinner prematuramente
    const initialLoadingWatchdogTimer = setTimeout(() => {
      if (!isMounted) return;
      const v = videoRef.current;
      if (v) {
        if (v.readyState >= 2 || v.currentTime > 0) {
          setIsLoading(false);
          setIsBuffering(false);
          // Frame pronto ≠ tocando: pausado (usuário/cast/autoplay
          // bloqueado) não pode acender isPlaying — controles e
          // MediaSession mentiam "tocando" sobre vídeo parado.
          setIsPlaying(!v.paused);
        }
        if (v.paused && !userPausedRef.current && (hlsRef.current || preferNativeAppleHls)) {
          console.log('[LivePlayer] Disparando playback pelo watchdog inicial...');
          v.play().catch((err) => {
            // Pausa do usuário durante o play() pendente rejeita a
            // promessa: retry mudo aqui desfaria a pausa dele. Idem
            // AbortError/NotSupportedError: só NotAllowedError muta.
            if (userPausedRef.current || err?.name !== 'NotAllowedError') return;
            v.muted = true;
            setIsMuted(true);
            v.play().catch(() => {});
          });
        }
      }
    }, 2500);

    // Pausa do usuário/cast não dispara troca: adia a checagem e só
    // decide quando ele retomar (sem frame até lá = servidor morto).
    let initialTimeoutServerSwitchTimer: ReturnType<typeof setTimeout>;
    const checkInitialTimeout = () => {
      if (!isMounted) return;
      if (userPausedRef.current || castActiveRef.current || watchdogHeld()) {
        initialTimeoutServerSwitchTimer = setTimeout(checkInitialTimeout, 5000);
        return;
      }
      const v = videoRef.current;
      // Sem frame após 18s troca mesmo se manifesto/metadados chegaram:
      // manifesto sem segmento decodificável é servidor morto, não sintonia.
      if (v && v.readyState < 2 && v.currentTime === 0) {
        if (servers.length > 1) {
          console.log('[LivePlayer] Timeout de sintonia inicial (18s sem frame), tentando próximo servidor...');
          switchToNextServer('timeout de sintonia');
        } else {
          handleFreezeRecovery('timeout de sintonia');
        }
      }
    };
    initialTimeoutServerSwitchTimer = setTimeout(checkInitialTimeout, 18000);

    // Detecção e recuperação ultra-rápida de travamentos (Buffer Stalls / Freeze Healer)
    let bufferStallTimer: NodeJS.Timeout | null = null;
    let recoveryAttemptTimer: NodeJS.Timeout | null = null;
    let bufferingDebounceTimer: NodeJS.Timeout | null = null;
    // Único ponto que desarma os três timers do waiting: playing,
    // timeupdate com avanço real, canplay tocando e cleanup usam o
    // mesmo helper — antes só o playing limpava recovery/stall e uma
    // retomada sem novo 'playing' (WebView/Safari) sofria startLoad
    // aos 4s e reload forçado aos 35s tocando normal.
    const clearBufferingTimers = () => {
      if (bufferingDebounceTimer) {
        clearTimeout(bufferingDebounceTimer);
        bufferingDebounceTimer = null;
      }
      if (recoveryAttemptTimer) {
        clearTimeout(recoveryAttemptTimer);
        recoveryAttemptTimer = null;
      }
      if (bufferStallTimer) {
        clearTimeout(bufferStallTimer);
        bufferStallTimer = null;
      }
    };
    // Âncora p/ provar avanço real no timeupdate (não só o evento):
    // só atualiza ao avançar além do epsilon, pausado (seek não conta
    // como retomada) ou ao voltar (reload/seek p/ trás) — assim
    // timeupdates frequentes somam até passar do epsilon.
    let lastTimeUpdateCurrentTime = -1;

    const handleWaiting = () => {
      // Debounce suave de 3.5s antes de exibir aviso de buffering (evita piscar em micro-pausas)
      if (!bufferingDebounceTimer) {
        bufferingDebounceTimer = setTimeout(() => {
          if (!isMounted) return;
          setIsBuffering(true);
        }, 3500);
      }

      if (bufferStallTimer) clearTimeout(bufferStallTimer);
      if (recoveryAttemptTimer) clearTimeout(recoveryAttemptTimer);

      // Tentativa de recarga suave aos 4 segundos para destravar a fila
      // de rede — SÓ sem segmento em voo: startLoad() com fragmento
      // lento baixando aborta o download e recomeça do zero (stall de
      // 4s virava stall maior, em loop a cada waiting). Com voo, só
      // reavalia em 4s; o timeout/retry do hls.js e o teto de 35s
      // abaixo decidem o fragmento pendurado de verdade.
      const attemptWaitingRecovery = () => {
        if (!isMounted || !videoRef.current) return;
        // Cast ativo: startLoad local voltaria a baixar em paralelo
        // com a TV. Pausa do usuário mantém o preload (comentário abaixo).
        if (castActiveRef.current) return;
        // Offline: startLoad só gera erro de rede; reavalia em 4s
        // (o 'online' também remonta via nonce ao reconectar).
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          recoveryAttemptTimer = setTimeout(attemptWaitingRecovery, 4000);
          return;
        }
        if (fragInFlight) {
          recoveryAttemptTimer = setTimeout(attemptWaitingRecovery, 4000);
          return;
        }
        const v = videoRef.current;
        if (hlsRef.current) {
          hlsRef.current.startLoad();
        }
        // Pausa do usuário durante o buffering é intencional: recovery
        // recarrega fragmentos, mas não dá play por cima dela.
        if (v.paused && !userPausedRef.current) {
          v.play().catch(() => {});
        }
      };
      recoveryAttemptTimer = setTimeout(attemptWaitingRecovery, 4000);

      // Se ficar congelado no buffering por mais de 35s seguidos, alterna para o próximo servidor se houver.
      // Pausa do usuário/cast durante o buffering adia a decisão: só
      // recupera quando ele retomar e o stall persistir (retomada
      // provada — playing/timeupdate avançando/canplay — desarma).
      const checkBufferStall = () => {
        if (!isMounted) return;
        if (userPausedRef.current || castActiveRef.current || watchdogHeld()) {
          bufferStallTimer = setTimeout(checkBufferStall, 5000);
          return;
        }
        console.log('[LivePlayer] Buffering persistente (35s) detectado.');
        handleFreezeRecovery('buffering prolongado');
      };
      bufferStallTimer = setTimeout(checkBufferStall, 35000);
    };

    const handlePlaying = () => {
      clearBufferingTimers();
      setIsLoading(false);
      setIsBuffering(false);
      if (!video.paused) setIsPlaying(true);
      setStreamHealth('online');
      noteStableLivePlayback(true);
    };

    // Ao avançar o tempo de reprodução, cancela qualquer aviso de buffering pendente imediatamente
    let audioDecodedCheckPassed = false;
    const handleTimeUpdate = () => {
      noteStableLivePlayback();
      // Retomada provada: tocando e currentTime avançou de verdade
      // desde a âncora. Desarma recovery (4s) e stall (35s) também —
      // sem isto, quem retoma via timeupdate sem novo 'playing'
      // levava startLoad/reload tocando normal. Pausado (seek/último
      // tick) só reancora, nunca desarma.
      const advanced = !video.paused
        && lastTimeUpdateCurrentTime >= 0
        && video.currentTime > lastTimeUpdateCurrentTime + 0.1;
      if (advanced) {
        clearBufferingTimers();
        lastTimeUpdateCurrentTime = video.currentTime;
      } else {
        if (bufferingDebounceTimer) {
          clearTimeout(bufferingDebounceTimer);
          bufferingDebounceTimer = null;
        }
        if (video.paused || lastTimeUpdateCurrentTime < 0 || video.currentTime < lastTimeUpdateCurrentTime) {
          lastTimeUpdateCurrentTime = video.currentTime;
        }
      }
      setIsLoading(false);
      setIsBuffering(false);
      // timeupdate também dispara pausado (seek/último tick antes do
      // pause): só afirma "tocando" com o elemento de fato tocando.
      if (!video.paused) setIsPlaying(true);
      setStreamHealth('online');

      // Guarda de segurança em runtime: se o vídeo tocar por >1.5s mas o browser
      // acusar 0 bytes decodificados de áudio (ou mozHasAudio=false), força troca.
      // Nota: no Safari/iOS o decoder de hardware AudioToolbox não incrementa
      // webkitAudioDecodedByteCount (fica 0 mesmo com som normal), e quando o demux
      // já confirmou codec AAC suportado (hasConfirmedDecodableAudio), não deve acusar AC-3.
      if (
        !audioDecodedCheckPassed &&
        !isEmbedStream &&
        !isIosDevice &&
        !isSafariBrowser &&
        !hasConfirmedDecodableAudio &&
        video.currentTime >= 1.5 &&
        !video.paused &&
        !video.muted &&
        video.volume > 0
      ) {
        const webkitBytes = (video as any).webkitAudioDecodedByteCount;
        const mozHasAudio = (video as any).mozHasAudio;
        if (typeof webkitBytes === 'number' && webkitBytes === 0) {
          audioDecodedCheckPassed = true;
          console.warn('[LivePlayer] webkitAudioDecodedByteCount === 0 após 1.5s — stream sem áudio decodificável.');
          if (servers.length > 1) {
            showServerNotice('Este servidor usa áudio Dolby (AC-3) que este aparelho não reproduz — mudando de servidor...');
            setTimeout(() => {
              if (isMounted) switchToNextServer('áudio mudo no player (webkitAudioDecodedByteCount=0)');
            }, 500);
          } else {
            showServerNotice('Este servidor usa áudio Dolby (AC-3) que este aparelho não reproduz — transmissão sem som.', 15000);
          }
        } else if (typeof mozHasAudio === 'boolean' && mozHasAudio === false) {
          audioDecodedCheckPassed = true;
          console.warn('[LivePlayer] mozHasAudio === false após 1.5s — stream sem áudio.');
          if (servers.length > 1) {
            showServerNotice('Este servidor usa áudio Dolby (AC-3) que este aparelho não reproduz — mudando de servidor...');
            setTimeout(() => {
              if (isMounted) switchToNextServer('áudio mudo no player (mozHasAudio=false)');
            }, 500);
          } else {
            showServerNotice('Este servidor usa áudio Dolby (AC-3) que este aparelho não reproduz — transmissão sem som.', 15000);
          }
        } else if (typeof webkitBytes === 'number' && webkitBytes > 0) {
          audioDecodedCheckPassed = true;
        }
      }
    };

    const handleCanPlay = () => {
      if (!isMounted) return;
      // canplay (readyState>=3) com o elemento tocando é retomada
      // provada mesmo sem 'playing': desarma recovery/stall.
      // loadeddata (readyState 2) e pausado/autoplay bloqueado não
      // provam reprodução — o stall segue armado p/ decidir.
      if (!video.paused && video.readyState >= 3) clearBufferingTimers();
      setIsLoading(false);
      setIsBuffering(false);
      setStreamHealth('online');
    };

    video.addEventListener('waiting', handleWaiting);
    video.addEventListener('playing', handlePlaying);
    video.addEventListener('timeupdate', handleTimeUpdate);
    video.addEventListener('canplay', handleCanPlay);
    video.addEventListener('loadeddata', handleCanPlay);

    // Watchdog de detecção de inatividade de playback (sem alterar currentTime artificialmente)
    let lastObservedTime = -1;
    let frozenFrameTicks = 0;
    let stableTicks = 0;
    const frozenFrameInterval = setInterval(() => {
      if (!isMounted) return;
      const v = videoRef.current;
      if (!v || v.paused || v.seeking) {
        frozenFrameTicks = 0;
        return;
      }
      // Offline/escondido: tick não conta nem queima servidor;
      // reancora p/ o período segurado não virar freeze ao voltar.
      if (watchdogHeld()) {
        frozenFrameTicks = 0;
        stableTicks = 0;
        lastObservedTime = v.currentTime;
        return;
      }

      if (v.currentTime > 0 && Math.abs(v.currentTime - lastObservedTime) < 0.05) {
        frozenFrameTicks += 1;
        stableTicks = 0;
        // ANTI-TELA-PRETA: espera 15s de freeze antes de agir (antes eram 9s)
        // Ação prematura causava re-load desnecessário que reiniciava o buffer → tela preta
        if (frozenFrameTicks >= 5) {
          console.log('[LivePlayer] Fluxo inerte detectado (15s, possível token expirado).');
          handleFreezeRecovery('freeze');
          frozenFrameTicks = 0;
        }
      } else {
        frozenFrameTicks = 0;
        lastObservedTime = v.currentTime;
        // Só zera o orçamento após ~60s estáveis: tick isolado entre
        // freezes não pode eternizar reload no mesmo servidor.
        stableTicks += 1;
        if (v.currentTime > 0 && stableTicks >= 20) { freezeReloadsRef.current = 0; stableTicks = 0; }
      }
    }, 3000);

    return () => {
      isMounted = false;
      clearTimeout(initialLoadingWatchdogTimer);
      clearTimeout(initialTimeoutServerSwitchTimer);
      clearBufferingTimers();
      clearInterval(frozenFrameInterval);
      clearRecoveryTimeout();
      video.removeEventListener('waiting', handleWaiting);
      video.removeEventListener('playing', handlePlaying);
      video.removeEventListener('timeupdate', handleTimeUpdate);
      video.removeEventListener('canplay', handleCanPlay);
      video.removeEventListener('loadeddata', handleCanPlay);

      if ((video as any)._nativeMetaHandler) {
        video.removeEventListener('loadedmetadata', (video as any)._nativeMetaHandler);
        delete (video as any)._nativeMetaHandler;
      }
      if ((video as any)._nativeErrorHandler) {
        video.removeEventListener('error', (video as any)._nativeErrorHandler);
        delete (video as any)._nativeErrorHandler;
      }

      if (hlsRef.current) {
        if (castActiveRef.current) {
          // Entrada no cast (castActive nas deps): para o download
          // sem destruir o MSE — frame congelado + badge em vez de
          // tela preta local; encerrar o cast remonta (deps + nonce)
          // e o corpo do efeito destrói esta instância antes de criar
          // a nova. Zap durante o cast nem passa por aqui (retorno
          // cedo sem cleanup) e cai no mesmo caminho ao encerrar.
          try { hlsRef.current.stopLoad(); } catch {}
        } else {
          hlsRef.current.destroy();
          hlsRef.current = null;
        }
      }
    };
    // castActive nas deps: iniciar cast desliga watchdogs/listeners
    // locais (cleanup) e encerrar remonta o player local mesmo se o
    // reloadNonce não mudar — zap durante o cast + encerrar não pode
    // depender de um único caminho p/ sair da tela preta.
  }, [streamUrl, channel.id, selectedServerIndex, reloadNonce, isDashStream, castActive]);

  // Embed (iframe cross-origin): play/pausa/mudo/volume NÃO são
  // controláveis daqui. Nada de no-op anunciando sucesso — avisa e
  // devolve false para voz/teclado não confirmarem o que não fizeram.
  const embedControlNotice = 'Neste servidor o controle é pelo player da fonte (embed).';
  const togglePlay = (): boolean => {
    // Item 6: com cast ativo, play/pause agem NA TV (controlCastMedia),
    // não no player local pausado. Só confirma no aceite do receiver.
    if (castActiveRef.current) {
      const action = castPausedRef.current ? 'play' : 'pause';
      void controlCastMedia(action).then((ok) => {
        if (!ok) {
          showServerNotice('Não foi possível controlar a TV agora. Tente de novo ou encerre a transmissão.', 6000, true);
          return;
        }
        const paused = action === 'pause';
        setCastPaused(paused);
        castPausedRef.current = paused;
        userPausedRef.current = paused;
        setIsPlaying(!paused);
      });
      return true;
    }
    if (isEmbedStream && embedSuspended) {
      // Suspenso é estado NOSSO (iframe desmontado): play/teclado/voz
      // retomam remontando — antes caíam no aviso de embed e só o
      // toque no overlay/PiP saía da suspensão.
      // Saída manual supersede resume com fetch pendente (item 3).
      embedResumeSeqRef.current += 1;
      embedSuspendedRef.current = false;
      setEmbedSuspended(false);
      setIsPlaying(true);
      userPausedRef.current = false;
      setReloadNonce((n) => n + 1);
      if (pendingServerSwitchRef.current) {
        const reason = pendingServerSwitchRef.current;
        pendingServerSwitchRef.current = null;
        switchToNextServer(reason);
      }
      return true;
    }
    if (isEmbedStream) {
      showServerNotice(embedControlNotice, 5000, true);
      return false;
    }
    const video = videoRef.current;
    if (!video) return false;
    if (video.paused) {
      userPausedRef.current = false;
      if (pendingServerSwitchRef.current) {
        const reason = pendingServerSwitchRef.current;
        pendingServerSwitchRef.current = null;
        switchToNextServer(reason);
      } else {
        video.play().then(() => setIsPlaying(true)).catch(() => {});
      }
    } else {
      userPausedRef.current = true;
      video.pause();
      setIsPlaying(false);
    }
    return true;
  };
  const handleToggleMute = (): boolean => {
    if (castActiveRef.current) {
      showServerNotice('O volume da transmissão é pelo controle da TV.', 5000, true);
      return false;
    }
    if (isEmbedStream) {
      showServerNotice(embedControlNotice, 5000, true);
      return false;
    }
    toggleMute();
    return true;
  };
  const handleVolumeChangeGuarded = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isEmbedStream) return;
    handleVolumeChange(e);
  };
  const adjustVolumeGuarded = (delta: number): boolean => {
    if (castActiveRef.current) {
      showServerNotice('O volume da transmissão é pelo controle da TV.', 5000, true);
      return false;
    }
    if (isEmbedStream) {
      showServerNotice(embedControlNotice, 5000, true);
      return false;
    }
    adjustVolume(delta);
    return true;
  };

  const { toggleFullscreen } = useLiveFullscreen({ containerRef, setIsFullscreen, isFullscreen });

  // Voltar (Android/TV): sai do fullscreen primeiro, fecha no próximo.
  const toggleFullscreenRef = useRef(toggleFullscreen);
  toggleFullscreenRef.current = toggleFullscreen;
  useEffect(() => {
    if (!isFullscreen || isMiniPlayer || isNativePiP) return;
    // Prioridade "expanded": overlay aberto (gaveta/menu/cast) vence
    // o sair-do-expandido mesmo tendo sido aberto antes dele.
    return registerBackInterceptor(() => {
      void toggleFullscreenRef.current();
      return true;
    }, "expanded");
  }, [isFullscreen, isMiniPlayer, isNativePiP]);

  const reloadStream = () => {
    failedServersRef.current.clear();
    // Reload manual é a saída do teto automático: zera os contadores.
    singleServerReloadsRef.current = 0;
    lastSingleServerReloadAtRef.current = 0;
    freezeReloadsRef.current = 0;
    if (singleServerReloadTimerRef.current) {
      clearTimeout(singleServerReloadTimerRef.current);
      singleServerReloadTimerRef.current = null;
    }
    // Reload manual é intenção de assistir em QUALQUER servidor:
    // limpa a pausa intencional e sai da suspensão embed antes de
    // recarregar/trocar. Só o ramo embed resetava — pausar HLS/DASH e
    // tocar em recarregar remontava o player com userPausedRef=true e
    // o MANIFEST_PARSED/watchdog respeitavam a pausa velha: spinner
    // "sintonizando" sobre vídeo pausado, sem tocar. (Com cast ativo,
    // o efeito do cast volta a pausar o local ao mudar a streamUrl.)
    // Saída manual supersede resume com fetch pendente (item 3).
    embedResumeSeqRef.current += 1;
    embedSuspendedRef.current = false;
    setEmbedSuspended(false);
    setIsPlaying(true);
    userPausedRef.current = false;
    // Item 22: reload aplica servidores/token frescos — pendentes do
    // App ou busca nova do catálogo p/ este canal. Com cast, a TV
    // recebe a URL fresca (efeito de cast) ou reload forçado se a
    // URL não mudou.
    const appliedPending = applyFreshServersRef.current();
    if (appliedPending) lastFreshApplyAtRef.current = Date.now();
    // Geração do reload: zap/reload novo/unmount durante o fetch
    // invalidam este resultado — antes ele aplicava o canal NOVO
    // (channelIdRef corrente) com título/índice capturados do
    // anterior e recarregava o cast com essa mistura.
    const reloadSeq = ++liveCatalogueReloadSeqRef.current;
    const reloadChannelId = channel.id;
    const reloadServerIndex = selectedServerIndex;
    void fetchLiveCatalogue().then((channels) => {
      if (modalDisposedRef.current
        || liveCatalogueReloadSeqRef.current !== reloadSeq
        || channelIdRef.current !== reloadChannelId) return;
      const fresh = channels.find((c) => c.id === reloadChannelId);
      if (!fresh?.servers?.length) return;
      setRefreshedServers({ channelId: fresh.id, servers: fresh.servers });
      lastFreshApplyAtRef.current = Date.now();
      // Troca manual de servidor durante o fetch: o efeito de cast
      // já recarrega a TV p/ o servidor novo; este reload forçado
      // com o índice velho não pode voltar a TV p/ ele.
      if (castActiveRef.current && selectedServerIndexRef.current === reloadServerIndex) {
        const freshServer = dedupeLiveServers(fresh.servers)[selectedServerIndex]
          || dedupeLiveServers(fresh.servers)[0];
        const derived = deriveLiveStreamUrl(freshServer, reloadNonce + 1, Capacitor.isNativePlatform());
        if (derived.streamUrl && !derived.isEmbedStream && !derived.isDashStream) {
          void reloadCastMedia({
            url: safeAbsoluteStreamUrl(derived.streamUrl),
            title: channel.name, isLive: true,
            autoplay: !castPausedRef.current, force: true,
          });
        }
      }
    }).catch(() => {});
    if (castActiveRef.current) {
      setCastPaused(false);
      castPausedRef.current = false;
      setIsLoading(false);
      setHasError(false);
      setErrorMessage('');
      return;
    }
    if (isEmbedStream) {
      // Recarrega o MESMO embed (nonce entra no src do iframe) em vez
      // de trocar de servidor ou ser no-op com servidor único.
      setReloadNonce(prev => prev + 1);
    } else if (servers.length > 1) {
      setSelectedServerIndex(prev => (prev + 1) % servers.length);
    } else {
      setReloadNonce(prev => prev + 1);
    }
    setIsLoading(true);
    setHasError(false);
    setErrorMessage('');
    setStreamHealth('connecting');
  };

  // Navegação de canais (Anterior / Próximo). Canal atual fora da
  // lista (removido pelo Byte com o player aberto e snapshot já
  // atualizado): resolve pela última posição conhecida, sem salto
  // arbitrário para o primeiro/penúltimo da lista.
  const currentIndex = allChannels.findIndex(c => c.id === channel.id);
  useEffect(() => {
    if (currentIndex >= 0) lastKnownChannelIndexRef.current = currentIndex;
  }, [currentIndex]);
  const goAdjacentChannel = (direction: 1 | -1): boolean => {
    if (allChannels.length === 0) return false;
    if (allChannels.length === 1 && allChannels[0].id === channel.id) return false;
    const nextIdx = resolveAdjacentChannelIndex({
      listLength: allChannels.length,
      currentIndex,
      lastKnownIndex: lastKnownChannelIndexRef.current,
      direction,
    });
    if (nextIdx < 0 || !allChannels[nextIdx]) return false;
    if (!onSelectChannel(allChannels[nextIdx])) return false;
    // Zap explícito sai da suspensão embed (senão canal novo embed
    // nascia pausado no overlay "toque para retomar") — só após aceite.
    // Saída manual supersede resume com fetch pendente (item 3).
    embedResumeSeqRef.current += 1;
    embedSuspendedRef.current = false;
    setEmbedSuspended(false);
    userPausedRef.current = false;
    setCastPaused(false);
    castPausedRef.current = false;
    setSelectedServerIndex(0);
    return true;
  };
  const handlePrevChannel = () => { goAdjacentChannel(-1); };
  const handleNextChannel = () => { goAdjacentChannel(1); };
  channelNavRef.current = { next: handleNextChannel, previous: handlePrevChannel };

  // ─────────────────────────────────────────────────────────────────────────
  // Voz no Live (one-shot pelo botão mic; NÃO remonta o elemento de vídeo: overlay
  // irmão dos controles, comandos reusam os handlers existentes).
  // Captura: Web Speech c/ alternativas ou WebAudio+/api/voice-stt
  // (mobile prefere WebAudio p/ não disputar AudioFocus) — voiceCapture.ts.
  // Parser próprio: utils/liveVoiceCommands.ts.
  // ─────────────────────────────────────────────────────────────────────────
  const [isVoiceListening, setIsVoiceListening] = useState<boolean>(false);
  const [voiceFeedback, setVoiceFeedback] = useState<{ text: string; type: 'listening' | 'success' | 'error' } | null>(null);
  const voiceCaptureRef = useRef<VoiceCaptureHandle | null>(null);
  const voiceFeedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showVoiceFeedback = useCallback((text: string, type: 'listening' | 'success' | 'error', ms = 2800) => {
    setVoiceFeedback({ text, type });
    if (voiceFeedbackTimer.current) clearTimeout(voiceFeedbackTimer.current);
    if (type !== 'listening') {
      voiceFeedbackTimer.current = setTimeout(() => setVoiceFeedback(null), ms);
    }
  }, []);

  useEffect(() => {
    return () => {
      voiceCaptureRef.current?.stop();
      if (voiceFeedbackTimer.current) clearTimeout(voiceFeedbackTimer.current);
    };
  }, []);

  const executeLiveVoiceCommand = (cmd: ParsedLiveVoiceCommand) => {
    // Embed: play/pausa/mudo/volume não executam daqui — feedback
    // honesto em vez de anunciar sucesso de um no-op.
    if (isEmbedStream && !(embedSuspended && (cmd.action === 'PLAY' || cmd.action === 'PAUSE')) && ['PLAY', 'PAUSE', 'MUTE_ON', 'MUTE_OFF', 'VOLUME_UP', 'VOLUME_DOWN'].includes(cmd.action)) {
      showVoiceFeedback(embedControlNotice, 'error');
      resetControlsTimeout();
      return;
    }
    switch (cmd.action) {
      case 'NEXT_CHANNEL':
        if (!goAdjacentChannel(1)) { showVoiceFeedback('Não foi possível trocar de canal', 'error'); return; }
        break;
      case 'PREV_CHANNEL':
        if (!goAdjacentChannel(-1)) { showVoiceFeedback('Não foi possível trocar de canal', 'error'); return; }
        break;
      case 'CHANNEL_BY_NAME': {
        const target = allChannels.find((c) => c.id === cmd.channelId);
        if (!target) return;
        if (target.id === channel.id) {
          showVoiceFeedback(`Já está no canal ${target.name}`, 'success');
          return;
        }
        if (!onSelectChannel(target)) {
          showVoiceFeedback(`Não foi possível trocar para ${target.name}`, 'error');
          return;
        }
        // Saída manual supersede resume com fetch pendente (item 3).
        embedResumeSeqRef.current += 1;
        embedSuspendedRef.current = false;
        setEmbedSuspended(false);
        userPausedRef.current = false;
        setCastPaused(false);
        castPausedRef.current = false;
        setSelectedServerIndex(0);
        break;
      }
      case 'MUTE_ON':
        // Direcional: só silencia se ainda não estiver mudo (não é toggle)
        if (!isMuted) handleToggleMute();
        break;
      case 'MUTE_OFF':
        if (isMuted) handleToggleMute();
        break;
      case 'FULLSCREEN':
        if (!isFullscreen) void toggleFullscreen();
        break;
      case 'EXIT_FULLSCREEN':
        if (isFullscreen) void toggleFullscreen();
        break;
      case 'BACK':
        if (isFullscreen) void toggleFullscreen();
        else handleClose();
        break;
      case 'CLOSE':
        handleClose();
        break;
      case 'VOLUME_UP':
        adjustVolumeGuarded(0.1);
        break;
      case 'VOLUME_DOWN':
        adjustVolumeGuarded(-0.1);
        break;
      case 'PLAY':
        if (!isPlaying) togglePlay();
        break;
      case 'PAUSE':
        if (isPlaying) togglePlay();
        break;
    }
    showVoiceFeedback(cmd.label, 'success');
    resetControlsTimeout();
  };

  const toggleLiveVoice = async () => {
    if (isVoiceListening) {
      voiceCaptureRef.current?.stop();
      return;
    }
    if (!isVoiceCaptureSupported()) {
      showVoiceFeedback('Voz não suportada neste aparelho.', 'error');
      return;
    }
    // Comando de voz é do canal onde foi pedido: zap/unmount durante
    // a permissão/captura (até 8s) não pode executar PLAY/PAUSE/zap
    // com o contexto capturado do canal anterior.
    const voiceChannelId = channel.id;
    const voiceStale = () => modalDisposedRef.current
      || channelIdRef.current !== voiceChannelId;
    if (!isMicrophonePermissionGranted()) {
      const granted = await requestMicrophonePermission();
      if (voiceStale()) return;
      if (!granted && !isMicrophonePermissionGranted()) {
        showVoiceFeedback('Permissão de microfone negada.', 'error');
        return;
      }
    }
    setIsVoiceListening(true);
    showVoiceFeedback('Ouvindo… diga "próximo canal", o nome do canal, "mudo" ou "fechar"', 'listening');
    const capture = startVoiceCapture({ lang: 'pt-BR', maxAlternatives: 5, timeoutMs: 8000 });
    voiceCaptureRef.current = capture;
    try {
      const alternatives = await capture.promise;
      if (voiceStale()) return;
      const cmd = parseBestLiveVoiceAlternative(alternatives, allChannels);
      if (cmd) {
        executeLiveVoiceCommand(cmd);
      } else {
        showVoiceFeedback(`Não entendi: "${alternatives[0] || ''}"`, 'error');
      }
    } catch (err) {
      if (voiceStale()) return;
      if (err instanceof VoiceCaptureError && err.code === 'aborted') {
        setVoiceFeedback(null);
      } else if (err instanceof VoiceCaptureError && err.code === 'not-allowed') {
        showVoiceFeedback('Permissão de microfone negada.', 'error');
      } else if (err instanceof VoiceCaptureError && err.code === 'no-speech') {
        showVoiceFeedback('Nenhuma voz detectada. Toque no microfone e fale o comando.', 'error');
      } else {
        showVoiceFeedback('Não foi possível reconhecer o áudio. Tente novamente.', 'error');
      }
    } finally {
      if (voiceCaptureRef.current === capture) voiceCaptureRef.current = null;
      setIsVoiceListening(false);
    }
  };

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isMiniPlayer) return; // mini: teclado é da página
      // Campo editável/slider focado: tecla é dele (setas ajustam o
      // volume nativo, não zappam canal nem duplicam o passo).
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName))) return;
      // Gaveta/menu/modal aberto: Escape fecha só o overlay e atalhos
      // não agem atrás dele (antes Escape fechava o player inteiro e
      // setas zappavam com a gaveta aberta). Teclas de mídia seguem.
      const overlayOpen = showChannelList || showServerMenu || showQualityMenu || showCastModal;
      if (overlayOpen && !resolveLiveMediaKey(e)) {
        if (e.key === 'Escape') {
          e.preventDefault();
          if (showChannelList) requestCloseChannelDrawer();
          setShowServerMenu(false);
          setShowQualityMenu(false);
          setShowCastModal(false);
        }
        return;
      }
      // Teclas de mídia do controle (Fire TV/Android TV): play/pause e
      // FF/RW = próximo/anterior canal (mesmo contrato das setas).
      const mediaAction = resolveLiveMediaKey(e);
      if (mediaAction) {
        e.preventDefault();
        if (mediaAction === 'toggle-play') togglePlay();
        else if (mediaAction === 'play') { if (!isPlaying) togglePlay(); }
        else if (mediaAction === 'pause') { if (isPlaying) togglePlay(); }
        else if (mediaAction === 'next-channel') handleNextChannel();
        else handlePrevChannel();
        return;
      }
      if (e.repeat && !e.key.startsWith('Arrow')) return; // toggle/Escape segurado não repete
      if (e.key === 'Escape') {
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        } else {
          handleClose();
        }
      } else if (e.key === ' ' || e.key === 'k') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'm') {
        handleToggleMute();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        adjustVolumeGuarded(0.05);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        adjustVolumeGuarded(-0.05);
      } else if (e.key === 'f') {
        toggleFullscreen();
      } else if (e.key === 'ArrowLeft') {
        handlePrevChannel();
      } else if (e.key === 'ArrowRight') {
        handleNextChannel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
    // isEmbedStream/embedSuspended/isFullscreen entram nas deps: os
    // handlers chamados aqui (togglePlay/mudo/volume/fullscreen) leem
    // esse estado direto, não os refs — sem eles, trocar HLS↔embed ou
    // entrar em fullscreen (nativo é CSS, sem document.fullscreenElement)
    // sem mudar nenhuma outra dep deixava o teclado agindo no estado
    // velho (espaço no embed novo tentava pausar <video> inexistente;
    // 'f' re-entrava em vez de sair).
  }, [currentIndex, allChannels, isPlaying, isMuted, volume, isMiniPlayer, showChannelList, showServerMenu, showQualityMenu, showCastModal, isEmbedStream, embedSuspended, isFullscreen]);

  // Esconder controles após inatividade: mesmo dono/prazo (4s) e
  // mesmas guardas do toque — antes mouse tinha timer proprio de
  // 3,5s sem guarda de menu, e os dois disputavam o mesmo ref.
  const handleMouseMove = resetControlsTimeout;
  // Estado dos controles no toque: touchstart ja mostra (reset), entao
  // o click decide pelo snapshot — senao toque que chama escondia.
  const controlsVisibleAtTapRef = useRef<boolean | null>(null);

  return (
    <div 
      ref={(node) => {
        containerRef.current = node;
        miniContainerRef.current = node;
      }}
      data-live-player="true"
      onMouseMove={handleMouseMove}
      onTouchStartCapture={() => { controlsVisibleAtTapRef.current = showControls; }}
      onTouchStart={resetControlsTimeout}
      onFocusCapture={(e) => {
        try {
          if ((e.target as Element).matches?.(':focus-visible')) controlsFocusedRef.current = true;
        } catch {}
        resetControlsTimeout();
      }}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          controlsFocusedRef.current = false;
          resetControlsTimeout();
        }
      }}
      style={
        isMiniPlayer && miniPosition
          ? { left: `${miniPosition.x}px`, top: `${miniPosition.y}px`, right: 'auto', bottom: 'auto' }
          : undefined
      }
      className={
        isNativePiP
          ? 'fixed inset-0 z-[999999] bg-black w-full h-full p-0 m-0 overflow-hidden select-none'
          : isMiniPlayer
            ? `fixed z-[100] select-none w-[220px] xs:w-[260px] sm:w-[320px] rounded-2xl border border-neutral-700 shadow-2xl shadow-black/90 bg-black overflow-hidden flex flex-col ${
                !miniPosition ? 'bottom-4 right-4' : ''
              } ${isDragging ? 'transition-none' : 'transition-[left,top] duration-150'} animate-in slide-in-from-bottom-5`
            : 'live-player-modal fixed inset-0 z-[100] bg-black flex flex-col items-center justify-center select-none overflow-hidden'
      }
    >
      {/* Overlay global durante o arraste, evita que o clique caia sobre o vídeo */}
      {isDragging && (
        <div
          className="fixed inset-0 z-[9999] cursor-grabbing select-none bg-transparent"
          onPointerMove={handleMiniHeaderPointerMove}
          onPointerUp={handleMiniHeaderPointerUp}
          onPointerCancel={handleMiniHeaderPointerUp}
        />
      )}

      {/* Cabeçalho do Mini Player Flutuante (arrastável) */}
      {isMiniPlayer && !isNativePiP && (
        <div
          onPointerDown={handleMiniHeaderPointerDown}
          onPointerMove={handleMiniHeaderPointerMove}
          onPointerUp={handleMiniHeaderPointerUp}
          onPointerCancel={handleMiniHeaderPointerUp}
          className={`flex items-center justify-between px-2.5 py-2 bg-[#161616] border-b border-neutral-800 text-xs select-none gap-2 touch-none shrink-0 ${
            isDragging ? 'cursor-grabbing bg-[#1c1c1c]' : 'cursor-grab hover:bg-[#1a1a1a]'
          } transition-colors`}
        >
          <div className="flex items-center gap-2 min-w-0 pointer-events-none">
            <span className="w-2 h-2 rounded-full bg-red-500 shrink-0 shadow-[0_0_6px_rgba(239,68,68,0.8)]" />
            <span className="text-white font-medium truncate text-xs">{channel.name}</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {!currentServer?.isEmbed && (
              <button
                onPointerDown={(e) => e.stopPropagation()}
                onClick={togglePlay}
                className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
                title={isPlaying ? 'Pausar' : 'Reproduzir'}
              >
                {isPlaying ? (
                  <Pause className="w-3.5 h-3.5 fill-current" />
                ) : (
                  <Play className="w-3.5 h-3.5 fill-current" />
                )}
              </button>
            )}
            <button
              onPointerDown={(e) => e.stopPropagation()}
              onClick={toggleInAppMiniPlayer}
              className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
              title="Restaurar Player"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
            <button
              onPointerDown={(e) => e.stopPropagation()}
              onClick={handleClose}
              className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
              title="Fechar"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Elemento de Vídeo — permanece montado o tempo todo (nunca desmonta ao entrar/sair do mini player) */}
      <div className={(isMiniPlayer && !isNativePiP) ? 'relative w-full aspect-video bg-black shrink-0' : 'contents'}>
        <div
          style={{ position: 'relative', width: '100%', height: '100%' }}
          className="flex items-center justify-center bg-black overflow-hidden select-none"
        >
        {currentServer?.isEmbed && embedSuspended ? (
          <button
            type="button"
            onClick={() => {
              // Saída manual supersede resume com fetch pendente (item 3).
              embedResumeSeqRef.current += 1;
              embedSuspendedRef.current = false;
              setEmbedSuspended(false);
              setIsPlaying(true);
              userPausedRef.current = false;
              setReloadNonce((n) => n + 1);
            }}
            className="w-full h-full flex flex-col items-center justify-center gap-3 bg-black text-white cursor-pointer"
            aria-label="Retomar transmissão ao vivo"
          >
            <Play className="w-10 h-10 fill-current" />
            <span className="text-sm text-neutral-300">Transmissão pausada — toque para retomar</span>
          </button>
        ) : currentServer?.isEmbed && castActive ? (
          // Zap p/ embed com cast ativo: iframe NÃO monta (tocaria
          // áudio/baixaria em paralelo com a TV). O efeito de cast
          // encerra a sessão (embed não é transmissível) e o flip de
          // castActive monta o iframe local na sequência.
          <div className="w-full h-full bg-black" aria-hidden="true" />
        ) : currentServer?.isEmbed ? (
          <iframe
            // Embeds de terceiros (fontes MinhaTela) passam pelo proxy
            // sanitizador do servidor: mata popunder/pop-ups, remove
            // detectores de sandbox e adapta o layout da página deles ao
            // nosso player. O fallback do proxy redireciona para a URL
            // original quando o servidor não consegue buscar a página.
            src={`${proxyBase}/api/embed-player?url=${encodeURIComponent(currentServer.url || '')}${reloadNonce > 0 ? `&_r=${reloadNonce}` : ''}`}
            className="w-full h-full"
            allow="autoplay; encrypted-media; picture-in-picture"
            // Sem allow-popups e sem allow-top-navigation: pop-ups e
            // sequestro de aba bloqueados a nível de navegador. Sem
            // allow-same-origin: a página roda com origem opaca e não
            // acessa a app, cookies ou tokens do Play Infinity (o
            // sanitizador do proxy shima storage p/ o player funcionar).
            sandbox="allow-scripts allow-forms"
            style={{ border: 0, background: 'black' }}
            referrerPolicy="no-referrer"
          />
        ) : (
        <video
          ref={videoRef}
          playsInline
          autoPlay
          muted={isMuted}
          poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
          className="w-full h-full object-contain cursor-pointer"
          onClick={() => {
            if (isMiniPlayer) return;
            if (isMuted) {
              toggleMute();
            } else {
              const wasVisible = controlsVisibleAtTapRef.current ?? showControls;
              controlsVisibleAtTapRef.current = null;
              if (wasVisible) {
                if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
                setShowControls(false);
              } else {
                resetControlsTimeout();
              }
            }
          }}
          onPlay={() => {
            setIsPlaying(true);
            setIsLoading(false);
            setIsBuffering(false);
            if (videoRef.current) applyUserVolume(videoRef.current);
          }}
          onPlaying={() => {
            setIsPlaying(true);
            setIsLoading(false);
            setIsBuffering(false);
          }}
          onCanPlay={() => {
            setIsLoading(false);
            setIsBuffering(false);
          }}
          onLoadedData={() => {
            setIsLoading(false);
            setIsBuffering(false);
          }}
          onPause={() => setIsPlaying(false)}
        />
        )}

        {/* Aviso transitório de troca automática de servidor (áudio AC-3 etc.) */}
        {serverNotice && (!isEmbedStream || serverNoticeOnEmbed) && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-40 max-w-[90%] rounded-lg bg-black/85 border border-white/15 px-4 py-2 text-xs sm:text-sm text-white/90 shadow-lg pointer-events-none backdrop-blur-sm">
            {serverNotice}
          </div>
        )}

        {/* Spinner compacto do mini player, sem textos (não cabem no espaço reduzido) */}
        {isMiniPlayer && (isLoading || isBuffering) && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/40 pointer-events-none">
            <div className="w-6 h-6 rounded-full border-2 border-orange-500/30 border-t-orange-500 animate-spin"></div>
          </div>
        )}
        </div>
      </div>

      {/* Botão flutuante para ativar áudio se o navegador iniciar em mudo */}
      {!isMiniPlayer && !isNativePiP && !isEmbedStream && isMuted && !isLoading && !hasError && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            toggleMute();
          }}
          className="absolute top-20 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-4 py-2 rounded-full bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold shadow-xl shadow-orange-600/30 backdrop-blur-md transition-all animate-bounce cursor-pointer border border-orange-400/40"
        >
          <VolumeX className="w-4 h-4" />
          <span>Áudio Desativado • Clique para Ativar</span>
        </button>
      )}

      {/* Spinner de Carregamento Inicial (Sintonizando canal) - Apenas antes do início do vídeo */}
      {!isMiniPlayer && !isNativePiP && !isEmbedStream && isLoading && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/60 backdrop-blur-xs pointer-events-none z-20">
          <div className="relative">
            <div className="w-16 h-16 rounded-full border-4 border-orange-500/20 border-t-orange-500 animate-spin"></div>
            <Tv className="w-6 h-6 text-orange-500 absolute inset-0 m-auto animate-pulse" />
          </div>
          <p className="mt-4 text-white font-medium tracking-wide text-sm flex items-center gap-2">
            <Radio className="w-4 h-4 text-orange-500 animate-pulse" />
            Sintonizando {channel.name}...
          </p>
          <span className="text-xs text-neutral-400 mt-1">
            Qualidade adaptativa automática
          </span>
        </div>
      )}

      {/* Indicador Discreto de Buffering / Ajuste (Não bloqueia a tela nem tampa o vídeo) */}
      {!isMiniPlayer && !isNativePiP && !isLoading && isBuffering && (
        <div className="absolute bottom-24 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/80 border border-orange-500/40 backdrop-blur-md text-white text-xs font-medium shadow-xl pointer-events-none animate-in fade-in duration-300">
          <div className="w-3.5 h-3.5 rounded-full border-2 border-orange-500/30 border-t-orange-500 animate-spin shrink-0"></div>
          <span className="text-orange-300">Ajustando transmissão...</span>
        </div>
      )}

      {/* Banner de Erro com Troca de Servidor Rápida */}
      {!isMiniPlayer && !isNativePiP && hasError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/85 backdrop-blur-md z-30 p-6 text-center">
          <div className="w-16 h-16 rounded-full bg-red-500/10 border border-red-500/30 flex items-center justify-center mb-4 text-red-500">
            <AlertCircle className="w-8 h-8" />
          </div>
          <h3 className="text-xl font-bold text-white mb-2">Transmissão Temporariamente Indisponível</h3>
          <p className="text-neutral-400 text-sm max-w-md mb-6 leading-relaxed">
            {errorMessage || 'O fluxo deste servidor está instável ou sem sinal no momento.'}
          </p>

          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              onClick={reloadStream}
              className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-500 text-white font-semibold text-sm transition-all shadow-lg shadow-orange-600/30 cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
              Tentar Novamente
            </button>

            {allChannels.length > 1 && (
              <button
                onClick={handleNextChannel}
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-neutral-200 font-semibold text-sm transition-all border border-white/10 cursor-pointer"
              >
                <Tv className="w-4 h-4 text-neutral-400" />
                Trocar de Canal
              </button>
            )}


            {onEditChannel && (
              <button
                onClick={() => onEditChannel(channel)}
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-neutral-300 font-semibold text-sm transition-all border border-white/5 cursor-pointer"
              >
                <Settings className="w-4 h-4 text-neutral-400" />
                Configurar URL do Canal
              </button>
            )}
          </div>
        </div>
      )}

      {!isMiniPlayer && !isNativePiP && (
      <LivePlayerControls
        channel={channel}
        showControls={showControls}
        hasError={hasError}
        streamHealth={streamHealth}
        isLoading={isLoading}
        isPlaying={isPlaying}
        isBuffering={isBuffering}
        showChannelList={showChannelList}
        isMuted={isMuted}
        volume={volume}
        isFullscreen={isFullscreen}
        showCastButton={!isEmbedStream && !isDashStream && Boolean(streamUrl)}
        isEmbedStream={isEmbedStream}
        serverMenuProps={{
          servers,
          currentServer,
          selectedServerIndex,
          embedStatus,
          showServerMenu,
          onToggleMenu: () => setShowServerMenu(prev => !prev),
          onSelectServer: (idx, isDead) => {
            freezeReloadsRef.current = 0;
            singleServerReloadsRef.current = 0;
            clearSingleServerReloadTimer();
            // Escolha manual de embed morto é respeitada (override);
            // qualquer outra escolha limpa o override anterior.
            manualEmbedOverrideRef.current = isDead ? idx : null;
            manualServerIndexRef.current = idx;
            // Escolha manual de servidor é intenção de assistir: sai da
            // suspensão embed->embed (antes ficava pausado no servidor
            // novo) e limpa a pausa intencional.
            // Saída manual supersede resume com fetch pendente (item 3).
            embedResumeSeqRef.current += 1;
            embedSuspendedRef.current = false;
            setEmbedSuspended(false);
            setIsPlaying(true);
            userPausedRef.current = false;
            setSelectedServerIndex(idx);
            setShowServerMenu(false);
            if (isDead) {
              showServerNotice(`Servidor ${idx + 1} sem sinal — tentando mesmo assim...`, 6000, true);
            }
          },
        }}
        qualityMenuProps={isEmbedStream || isDashStream ? undefined : {
          options: qualityOptions,
          preferredHeight: preferredQualityHeight,
          effectiveHeight: effectiveQualityHeight(qualityOptions.map((o) => ({ height: o.height })), preferredQualityHeight),
          label: activeResolutionLabel,
          onSelectQuality: handleSelectQuality,
          onOpenChange: setShowQualityMenu,
        }}
        onClose={handleClose}
        onToggleChannelList={() => {
          if (showChannelList && !closingChannelDrawer) {
            requestCloseChannelDrawer();
          } else {
            if (channelDrawerCloseTimerRef.current) {
              clearTimeout(channelDrawerCloseTimerRef.current);
              channelDrawerCloseTimerRef.current = null;
            }
            setClosingChannelDrawer(false);
            setShowChannelList(true);
          }
        }}
        onPrevChannel={handlePrevChannel}
        onTogglePlay={togglePlay}
        onNextChannel={handleNextChannel}
        onToggleMute={handleToggleMute}
        onVolumeChange={handleVolumeChangeGuarded}
        onReloadStream={reloadStream}
        onOpenCast={() => setShowCastModal(true)}
        onToggleMiniPlayer={handleToggleMiniPlayer}
        onToggleFullscreen={toggleFullscreen}
      >
        {showChannelList && (
          <LiveChannelDrawer
            channel={channel}
            allChannels={allChannels}
            isClosing={closingChannelDrawer}
            onClose={requestCloseChannelDrawer}
            onSelectChannel={(c) => {
              // Item 40: clicar no canal atual não reinicia — só
              // fecha a gaveta, stream/pausa/servidor intactos.
              if (c.id === channel.id) {
                requestCloseChannelDrawer();
                return;
              }
              // Rejeitado (kids/paywall): gaveta fica aberta e nada
              // despausa/reseta — só o aceite troca de canal.
              if (!onSelectChannel(c)) return;
              // Saída manual supersede resume com fetch pendente (item 3).
              embedResumeSeqRef.current += 1;
              embedSuspendedRef.current = false;
              setEmbedSuspended(false);
              userPausedRef.current = false;
              setCastPaused(false);
              castPausedRef.current = false;
              setSelectedServerIndex(0);
              setShowChannelList(false);
            }}
          />
        )}
      </LivePlayerControls>
      )}
      {/* Voz no Live: botão mic + feedback (overlay; o elemento de vídeo não remonta) */}
      {!isMiniPlayer && !isNativePiP && (showControls || isVoiceListening || voiceFeedback) && (
        <>
          {voiceFeedback && (
            <div className={`absolute top-16 sm:top-20 left-1/2 -translate-x-1/2 z-40 max-w-[92%] flex items-center gap-2 rounded-full px-4 py-2 text-xs sm:text-sm shadow-lg pointer-events-none backdrop-blur-sm border ${
              voiceFeedback.type === 'error'
                ? 'bg-red-950/85 border-red-500/50 text-red-200'
                : voiceFeedback.type === 'listening'
                  ? 'bg-black/85 border-orange-500/50 text-white'
                  : 'bg-black/85 border-white/15 text-white/90'
            }`}>
              <Mic className={`w-4 h-4 shrink-0 ${voiceFeedback.type === 'listening' ? 'text-orange-500 animate-pulse' : ''}`} />
              <span className="truncate">{voiceFeedback.text}</span>
            </div>
          )}
          {isVoiceCaptureSupported() && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); void toggleLiveVoice(); }}
              className={`absolute right-4 bottom-24 sm:bottom-28 z-40 p-3 rounded-full backdrop-blur-md border transition-all cursor-pointer shadow-xl ${
                isVoiceListening
                  ? 'bg-gradient-to-r from-red-600 to-orange-600 text-white border-red-500/60 shadow-[0_0_18px_rgba(239,68,68,0.7)] scale-105'
                  : 'bg-white/10 hover:bg-orange-500/20 text-white border-white/15 hover:border-orange-500/50'
              }`}
              title={isVoiceListening ? 'Parar de ouvir' : 'Comando de voz: próximo canal, nome do canal, mudo, tela cheia, fechar'}
              aria-label={isVoiceListening ? 'Parar de ouvir' : 'Comando de voz do canal ao vivo'}
            >
              {isVoiceListening && (
                <span className="absolute inset-0 rounded-full bg-red-500/40 animate-ping pointer-events-none" />
              )}
              <Mic className={`w-5 h-5 relative z-10 ${isVoiceListening ? 'animate-pulse' : ''}`} />
            </button>
          )}
        </>
      )}
      {castNotice && !isMiniPlayer && (
        <div
          role="alert"
          className="absolute left-1/2 -translate-x-1/2 top-16 sm:top-20 z-40 w-[94%] max-w-md rounded-xl bg-black/90 border border-amber-500/50 px-4 py-2.5 text-xs sm:text-sm text-amber-200 shadow-2xl flex items-start gap-3"
        >
          <span className="flex-1 leading-relaxed">{castNotice}</span>
          <button
            type="button"
            onClick={() => setCastNotice('')}
            className="shrink-0 min-h-[32px] px-2 font-bold text-white cursor-pointer"
            aria-label="Fechar aviso da transmissão"
          >
            OK
          </button>
        </div>
      )}
      {castActive && !isMiniPlayer && (
        <button
          type="button"
          onClick={stopCastingAndResumeLocal}
          className="absolute left-4 bottom-24 z-40 flex min-h-[44px] items-center gap-2 rounded-full border border-orange-500/50 bg-black/85 px-4 py-2 text-xs font-bold text-white shadow-2xl cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          aria-label="Transmitindo para a TV. Toque para encerrar e voltar a assistir aqui"
        >
          <span className="h-2 w-2 rounded-full bg-orange-500 animate-pulse" aria-hidden="true" />
          Transmitindo para a TV · Encerrar
        </button>
      )}
      {showCastModal && !isEmbedStream && !isDashStream && (
        <CastModal onClose={() => setShowCastModal(false)} title={channel.name}
          streamUrl={safeAbsoluteStreamUrl(streamUrl)}
          isLive videoElement={videoRef.current}
          liveChannelId={channel.id}
          onCastStarted={(info) => {
            setCastActive(true);
            setCastPaused(false);
            castPausedRef.current = false;
            userPausedRef.current = false;
            videoRef.current?.pause();
            setIsPlaying(true);
            if (info.subtitleWarning) setCastNotice(info.subtitleWarning);
          }} />
      )}
    </div>
  );
};
