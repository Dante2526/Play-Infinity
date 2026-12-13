import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { parseVtt, findActiveSubtitleText, computeSnapOffsetToSpeech, clampSubtitleOffset, type VttCue } from "../utils/vttParser";

// Legendas da skin: seleção on/off (escolha manual vence o auto de anime),
// fetch/parse dos cues VTT, relógio interpolado 60fps, offset persistente
// por título/temporada e snap para a fala.
// Extraído de NetflixPlayerSkin.tsx (Fase 2 da refatoração, sem mudança de
// comportamento). O estado de reprodução entra por opções (currentTime,
// paused, buffering, playbackRate) — playerStatus continua na skin.

interface UseSubtitleCuesOptions {
  isAnime: boolean;
  /** Legenda preferida do usuário (pref salva): liga ao abrir mesmo
   * fora de anime. Ausente = auto só p/ anime, como antes. */
  preferredEnabled?: boolean;
  /** Versão da legenda (rótulo da alternativa): offset é por versão,
   * não vaza p/ outra sincronia do mesmo episódio. */
  subtitleVersionKey?: string | null;
  subtitleUrl?: string | null;
  tmdbId?: number;
  mediaId?: string | number;
  isSeries: boolean;
  season?: number;
  episode?: number;
  currentTime: number;
  paused: boolean;
  buffering?: boolean;
  playbackRate: number;
}

