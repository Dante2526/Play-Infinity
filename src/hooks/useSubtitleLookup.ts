import { useState, useEffect, useRef, useCallback } from "react";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { CLIENT_LOOKUP_DEADLINE_MS, createDeadlineSignal } from "../services/playbackRecovery";
import { resolveOfflineSubtitle } from "../services/downloadService";
import {
  chooseSubtitleAlternativeForDuration,
  normalizeSubtitleAlternative,
  pickPreferredSubtitleAlternativeIndex,
  resolveProtectedSubtitleIndex,
  type SubtitleAlternative,
} from "../utils/subtitleSync";
import { mapSourceEpisodeToTmdb } from "../utils/tmdbSourceSeasonMapping";

// Busca de legenda PT-BR do backend (alternativas, retry manual e status).
// Extraído de VideoPlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

export interface SubtitleLookupResult {
  alternatives: SubtitleAlternative[];
  /** Coleta parcial do servidor (prazo/upstream cortou): o que veio é
   *  real, mas pode existir versão melhor numa busca posterior.
   *  NÃO confundir com alternativa partial (cobertura curta). */
  partial?: boolean;
}

/**
 * Cache de pré-busca da legenda do PRÓXIMO episódio (janela de
 * preparação): a troca consome o resultado já buscado — inclusive o
 * arquivo VTT aquecido no cache HTTP — em vez de começar o lookup do
 * zero depois do swap. TTL curto e teto de entradas; retry manual
 * (refresh) ignora e substitui o cache. Falha não fica cacheada como
 * sucesso: resultado null expira rápido p/ a troca tentar de novo.
 */
const SUBTITLE_PREFETCH_TTL_MS = 10 * 60 * 1000;
const SUBTITLE_PREFETCH_FAIL_TTL_MS = 60 * 1000;
const SUBTITLE_PREFETCH_MAX = 8;
const subtitlePrefetchCache = new Map<
  string,
  { at: number; promise: Promise<SubtitleLookupResult | null> }
>();

export function subtitlePrefetchKey(tmdbId: number, season: number, episode: number): string {
  return `${tmdbId}|s${season}e${episode}`;
}

function parseSubtitleLookupData(data: any, apiBase: string): SubtitleLookupResult | null {
  if (!data?.url || typeof data.url !== "string") return null;
  const resolveUrl = (u: string) => (u.startsWith("/") ? `${apiBase}${u}` : u);
  // lang/forced/partial por alternativa são repassados (item 30/31):
  // descartar aqui fazia forced virar principal em silêncio e pt-PT
  // ser rotulado PT-BR. Sem alternativas, o topo carrega lang/source
  // da principal — o rótulo nasce dos metadados, nunca presumido.
  const alternatives: SubtitleAlternative[] =
    Array.isArray(data.alternatives) && data.alternatives.length > 0
      ? data.alternatives
          .map((a: any, i: number) => normalizeSubtitleAlternative(a, i, resolveUrl))
          .filter((a: SubtitleAlternative | null): a is SubtitleAlternative => a !== null)
      : [normalizeSubtitleAlternative(
          { url: data.url, lang: data.lang, source: data.source },
          0,
          resolveUrl,
        )].filter((a): a is SubtitleAlternative => a !== null);
  return alternatives.length
    ? { alternatives, ...(data.partial === true ? { partial: true } : {}) }
    : null;
}

async function fetchSubtitleLookup(
  tmdbId: number,
  season: number,
  episode: number,
  signal?: AbortSignal,
): Promise<SubtitleLookupResult | null> {
  const apiBase = getApiBaseUrl();
  const mapped = mapSourceEpisodeToTmdb(tmdbId, season, episode);
  const params = new URLSearchParams({
    tmdb: String(tmdbId),
    type: "tv",
    lang: "pt-BR",
    season: String(mapped.season),
    episode: String(mapped.episode),
  });
  const res = await fetch(`${apiBase}/api/subtitles?${params}`, { signal });
  if (!res.ok) return null;
  return parseSubtitleLookupData(await res.json(), apiBase);
}

