import { useState, useEffect, useRef, useCallback } from "react";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { CLIENT_LOOKUP_DEADLINE_MS, createDeadlineSignal } from "../services/playbackRecovery";
import { resolveOfflineSubtitleUrl } from "../services/downloadService";
import {
  chooseSubtitleAlternativeForDuration,
  formatSubtitleAlternativeLabel,
  type SubtitleAlternative,
} from "../utils/subtitleSync";

// Busca de legenda PT-BR do backend (alternativas, retry manual e status).
// Extraído de VideoPlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

interface UseSubtitleLookupOptions {
  isOpen: boolean;
  tmdbId?: number;
  effectiveMovieId: number | null;
  resolvedId: string;
  isSeries: boolean;
  season: number;
  episode: number;
}

export function useSubtitleLookup({ isOpen, tmdbId, effectiveMovieId, resolvedId, isSeries, season, episode }: UseSubtitleLookupOptions) {
  // Legenda PT-BR: URL do arquivo VTT gerado pelo backend, versões alternativas e status para feedback da UI
  const [subtitleUrl, setSubtitleUrl] = useState<string | null>(null);
  const [subtitleAlternatives, setSubtitleAlternatives] = useState<SubtitleAlternative[]>([]);
  const [activeSubtitleIdx, setActiveSubtitleIdx] = useState(0);
  const [subtitleStatus, setSubtitleStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('idle');
  const [subtitleRetrySeq, setSubtitleRetrySeq] = useState(0);
  const subtitleRefreshRef = useRef(false);
  // Escolha manual de versão vence a seleção automática por duração —
  // escopada por título/episódio: manual num título não bloqueia a
  // seleção automática do próximo.
  const subtitleManuallySelectedRef = useRef("");
  const durationSelectionKeyRef = useRef("");
  const titleKey = [
    effectiveMovieId || tmdbId || resolvedId || "",
    isSeries ? `s${season}e${episode}` : "movie",
  ].join("|");
  const titleKeyRef = useRef(titleKey);
  titleKeyRef.current = titleKey;
  // Estado carimbado com o título: entre a troca de título e o efeito
  // de busca, o retorno mascara URL/alternativas do título anterior.
  const [stateTitleKey, setStateTitleKey] = useState("");

  const handleRetrySubtitle = useCallback(() => {
    subtitleRefreshRef.current = true;
    setSubtitleRetrySeq((n) => n + 1);
  }, []);

  const handleSelectSubtitleAlternative = useCallback((idx: number, opts?: { manual?: boolean }) => {
    const picked = subtitleAlternatives[idx];
    if (!picked) return;
    if (opts?.manual !== false) subtitleManuallySelectedRef.current = titleKeyRef.current;
    setActiveSubtitleIdx(idx);
    setSubtitleUrl(picked.url);
    setSubtitleStatus('ready');
  }, [subtitleAlternatives]);

  // Duração real do stream conhecida (skin): escolhe a alternativa cujo
  // último cue encaixa nela quando a atual diverge muito (ex.: 25fps).
  // Uma vez por conjunto de alternativas+duração; manual nunca é vencido.
  const handleSubtitleDurationKnown = useCallback((durationSec: number) => {
    if (subtitleManuallySelectedRef.current === titleKeyRef.current || subtitleAlternatives.length < 2) return;
    if (!Number.isFinite(durationSec) || durationSec < 240) return;
    const key = `${subtitleAlternatives.map((a) => a.url).join("|")}:${Math.round(durationSec / 30)}`;
    if (durationSelectionKeyRef.current === key) return;
    durationSelectionKeyRef.current = key;
    const bestIdx = chooseSubtitleAlternativeForDuration(
      subtitleAlternatives, durationSec, activeSubtitleIdx);
    if (bestIdx !== activeSubtitleIdx && subtitleAlternatives[bestIdx]) {
      setActiveSubtitleIdx(bestIdx);
      setSubtitleUrl(subtitleAlternatives[bestIdx].url);
      setSubtitleStatus('ready');
    }
  }, [subtitleAlternatives, activeSubtitleIdx]);

  // Busca legenda PT-BR do backend sempre que o modal abre, o episódio muda ou há retry manual
  useEffect(() => {
    const targetTmdbId = effectiveMovieId || tmdbId || (resolvedId && /^\d+$/.test(String(resolvedId)) ? Number(resolvedId) : null);
    if (!isOpen || !targetTmdbId) {
      setSubtitleUrl(null);
      setSubtitleAlternatives([]);
      setActiveSubtitleIdx(0);
      setSubtitleStatus('idle');
      return;
    }

    const forceRefresh = subtitleRefreshRef.current;
    subtitleRefreshRef.current = false;
    const controller = new AbortController();
    // Deadline além do cleanup: lookup pendurado deixava o status em
    // "loading" para sempre (sem retry visível). Timeout = unavailable.
    const deadline = createDeadlineSignal(CLIENT_LOOKUP_DEADLINE_MS.subtitles, controller.signal);
    let cancelled = false;

    const apiBase = getApiBaseUrl();
    const type = isSeries ? "tv" : "movie";
    const params = new URLSearchParams({
      tmdb: String(targetTmdbId),
      type,
      lang: "pt-BR",
      ...(isSeries ? { season: String(season), episode: String(episode) } : {}),
      ...(forceRefresh ? { refresh: "1" } : {})
    });

    setStateTitleKey(titleKey);
    setSubtitleUrl(null);
    setSubtitleAlternatives([]);
    setActiveSubtitleIdx(0);
    if (forceRefresh || subtitleManuallySelectedRef.current !== titleKey) {
      subtitleManuallySelectedRef.current = "";
    }
    durationSelectionKeyRef.current = "";
    setSubtitleStatus('loading');

    // VTT salvo junto do download: sem rede (modo avião) ou backend
    // indisponível, a legenda local entra em vez de "indisponível".
    const applyOfflineSubtitle = async (): Promise<boolean> => {
      try {
        const localUrl = await resolveOfflineSubtitleUrl({
          tmdbId: targetTmdbId,
          type: isSeries ? "series" : "movie",
          season,
          episode,
        });
        if (cancelled || !localUrl) return false;
        setSubtitleAlternatives([{ url: localUrl, label: 'Legenda PT-BR (baixada)' }]);
        setActiveSubtitleIdx(0);
        setSubtitleUrl(localUrl);
        setSubtitleStatus('ready');
        return true;
      } catch {
        return false;
      }
    };
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      void applyOfflineSubtitle().then((applied) => {
        if (!applied && !cancelled) setSubtitleStatus('unavailable');
      });
      return () => {
        cancelled = true;
        controller.abort();
        deadline.clear();
      };
    }

    fetch(`${apiBase}/api/subtitles?${params}`, { signal: deadline.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data?.url && typeof data.url === 'string') {
          const resolveUrl = (u: string) => (u.startsWith('/') ? `${apiBase}${u}` : u);
          const fullUrl = resolveUrl(data.url);
          const alts: SubtitleAlternative[] = Array.isArray(data.alternatives) && data.alternatives.length > 0
            ? data.alternatives
                .filter((a: any) => a && typeof a.url === 'string')
                .map((a: any, i: number) => {
                  const alt: SubtitleAlternative = {
                    url: resolveUrl(a.url),
                    label: String(a.label || ""),
                    ...(typeof a.source === 'string' ? { source: a.source } : {}),
                    ...(typeof a.release === 'string' ? { release: a.release } : {}),
                    ...(typeof a.fpsMilli === 'number' ? { fpsMilli: a.fpsMilli } : {}),
                    ...(typeof a.lastCueEndSec === 'number' ? { lastCueEndSec: a.lastCueEndSec } : {}),
                    ...(typeof a.cueCount === 'number' ? { cueCount: a.cueCount } : {}),
                  };
                  alt.label = formatSubtitleAlternativeLabel(alt, i);
                  return alt;
                })
            : [{ url: fullUrl, label: 'Legenda PT-BR' }];
          setSubtitleAlternatives(alts);
          setActiveSubtitleIdx(0);
          setSubtitleUrl(alts[0]?.url || fullUrl);
          setSubtitleStatus('ready');
        } else {
          void applyOfflineSubtitle().then((applied) => {
            if (applied || cancelled) return;
            setSubtitleUrl(null);
            setSubtitleAlternatives([]);
            setActiveSubtitleIdx(0);
            setSubtitleStatus('unavailable');
          });
        }
      })
      .catch((err) => {
        // Abort de cleanup (troca de episódio) é silencioso; abort por
        // deadline é indisponibilidade com retry manual disponível.
        if (cancelled || (err?.name === 'AbortError' && !deadline.timedOut())) return;
        void applyOfflineSubtitle().then((applied) => {
          if (applied || cancelled) return;
          setSubtitleUrl(null);
          setSubtitleAlternatives([]);
          setActiveSubtitleIdx(0);
          setSubtitleStatus('unavailable');
        });
      })
      .finally(() => deadline.clear());

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isOpen, tmdbId, effectiveMovieId, resolvedId, isSeries, season, episode, subtitleRetrySeq, titleKey]);
  const stateIsCurrent = isOpen && stateTitleKey === titleKey;
  return {
    subtitleUrl: stateIsCurrent ? subtitleUrl : null,
    subtitleAlternatives: stateIsCurrent ? subtitleAlternatives : [],
    activeSubtitleIdx: stateIsCurrent ? activeSubtitleIdx : 0,
    subtitleStatus: stateIsCurrent ? subtitleStatus : 'idle' as const,
    handleRetrySubtitle,
    handleSelectSubtitleAlternative,
    handleSubtitleDurationKnown,
  };
}
