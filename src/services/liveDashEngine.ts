import { classifyDashError } from '../data/liveChannels';
import { initialAbrEstimateBps } from './liveQuality';

/** Deadline do fetch do MPD/ClearKey (sem teto = "Sintonizando" eterno). */
export const DASH_MANIFEST_FETCH_TIMEOUT_MS = 8000;
/** Deadline do <script> do Shaka (CDN pendurada idem). */
export const DASH_SHAKA_SCRIPT_TIMEOUT_MS = 8000;
/** Sem frame inicial neste prazo = servidor morto (troca/recupera). */
export const DASH_INITIAL_FRAME_TIMEOUT_MS = 18000;
/**
 * Teto de espera do teardown Shaka antes de anexar outro motor no
 * mesmo elemento de vídeo: destroy pendurado não pode travar a troca p/ sempre
 * (mesmo padrão Promise.race+deadline do fetch/script acima). Vencido
 * o teto, o próximo attach prossegue e o destroy tardio não apaga o
 * player novo (guardas por identidade abaixo).
 */
export const DASH_DESTROY_TIMEOUT_MS = 3000;

/**
 * Watchdog Live (HLS/DASH) segurado: offline ou aba/app escondido
 * (fora do PiP, onde o vídeo segue visível) NÃO prova servidor morto
 * — sem rede nenhum servidor responde e escondido o navegador pode
 * suspender decode/timers com currentTime parado. Agir nesses
 * estados queimava a lista inteira (failedServers) e deixava o erro
 * "todos falharam" ao voltar. Segurar não marca como agido nem conta
 * tick: ao voltar online/visível, o próximo tick reavalia do zero.
 */
export function shouldHoldLiveWatchdog(input: {
  online: boolean;
  hidden: boolean;
  inPip?: boolean;
}): boolean {
  if (!input.online) return true;
  return input.hidden && !input.inPip;
}

/**
 * Timeout inicial do DASH: independente de video.paused (autoplay
 * bloqueado nasce paused sem frame e o watchdog antigo retornava
 * antes de agir — sintonia eterna). Só a pausa EXPLÍCITA do usuário
 * segura a ação, e sem marcar como agido: ao retomar, se ainda não
 * há frame, o próximo tick age. Offline/escondido idem (ver
 * shouldHoldLiveWatchdog): não queima o servidor sem prova.
 */
/**
 * Config do Shaka p/ Live DASH (bolodechocolate/aiv-cdn). O desenho
 * antigo (bufferingGoal 15, retry 2 tentativas, defaults de gap)
 * vivia travando no SporTV/Premiere enquanto o HLS do mesmo canal
 * segurava: o HLS trabalha com buffer de 60s, nudge de buraco
 * (maxBufferHole/nudgeMaxRetry) e retry de fragmento teimoso; o DASH
 * tinha 15s de buffer, desistia do segmento em 2 tentativas e —
 * pior — o default do Shaka é NÃO pular gap grande
 * (jumpLargeGaps=false, smallGapLimit=0.5): buraco de timestamp na
 * virada de período/inserção da CDN Prime parava o playhead com
 * buffer cheio à frente até o watchdog recarregar (15s de freeze).
 *
 * v1.5.162 tentou corrigir e o DASH seguiu travando no aparelho
 * (relato 2026-12-27 16:12). Causas provadas no bundle de produção:
 * 1) `defaultPresentationDelay` foi aninhado em `manifest.dash` —
 *    a chave real do Shaka é `manifest.defaultPresentationDelay`;
 *    a aninhada é desconhecida e ignorada, então o playhead seguiu
 *    colado na borda ao vivo (SPD do MPD mandando, curto) e qualquer
 *    jitter de publicação da CDN secava o buffer. Agora a chave vai
 *    no lugar certo E `ignoreSuggestedPresentationDelay` força o
 *    atraso de ~24s atrás da borda, com ou sem SPD declarado.
 * 2) ABR otimista demais: estimativa inicial de até 8 Mbps (downlink
 *    do WebView Android costuma declarar 10) escolhia a maior
 *    rendition de cara e os alvos padrão (upgrade 0.85/downgrade
 *    0.95) seguravam nela até secar. Estimativa inicial com teto de
 *    5 Mbps e alvos conservadores (0.7/0.8): sobe só com folga
 *    provada, desce antes de travar.
 * 3) bufferBehind padrão de 30s + bufferingGoal 30 = 60s de mídia
 *    HD no MSE do WebView (quota de SourceBuffer): 10s atrás, igual
 *    ao backBufferLength do HLS.
 * Retry de segmento/MPD sobe p/ 6 tentativas (HLS usa 20 no
 * fragmento) e rebufferingGoal 4 retoma com colchão maior.
 */
