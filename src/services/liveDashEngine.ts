import { classifyDashError } from '../data/liveChannels';

/**
 * Motor DASH do player live (Shaka + ClearKey), extraído do
 * LivePlayerModal na Fase 4 da refatoração, sem mudança de comportamento.
 *
 * Serviço (não hook): o ciclo de vida continua sendo o do efeito gigante
 * do modal — ele chama startLiveDashEngine no ramo DASH e devolve o
 * dispose como cleanup do efeito. O modal segue dono único de
 * videoRef/hlsRef/failedServersRef e da política de freeze/troca de
 * servidor (decideLiveFreezeRecovery/handleFreezeRecovery/
 * switchToNextServer ficam lá); o motor só recebe refs e callbacks.
 */

export interface LiveDashEngineOptions {
  video: HTMLVideoElement;
  videoRef: { current: HTMLVideoElement | null };
  streamUrl: string;
  proxyBase: string;
  reloadNonce: number;
  /** servers.length > 1 no momento da chamada (mesma captura do closure original). */
  hasAlternative: boolean;
  freezeReloadsRef: { current: number };
  switchToNextServer: (reason: string) => void;
  handleFreezeRecovery: (reason: string) => void;
  noteStableLivePlayback: (fragBufferedSignal?: boolean) => void;
  applyUserVolume: (video: HTMLVideoElement) => void;
  setIsBuffering: (value: boolean) => void;
  setIsLoading: (value: boolean) => void;
  setStreamHealth: (value: 'online' | 'connecting' | 'error') => void;
  setHasError: (value: boolean) => void;
  setErrorMessage: (value: string) => void;
  setIsMuted: (value: boolean) => void;
}

/** Destrói instância dash.js prévia (teardown compartilhado DASH/HLS). */
export function resetLiveDashPlayer(video: HTMLVideoElement): void {
  if ((video as any)._dashPlayer) {
    try { (video as any)._dashPlayer.reset(); } catch (e) { console.warn("Falha ao resetar dashPlayer:", e); }
    delete (video as any)._dashPlayer;
  }
}

/**
 * Inicia o stream DASH (bolodechocolate) com Shaka + ClearKey e o
 * watchdog DASH. Retorna o dispose (cleanup do efeito do modal):
 * desliga o motor, limpa o watchdog, remove listeners e encerra o player.
 */
