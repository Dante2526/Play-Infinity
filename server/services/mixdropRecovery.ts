// This function is serialized into the iframe. Keep it self-contained (no
// imported helpers/constants); the browser regression tests execute that HTML.
export function createMixdropRecovery(video: HTMLVideoElement, options: {
  sourceUrl: string;
  /** Abertura pausada pedida (?paused=1): sem isto, video.paused na
   *  criação (antes do art.on("ready") dar play) nascia wantsPlay=false
   *  e erro fatal inicial era engolido até o watchdog do modal. */
  startPaused?: boolean;
  reloadAfterMs?: number; stallTimeoutMs?: number; retryWindowMs?: number;
  onFatal: (reason: string) => void;
}) {
  let holding = false;
  let hasPlayed = false;
  let wantsPlay = !options.startPaused;
  let internalPause = false;
  let stalledAt = 0;
  let reloads = 0;
  let reloadedAt = 0;
  let fatalSent = false;
  let stableSeconds = 0;
  let lastTime = video.currentTime || 0;
  let restore: (() => void) | null = null;
  const listeners: Array<[string, EventListener]> = [];

  function bufferedAhead() {
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.currentTime >= video.buffered.start(i) && video.currentTime <= video.buffered.end(i)) {
        return Math.max(0, video.buffered.end(i) - video.currentTime);
      }
    }
    return 0;
  }
  function target() {
    const remaining = Number.isFinite(video.duration) ? video.duration - video.currentTime : 5;
    return Math.min(5, Math.max(0.1, remaining - 0.05));
  }
  function pauseInternally() {
    internalPause = true;
    try { video.pause(); } finally { internalPause = false; }
  }
  function cancelRestore() {
    if (restore) video.removeEventListener("loadedmetadata", restore);
    restore = null;
  }
  function isOffline() {
    try { return typeof navigator !== "undefined" && navigator.onLine === false; } catch (e) { return false; }
  }
  function isMseActive() {
    try {
      if (video && typeof video.src === 'string' && video.src.indexOf('blob:') === 0) return true;
      if (typeof window !== 'undefined' && (window as any).__piMseEngine && !(window as any).__piMseNative) return true;
    } catch (e) {}
    return false;
  }
  function fail(reason: string) {
    if (fatalSent) return;
    fatalSent = true;
    holding = false;
    wantsPlay = false;
    stalledAt = 0;
    cancelRestore();
    pauseInternally();
    options.onFatal(reason);
  }
  function hold() {
    if (isMseActive()) return;
    if (!wantsPlay || video.ended || video.seeking || fatalSent) return;
    holding = true;
    if (!stalledAt) stalledAt = Date.now();
    pauseInternally();
  }
  function playWithMutedFallback(onBlocked?: () => void) {
    video.play().catch((err) => {
      if (!err || err.name !== "NotAllowedError") { if (onBlocked) onBlocked(); return; }
      // Gesto expirado na recovery: toca mudo e avisa, em vez de
      // ficar parado (catch cego) ou virar fatal de servidor.
      video.muted = true;
      video.play().then(() => {
        try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {}
      }).catch(() => { if (onBlocked) onBlocked(); });
    });
  }
  function reloadSource() {
    if (isMseActive()) return;
    if (reloads >= 1 || fatalSent || !wantsPlay) return;
    reloads++;
    reloadedAt = Date.now();
    const position = video.currentTime;
    const savedRate = video.playbackRate || 1;
    const savedVolume = typeof video.volume === "number" ? video.volume : 1;
    const savedMuted = !!video.muted;
    cancelRestore();
    restore = () => {
      restore = null;
      // The user can pause while metadata is loading; restore position without
      // forcing playback. Explicit seeks cancel this pending restoration.
      // load() reseta playbackRate p/ 1: restaura rate/volume/muted.
      try {
        video.currentTime = Math.max(0, Math.min(position, video.duration || position));
        video.playbackRate = savedRate;
        video.volume = savedVolume;
        if (savedMuted) video.muted = true;
      }
      catch { fail("mixdrop_restore_failed"); }
    };
    video.addEventListener("loadedmetadata", restore, { once: true });
    const separator = options.sourceUrl.includes("?") ? "&" : "?";
    video.src = options.sourceUrl + separator + "refresh=1&retry=" + Date.now();
    video.load();
  }
  function waiting() {
    if (isMseActive()) return;
    if (!wantsPlay || video.paused && !holding || video.seeking || video.ended) return;
    if ((hasPlayed || video.currentTime > 0) &&
        (bufferedAhead() < 0.5 || video.readyState < 3 && bufferedAhead() < target())) hold();
  }
  function playing() {
    hasPlayed = true;
    wantsPlay = true;
    if (holding && bufferedAhead() < target()) {
      pauseInternally();
      return;
    }
    holding = false;
    stalledAt = 0;
    fatalSent = false;
  }
  function paused() {
    // pause events are queued by browsers, so a synchronous guard alone is not
    // enough. A pause while holding is internal unless a PAUSE command cancels it.
    if (internalPause || holding || video.error) return;
    wantsPlay = false;
    stalledAt = 0;
  }
  function listen(name: string, callback: () => void) {
    const listener: EventListener = callback;
    video.addEventListener(name, listener);
    listeners.push([name, listener]);
  }
  listen("play", () => { wantsPlay = true; });
  listen("playing", playing);
  listen("waiting", waiting);
  listen("stalled", waiting);
  listen("pause", paused);
  listen("error", () => {
    // Sob MSE quem trata é o engine/fallback nativo (hold/reload/waiting/
    // timer já guardam): sem isto, holding/stalledAt herdados brigavam
    // com o arranque nativo após o fallback.
    if (isMseActive()) return;
    if (!wantsPlay || fatalSent) return;
    if (isOffline()) {
      // Flap de rede não consome o reload único nem vira fatal:
      // segura em holding e o timer retoma quando voltar online.
      holding = true;
      stalledAt = Date.now();
      return;
    }
    if (reloads >= 1) { fail("mixdrop_media_error"); return; }
    holding = true;
    if (!stalledAt) stalledAt = Date.now();
    reloadSource();
  });
  const timer = setInterval(() => {
    if (isMseActive()) {
      holding = false;
      stalledAt = 0;
      return;
    }
    if (video.ended) { holding = false; wantsPlay = false; stalledAt = 0; cancelRestore(); return; }
    const current = video.currentTime || 0;
    if (!holding && hasPlayed && wantsPlay && !video.paused && !video.seeking) {
      stableSeconds = current > lastTime + 0.1 ? stableSeconds + 1 : 0;
      if (stableSeconds >= 30) reloads = 0;
      if (current <= lastTime + 0.01 && (bufferedAhead() < 0.5 || video.readyState < 3 && bufferedAhead() < target())) hold();
    }
    lastTime = current;
    if (!holding || !wantsPlay || fatalSent) return;
    if (isOffline()) {
      // Offline segura o relógio do stall: sem isto, corte breve
      // estourava stallTimeout e emitia fatal/exhausted.
      stalledAt = Date.now();
      return;
    }
    const duration = Date.now() - stalledAt;
    if (duration >= (options.stallTimeoutMs ?? 20000) && (!reloadedAt || Date.now() - reloadedAt >= (options.retryWindowMs ?? 20000))) {
      fail("mixdrop_buffer_unrecoverable"); return;
    }
    if (video.seeking) return;
    stableSeconds = 0;
    // Some mobile browsers stop reading ahead while paused. If the network is
    // explicitly idle with enough decoded data, or if >= 2s is buffered after 3s, accept a smaller reserve.
    const enoughBuffer = bufferedAhead() >= target() ||
      video.networkState === 1 && video.readyState === 4 && bufferedAhead() >= 2 ||
      duration >= 3000 && bufferedAhead() >= 2 && video.readyState >= 2;
    if (!restore && enoughBuffer && (video.readyState >= 3 || duration >= 3000 && bufferedAhead() >= 2 && video.readyState >= 2)) {
      holding = false;
      stalledAt = 0;
      playWithMutedFallback(() => fail("mixdrop_resume_blocked"));
      return;
    }
    if (duration >= (options.reloadAfterMs ?? 6000) && bufferedAhead() < 2) reloadSource();
  }, 1000);

  return {
    get holding() { return holding; },
    command(type: string) {
      if (type === "PAUSE" || type === "TOGGLE_PLAY" && (wantsPlay || holding)) {
        wantsPlay = false;
        holding = false;
        stalledAt = 0;
        return;
      }
      if (["SEEK", "SEEK_ABSOLUTE", "SEEK_RELATIVE", "seek", "SKIP_INTRO"].includes(type)) {
        cancelRestore();
        const wasHolding = holding;
        holding = false;
        stalledAt = 0;
        if (wasHolding && wantsPlay) playWithMutedFallback();
      } else if (type === "PLAY" || type === "TOGGLE_PLAY") {
        wantsPlay = true;
        holding = false;
        stalledAt = 0;
        fatalSent = false;
      }
    },
    destroy() {
      clearInterval(timer);
      cancelRestore();
      for (const [name, listener] of listeners) video.removeEventListener(name, listener);
    }
  };
}
