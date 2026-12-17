import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type React from 'react';

// Volume/mudo do player ao vivo: estado, refs espelhadas (volumeRef/isMutedRef),
// applyUserVolume e handlers de mute/slider/teclado.
// Extraído de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

export function useLiveVolume(videoRef: MutableRefObject<HTMLVideoElement | null>) {
  const [isMuted, setIsMutedState] = useState<boolean>(false);
  const [volume, setVolumeState] = useState<number>(1);
  const volumeRef = useRef(1);
  const isMutedRef = useRef(false);
  // Setters SÍNCRONOS: ref atualiza no mesmo tick, antes de qualquer
  // play(). O espelho via useEffect só rodava pós-commit — fallback de
  // autoplay bloqueado fazia setIsMuted(true) + play() imediato e o
  // onPlay lia isMutedRef velho (false), desmutando via applyUserVolume
  // (navegador pausa de novo / som sem gesto). Vale p/ todos os
  // fallbacks (MANIFEST_PARSED, loadedmetadata nativo, watchdog 2,5s,
  // DASH) porque todos passam por este setIsMuted exportado.
  const setIsMuted = useCallback((value: boolean) => {
    isMutedRef.current = value;
    setIsMutedState(value);
  }, []);
  const setVolume = useCallback((value: number) => {
    volumeRef.current = value;
    setVolumeState(value);
  }, []);
  // Rede de segurança p/ qualquer caminho que mude o estado sem setter.
  useEffect(() => { volumeRef.current = volume; }, [volume]);
  useEffect(() => { isMutedRef.current = isMuted; }, [isMuted]);
  /** Aplica volume/mudo DO USUÁRIO — troca de servidor/canal/play nunca reseta. */
  const applyUserVolume = useCallback((video: HTMLVideoElement) => {
    video.volume = volumeRef.current;
    video.muted = isMutedRef.current;
  }, []);

  const lastVolumeRef = useRef<number>(1);

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    if (isMuted || volume === 0) {
      const restored = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1.0;
      video.muted = false;
      video.volume = restored;
      setVolume(restored);
      setIsMuted(false);
      lastVolumeRef.current = restored;
    } else {
      lastVolumeRef.current = volume > 0 ? volume : 1.0;
      video.muted = true;
      setIsMuted(true);
    }
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Math.max(0, Math.min(1, parseFloat(e.target.value)));
    setVolume(val);
    const video = videoRef.current;
    if (video) {
      video.volume = val;
      if (val > 0) {
        video.muted = false;
        setIsMuted(false);
        lastVolumeRef.current = val;
      } else {
        video.muted = true;
        setIsMuted(true);
      }
    }
  };

  const adjustVolume = (delta: number) => {
    const base = isMuted ? 0 : volume;
    const next = Math.max(0, Math.min(1, Math.round((base + delta) * 100) / 100));
    setVolume(next);
    const video = videoRef.current;
    if (video) {
      video.volume = next;
      if (next > 0) {
        video.muted = false;
        setIsMuted(false);
        lastVolumeRef.current = next;
      } else {
        video.muted = true;
        setIsMuted(true);
      }
    }
  };

  return {
    isMuted,
    setIsMuted,
    volume,
    volumeRef,
    isMutedRef,
    applyUserVolume,
    toggleMute,
    handleVolumeChange,
    adjustVolume,
  };
}