export function startLiveDashEngine(options: LiveDashEngineOptions): () => void {
  const {
    video,
    videoRef,
    streamUrl,
    proxyBase,
    reloadNonce,
    hasAlternative,
    freezeReloadsRef,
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
  } = options;
  let isActive = true;
  let dashFailed = false;
  const triggerDashError = (reason: string, fallbackMsg: string) => {
    if (!isActive || dashFailed) return;
    dashFailed = true;
    if (hasAlternative) {
      switchToNextServer(reason);
    } else {
      setHasError(true);
      setIsLoading(false);
      setIsBuffering(false);
      setStreamHealth('error');
      setErrorMessage(fallbackMsg);
    }
  };

  const handleDashWaiting = () => { if (isActive) setIsBuffering(true); };
  const handleDashPlaying = () => { if (!isActive) return; setIsBuffering(false); setIsLoading(false); setStreamHealth('online'); noteStableLivePlayback(true); };
  const handleDashTimeUpdate = () => { if (!isActive) return; setIsLoading(false); setIsBuffering(false); noteStableLivePlayback(true); };
  const handleDashCanPlay = () => { if (!isActive) return; setIsLoading(false); setStreamHealth('online'); };

  const startDash = async (attempt = 0): Promise<void> => {
    try {
      // 1. Busca o MPD URL + ClearKey do backend. Sem parâmetro canal NÃO
      // existe canal padrão: cair num fixo tocava o canal errado em
      // silêncio. Erro aqui troca de servidor / mostra erro com saída.
      const canal = new URLSearchParams(streamUrl.split('?')[1] || '').get('canal');
      if (!canal) throw new Error('Stream DASH sem parâmetro canal');
      const cbSuffix = reloadNonce > 0 || attempt > 0 ? `&_cb=${reloadNonce}-${attempt}-${Date.now()}` : '';
      const res = await fetch(`${proxyBase}/api/bolodechocolate?canal=${encodeURIComponent(canal)}${cbSuffix}`);
      if (!res.ok) throw new Error(`Backend retornou ${res.status}`);
      const data = await res.json();
      if (!data.mpd_url) throw new Error('MPD URL não encontrado');
      if (!isActive) return;

      // 2. Carrega Shaka Player dinamicamente (suporta ClearKey em MPDs CENC da Amazon/Prime
      // mesmo quando o manifesto só declara Widevine/PlayReady sem urn:uuid:e2719d58)
      if (!(window as any).shaka) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement('script');
          script.src = 'https://cdn.jsdelivr.net/npm/shaka-player@4.11.2/dist/shaka-player.compiled.js';
          script.onload = () => resolve();
          script.onerror = () => reject(new Error('Falha ao carregar Shaka Player'));
          document.head.appendChild(script);
        });
      }
      if (!isActive) return;

      // 3. Cria player Shaka com ClearKey DRM nativo (aceita KID e KEY em hexadecimal direto)
      const shaka = (window as any).shaka;
      if (shaka.polyfill && typeof shaka.polyfill.installAll === 'function') {
        shaka.polyfill.installAll();
      }
      if (!shaka.Player || !shaka.Player.isBrowserSupported()) {
        throw new Error('Navegador sem suporte a Shaka Player / MPEG-DASH');
      }
      const player = new shaka.Player();
      (video as any)._dashPlayer = player;
      await player.attach(video);
      if (!isActive) return;

      player.addEventListener('error', (e: any) => {
        if (!isActive) return;
        const cls = classifyDashError(e?.detail);
        console.warn('[LivePlayer] DASH error:', e?.detail || e);
        if (!cls.critical) return; // recuperável: Shaka se recupera sozinho
        if (cls.manifestOrToken && attempt === 0) {
          // Token/manifesto expirado: refetch uma vez antes de trocar.
          try { void player.destroy(); } catch {}
          void startDash(1);
          return;
        }
        triggerDashError('erro dash stream', 'Não foi possível reproduzir o stream DASH.');
      });

      const shakaConfig: any = {
        streaming: {
          bufferingGoal: 15,
          rebufferingGoal: 2,
          retryParameters: { maxAttempts: 2, baseDelay: 500, backoffFactor: 2 },
        },
      };
      if (data.ck_id && data.ck_key) {
        const cleanKid = String(data.ck_id).replace(/[^0-9a-f]/gi, '').toLowerCase();
        const cleanKey = String(data.ck_key).replace(/[^0-9a-f]/gi, '').toLowerCase();
        if (cleanKid && cleanKey) {
          shakaConfig.drm = {
            clearKeys: { [cleanKid]: cleanKey },
          };
        }
      }
      player.configure(shakaConfig);

      video.addEventListener('waiting', handleDashWaiting);
      video.addEventListener('playing', handleDashPlaying);
      video.addEventListener('timeupdate', handleDashTimeUpdate);
      video.addEventListener('canplay', handleDashCanPlay);

      await player.load(data.mpd_url);
      if (!isActive) return;
      console.log(`[LivePlayer] DASH (Shaka) inicializado: ${data.mpd_url.substring(0, 80)}...`);
      setStreamHealth('online');
      setIsLoading(false);
      setIsBuffering(false);
      applyUserVolume(video);
      video.play().catch(() => {
        video.muted = true;
        setIsMuted(true);
        video.play().catch(() => {});
      });
    } catch (err: any) {
      if (!isActive) return;
      console.error('[LivePlayer] DASH init error:', err);
      const msg = String(err?.message || err || '');
      const unsupported = /Shaka Player|MPEG-DASH|suporte/i.test(msg);
      const cls = classifyDashError(err);
      if (!unsupported && attempt === 0 && (cls.manifestOrToken || /Backend retornou|MPD URL/i.test(msg))) {
        if ((video as any)._dashPlayer) {
          try { void (video as any)._dashPlayer.destroy(); } catch {}
          delete (video as any)._dashPlayer;
        }
        return startDash(1);
      }
      triggerDashError('erro init dash', 'Não foi possível carregar o stream DASH.');
    }
  };
  startDash();
  // Watchdog DASH: sem frame inicial ou freeze segue a mesma política
  // do HLS (1 reload, depois troca com backoff/teto).
  const dashStartedAt = Date.now();
  let dashLastTime = -1;
  let dashFrozenTicks = 0;
  let dashInitialActed = false;
  const dashWatchdog = setInterval(() => {
    if (!isActive) return;
    const v = videoRef.current;
    if (!v || v.paused) return;
    if (!dashInitialActed && Date.now() - dashStartedAt > 18000 && v.currentTime === 0 && v.readyState < 2) {
      dashInitialActed = true;
      if (hasAlternative) switchToNextServer('timeout de sintonia dash');
      else handleFreezeRecovery('timeout de sintonia dash');
      return;
    }
    if (v.currentTime > 0 && Math.abs(v.currentTime - dashLastTime) < 0.05) {
      dashFrozenTicks += 1;
      if (dashFrozenTicks >= 5) { dashFrozenTicks = 0; handleFreezeRecovery('freeze dash'); }
    } else {
      dashFrozenTicks = 0;
      dashLastTime = v.currentTime;
      if (v.currentTime > 0) freezeReloadsRef.current = 0;
    }
  }, 3000);
  const dispose = () => {
    isActive = false;
    clearInterval(dashWatchdog);
    video.removeEventListener('waiting', handleDashWaiting);
    video.removeEventListener('playing', handleDashPlaying);
    video.removeEventListener('timeupdate', handleDashTimeUpdate);
    video.removeEventListener('canplay', handleDashCanPlay);
    if ((video as any)._dashPlayer) {
      const dp = (video as any)._dashPlayer;
      delete (video as any)._dashPlayer;
      try {
        if (typeof dp.destroy === 'function') void dp.destroy();
        else if (typeof dp.reset === 'function') dp.reset();
      } catch (e) { console.warn("Falha ao encerrar dashPlayer:", e); }
    }
  };
  return dispose;
}