/**
 * Pré-busca a legenda do episódio-alvo e aquece o VTT da alternativa
 * principal no cache HTTP (Cache-Control de 1 dia do /api/subtitle-file):
 * na troca, lookup e arquivo já estão prontos. Fire-and-forget, nunca
 * lança; dedupe por episódio enquanto o TTL valer.
 */
export function prefetchSubtitleLookup(input: {
  tmdbId: number;
  season: number;
  episode: number;
}): boolean {
  const { tmdbId, season, episode } = input;
  if (!Number.isInteger(tmdbId) || tmdbId < 1) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  const key = subtitlePrefetchKey(tmdbId, season, episode);
  const existing = subtitlePrefetchCache.get(key);
  if (existing && Date.now() - existing.at < SUBTITLE_PREFETCH_TTL_MS) return false;
  if (subtitlePrefetchCache.size >= SUBTITLE_PREFETCH_MAX) {
    const oldest = subtitlePrefetchCache.keys().next().value;
    if (oldest) subtitlePrefetchCache.delete(oldest);
  }
  const deadline = createDeadlineSignal(CLIENT_LOOKUP_DEADLINE_MS.subtitles);
  const promise = fetchSubtitleLookup(tmdbId, season, episode, deadline.signal)
    .then((result) => {
      deadline.clear();
      // Aquece a alternativa que a automática vai usar (primeira
      // completa), não uma forced que por acaso veio na frente.
      const first = result?.alternatives[
        pickPreferredSubtitleAlternativeIndex(result.alternatives)
      ]?.url;
      if (first) {
        // Aquece o VTT (baixa prioridade, sem travar nada).
        fetch(first, { priority: "low" } as RequestInit).catch(() => undefined);
      } else {
        // Sem legenda agora: expira rápido p/ a troca poder retentar.
        const entry = subtitlePrefetchCache.get(key);
        if (entry) entry.at = Date.now() - (SUBTITLE_PREFETCH_TTL_MS - SUBTITLE_PREFETCH_FAIL_TTL_MS);
      }
      return result;
    })
    .catch(() => {
      deadline.clear();
      const entry = subtitlePrefetchCache.get(key);
      if (entry) entry.at = Date.now() - (SUBTITLE_PREFETCH_TTL_MS - SUBTITLE_PREFETCH_FAIL_TTL_MS);
      return null;
    });
  subtitlePrefetchCache.set(key, { at: Date.now(), promise });
  return true;
}

/** Descarta a pré-busca (troca manual de servidor/seek p/ longe/fechar). */
export function clearSubtitlePrefetch(tmdbId?: number, season?: number, episode?: number): void {
  if (tmdbId && season && episode) {
    subtitlePrefetchCache.delete(subtitlePrefetchKey(tmdbId, season, episode));
  } else {
    subtitlePrefetchCache.clear();
  }
}

