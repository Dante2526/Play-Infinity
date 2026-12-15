import { useState, useEffect, useRef, useCallback } from "react";
import type React from "react";
import { getTimelinePreviewImages } from "../services/tmdb";
import { clampSeekTargetSec } from "../utils/playerIntegration";

// Scrubber da timeline da skin: estado de arraste/hover, previews TMDB
// LAZY (só busca no primeiro hover/toque na timeline, sem pré-carregar
// imagens: a maioria nunca faz scrub e não deve pagar rede/GPU por isso).
// Honestidade: os stills do TMDB são ilustrativos — série só traz stills
// do episódio específico e filme só backdrops do título, mas nenhum tem
// timestamp, então NÃO é o frame exato do segundo apontado. Quem
// renderiza deve rotular (ScrubPreviewCard isIllustrative + badge de
// origem). Frame real exige storyboard (player/storyboard.ts).
// seek absoluto ao soltar (com transição e resume) e listeners globais
// enquanto arrasta. Extraído de NetflixPlayerSkin.tsx (Fase 2 da
// refatoração, sem mudança de comportamento).
// sendCommand/handleUserActivity/getCurrentTime/onSeekOptimistic entram por
// opções: são definidos depois do ponto de chamada na skin e as closures do
// chamador são recriadas a cada render; o efeito global lê sempre a versão
// mais recente via latestRef, sem re-registrar listeners a cada render.

interface UseProgressScrubberOptions {
  isLocked: boolean;
  isRotated: boolean;
  duration: number;
  paused: boolean;
  tmdbId?: number;
  mediaId?: string | number;
  isSeries: boolean;
  season?: number;
  episode?: number;
  sendCommand: (command: Record<string, any>) => void;
  handleUserActivity: () => void;
  getCurrentTime: () => number;
  onSeekOptimistic: (time: number) => void;
}

/** Seek do scrub só vale na MESMA identidade em que o arraste
 *  começou: episódio trocou no meio (countdown/voz/host), cancela. */
export function shouldCommitScrub(startIdentity: string | null, currentIdentity: string): boolean {
  return !!startIdentity && startIdentity === currentIdentity;
}