export function useSubtitleCues({
  isAnime,
  preferredEnabled,
  subtitleVersionKey,
  subtitleUrl,
  tmdbId,
  mediaId,
  isSeries,
  season,
  episode,
  currentTime,
  paused,
  buffering,
  playbackRate,
}: UseSubtitleCuesOptions) {
  const [selectedSubtitle, setSelectedSubtitle] = useState<string>(
    (preferredEnabled ?? isAnime) ? "on" : "off",
  );
  // Escolha manual do usuário vence a sincronização automática com isAnime
  // (que pode resolver tarde, após os detalhes da série carregarem).
  const subtitleManuallyChosenRef = useRef(false);
  const chooseSubtitle = useCallback((value: string) => {
    subtitleManuallyChosenRef.current = true;
    setSelectedSubtitle(value);
  }, []);
  useEffect(() => {
    if (!subtitleManuallyChosenRef.current) {
      setSelectedSubtitle((preferredEnabled ?? isAnime) ? "on" : "off");
    }
  }, [isAnime, preferredEnabled]);

  // Estado dos cues VTT, carregamento, relógio interpolado 60fps e offset persistente por título
  const [vttCues, setVttCues] = useState<VttCue[]>([]);
  const [vttFetching, setVttFetching] = useState<boolean>(false);
  const [vttLoadFailed, setVttLoadFailed] = useState<boolean>(false);
  const [activeCue, setActiveCue] = useState<string | null>(null);
  const [subtitleOffset, setSubtitleOffset] = useState<number>(0);
  const hasActiveSubtitlesRef = useRef<boolean>(false);
  hasActiveSubtitlesRef.current = selectedSubtitle === "on" && vttCues.length > 0;

  // Sufixo da versão: hash curto e estável do rótulo (URL assinada muda
  // a cada busca e perderia o offset; rótulo é a identidade da versão).
  const versionSuffix = useMemo(() => {
    if (!subtitleVersionKey) return "";
    let hash = 0;
    for (let i = 0; i < subtitleVersionKey.length; i++) {
      hash = ((hash << 5) - hash + subtitleVersionKey.charCodeAt(i)) | 0;
    }
    return `_v${(hash >>> 0).toString(36)}`;
  }, [subtitleVersionKey]);

  const subtitleOffsetStorageKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart) return null;
    return isSeries
      ? `playinfinity_sub_offset_tv_${idPart}_s${season || 1}_e${episode || 1}${versionSuffix}`
      : `playinfinity_sub_offset_movie_${idPart}${versionSuffix}`;
  }, [tmdbId, mediaId, isSeries, season, episode, versionSuffix]);

  const subtitleSeasonOffsetKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart || !isSeries) return null;
    return `playinfinity_sub_offset_tv_${idPart}_s${season || 1}${versionSuffix}`;
  }, [tmdbId, mediaId, isSeries, season, versionSuffix]);

  const updateSubtitleOffset = useCallback((nextVal: number | ((prev: number) => number)) => {
    setSubtitleOffset((prev) => {
      const computed = typeof nextVal === "function" ? nextVal(prev) : nextVal;
      // Clamp no mesmo teto da restauração: sem isso, segurar +1s
      // passava de ±120s e o offset resetava p/ 0 ao reabrir.
      const rounded = clampSubtitleOffset(computed);
      try {
        if (subtitleOffsetStorageKey) {
          // Zero EXPLÍCITO ("0"), nunca removeItem: remover fazia a
          // restauração cair na chave da temporada (offset antigo) e o
          // zero "voltava" no episódio seguinte/reabertura.
          localStorage.setItem(subtitleOffsetStorageKey, String(rounded));
        }
        if (subtitleSeasonOffsetKey) {
          if (rounded === 0) localStorage.removeItem(subtitleSeasonOffsetKey);
          else localStorage.setItem(subtitleSeasonOffsetKey, String(rounded));
        }
      } catch {}
      return rounded;
    });
  }, [subtitleOffsetStorageKey, subtitleSeasonOffsetKey]);

  // Relógio interpolado de alta precisão (~16ms) para eliminar o jitter de 300ms do postMessage
  const subtitleClockRef = useRef({
    time: 0,
    perfMs: 0,
    paused: true,
    buffering: false,
    rate: 1,
  });
  useEffect(() => {
    subtitleClockRef.current = {
      time: currentTime || 0,
      perfMs: typeof performance !== "undefined" ? performance.now() : Date.now(),
      paused: Boolean(paused),
      buffering: Boolean(buffering),
      rate: Number(playbackRate) || 1,
    };
  }, [currentTime, paused, buffering, playbackRate]);

  const getInterpolatedSubtitleTime = useCallback(() => {
    const c = subtitleClockRef.current;
    if (c.paused || c.buffering) return c.time;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    // Limita a extrapolação a 0.65s caso o iframe pare de emitir heartbeats por stall
    const elapsedSec = Math.min(0.65, Math.max(0, (now - c.perfMs) / 1000));
    return c.time + elapsedSec * c.rate;
  }, []);

  // Carrega e parseia o arquivo VTT quando subtitleUrl muda (restaura offset salvo do episódio/temporada)
  useEffect(() => {
    let restoredOffset = 0;
    try {
      const rawEp = subtitleOffsetStorageKey ? localStorage.getItem(subtitleOffsetStorageKey) : null;
      const rawSeason = !rawEp && subtitleSeasonOffsetKey ? localStorage.getItem(subtitleSeasonOffsetKey) : null;
      const raw = rawEp ?? rawSeason;
      // Valor salvo fora do teto (versão antiga) clampa, não zera.
      if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
        restoredOffset = clampSubtitleOffset(raw);
      }
    } catch {}
    setSubtitleOffset(restoredOffset);

    // Troca de versão/episódio: cues da versão anterior saem da tela já,
    // não quando o fetch novo terminar (nem para sempre, se ele pendurar).
    setVttCues([]);
    setActiveCue(null);
    if (!subtitleUrl) {
      setVttFetching(false);
      setVttLoadFailed(false);
      return;
    }
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 10000);
    setVttFetching(true);
    setVttLoadFailed(false);
    fetch(subtitleUrl, { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      })
      .then((text) => {
        if (controller.signal.aborted) return;
        const parsed = parseVtt(text);
        setVttCues(parsed);
        setVttLoadFailed(parsed.length === 0);
        setVttFetching(false);
      })
      .catch((err) => {
        // Abort por cleanup (troca de URL/desmonte) é silencioso; abort por
        // timeout é falha de carregamento visível, com retry disponível.
        if (!timedOut && (controller.signal.aborted || err?.name === "AbortError")) return;
        setVttCues([]);
        setVttLoadFailed(true);
        setVttFetching(false);
      })
      .finally(() => clearTimeout(timeoutId));
    return () => {
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [subtitleUrl, subtitleOffsetStorageKey, subtitleSeasonOffsetKey]);

  // Motor de sincronização 60fps: atualiza activeCue somente quando o texto muda (zero re-render extra)
  useEffect(() => {
    if (!vttCues.length || selectedSubtitle !== "on") {
      setActiveCue(null);
      return;
    }
    let rafId = 0;
    let lastText: string | null = null;

    const tick = () => {
      const exactTime = getInterpolatedSubtitleTime();
      const nextText = findActiveSubtitleText(vttCues, exactTime, subtitleOffset);
      if (nextText !== lastText) {
        lastText = nextText;
        setActiveCue(nextText);
      }
      if (!subtitleClockRef.current.paused && !subtitleClockRef.current.buffering) {
        rafId = requestAnimationFrame(tick);
      }
    };

    tick();
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [vttCues, selectedSubtitle, subtitleOffset, currentTime, paused, buffering, getInterpolatedSubtitleTime]);

  const handleSnapSubtitleToSpeech = useCallback(() => {
    if (!vttCues.length) return;
    const exactTime = getInterpolatedSubtitleTime();
    const snapped = computeSnapOffsetToSpeech(vttCues, exactTime, subtitleOffset, 12);
    if (snapped !== null) {
      updateSubtitleOffset(snapped);
    }
  }, [vttCues, getInterpolatedSubtitleTime, subtitleOffset, updateSubtitleOffset]);

  return {
    selectedSubtitle,
    chooseSubtitle,
    vttCues,
    vttFetching,
    vttLoadFailed,
    activeCue,
    subtitleOffset,
    updateSubtitleOffset,
    handleSnapSubtitleToSpeech,
    hasActiveSubtitlesRef,
  };
}
