import { useState, useEffect, useRef, useCallback } from "react";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { CLIENT_LOOKUP_DEADLINE_MS, createDeadlineSignal } from "../services/playbackRecovery";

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
  const [subtitleAlternatives, setSubtitleAlternatives] = useState<Array<{ url: string; label: string }>>([]);
  const [activeSubtitleIdx, setActiveSubtitleIdx] = useState(0);
  const [subtitleStatus, setSubtitleStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('idle');
  const [subtitleRetrySeq, setSubtitleRetrySeq] = useState(0);
  const subtitleRefreshRef = useRef(false);

  const handleRetrySubtitle = useCallback(() => {
    subtitleRefreshRef.current = true;
    setSubtitleRetrySeq((n) => n + 1);
  }, []);

  const handleSelectSubtitleAlternative = useCallback((idx: number) => {
    const picked = subtitleAlternatives[idx];
    if (!picked) return;
    setActiveSubtitleIdx(idx);
    setSubtitleUrl(picked.url);
    setSubtitleStatus('ready');
  }, [subtitleAlternatives]);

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

    setSubtitleUrl(null);
    setSubtitleAlternatives([]);
    setActiveSubtitleIdx(0);
    setSubtitleStatus('loading');

    fetch(`${apiBase}/api/subtitles?${params}`, { signal: deadline.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data?.url && typeof data.url === 'string') {
          const resolveUrl = (u: string) => (u.startsWith('/') ? `${apiBase}${u}` : u);
          const fullUrl = resolveUrl(data.url);
          const alts: Array<{ url: string; label: string }> = Array.isArray(data.alternatives) && data.alternatives.length > 0
            ? data.alternatives
                .filter((a: any) => a && typeof a.url === 'string')
                .map((a: any, i: number) => ({ url: resolveUrl(a.url), label: String(a.label || `Versão ${i + 1}`) }))
            : [{ url: fullUrl, label: 'Versão 1' }];
          setSubtitleAlternatives(alts);
          setActiveSubtitleIdx(0);
          setSubtitleUrl(alts[0]?.url || fullUrl);
          setSubtitleStatus('ready');
        } else {
          setSubtitleUrl(null);
          setSubtitleAlternatives([]);
          setActiveSubtitleIdx(0);
          setSubtitleStatus('unavailable');
        }
      })
      .catch((err) => {
        // Abort de cleanup (troca de episódio) é silencioso; abort por
        // deadline é indisponibilidade com retry manual disponível.
        if (cancelled || (err?.name === 'AbortError' && !deadline.timedOut())) return;
        setSubtitleUrl(null);
        setSubtitleAlternatives([]);
        setActiveSubtitleIdx(0);
        setSubtitleStatus('unavailable');
      })
      .finally(() => deadline.clear());

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isOpen, tmdbId, effectiveMovieId, resolvedId, isSeries, season, episode, subtitleRetrySeq]);
  return { subtitleUrl, subtitleAlternatives, activeSubtitleIdx, subtitleStatus, handleRetrySubtitle, handleSelectSubtitleAlternative };
}
