/** Serialized into the native-video iframe; keep this function self-contained. */
export function createStreamtapeRecovery(video: HTMLVideoElement, options: {
  fileId: string;
  context?: { id: number; season?: number; episode?: number; name?: string } | null;
  getTime: () => number;
  onFatal: (reason: string) => void;
  /** MSE ativo falhou/travou: caller força o caminho nativo (uma vez). */
  onMseFailure?: (reason: string) => void;
  timeoutMs?: number;
}) {
  let fileId = options.fileId;
  const tried = new Set([fileId]), renewed = new Set<string>();
  let recovering = false, resolving = false, failed = false, wantsPlay = true;
  let target = 0, epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  // Recuperação segurada por offline: alternate a retomar no 'online'
  // (null = nada pendente). heldTimer: o prazo fatal venceu offline/
  // pausado e só rearma na volta — offline nunca esgota cópia nem
  // emite exhausted (mesmo padrão dos outros wrappers).
  let pendingRecover: boolean | null = null;
  let heldTimer = false;
  let recoverAlternate = false;
  let offlineDuringResolve = false;
  function isOffline() {
    try { return typeof navigator !== 'undefined' && navigator.onLine === false; } catch (e) { return false; }
  }
  function isMseActive() {
    try {
      if (video && typeof video.src === 'string' && video.src.indexOf('blob:') === 0) return true;
      if (typeof window !== 'undefined' && (window as any).__piMseEngine && !(window as any).__piMseNative) return true;
    } catch (e) {}
    return false;
  }
  function clearFatalTimer() { clearTimeout(timer); timer = undefined; }
  function armFatalTimer() {
    if (failed || timer || !wantsPlay || isOffline()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (failed) return;
      // Prazo vencendo offline/pausado não é falha do servidor:
      // segura e rearma na volta (online/play), sem exhausted.
      if (isOffline()) {
        heldTimer = true;
        if (resolving) {
          // Fetch pendurado offline: aborta e retoma no online sem
          // consumir a cópia (renewed é desfeito no catch).
          offlineDuringResolve = true;
          controller?.abort();
        }
        return;
      }
      if (!wantsPlay) { heldTimer = true; return; }
      fatal();
    }, options.timeoutMs ?? (options.context ? 18000 : 12000));
  }
  function fatal() {
    if (failed) return;
    // Última guarda: fatal (exhausted) nunca sai offline nem com
    // pausa intencional vigente — segura pra reavaliar na volta.
    if (isOffline() || !wantsPlay) {
      heldTimer = true; clearFatalTimer();
      if (!resolving) { recovering = true; pendingRecover = recoverAlternate; }
      return;
    }
    failed = true; recovering = false; resolving = false; epoch++;
    pendingRecover = null; heldTimer = false;
    clearFatalTimer(); clearTimeout(stallTimer); controller?.abort();
    options.onFatal('StreamTape: falha persistente no vídeo (código ' + (video.error?.code || 0) + ')');
  }
  let mseFailureReported = false;
  function reportMseFailure(reason: string) {
    if (mseFailureReported) return;
    mseFailureReported = true;
    try { options.onMseFailure?.(reason); } catch (e) {}
  }
  async function recover(alternate = false) {
    if (failed || resolving) return;
    if (isMseActive()) {
      // Não ficar cego sob MSE: força nativo (guardado, uma vez) e deixa o
      // erro/stall do caminho nativo acionar renovação/troca de cópia aqui.
      reportMseFailure(alternate ? 'mse_stall' : 'mse_error');
      return;
    }
    clearTimeout(stallTimer); stallTimer = undefined;
    if (!recovering) target = options.getTime();
    recovering = true;
    recoverAlternate = alternate;
    if (isOffline()) {
      // Corte breve de rede: não busca, não arma prazo, não esgota
      // cópia — retoma no 'online' (ou no próximo PLAY, se pausar).
      pendingRecover = alternate;
      clearFatalTimer();
      return;
    }
    pendingRecover = null; heldTimer = false; offlineDuringResolve = false;
    armFatalTimer();
    resolving = true;
    const ticket = ++epoch;
    controller?.abort(); controller = new AbortController();
    const current = () => !failed && ticket === epoch;
    let addedRenewed = false;
    async function get(url: string) {
      const response = await fetch(url, { signal: controller!.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Resolver unavailable');
      const data = await response.json();
      if (!data?.proxyUrl) throw new Error('Missing media URL');
      return data;
    }
    try {
      let data: any;
      if (!alternate && video.error?.code !== 3 && !renewed.has(fileId)) {
        renewed.add(fileId); addedRenewed = true;
        try { data = await get('/api/streamtape-resolve?fileId=' + encodeURIComponent(fileId) + '&refresh=1'); }
        catch (err) {
          // Offline não é "cópia morta": não cai pra alternativa
          // (consumiria cópia por flap) — outer segura pro online.
          if (isOffline() || offlineDuringResolve) throw err;
          /* Try the other distinct catalogue file before leaving StreamTape. */
        }
      }
      if (!current()) return;
      if (!data) {
        const context = options.context;
        // Teto alto mas finito: cópias distintas Encontrei/Vizer/Streamberry
        // podem passar de 3; tried (exclude acumulado) impede repetir
        // cópia e o pool já sonda todas as restantes a cada resolve.
        if (!context || tried.size >= 8) { fatal(); return; }
        let url = '/api/streamtape-resolve?id=' + context.id + '&exclude=' + encodeURIComponent(Array.from(tried).join(','));
        if (context.season !== undefined && context.episode !== undefined) url += '&s=' + context.season + '&e=' + context.episode;
        if (context.name) url += '&name=' + encodeURIComponent(context.name);
        data = await get(url);
        if (!current()) return;
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(data.fileId || '') || tried.has(data.fileId)) throw new Error('No distinct source');
        fileId = data.fileId; tried.add(fileId);
      }
      if (!current()) return;
      const savedRate = video.playbackRate || 1;
      const savedVolume = typeof video.volume === 'number' ? video.volume : 1;
      const savedMuted = !!video.muted;
      video.addEventListener('loadedmetadata', () => {
        if (!current()) return;
        video.currentTime = target;
        try {
          video.playbackRate = savedRate;
          video.volume = savedVolume;
          if (savedMuted) video.muted = true;
        } catch (e) {}
        if (wantsPlay) {
          // Rearma: pausa do sistema durante a resolução pode ter
          // segurado o prazo; sem playing em novo prazo, fatal.
          armFatalTimer();
          video.play().catch((err) => {
            if (!err || err.name !== 'NotAllowedError') return;
            video.muted = true;
            video.play().then(() => {
              try { window.parent.postMessage({ type: 'WATCHPLAY_AUTOPLAY_MUTED' }, '*'); } catch (e) {}
            }).catch(() => {
              // Autoplay bloqueado até mudo: espera o toque do
              // usuário — prazo fatal não mata player pausado
              // (PLAY/setPaused(false) rearma se ainda recovering).
              clearFatalTimer(); heldTimer = true;
            });
          });
        }
        else { clearFatalTimer(); heldTimer = false; recovering = false; }
      }, { once: true });
      resolving = false;
      video.src = data.proxyUrl; video.load();
    } catch {
      if (!current()) return;
      resolving = false;
      if (isOffline() || offlineDuringResolve) {
        // Resolve falhou por offline (inclusive flap que já voltou
        // durante o fetch): desfaz o consumo da renovação e retoma
        // no online / na hora, sem exhausted. Um retry só: a nova
        // tentativa nasce sem a marca e falha real vira fatal.
        offlineDuringResolve = false;
        if (addedRenewed) renewed.delete(fileId);
        clearFatalTimer();
        if (isOffline()) pendingRecover = alternate;
        else void recover(alternate);
        return;
      }
      fatal();
    }
  }
  video.addEventListener('error', () => {
    if (isMseActive()) { reportMseFailure('mse_error'); return; }
    if (isOffline()) {
      // Erro em flap de rede não esgota cópia: retoma no online
      // (recover reavalia renovação/alternativa/fatal já online).
      if (!recovering) target = options.getTime();
      recovering = true;
      pendingRecover = recoverAlternate;
      clearFatalTimer();
      return;
    }
    if (!options.context && (renewed.has(fileId) || video.error?.code === 3)) { fatal(); return; }
    void recover();
  });
  // Long buffer exhaustion can occur without a media error. Allow a short
  // network dip, then try another file, preserving position and pause intent.
  const stalled = () => {
    if (!options.context || failed || video.paused || recovering || stallTimer || isOffline()) return;
    const position = options.getTime();
    stallTimer = setTimeout(() => {
      stallTimer = undefined;
      if (isOffline()) return;
      if (!video.paused && options.getTime() <= position + .5) void recover(true);
    }, 8000);
  };
  video.addEventListener('waiting', stalled); video.addEventListener('stalled', stalled);
  video.addEventListener('playing', () => {
    clearTimeout(stallTimer); stallTimer = undefined;
    if (!recovering || resolving) return;
    recovering = false; heldTimer = false; pendingRecover = null; clearFatalTimer();
  });
  // Pausa do sistema (ligação/bloqueio) depois do loadedmetadata:
  // segura o prazo fatal; play de volta rearma. readyState>=1 +
  // !resolving evita o pause de reset do load() segurar o prazo
  // antes de a nova fonte provar que toca.
  video.addEventListener('pause', () => {
    if (recovering && !resolving && video.readyState >= 1) { clearFatalTimer(); heldTimer = true; }
  });
  video.addEventListener('play', () => {
    if (recovering && wantsPlay) armFatalTimer();
  });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('offline', () => { if (resolving) offlineDuringResolve = true; });
    window.addEventListener('online', () => {
      if (failed || !wantsPlay) return;
      if (resolving) { armFatalTimer(); return; }
      if (pendingRecover !== null) {
        const alternate = pendingRecover;
        pendingRecover = null;
        void recover(alternate);
      } else if (heldTimer && recovering) {
        heldTimer = false;
        armFatalTimer();
        // Fonte já carregada esperando playing: empurra o play que
        // o offline interrompeu (sem desmutar além do fallback).
        if (!resolving && video.paused && video.readyState >= 1) {
          video.play().catch((err) => {
            if (!err || err.name !== 'NotAllowedError') return;
            video.muted = true;
            video.play().catch(() => { clearFatalTimer(); heldTimer = true; });
          });
        }
      }
    });
  }
  return {
    setPaused(paused: boolean) {
      wantsPlay = !paused;
      if (paused) {
        // Pausa intencional segura o prazo fatal (antes só limpava
        // o stall: pausar após loadedmetadata morria aos 18s).
        clearTimeout(stallTimer); stallTimer = undefined;
        clearFatalTimer();
        if (recovering) heldTimer = true;
        return;
      }
      // Retomada: resolve pendência offline ou rearma o prazo se a
      // recuperação ainda não provou playing.
      if (pendingRecover !== null && !isOffline() && !resolving) {
        const alternate = pendingRecover;
        pendingRecover = null;
        void recover(alternate);
      } else if (recovering) {
        heldTimer = false;
        armFatalTimer();
      }
    },
    seek(time: number) { if (recovering) target = Math.max(0, time); },
  };
}
