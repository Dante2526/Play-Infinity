import { useEffect, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { Capacitor } from '@capacitor/core';
import { ScreenOrientation } from '@capacitor/screen-orientation';

// Tela cheia + orientação do player ao vivo: sincronização com o navegador,
// entrada automática em paisagem ao abrir e toggle manual.
// O estado isFullscreen continua no LivePlayerModal (mini player/PiP mexem nele).
// Extraído de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

interface UseLiveFullscreenOptions {
  containerRef: MutableRefObject<HTMLDivElement | null>;
  setIsFullscreen: Dispatch<SetStateAction<boolean>>;
  /** Estado atual: no nativo fullscreen é CSS+paisagem e pode não
   * existir document.fullscreenElement — sem ele o toggle/voltar
   * "entrava" de novo em vez de sair. */
  isFullscreen?: boolean;
}

export function useLiveFullscreen({ containerRef, setIsFullscreen, isFullscreen = false }: UseLiveFullscreenOptions) {
  const [isRotated, setIsRotated] = useState<boolean>(false);
  void isRotated;
  // Sincroniza estado de tela cheia do navegador
  useEffect(() => {
    const handleFullscreenStateChange = () => {
      const isCurrentlyFullscreen = !!(
        document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).webkitCurrentFullScreenElement ||
        (document as any).mozFullScreenElement ||
        (document as any).msFullscreenElement
      );
      setIsFullscreen(isCurrentlyFullscreen);
      if (!isCurrentlyFullscreen && screen.orientation && typeof (screen.orientation as any).unlock === "function") {
        try {
          (screen.orientation as any).unlock();
        } catch(_){console.warn("Silenced error:", _);}
      }
    };

    document.addEventListener("fullscreenchange", handleFullscreenStateChange);
    document.addEventListener("webkitfullscreenchange", handleFullscreenStateChange);
    document.addEventListener("mozfullscreenchange", handleFullscreenStateChange);
    document.addEventListener("MSFullscreenChange", handleFullscreenStateChange);
    // Fullscreen nativo do <video> (iPhone): eventos próprios do Safari.
    const onVideoFsBegin = () => setIsFullscreen(true);
    const onVideoFsEnd = () => setIsFullscreen(false);
    document.addEventListener("webkitbeginfullscreen", onVideoFsBegin, true);
    document.addEventListener("webkitendfullscreen", onVideoFsEnd, true);

    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenStateChange);
      document.removeEventListener("webkitfullscreenchange", handleFullscreenStateChange);
      document.removeEventListener("mozfullscreenchange", handleFullscreenStateChange);
      document.removeEventListener("MSFullscreenChange", handleFullscreenStateChange);
      document.removeEventListener("webkitbeginfullscreen", onVideoFsBegin, true);
      document.removeEventListener("webkitendfullscreen", onVideoFsEnd, true);
    };
  }, []);

  // Ao abrir a TV ao vivo, entra automaticamente em tela cheia e já força a exibição
  // deitada (paisagem) no celular -- sem depender de nenhuma detecção pontual/condicional
  // que possa falhar por timing com a troca para tela cheia. Fica escutando a orientação
  // real do aparelho o tempo todo enquanto o player estiver aberto, então sempre que o
  // celular estiver na vertical a imagem já aparece girada, e volta ao normal sozinha se
  // o usuário girar o aparelho de verdade para paisagem.
  useEffect(() => {
    const elem = document.documentElement;
    const requestFS =
      elem.requestFullscreen ||
      (elem as any).webkitRequestFullscreen ||
      (elem as any).mozRequestFullScreen ||
      (elem as any).msRequestFullscreen;

    if (requestFS && !document.fullscreenElement) {
      try {
        const fsPromise = requestFS.call(elem, { navigationUI: "hide" });
        if (fsPromise && typeof fsPromise.catch === "function") {
          fsPromise.catch(() => {
            try {
              const fallbackPromise = requestFS.call(elem);
              if (fallbackPromise && typeof fallbackPromise.catch === "function") {
                fallbackPromise.catch(() => {});
              }
            } catch(_){console.warn("Silenced error:", _);}
          });
        }
      } catch (_) {
        try {
          const fallbackPromise = requestFS.call(elem);
          if (fallbackPromise && typeof fallbackPromise.catch === "function") {
            fallbackPromise.catch(() => {});
          }
        } catch(_){console.warn("Silenced error:", _);}
      }
    }

    // Trava fisicamente a orientação em paisagem (landscape) no app Android Capacitor
    if (Capacitor.isNativePlatform()) {
      ScreenOrientation.lock({ orientation: "landscape" })
        .then(() => setIsRotated(false))
        .catch(() => {});
    } else if (typeof screen !== "undefined" && screen.orientation && typeof (screen.orientation as any).lock === "function") {
      try {
        const lockPromise = (screen.orientation as any).lock("landscape");
        if (lockPromise && typeof lockPromise.catch === "function") {
          lockPromise.catch(() => {});
        }
      } catch (_) {
        console.warn("Silenced error:", _);
      }
    }

    const handleOrientationOrResize = () => {
      if (typeof window !== "undefined" && window.innerWidth > window.innerHeight) {
        setIsRotated(false);
      }
    };
    window.addEventListener("resize", handleOrientationOrResize);
    window.addEventListener("orientationchange", handleOrientationOrResize);

    return () => {
      window.removeEventListener("resize", handleOrientationOrResize);
      window.removeEventListener("orientationchange", handleOrientationOrResize);
      if (Capacitor.isNativePlatform()) {
        ScreenOrientation.unlock().catch(() => {});
      } else if (typeof screen !== "undefined" && screen.orientation && typeof (screen.orientation as any).unlock === "function") {
        try {
          (screen.orientation as any).unlock();
        } catch (_) {}
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleFullscreen = async () => {
    const isCurrentlyFullscreen = isFullscreen || !!(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement ||
      (document as any).msFullscreenElement
    );

    if (!isCurrentlyFullscreen) {
      const elem = containerRef.current || document.documentElement;
      const requestFS =
        elem.requestFullscreen ||
        (elem as any).webkitRequestFullscreen ||
        (elem as any).mozRequestFullScreen ||
        (elem as any).msRequestFullscreen;

      if (requestFS) {
        try {
          await requestFS.call(elem, { navigationUI: "hide" });
        } catch {
          try {
            await requestFS.call(elem);
          } catch (_) {
            console.warn("Silenced error:", _);
          }
        }
      } else {
        // iPhone Safari não tem fullscreen de elemento — só o nativo do
        // <video>. Sem este fallback o botão de tela cheia era morto.
        const video = containerRef.current?.querySelector('video') as any;
        if (video && typeof video.webkitEnterFullscreen === 'function') {
          try {
            video.webkitEnterFullscreen();
            setIsFullscreen(true);
            return;
          } catch (_) {
            console.warn("Silenced error:", _);
          }
        }
      }
      // Web: só afirma fullscreen se o documento entrou de verdade
      // (request negado deixava estado mentindo e o voltar/Escape
      // "saía" de um fullscreen que não existia). Nativo: expandido
      // é CSS+landscape, estado vale mesmo sem document fullscreen.
      setIsFullscreen(Boolean(document.fullscreenElement) || Capacitor.isNativePlatform());
      if (Capacitor.isNativePlatform()) {
        ScreenOrientation.lock({ orientation: "landscape" }).catch(() => {});
      } else if (screen.orientation && typeof (screen.orientation as any).lock === "function") {
        try {
          (screen.orientation as any).lock("landscape").catch(() => {});
        } catch (_) {
          console.warn("Silenced error:", _);
        }
      }
    } else {
      if (Capacitor.isNativePlatform()) {
        ScreenOrientation.unlock().catch(() => {});
      } else if (screen.orientation && typeof (screen.orientation as any).unlock === "function") {
        try {
          (screen.orientation as any).unlock();
        } catch (_) {
          console.warn("Silenced error:", _);
        }
      }
      try {
        const video = containerRef.current?.querySelector('video') as any;
        if (video?.webkitDisplayingFullscreen && typeof video.webkitExitFullscreen === 'function') {
          video.webkitExitFullscreen();
        } else if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if ((document as any).webkitExitFullscreen) {
          await (document as any).webkitExitFullscreen();
        } else if ((document as any).mozCancelFullScreen) {
          await (document as any).mozCancelFullScreen();
        } else if ((document as any).msExitFullscreen) {
          await (document as any).msExitFullscreen();
        }
      } catch (_) {
        console.warn("Silenced error:", _);
      }
      setIsFullscreen(false);
    }
  };

  return { toggleFullscreen };
}
