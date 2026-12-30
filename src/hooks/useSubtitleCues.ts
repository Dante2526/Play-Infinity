import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { parseVtt, findActiveSubtitleText, computeSnapOffsetToSpeech, clampSubtitleOffset, type VttCue } from "../utils/vttParser";
import {
  isSubtitleScaleMode,
  seasonOffsetToRestore,
  decideSeasonOffsetWrite,
  subtitleOffsetStorageKey as buildSubtitleOffsetStorageKey,
  subtitleScaleForMode,
  subtitleSeasonOffsetStorageKey as buildSubtitleSeasonOffsetStorageKey,
  subtitleVersionSuffix,
  subtitleAutoEnabled,
  type SubtitleScaleMode,
} from "../utils/subtitleSync";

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
  /** Servidor ativo: offset/escala são por servidor e a escolha manual
   *  on/off é lembrada por contexto de servidor. */
  serverKey?: string | null;
  /** Servidor já entrega legenda (hardsub/embutida): externa não
   *  auto-liga por cima; escolha manual do usuário continua valendo. */
  hasEmbeddedSubtitle?: boolean;
  /** Áudio confirmado do servidor ativo: legendado liga a externa PT
   *  sozinho (Near, 2026-12-30); dublado respeita a preferência. */
  activeAudio?: "dub" | "leg" | "unknown" | null;
  /** fps x1000 da alternativa ativa: correção automática de drift. */
  subtitleFpsMilli?: number | null;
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
  serverKey,
  hasEmbeddedSubtitle = false,
  activeAudio,
  subtitleFpsMilli,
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
  // Auto-ligar nunca sobrepõe legenda que o servidor já entrega
  // (hardsub/embutida). Legendado confirmado liga a externa PT
  // sozinho; dublado respeita a preferência (subtitleAutoEnabled).
  const autoEnabled = subtitleAutoEnabled({
    audio: activeAudio,
    serverKey,
    hasEmbeddedSubtitle,
    preferredEnabled,
    isAnime,
  });
  const [, setSelectedSubtitleTick] = useState(0);
  // Escolha manual vence o auto — lembrada POR título/episódio E
  // servidor: ligar num título/servidor não vaza para o próximo título
  // no mesmo servidor, nem sobrepõe o hardsub ao trocar p/ um servidor
  // legendado; voltar ao contexto restaura a escolha. O contexto NÃO
  // inclui hasEmbeddedSubtitle (item 30): o áudio confirma tarde
  // (desconhecido -> leg/dub) e a chave antiga trocava junto, fazendo
  // a escolha manual sumir na confirmação. No MESMO servidor, manual
  // continua manual depois que o áudio prova o que é.
  const subtitleContextKey = [
    tmdbId || mediaId || "",
    isSeries ? `s${season || 0}e${episode || 0}` : "movie",
    serverKey || "",
  ].join("|");
  const subtitleManualChoicesRef = useRef<Map<string, string>>(new Map());
  const subtitleManuallyChosenRef = useRef(false);
  const chooseSubtitle = useCallback((value: string) => {
    subtitleManuallyChosenRef.current = true;
    subtitleManualChoicesRef.current.set(subtitleContextKey, value);
    setSelectedSubtitleTick((n) => n + 1);
  }, [subtitleContextKey]);
  // Derivado na renderização (sem efeito): troca de título/servidor já
  // mostra o auto do novo contexto, nunca a escolha do anterior.
  const selectedSubtitle =
    subtitleManualChoicesRef.current.get(subtitleContextKey) ??
    (autoEnabled ? "on" : "off");

  // Estado dos cues VTT, carregamento, relógio interpolado 60fps e offset persistente por título
  const [vttCues, setVttCues] = useState<VttCue[]>([]);
  const [vttFetching, setVttFetching] = useState<boolean>(false);
  const [vttLoadFailed, setVttLoadFailed] = useState<boolean>(false);
  const [activeCue, setActiveCue] = useState<string | null>(null);
  const [subtitleOffset, setSubtitleOffset] = useState<number>(0);
  // Correção de drift (escala além do offset): auto pelo fps conhecido
  // da legenda, com presets manuais no modal.
  const [subtitleScaleMode, setSubtitleScaleMode] = useState<SubtitleScaleMode>("auto");
  const subtitleScale = subtitleScaleForMode(subtitleScaleMode, subtitleFpsMilli);
  const hasActiveSubtitlesRef = useRef<boolean>(false);
  hasActiveSubtitlesRef.current = selectedSubtitle === "on" && vttCues.length > 0;

  // Sufixo da versão: hash curto e estável do rótulo (URL assinada muda
  // a cada busca e perderia o offset; rótulo é a identidade da versão).
  const versionSuffix = useMemo(
    () => subtitleVersionSuffix(subtitleVersionKey),
    [subtitleVersionKey],
  );

  // Offset por versão E por servidor (playinfinity_sub_offset_tv_… /
  // playinfinity_sub_offset_movie_… + _srv_<chave>): sincronia ajustada
  // num servidor não vaza p/ outro com timing diferente.
  const subtitleOffsetStorageKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart) return null;
    return buildSubtitleOffsetStorageKey({
      isSeries, id: idPart, season, episode, versionSuffix, serverKey,
    });
  }, [tmdbId, mediaId, isSeries, season, episode, versionSuffix, serverKey]);

  const subtitleSeasonOffsetKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart) return null;
    return buildSubtitleSeasonOffsetStorageKey({
      isSeries, id: idPart, season, episode, versionSuffix, serverKey,
    });
  }, [tmdbId, mediaId, isSeries, season, episode, versionSuffix, serverKey]);

  // Chaves legadas (sem servidor): só leitura de migração, p/ offset já
  // salvo não sumir na atualização; escrita nova é sempre por servidor.
  const legacyOffsetStorageKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart || !serverKey) return null;
    return buildSubtitleOffsetStorageKey({
      isSeries, id: idPart, season, episode, versionSuffix, serverKey: null,
    });
  }, [tmdbId, mediaId, isSeries, season, episode, versionSuffix, serverKey]);

  const legacySeasonOffsetKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart || !serverKey) return null;
    return buildSubtitleSeasonOffsetStorageKey({
      isSeries, id: idPart, season, episode, versionSuffix, serverKey: null,
    });
  }, [tmdbId, mediaId, isSeries, season, episode, versionSuffix, serverKey]);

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
          // Propagação p/ temporada só p/ offset pequeno; grande/zero
          // deste episódio só não propaga — nunca apaga o offset
          // aprendido da temporada (só reset explícito dela apaga).
          const seasonWrite = decideSeasonOffsetWrite(rounded);
          if (seasonWrite === "propagate") {
            localStorage.setItem(subtitleSeasonOffsetKey, String(rounded));
          } else if (seasonWrite === "clear") {
            localStorage.removeItem(subtitleSeasonOffsetKey);
          }
        }
      } catch {}
      return rounded;
    });
  }, [subtitleOffsetStorageKey, subtitleSeasonOffsetKey]);

  const updateSubtitleScaleMode = useCallback((mode: SubtitleScaleMode) => {
    setSubtitleScaleMode(mode);
    try {
      if (subtitleOffsetStorageKey) {
        localStorage.setItem(`${subtitleOffsetStorageKey}_scalemode`, mode);
      }
      // Escala é da temporada (mesma fonte/encode): propaga p/ os
      // próximos episódios, igual ao offset — antes resetava a cada ep.
      if (subtitleSeasonOffsetKey) {
        localStorage.setItem(`${subtitleSeasonOffsetKey}_scalemode`, mode);
      }
    } catch {}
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

  // Restaura offset/escala salvos quando o contexto (versão/servidor/
  // episódio) muda — SEM refetch do VTT: trocar de servidor mudava a
  // chave de offset e o efeito único apagava os cues e recarregava o
  // mesmo arquivo (legenda sumia na troca e, se o fetch falhasse,
  // perdia a legenda que já estava boa).
  useEffect(() => {
    let restoredOffset = 0;
    let restoredScaleMode: SubtitleScaleMode = "auto";
    try {
      const rawEp = subtitleOffsetStorageKey ? localStorage.getItem(subtitleOffsetStorageKey) : null;
      const rawLegacyEp = !rawEp && legacyOffsetStorageKey
        ? localStorage.getItem(legacyOffsetStorageKey) : null;
      const raw = rawEp ?? rawLegacyEp;
      if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
        // Valor salvo fora do teto (versão antiga) clampa, não zera.
        restoredOffset = clampSubtitleOffset(raw);
      } else {
        // Temporada só propaga offset pequeno (legado grande é ignorado).
        const rawSeason = subtitleSeasonOffsetKey
          ? localStorage.getItem(subtitleSeasonOffsetKey) : null;
        const rawLegacySeason = rawSeason === null && legacySeasonOffsetKey
          ? localStorage.getItem(legacySeasonOffsetKey) : null;
        restoredOffset = seasonOffsetToRestore(rawSeason ?? rawLegacySeason) ?? 0;
      }
      const rawScaleMode = (subtitleOffsetStorageKey
        ? localStorage.getItem(`${subtitleOffsetStorageKey}_scalemode`) : null) ??
        (subtitleSeasonOffsetKey
          ? localStorage.getItem(`${subtitleSeasonOffsetKey}_scalemode`) : null) ??
        (legacySeasonOffsetKey
          ? localStorage.getItem(`${legacySeasonOffsetKey}_scalemode`) : null);
      if (isSubtitleScaleMode(rawScaleMode)) restoredScaleMode = rawScaleMode;
    } catch {}
    setSubtitleOffset(restoredOffset);
    setSubtitleScaleMode(restoredScaleMode);
  }, [subtitleOffsetStorageKey, subtitleSeasonOffsetKey, legacyOffsetStorageKey, legacySeasonOffsetKey]);

  // Carrega e parseia o arquivo VTT só quando a URL muda.
  useEffect(() => {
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
  }, [subtitleUrl]);

  // Motor de sincronização 60fps: atualiza activeCue somente quando o texto muda (zero re-render extra)
  useEffect(() => {
    if (!vttCues.length || selectedSubtitle !== "on") {
      setActiveCue(null);
      return;
    }
    let rafId = 0;
    // Sentinela undefined (não null): o 1º tick de cada efeito SEMPRE
    // publica o cue do instante atual — inclusive null. Com lastText
    // nascendo null, seek p/ um trecho sem fala (gap) nunca limpava o
    // cue da posição antiga: pausado/bufferizando (sem loop rAF) a
    // legenda ficava presa na fala de onde o usuário saiu (51min→30min).
    let lastText: string | null | undefined = undefined;

    const tick = () => {
      const exactTime = getInterpolatedSubtitleTime();
      const nextText = findActiveSubtitleText(vttCues, exactTime, subtitleOffset, subtitleScale);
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
  }, [vttCues, selectedSubtitle, subtitleOffset, subtitleScale, currentTime, paused, buffering, getInterpolatedSubtitleTime]);

  const handleSnapSubtitleToSpeech = useCallback(() => {
    if (!vttCues.length) return;
    const exactTime = getInterpolatedSubtitleTime();
    const snapped = computeSnapOffsetToSpeech(vttCues, exactTime, subtitleOffset, 12, subtitleScale);
    if (snapped !== null) {
      updateSubtitleOffset(snapped);
    }
  }, [vttCues, getInterpolatedSubtitleTime, subtitleOffset, subtitleScale, updateSubtitleOffset]);

  return {
    selectedSubtitle,
    chooseSubtitle,
    vttCues,
    vttFetching,
    vttLoadFailed,
    activeCue,
    subtitleOffset,
    updateSubtitleOffset,
    subtitleScale,
    subtitleScaleMode,
    updateSubtitleScaleMode,
    handleSnapSubtitleToSpeech,
    hasActiveSubtitlesRef,
  };
}
