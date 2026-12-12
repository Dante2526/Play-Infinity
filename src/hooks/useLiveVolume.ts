import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type React from 'react';

// Volume/mudo do player ao vivo: estado, refs espelhadas (volumeRef/isMutedRef),
// applyUserVolume e handlers de mute/slider/teclado.
// Extraído de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

export function useLiveVolume(videoRef: MutableRefObject<HTMLVideoElement | null>) {
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [volume, setVolume] = useState<number>(1);
  const volumeRef = useRef(1);
  const isMutedRef = useRef(false);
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