export function useProgressScrubber({
  isLocked,
  isRotated,
  duration,
  paused,
  tmdbId,
  mediaId,
  isSeries,
  season,
  episode,
  sendCommand,
  handleUserActivity,
  getCurrentTime,
  onSeekOptimistic,
}: UseProgressScrubberOptions) {
  const latestRef = useRef({ sendCommand, handleUserActivity, getCurrentTime, onSeekOptimistic });
  latestRef.current = { sendCommand, handleUserActivity, getCurrentTime, onSeekOptimistic };

  // Controle de arraste da barra de progresso (scrubber) com fidelidade absoluta de toque
  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubTime, setScrubTime] = useState<number>(0);
  const scrubTimeRef = useRef<number>(0);
  const seekOriginTimeRef = useRef<number>(0);
  const lastSeekTargetRef = useRef<number>(0);
  const lastSeekTimeRef = useRef<number>(0);
  const wasPlayingBeforeScrubRef = useRef<boolean>(false);
  const scrubIdentity = `${tmdbId ?? mediaId ?? ""}:${isSeries ? "tv" : "movie"}:${season ?? 0}:${episode ?? 0}`;
  const scrubStartIdentityRef = useRef<string | null>(null);
  const scrubIdentityRef = useRef(scrubIdentity);
  scrubIdentityRef.current = scrubIdentity;
  // Transição de seek é só estado interno (lock de posição/render guard
  // na skin): nunca pinta spinner — cobertura/indicador de buffering são
  // do seek otimista (player/optimisticSeek.ts), só após o limiar.
  const [isSeekingTransition, setIsSeekingTransition] = useState<boolean>(false);
  const isSeekingTransitionRef = useRef<boolean>(false);
  isSeekingTransitionRef.current = isSeekingTransition;
  const seekTransitionTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverPosPercent, setHoverPosPercent] = useState<number>(0);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const [timelinePreviews, setTimelinePreviews] = useState<string[]>([]);
  // Demanda de preview: só vira true no primeiro hover/toque na timeline.
  const [previewsRequested, setPreviewsRequested] = useState<boolean>(false);
  const requestTimelinePreviews = useCallback(() => {
    setPreviewsRequested((prev) => (prev ? prev : true));
  }, []);
  // Troca de título/episódio zera demanda/previews E cancela scrub em
  // andamento sem seek (soltar o dedo depois não pula o episódio novo).
  useEffect(() => {
    setPreviewsRequested(false);
    setTimelinePreviews([]);
    if (scrubStartIdentityRef.current && scrubStartIdentityRef.current !== scrubIdentity) {
      scrubStartIdentityRef.current = null;
      setIsScrubbing(false);
      setHoverTime(null);
    }
  }, [tmdbId, mediaId, isSeries, season, episode, scrubIdentity]);

  // Busca miniaturas ilustrativas (TMDB) só sob demanda de scrub/hover.
  useEffect(() => {
    if (!previewsRequested) return;
    let isMounted = true;
    const fetchPreviews = async () => {
      const targetId = tmdbId || (mediaId && !String(mediaId).startsWith('tt') ? Number(mediaId) : null);
      if (!targetId || isNaN(targetId)) {
        if (isMounted) setTimelinePreviews([]);
        return;
      }
      try {
        const imgs = await getTimelinePreviewImages(
          targetId,
          isSeries ? 'tv' : 'movie',
          isSeries ? season : undefined,
          isSeries ? episode : undefined
        );
        if (isMounted && imgs.length > 0) {
          // Sem preload em massa: o <img> do card carrega só a imagem
          // exibida (loading=lazy); as demais só se o hover passar por elas.
          setTimelinePreviews(imgs);
        }
      } catch (err) {
        console.warn("[NetflixPlayerSkin] Erro ao carregar miniaturas de timeline:", err);
      }
    };

    fetchPreviews();
    return () => { isMounted = false; };
  }, [previewsRequested, tmdbId, mediaId, isSeries, season, episode]);

  // Controle da Barra de Progresso (Scrubber) com Fidelidade de Toque e Suporte a Rotação
  const getTimeFromEvent = useCallback((clientX: number, clientY: number): number => {
    if (!progressBarRef.current || !Number.isFinite(duration) || duration <= 0) return 0;
    const rect = progressBarRef.current.getBoundingClientRect();
    let pos = 0;
    if (isRotated) {
      // Quando a tela está rotacionada 90° em modo paisagem, o eixo visual da barra acompanha o eixo Y da tela física
      const h = rect.height || 1;
      pos = Math.max(0, Math.min(1, (clientY - rect.top) / h));
    } else {
      const w = rect.width || 1;
      pos = Math.max(0, Math.min(1, (clientX - rect.left) / w));
    }
    return pos * duration;
  }, [isRotated, duration]);

  const handleProgressBarMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!progressBarRef.current || !Number.isFinite(duration) || duration <= 0) return;
    requestTimelinePreviews();
    const time = getTimeFromEvent(e.clientX, e.clientY);
    const posPercent = (time / duration) * 100;
    setHoverPosPercent(posPercent);
    setHoverTime(time);

    if (isScrubbing) {
      scrubTimeRef.current = time;
      setScrubTime(time);
    }
  };

  const handleProgressBarMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (isLocked || !Number.isFinite(duration) || duration <= 0) return;
    requestTimelinePreviews();
    wasPlayingBeforeScrubRef.current = !paused;
    scrubStartIdentityRef.current = scrubIdentity;
    const time = getTimeFromEvent(e.clientX, e.clientY);
    const posPercent = (time / duration) * 100;
    setHoverPosPercent(posPercent);
    setHoverTime(time);
    scrubTimeRef.current = time;
    setIsScrubbing(true);
    setScrubTime(time);
  };

  const handleProgressBarTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (isLocked || !Number.isFinite(duration) || duration <= 0) return;
    requestTimelinePreviews();
    const touch = e.touches[0];
    if (!touch) return;
    wasPlayingBeforeScrubRef.current = !paused;
    scrubStartIdentityRef.current = scrubIdentity;
    const time = getTimeFromEvent(touch.clientX, touch.clientY);
    const posPercent = (time / duration) * 100;
    setHoverPosPercent(posPercent);
    setHoverTime(time);
    scrubTimeRef.current = time;
    setIsScrubbing(true);
    setScrubTime(time);
  };

  useEffect(() => {
    const handleGlobalMouseMove = (e: MouseEvent) => {
      if (!isScrubbing) return;
      const time = getTimeFromEvent(e.clientX, e.clientY);
      const posPercent = (time / duration) * 100;
      setHoverPosPercent(posPercent);
      setHoverTime(time);
      scrubTimeRef.current = time;
      setScrubTime(time);
    };

    const handleGlobalTouchMove = (e: TouchEvent) => {
      if (!isScrubbing) return;
      if (e.cancelable) e.preventDefault();
      const touch = e.touches[0];
      if (!touch) return;
      const time = getTimeFromEvent(touch.clientX, touch.clientY);
      const posPercent = (time / duration) * 100;
      setHoverPosPercent(posPercent);
      setHoverTime(time);
      scrubTimeRef.current = time;
      setScrubTime(time);
    };

    const handleGlobalMouseUp = (e: MouseEvent) => {
      if (!isScrubbing) return;
      // Identidade trocou durante o arraste: cancela sem seek.
      if (!shouldCommitScrub(scrubStartIdentityRef.current, scrubIdentityRef.current)) {
        scrubStartIdentityRef.current = null;
        setIsScrubbing(false);
        setHoverTime(null);
        return;
      }
      scrubStartIdentityRef.current = null;
      // Nunca seek == duration (ended/avanço ao arrastar até o fim);
      // destino/duração inválidos (NaN) cancelam sem seek.
      if (!Number.isFinite(scrubTimeRef.current) || !Number.isFinite(duration) || duration <= 0) {
        setIsScrubbing(false);
        setHoverTime(null);
        return;
      }
      const time = clampSeekTargetSec(scrubTimeRef.current, duration);
      seekOriginTimeRef.current = latestRef.current.getCurrentTime();
      lastSeekTargetRef.current = time;
      lastSeekTimeRef.current = Date.now();
      const shouldResume = wasPlayingBeforeScrubRef.current;

      latestRef.current.sendCommand({ type: "SEEK_ABSOLUTE", time, resumePlay: shouldResume });
      latestRef.current.onSeekOptimistic(time);
      setIsScrubbing(false);
      setHoverTime(null);
      setIsSeekingTransition(true);

      if (seekTransitionTimerRef.current) clearTimeout(seekTransitionTimerRef.current);
      seekTransitionTimerRef.current = setTimeout(() => {
        setIsSeekingTransition(false);
      }, 1400);
      latestRef.current.handleUserActivity();
    };

    const handleGlobalTouchEnd = (e: TouchEvent) => {
      if (!isScrubbing) return;
      // Identidade trocou durante o arraste: cancela sem seek.
      if (!shouldCommitScrub(scrubStartIdentityRef.current, scrubIdentityRef.current)) {
        scrubStartIdentityRef.current = null;
        setIsScrubbing(false);
        setHoverTime(null);
        return;
      }
      scrubStartIdentityRef.current = null;
      // Nunca seek == duration (ended/avanço ao arrastar até o fim);
      // destino/duração inválidos (NaN) cancelam sem seek.
      if (!Number.isFinite(scrubTimeRef.current) || !Number.isFinite(duration) || duration <= 0) {
        setIsScrubbing(false);
        setHoverTime(null);
        return;
      }
      const time = clampSeekTargetSec(scrubTimeRef.current, duration);
      seekOriginTimeRef.current = latestRef.current.getCurrentTime();
      lastSeekTargetRef.current = time;
      lastSeekTimeRef.current = Date.now();
      const shouldResume = wasPlayingBeforeScrubRef.current;

      latestRef.current.sendCommand({ type: "SEEK_ABSOLUTE", time, resumePlay: shouldResume });
      latestRef.current.onSeekOptimistic(time);
      setIsScrubbing(false);
      setHoverTime(null);
      setIsSeekingTransition(true);

      if (seekTransitionTimerRef.current) clearTimeout(seekTransitionTimerRef.current);
      seekTransitionTimerRef.current = setTimeout(() => {
        setIsSeekingTransition(false);
      }, 1400);
      latestRef.current.handleUserActivity();
    };

    // touchcancel (gesto interrompido pelo SO, chamada, scroll do
    // sistema) CANCELA o scrub: confirmar seek aqui saltava o vídeo
    // pra onde o dedo estava sem o usuário soltar de propósito.
    const handleGlobalTouchCancel = () => {
      if (!isScrubbing) return;
      scrubStartIdentityRef.current = null;
      setIsScrubbing(false);
      setHoverTime(null);
      scrubTimeRef.current = latestRef.current.getCurrentTime();
      setScrubTime(scrubTimeRef.current);
    };

    if (isScrubbing) {
      window.addEventListener("mousemove", handleGlobalMouseMove);
      window.addEventListener("mouseup", handleGlobalMouseUp);
      window.addEventListener("touchmove", handleGlobalTouchMove, { passive: false });
      window.addEventListener("touchend", handleGlobalTouchEnd);
      window.addEventListener("touchcancel", handleGlobalTouchCancel);
      window.addEventListener("blur", handleGlobalTouchCancel); // alt-tab/soltar fora cancela, sem seek surpresa
    }

    return () => {
      window.removeEventListener("mousemove", handleGlobalMouseMove);
      window.removeEventListener("mouseup", handleGlobalMouseUp);
      window.removeEventListener("touchmove", handleGlobalTouchMove);
      window.removeEventListener("touchend", handleGlobalTouchEnd);
      window.removeEventListener("touchcancel", handleGlobalTouchCancel);
      window.removeEventListener("blur", handleGlobalTouchCancel);
    };
  }, [isScrubbing, getTimeFromEvent, duration]);

  return {
    isScrubbing,
    scrubTime,
    isSeekingTransition,
    setIsSeekingTransition,
    isSeekingTransitionRef,
    seekTransitionTimerRef,
    seekOriginTimeRef,
    lastSeekTargetRef,
    lastSeekTimeRef,
    hoverTime,
    setHoverTime,
    hoverPosPercent,
    progressBarRef,
    timelinePreviews,
    // Stills TMDB (do episódio/filme) não são o frame do segundo.
    timelinePreviewsAreIllustrative: true as const,
    requestTimelinePreviews,
    handleProgressBarMouseMove,
    handleProgressBarMouseDown,
    handleProgressBarTouchStart,
  };
}