export function buildLiveDashShakaConfig(downlinkMbps?: number | null): any {
  return {
    streaming: {
      bufferingGoal: 30,
      bufferBehind: 10,
      rebufferingGoal: 4,
      jumpLargeGaps: true,
      smallGapLimit: 1,
      gapDetectionThreshold: 0.5,
      stallEnabled: true,
      stallThreshold: 1,
      stallSkip: 0.5,
      retryParameters: { maxAttempts: 6, baseDelay: 800, backoffFactor: 1.6 },
    },
    manifest: {
      retryParameters: { maxAttempts: 6, baseDelay: 1000, backoffFactor: 1.6 },
      // Chave REAL do Shaka (manifest.*, não manifest.dash.*).
      defaultPresentationDelay: 24,
      dash: { ignoreSuggestedPresentationDelay: true },
    },
    abr: {
      enabled: true,
      // Teto de 5 Mbps na estimativa inicial: downlink declarado do
      // WebView não prova que a CDN entrega a maior rendition sem
      // travar; o ABR sobe com banda medida de verdade.
      defaultBandwidthEstimate: Math.min(initialAbrEstimateBps(downlinkMbps), 5_000_000),
      bandwidthUpgradeTarget: 0.7,
      bandwidthDowngradeTarget: 0.8,
      // Sem teto da preferência salva de qualidade: ela é do menu
      // HLS e o DASH não tem menu p/ desfazer — aplicar aqui
      // prendia o canal DASH em baixa sem saída na UI. ABR livre;
      // menu DASH dinâmico fica como evolução, não prisão oculta.
      // Reage em 4s (default 8): banda caindo no meio do jogo desce
      // de nível antes de secar o buffer.
      switchInterval: 4,
    },
  };
}

/** Janela/amostras do rebuffer repetido do DASH (ver abaixo). */
export const DASH_REBUFFER_WINDOW_MS = 90_000;
export const DASH_REBUFFER_FROZEN_SAMPLES = 6;
export const DASH_REBUFFER_WAITING_EVENTS = 5;

/**
 * Travamento picado também é servidor ruim: a política antiga só
 * agia em freeze CONTÍNUO de 15s (5 ticks). O sintoma real do DASH
 * ("só vive travado") é toca-pouco/trava-pouco — cada freeze curto
 * zerava o contador e o usuário ficava preso no servidor DASH ruim
 * para sempre, mesmo havendo HLS alternativo no mesmo canal.
 * Amostras de playhead parado (tick de 3s) acumuladas na janela:
 * 6 amostras em 90s ≈ 18s parado em 90s = recuperação (1 reload,
 * depois troca, mesma política do freeze contínuo). Freeze isolado
 * de rede não acumula o bastante e não queima o servidor.
 */
export function dashRebufferRecoveryDue(
  frozenSampleAtMs: readonly number[],
  nowMs: number,
): boolean {
  const recent = frozenSampleAtMs.filter(
    (at) => Number.isFinite(at) && nowMs - at <= DASH_REBUFFER_WINDOW_MS,
  );
  return recent.length >= DASH_REBUFFER_FROZEN_SAMPLES;
}

/**
 * Alvo do pulo manual de gap do watchdog DASH: playhead congelado
 * com mídia bufferizada logo à frente é buraco de timestamp, não
 * rede — esperar o freeze de 15s p/ recarregar é o "só vive
 * travado". Devolve o início do próximo range bufferizado
 * (+epsilon) quando o gap é curto (<=10s: virada de período, não
 * seek p/ longe); null quando o buffer secou de verdade (aí quem
 * decide é a política de freeze/reload) ou não há range à frente.
 */
