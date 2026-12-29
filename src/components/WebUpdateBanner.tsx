import React, { useEffect, useRef, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import {
  INITIAL_RELEASE_WATCH,
  UPDATE_CONFIRM_RECHECK_MS,
  UPDATE_POLL_MS,
  advanceReleaseWatch,
  fetchServerRelease,
  shouldShowUpdateBanner,
  shouldSilentReloadForUpdate,
  type ReleaseWatchState,
} from "../services/appUpdateCheck";
import { getActiveDownloads, isDownloadInFlight } from "../services/downloadService";
import { safeSessionStorage } from "../utils/safeStorage";

/**
 * Aviso de deploy novo para a sessão já aberta (web e WebView do
 * Capacitor, que carrega a URL de produção): sem isto, aba/app abertos
 * antes do deploy seguem no bundle antigo até fechar e reabrir.
 *
 * - Poll de 1 min + confirmação 15s após a primeira leitura
 *   diferente + leitura ao voltar para primeiro plano/foco/online.
 *   (Antes: poll de 5 min e confirmação só no poll seguinte — até
 *   ~10 min de bundle velho após o deploy; no app Android o
 *   download preso seguiu no código antigo esse tempo todo,
 *   2026-12-26.)
 * - Release nova confirmada: banner discreto com "Atualizar" (reload
 *   busca index.html no-store + assets com hash novos). Com
 *   download em andamento, o banner avisa que atualizar interrompe
 *   a transferência (parcial em RAM; volta como interrompido p/
 *   baixar de novo já na versão nova).
 * - Se o usuário ignorar e mandar o app para segundo plano sem
 *   player aberto (pausado conta como aberto) e sem download vivo,
 *   recarrega em silêncio: ao voltar, já está na versão nova. Aba
 *   do admin e aba do filme no mesmo navegador são independentes:
 *   recarregar uma não derruba a outra.
 * - Dispensar vale só para aquela release, nesta sessão.
 * - O card NÃO aparece com player aberto (VOD/Live, mesmo pausado,
 *   mini e watch party inclusos) nem lendo HQ/mangá (pedido do
 *   dono, 2026-12-29): o aviso espera e volta ao fechar o player/
 *   leitor, sem perder a release confirmada.
 */

const DISMISS_KEY = "playinfinity_dismiss_web_update_release";

function hasDownloadInFlight(): boolean {
  try {
    return getActiveDownloads().some((d) => isDownloadInFlight(d.status));
  } catch {
    return true;
  }
}

function hasOpenPlayer(): boolean {
  try {
    // Sinal do App: playerModal.isOpen || Live aberto (tocando,
    // pausado, carregando ou em erro). É ele que separa a aba de
    // reprodução da aba do admin no mesmo navegador/conta: recarregar
    // o admin p/ pegar o deploy não pode derrubar o filme pausado
    // na outra aba (2026-12-26).
    if (document.body?.classList.contains("player-overlay-active")) return true;
    if (document.body?.classList.contains("live-player-open")) return true;
    // Skin VOD montada (mini-player/PiP inclusive).
    return document.querySelector('[data-player-open="true"]') !== null;
  } catch {
    return true;
  }
}

function hasHqReaderOpen(): boolean {
  try {
    return document.body?.classList.contains("hq-reader-open") ?? false;
  } catch {
    return true;
  }
}

function hasPlayingVideo(): boolean {
  try {
    return Array.from(document.querySelectorAll("video")).some(
      (v) => !v.paused && !v.ended && v.readyState > 2
    );
  } catch {
    return true;
  }
}

function hasPlayerIframe(): boolean {
  try {
    // O player VOD toca dentro de iframe (skin): o <video> dele não está
    // neste documento. Qualquer iframe presente adia o reload silencioso
    // — trocar o bundle no meio do filme perde a sessão de reprodução.
    return document.querySelector("iframe") !== null;
  } catch {
    return true;
  }
}

export function WebUpdateBanner() {
  const [confirmedRelease, setConfirmedRelease] = useState<string | null>(null);
  const [dismissedRelease, setDismissedRelease] = useState<string | null>(() =>
    safeSessionStorage.getItem(DISMISS_KEY)
  );
  const [downloadInFlight, setDownloadInFlight] = useState<boolean>(() =>
    hasDownloadInFlight()
  );
  const [surface, setSurface] = useState(() => ({
    playerOpen: hasOpenPlayer(),
    hqReaderOpen: hasHqReaderOpen(),
  }));
  const watchRef = useRef<ReleaseWatchState>(INITIAL_RELEASE_WATCH);
  const confirmedRef = useRef<string | null>(null);
  const dismissedRef = useRef<string | null>(dismissedRelease);
  const checkingRef = useRef(false);

  // Player/leitor abrem e fecham sem evento próprio: vigia os sinais
  // do DOM (classes do App + skin montada) p/ esconder o card durante
  // a reprodução e trazê-lo de volta ao fechar, sem perder o aviso.
  useEffect(() => {
    const sync = () =>
      setSurface((prev) => {
        const next = {
          playerOpen: hasOpenPlayer(),
          hqReaderOpen: hasHqReaderOpen(),
        };
        return prev.playerOpen === next.playerOpen &&
          prev.hqReaderOpen === next.hqReaderOpen
          ? prev
          : next;
      });
    sync();
    const interval = setInterval(sync, 1000);
    const observer =
      typeof MutationObserver !== "undefined" && document.body
        ? new MutationObserver(sync)
        : null;
    observer?.observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => {
      clearInterval(interval);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    const syncDownload = () => setDownloadInFlight(hasDownloadInFlight());
    syncDownload();
    window.addEventListener("playinfinity:active_download_update", syncDownload);
    return () =>
      window.removeEventListener("playinfinity:active_download_update", syncDownload);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let confirmTimer: ReturnType<typeof setTimeout> | null = null;

    const check = async () => {
      // Sem trava, poll + visibilitychange disparam duas leituras da mesma
      // release e a "confirmação em duas leituras" vira uma só duplicada.
      if (checkingRef.current) return;
      checkingRef.current = true;
      let release: string | null = null;
      try {
        release = await fetchServerRelease();
      } finally {
        checkingRef.current = false;
      }
      if (cancelled || !release) return;
      watchRef.current = advanceReleaseWatch(watchRef.current, release);
      const confirmed = watchRef.current.confirmed;
      if (confirmed && confirmed !== confirmedRef.current) {
        confirmedRef.current = confirmed;
        setConfirmedRelease(confirmed);
      }
      // Candidata vista 1x: confirma em 15s, não no próximo poll —
      // bundle velho (e download preso nele) não espera minutos.
      if (watchRef.current.candidate && !confirmTimer) {
        confirmTimer = setTimeout(() => {
          confirmTimer = null;
          check();
        }, UPDATE_CONFIRM_RECHECK_MS);
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        check();
      } else if (shouldSilentReloadForUpdate({
        confirmed: confirmedRef.current,
        dismissed: dismissedRef.current,
        playerOpen: hasOpenPlayer(),
        videoPlaying: hasPlayingVideo(),
        playerIframePresent: hasPlayerIframe(),
        downloadInFlight: hasDownloadInFlight(),
      })) {
        // Segundo plano sem player aberto e sem download vivo: troca
        // o bundle sem interromper nada. Com filme aberto (mesmo
        // pausado) ou download em andamento, nunca: quem recarrega
        // é só a aba que o dono recarregou (admin), e download vivo
        // só interrompe pelo botão, com aviso.
        window.location.reload();
      }
    };
    const onWake = () => check();

    check();
    const interval = setInterval(check, UPDATE_POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onWake);
    window.addEventListener("pageshow", onWake);
    window.addEventListener("online", onWake);
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (confirmTimer) clearTimeout(confirmTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("pageshow", onWake);
      window.removeEventListener("online", onWake);
    };
  }, []);

  if (
    !shouldShowUpdateBanner({
      confirmed: confirmedRelease,
      dismissed: dismissedRelease,
      playerOpen: surface.playerOpen,
      hqReaderOpen: surface.hqReaderOpen,
    })
  ) {
    return null;
  }

  const dismiss = () => {
    safeSessionStorage.setItem(DISMISS_KEY, confirmedRelease);
    dismissedRef.current = confirmedRelease;
    setDismissedRelease(confirmedRelease);
  };

  return (
    <div
      role="status"
      className="fixed bottom-4 left-1/2 z-[120] flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 items-center gap-3 rounded-2xl border border-white/10 bg-zinc-900/95 px-4 py-3 shadow-2xl backdrop-blur"
    >
      <RefreshCw className="h-5 w-5 shrink-0 text-orange-500" />
      <p className="min-w-0 flex-1 text-sm text-zinc-100">
        {downloadInFlight
          ? "Nova versão disponível. Atualizar interrompe o download em andamento — depois é só baixar de novo."
          : "Nova versão do Play Infinity disponível."}
      </p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="shrink-0 rounded-xl bg-orange-600 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-orange-500"
      >
        Atualizar
      </button>
      <button
        type="button"
        aria-label="Dispensar aviso de nova versão"
        onClick={dismiss}
        className="shrink-0 rounded-lg p-1 text-zinc-400 transition hover:text-zinc-100"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