function cachedSubtitleLookup(
  tmdbId: number,
  season: number,
  episode: number,
): Promise<SubtitleLookupResult | null> | null {
  const key = subtitlePrefetchKey(tmdbId, season, episode);
  const entry = subtitlePrefetchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at >= SUBTITLE_PREFETCH_TTL_MS) {
    subtitlePrefetchCache.delete(key);
    return null;
  }
  return entry.promise;
}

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
  // Versão PROTEGIDA (manual OU preferida restaurada pelo modal com
  // manual:false): a duração não desfaz nenhuma das duas (item 31 —
  // antes a preferida restaurada era desfeita pela seleção por
  // duração) e uma re-busca do mesmo título reaplica o rótulo em vez
  // de voltar pra primeira alternativa (item 30).
  const protectedSubtitleRef = useRef<{ titleKey: string; label: string } | null>(null);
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
    // Manual e restauração da preferida (manual:false, único caller)
    // protegem o rótulo: duração/re-busca não desfazem.
    protectedSubtitleRef.current = { titleKey: titleKeyRef.current, label: picked.label };
    setActiveSubtitleIdx(idx);
    setSubtitleUrl(picked.url);
    setSubtitleStatus('ready');
  }, [subtitleAlternatives]);

  // Duração real do stream conhecida (skin): escolhe a alternativa cujo
  // último cue encaixa nela quando a atual diverge muito (ex.: 25fps).
  // Uma vez por conjunto de alternativas+duração; manual/preferida
  // nunca são vencidos, e forced/parcial nunca é promovida.
  const handleSubtitleDurationKnown = useCallback((durationSec: number) => {
    if (subtitleManuallySelectedRef.current === titleKeyRef.current || subtitleAlternatives.length < 2) return;
    if (protectedSubtitleRef.current?.titleKey === titleKeyRef.current) return;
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
    const mappedSub = isSeries ? mapSourceEpisodeToTmdb(targetTmdbId, season, episode) : null;
    const params = new URLSearchParams({
      tmdb: String(targetTmdbId),
      type,
      lang: "pt-BR",
      ...(mappedSub ? { season: String(mappedSub.season), episode: String(mappedSub.episode) } : {}),
      ...(forceRefresh ? { refresh: "1" } : {})
    });

    setStateTitleKey(titleKey);
    setSubtitleUrl(null);
    setSubtitleAlternatives([]);
    setActiveSubtitleIdx(0);
    // Troca de título limpa manual/protegida; refresh do MESMO título
    // não: a escolha do usuário não some porque ele pediu buscar de
    // novo (o resultado reaplica o rótulo protegido, se ele voltar).
    if (subtitleManuallySelectedRef.current !== titleKey) {
      subtitleManuallySelectedRef.current = "";
    }
    if (protectedSubtitleRef.current?.titleKey !== titleKey) {
      protectedSubtitleRef.current = null;
    }
    durationSelectionKeyRef.current = "";
    setSubtitleStatus('loading');

    // VTT salvo junto do download: sem rede (modo avião) ou backend
    // indisponível, a legenda local entra em vez de "indisponível".
    const applyOfflineSubtitle = async (): Promise<boolean> => {
      try {
        // Legenda baixada com metadados reais (item 29): versão/lang/
        // forced/fps guardados no download — fps alimenta a correção
        // de drift da skin e o rótulo é o da versão, não "PT-BR"
        // presumido. O offset guardado é semeado pelo resolver.
        const local = await resolveOfflineSubtitle({
          tmdbId: targetTmdbId,
          type: isSeries ? "series" : "movie",
          season,
          episode,
        });
        if (cancelled || !local) return false;
        setSubtitleAlternatives([{
          url: local.url,
          label: local.label,
          ...(local.lang ? { lang: local.lang } : {}),
          ...(local.fpsMilli ? { fpsMilli: local.fpsMilli } : {}),
          ...(local.forced ? { forced: true } : {}),
          ...(local.partial ? { partial: true } : {}),
        }]);
        setActiveSubtitleIdx(0);
        setSubtitleUrl(local.url);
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

    // Pré-busca da janela de preparação (próximo episódio): consome o
    // resultado já buscado em vez de refazer o lookup após o swap.
    // Retry manual (refresh) ignora o cache e busca de novo.
    const prefetched = !forceRefresh && isSeries
      ? cachedSubtitleLookup(targetTmdbId, season, episode)
      : null;
    const lookupPromise: Promise<SubtitleLookupResult | null> = prefetched ??
      fetch(`${apiBase}/api/subtitles?${params}`, { signal: deadline.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => parseSubtitleLookupData(data, apiBase));
    lookupPromise
      .then((result) => {
        if (cancelled) return;
        if (result?.alternatives.length) {
          const alts = result.alternatives;
          // Escolha manual/preferida deste título sobrevive à lista
          // nova (refresh/confirmação tardia); sem ela, a automática
          // é a primeira COMPLETA — forced nunca principal havendo
          // completa, mesmo se um cache antigo a puser na frente.
          const protectedIdx = protectedSubtitleRef.current?.titleKey === titleKey
            ? resolveProtectedSubtitleIndex(alts, protectedSubtitleRef.current.label)
            : -1;
          const initialIdx = protectedIdx >= 0
            ? protectedIdx
            : pickPreferredSubtitleAlternativeIndex(alts);
          setSubtitleAlternatives(alts);
          setActiveSubtitleIdx(initialIdx);
          setSubtitleUrl(alts[initialIdx]?.url || null);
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
      deadline.clear();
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