export function dashGapJumpTarget(
  currentTime: number,
  buffered: ArrayLike<{ start: number; end: number }> | null | undefined,
): number | null {
  if (!buffered || !Number.isFinite(currentTime) || currentTime <= 0) return null;
  for (let i = 0; i < buffered.length; i += 1) {
    const range = buffered[i];
    if (!range || !Number.isFinite(range.start)) continue;
    const gap = range.start - currentTime;
    if (gap > 0.05 && gap <= 10) return range.start + 0.05;
  }
  return null;
}

export function shouldActOnDashInitialTimeout(input: {
  elapsedMs: number;
  currentTime: number;
  readyState: number;
  userPaused: boolean;
  alreadyActed: boolean;
  online?: boolean;
  hidden?: boolean;
  inPip?: boolean;
}): boolean {
  if (input.alreadyActed || input.userPaused) return false;
  // Mesma regra de shouldHoldLiveWatchdog, inline p/ a função seguir
  // autocontida (extração de teste carrega só esta declaração).
  if (input.online === false) return false;
  if (input.hidden === true && input.inPip !== true) return false;
  if (input.elapsedMs <= DASH_INITIAL_FRAME_TIMEOUT_MS) return false;
  return input.currentTime === 0 && input.readyState < 2;
}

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
  /** Pausa intencional do usuário: load não dá play por cima dela. */
  userPausedRef?: { current: boolean };
  /** PiP nativo: document hidden mas vídeo visível — watchdog segue. */
  isInPipRef?: { current: boolean };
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

/**
 * Teardown DASH pendente no elemento, se houver. Quem anexa o próximo
 * motor (HLS via attachMedia/src nativo, ou novo Shaka) no mesmo
 * elemento aguarda esta promise antes do attach: o destroy do Shaka é
 * assíncrono (limpa MediaSource/ClearKey) e anexar por cima vazava o
 * player velho / o teardown tardio derrubava o novo.
 */
export function pendingLiveDashDestroy(video: HTMLVideoElement): Promise<void> | null {
  return (video as any)._dashDestroyPromise ?? null;
}

/**
 * Encerra um player DASH e registra a promise pendente NO ELEMENTO
 * (síncrono, antes de qualquer await): dispose/reset fire-and-forget
 * continuam coordenando o próximo attach via pendingLiveDashDestroy.
 * Shaka não tem reset() (isso é dash.js) — teardown é destroy()
 * assíncrono; reset() fica só como fallback legado. _dashPlayer só é
 * apagado se ainda apontar p/ este player, e a promise só sai do
 * elemento se ainda for ela (destroy tardio pós-timeout não apaga o
 * player novo nem a pendência dele).
 */
function destroyDashPlayer(video: HTMLVideoElement, player: any): Promise<void> {
  if (!player) return pendingLiveDashDestroy(video) ?? Promise.resolve();
  const prior = pendingLiveDashDestroy(video);
  if (prior && (video as any)._dashDestroyingPlayer === player) return prior;
  if ((video as any)._dashPlayer === player) delete (video as any)._dashPlayer;
  const teardown = (async () => {
    try {
      if (typeof player.destroy === 'function') await player.destroy();
      else if (typeof player.reset === 'function') player.reset();
    } catch (e) { console.warn("Falha ao encerrar dashPlayer:", e); }
  })();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bounded = Promise.race([
    teardown,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DASH_DESTROY_TIMEOUT_MS);
      // Node (testes): o teto não segura o processo; no browser é número.
      (timer as any)?.unref?.();
    }),
  ]);
  // Destroy de outro player ainda pendente (ex.: reset sobreposto):
  // a pendência nova só resolve depois das duas.
  const combined = prior ? Promise.all([prior, bounded]).then(() => undefined) : bounded;
  let pending: Promise<void>;
  pending = combined.then(() => {
    if (timer) clearTimeout(timer);
    if ((video as any)._dashDestroyPromise === pending) {
      delete (video as any)._dashDestroyPromise;
      delete (video as any)._dashDestroyingPlayer;
    }
  });
  (video as any)._dashDestroyingPlayer = player;
  (video as any)._dashDestroyPromise = pending;
  return pending;
}

/**
 * Destrói instância DASH prévia (teardown compartilhado DASH/HLS/Cast).
 * Retorna a promise do teardown (limitada por DASH_DESTROY_TIMEOUT_MS);
 * quem não aguarda ainda coordena o próximo attach pela pendência
 * registrada no elemento. Sem player, devolve a pendência existente.
 */
export function resetLiveDashPlayer(video: HTMLVideoElement): Promise<void> {
  return destroyDashPlayer(video, (video as any)._dashPlayer);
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
    userPausedRef,
    isInPipRef,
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
    // Offline, falha de rede/init não prova servidor morto: trocar
    // aqui queimava a lista inteira sem rede. Não marca dashFailed —
    // o handler 'online' do modal remonta via nonce ao reconectar.
    // Veredito de aparelho (DRM/codec) é verdade mesmo offline e age.
    const deviceVerdict = /drm|codec/i.test(reason);
    if (!deviceVerdict && typeof navigator !== 'undefined' && navigator.onLine === false) return;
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

  // Player em criação acessível ao dispose desde o `new shaka.Player()`:
  // fechar/trocar canal durante attach()/load() destrói a instância em
  // vez de vazar MediaSource/DRM no elemento reutilizado.
  let currentPlayer: any = null;
  const destroyingPlayers = new Set<any>();
  const destroyPlayer = (player: any): Promise<void> => {
    if (!player) return pendingLiveDashDestroy(video) ?? Promise.resolve();
    if (destroyingPlayers.has(player)) return pendingLiveDashDestroy(video) ?? Promise.resolve();
    destroyingPlayers.add(player);
    if (currentPlayer === player) currentPlayer = null;
    // Registra a pendência no elemento: dispose fire-and-forget não
    // deixa o próximo attach (HLS/DASH/Cast) correr por cima do
    // teardown ainda em andamento.
    return destroyDashPlayer(video, player);
  };
  let dashRetryStarted = false;

  // Rebuffer repetido (toca-pouco/trava-pouco): waiting frequente
  // depois de já ter tocado conta p/ a mesma recuperação do freeze
  // contínuo — sem isso o DASH ruim nunca era abandonado.
  let dashHasPlayed = false;
  let dashWaitingAt: number[] = [];
  let dashRebufferActedAt = 0;
  const noteDashRebufferRecovery = () => {
    const now = Date.now();
    if (now - dashRebufferActedAt < 20_000) return;
    dashRebufferActedAt = now;
    handleFreezeRecovery('rebuffer repetido dash');
  };
  const handleDashWaiting = () => {
    if (!isActive) return;
    setIsBuffering(true);
    if (!dashHasPlayed || userPausedRef?.current) return;
    const now = Date.now();
    dashWaitingAt = dashWaitingAt.filter((at) => now - at <= DASH_REBUFFER_WINDOW_MS);
    dashWaitingAt.push(now);
    if (dashWaitingAt.length >= DASH_REBUFFER_WAITING_EVENTS) noteDashRebufferRecovery();
  };
  const handleDashPlaying = () => { if (!isActive) return; dashHasPlayed = true; setIsBuffering(false); setIsLoading(false); setStreamHealth('online'); noteStableLivePlayback(true); };
  const handleDashTimeUpdate = () => { if (!isActive) return; setIsLoading(false); setIsBuffering(false); noteStableLivePlayback(true); };
  const handleDashCanPlay = () => { if (!isActive) return; setIsLoading(false); setStreamHealth('online'); };

  video.addEventListener('waiting', handleDashWaiting);
  video.addEventListener('playing', handleDashPlaying);
  video.addEventListener('timeupdate', handleDashTimeUpdate);
  video.addEventListener('canplay', handleDashCanPlay);

  const startDash = async (attempt = 0): Promise<void> => {
    let attemptPlayer: any = null;
    try {
      // 1. Busca o MPD URL + ClearKey do backend. Sem parâmetro canal NÃO
      // existe canal padrão: cair num fixo tocava o canal errado em
      // silêncio. Erro aqui troca de servidor / mostra erro com saída.
      const canal = new URLSearchParams(streamUrl.split('?')[1] || '').get('canal');
      if (!canal) throw new Error('Stream DASH sem parâmetro canal');
      const cbSuffix = reloadNonce > 0 || attempt > 0 ? `&_cb=${reloadNonce}-${attempt}-${Date.now()}` : '';
      // Deadline no fetch E no corpo: backend pendurado não pode
      // segurar o "Sintonizando" para sempre (retry 1x no catch).
      const fetchController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const fetchTimer = setTimeout(() => {
        try { fetchController?.abort(); } catch { /* best-effort */ }
      }, DASH_MANIFEST_FETCH_TIMEOUT_MS);
      let data: any;
      try {
        const res = await fetch(
          `${proxyBase}/api/bolodechocolate?canal=${encodeURIComponent(canal)}${cbSuffix}`,
          fetchController ? { signal: fetchController.signal } : undefined,
        );
        if (!res.ok) throw new Error(`Backend retornou ${res.status}`);
        data = await res.json();
      } catch (fetchErr: any) {
        if (fetchErr?.name === 'AbortError') {
          throw new Error('Tempo esgotado ao buscar o manifesto DASH');
        }
        throw fetchErr;
      } finally {
        clearTimeout(fetchTimer);
      }
      if (!data.mpd_url) throw new Error('MPD URL não encontrado');
      if (!isActive) return;

      // 2. Carrega Shaka Player dinamicamente (suporta ClearKey em MPDs CENC da Amazon/Prime
      // mesmo quando o manifesto só declara Widevine/PlayReady sem urn:uuid:e2719d58)
      if (!(window as any).shaka) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement('script');
          script.src = 'https://cdn.jsdelivr.net/npm/shaka-player@4.11.2/dist/shaka-player.compiled.js';
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            // Remove o script pendurado: se ele pousar depois, não
            // pode acordar um attempt já dado como morto.
            try { script.remove(); } catch { /* best-effort */ }
            reject(new Error('Tempo esgotado ao carregar o motor DASH'));
          }, DASH_SHAKA_SCRIPT_TIMEOUT_MS);
          script.onload = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          script.onerror = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new Error('Falha ao carregar o motor DASH'));
          };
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
      // Teardown do motor anterior no mesmo elemento (dispose/reset
      // fire-and-forget na troca de servidor/canal/Cast) termina antes
      // de criar/anexar o novo — fetch/script acima já correram em
      // paralelo, só o attach espera. Cleanup durante a espera marca
      // isActive=false e esta instância não finaliza o attach.
      const pendingDestroy = pendingLiveDashDestroy(video);
      if (pendingDestroy) {
        await pendingDestroy;
        if (!isActive) return;
      }
      const player = new shaka.Player();
      attemptPlayer = player;
      currentPlayer = player;
      (video as any)._dashPlayer = player;
      await player.attach(video);
      if (!isActive) { await destroyPlayer(player); return; }

      player.addEventListener('error', (e: any) => {
        if (!isActive) return;
        const cls = classifyDashError(e?.detail);
        console.warn('[LivePlayer] DASH error:', e?.detail || e);
        if (!cls.critical) return; // recuperável: Shaka se recupera sozinho
        if (cls.manifestOrToken && attempt === 0 && !dashRetryStarted) {
          // Token/manifesto expirado: refetch uma vez antes de trocar.
          // destroy é assíncrono (limpa MediaSource/DRM do mesmo
          // elemento): aguardar antes do novo attach, senão o teardown
          // do velho derruba o player novo.
          dashRetryStarted = true;
          void (async () => {
            await destroyPlayer(player);
            if (isActive) void startDash(1);
          })();
          return;
        }
        triggerDashError(
          cls.drm ? 'drm dash recusado' : cls.codecUnsupported ? 'codec dash sem suporte' : 'erro dash stream',
          cls.drm
            ? 'A proteção DRM (ClearKey) deste canal foi recusada neste aparelho.'
            : cls.codecUnsupported
              ? 'Este canal usa um codec de vídeo/áudio que este aparelho não reproduz.'
              : 'Não foi possível reproduzir o stream DASH.',
        );
      });

      const shakaConfig: any = buildLiveDashShakaConfig(
        typeof navigator !== 'undefined' ? (navigator as any)?.connection?.downlink : null,
      );
      if (data.ck_id && data.ck_key) {
        // ClearKey do Shaka é hex de 16 bytes (32 chars). Remover
        // não-hex de outro encoding (base64url/UUID com hífen parcial)
        // corrompia a chave em silêncio e o erro virava genérico.
        const cleanKid = String(data.ck_id).trim().replace(/[\s:-]/g, '').toLowerCase();
        const cleanKey = String(data.ck_key).trim().replace(/[\s:-]/g, '').toLowerCase();
        if (/^[0-9a-f]{32}$/.test(cleanKid) && /^[0-9a-f]{32}$/.test(cleanKey)) {
          shakaConfig.drm = {
            clearKeys: { [cleanKid]: cleanKey },
          };
        } else {
          throw new Error('Chave ClearKey (DRM) em formato inválido para este canal');
        }
      }
      player.configure(shakaConfig);

      await player.load(data.mpd_url);
      if (!isActive) { await destroyPlayer(player); return; }
      console.log(`[LivePlayer] DASH (Shaka) inicializado: ${data.mpd_url.substring(0, 80)}...`);
      setStreamHealth('online');
      setIsLoading(false);
      setIsBuffering(false);
      applyUserVolume(video);
      if (userPausedRef?.current) return;
      video.play().catch((err) => {
        if (!isActive) return;
        // Só NotAllowedError é autoplay bloqueado: AbortError (pausa/
        // load durante o play pendente) não muta nem dá play por cima
        // da pausa intencional que chegou durante o load do manifesto.
        if (userPausedRef?.current || err?.name !== 'NotAllowedError') return;
        video.muted = true;
        setIsMuted(true);
        video.play().catch(() => {});
      });
    } catch (err: any) {
      if (!isActive) {
        if (attemptPlayer) await destroyPlayer(attemptPlayer);
        return;
      }
      console.error('[LivePlayer] DASH init error:', err);
      const msg = String(err?.message || err || '');
      // Timeout/falha de carga do motor NÃO é "sem suporte": tem retry
      // 1x e, persistindo, troca de servidor/erro honesto.
      const unsupported = /sem suporte|MPEG-DASH/i.test(msg);
      const cls = classifyDashError(err);
      if (!unsupported && attempt === 0 && !dashRetryStarted && (cls.manifestOrToken || /Backend retornou|MPD URL|Tempo esgotado|motor DASH/i.test(msg))) {
        dashRetryStarted = true;
        await destroyPlayer(attemptPlayer ?? (video as any)._dashPlayer);
        if (!isActive) return;
        return startDash(1);
      }
      triggerDashError(
        cls.drm || /ClearKey|DRM/i.test(msg) ? 'drm dash recusado'
          : cls.codecUnsupported ? 'codec dash sem suporte' : 'erro init dash',
        cls.drm || /ClearKey|DRM/i.test(msg)
          ? 'A proteção DRM (ClearKey) deste canal foi recusada neste aparelho.'
          : cls.codecUnsupported
            ? 'Este canal usa um codec de vídeo/áudio que este aparelho não reproduz.'
            : unsupported
              ? 'Este aparelho/navegador não suporta reprodução DASH.'
              : 'Não foi possível carregar o stream DASH.',
      );
    }
  };
  startDash();
  // Watchdog DASH: sem frame inicial ou freeze segue a mesma política
  // do HLS (1 reload, depois troca com backoff/teto).
  const dashStartedAt = Date.now();
  let dashLastTime = -1;
  let dashFrozenTicks = 0;
  let dashFrozenSampleAt: number[] = [];
  let dashStableTicks = 0;
  let dashInitialActed = false;
  const dashWatchdog = setInterval(() => {
    if (!isActive) return;
    const v = videoRef.current;
    if (!v) return;
    // Offline/escondido (fora do PiP): não conta tick nem queima
    // servidor; reancora o tempo p/ o período segurado não virar
    // "freeze" no primeiro tick ao voltar.
    const watchdogHeld = shouldHoldLiveWatchdog({
      online: typeof navigator === 'undefined' || navigator.onLine !== false,
      hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
      inPip: isInPipRef?.current === true,
    });
    if (watchdogHeld) {
      dashFrozenTicks = 0;
      dashStableTicks = 0;
      dashLastTime = v.currentTime;
      return;
    }
    // Inicial ANTES do guard de paused: autoplay bloqueado/attach
    // pendurado nasce paused sem frame e nunca agia ("Sintonizando"
    // eterno). Pausa explícita do usuário segura (ver helper).
    if (shouldActOnDashInitialTimeout({
      elapsedMs: Date.now() - dashStartedAt,
      currentTime: v.currentTime,
      readyState: v.readyState,
      userPaused: userPausedRef?.current === true,
      alreadyActed: dashInitialActed,
      online: typeof navigator === 'undefined' || navigator.onLine !== false,
      hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
      inPip: isInPipRef?.current === true,
    })) {
      dashInitialActed = true;
      if (hasAlternative) switchToNextServer('timeout de sintonia dash');
      else handleFreezeRecovery('timeout de sintonia dash');
      return;
    }
    if (v.paused) return;
    if (v.currentTime > 0 && Math.abs(v.currentTime - dashLastTime) < 0.05) {
      dashFrozenTicks += 1;
      dashStableTicks = 0;
      // Amostra p/ o travamento picado: freeze curto repetido soma
      // na janela mesmo tocando entre um e outro.
      const frozenNow = Date.now();
      dashFrozenSampleAt = dashFrozenSampleAt.filter(
        (at) => frozenNow - at <= DASH_REBUFFER_WINDOW_MS,
      );
      dashFrozenSampleAt.push(frozenNow);
      if (dashFrozenTicks < 5 && dashRebufferRecoveryDue(dashFrozenSampleAt, frozenNow)) {
        noteDashRebufferRecovery();
      }
      // ~6s congelado com mídia bufferizada logo à frente = gap de
      // timestamp que o jumpLargeGaps não pegou: pula o buraco na
      // hora (1x por episódio de freeze) em vez de esperar os 15s
      // do freeze p/ recarregar o servidor inteiro. Buffer seco
      // (rede) não tem alvo e segue p/ a política de freeze.
      if (dashFrozenTicks === 2 && !v.seeking && userPausedRef?.current !== true) {
        let ranges: Array<{ start: number; end: number }> | null = null;
        try {
          ranges = [];
          for (let i = 0; i < v.buffered.length; i += 1) {
            ranges.push({ start: v.buffered.start(i), end: v.buffered.end(i) });
          }
        } catch { ranges = null; }
        const jumpTarget = dashGapJumpTarget(v.currentTime, ranges);
        if (jumpTarget !== null) {
          try { v.currentTime = jumpTarget; } catch { /* seek recusado: freeze decide */ }
        }
      }
      if (dashFrozenTicks >= 5) { dashFrozenTicks = 0; handleFreezeRecovery('freeze dash'); }
    } else {
      dashFrozenTicks = 0;
      dashLastTime = v.currentTime;
      // Orçamento de freeze só zera após ~60s estáveis (20 ticks de 3s,
      // igual ao HLS): um tick avançando entre freezes não eterniza
      // reload no mesmo servidor DASH.
      dashStableTicks += 1;
      if (v.currentTime > 0 && dashStableTicks >= 20) {
        freezeReloadsRef.current = 0;
        dashStableTicks = 0;
        dashFrozenSampleAt = [];
        dashWaitingAt = [];
      }
    }
  }, 3000);
  const dispose = () => {
    isActive = false;
    clearInterval(dashWatchdog);
    video.removeEventListener('waiting', handleDashWaiting);
    video.removeEventListener('playing', handleDashPlaying);
    video.removeEventListener('timeupdate', handleDashTimeUpdate);
    video.removeEventListener('canplay', handleDashCanPlay);
    // Inclui player ainda em criação (attach/load pendentes): a
    // referência local existe desde o `new shaka.Player()`, antes de
    // qualquer await concluir.
    void destroyPlayer(currentPlayer ?? (video as any)._dashPlayer);
  };
  return dispose;
}
