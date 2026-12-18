// Verdade na interface p/ episódio novo e temporadas (bug Sweetpea
// 2026-12-17): data de lançamento no TMDB NÃO é fonte pra assistir.
// Episódio lançado só vira notificação/calendário de hoje com fonte
// confirmada em algum servidor (mesma evidência do check-playable-batch
// com season/episode alvo). Transitório/inconclusivo não confirma nem
// apaga: fica fora do sino até a próxima sincronização provar.

export type EpisodeAudio = 'dub' | 'sub' | null;

export interface ScheduleEpisodeLike {
  id: string;
  airDate: string;
  status?: string;
  seriesStatus?: string;
  sourceConfirmed?: boolean;
  audio?: EpisodeAudio;
}

export interface SourceVerdict {
  playable: boolean;
  audio: EpisodeAudio;
}

const isEnded = (ep: ScheduleEpisodeLike): boolean =>
  ep.status === 'series_ended' || ep.status === 'season_ended' || ep.seriesStatus === 'Ended';

/** Episódio já lançado (hoje ou antes) e não é resumo de encerramento. */
export function isReleasedScheduleEpisode(ep: ScheduleEpisodeLike, todayStr: string): boolean {
  return !isEnded(ep) && typeof ep.airDate === 'string' && ep.airDate <= todayStr;
}

/**
 * Pode notificar (sino/push/badge/fileira)? Só lançado COM fonte
 * confirmada. Cache antigo sem o campo sourceConfirmed não notifica —
 * episódio fantasma de cache velho não ressuscita.
 */
export function isNotificationEligible(ep: ScheduleEpisodeLike, todayStr: string): boolean {
  return isReleasedScheduleEpisode(ep, todayStr) && ep.sourceConfirmed === true;
}

/**
 * Calendário: episódio futuro é agenda honesta e fica; lançado/hoje só
 * aparece com fonte confirmada (senão é promessa de assistir sem fonte).
 * Encerramento é histórico da série seguida, não promessa de episódio.
 */
export function isCalendarVisible(ep: ScheduleEpisodeLike, todayStr: string): boolean {
  if (isEnded(ep)) return true;
  if (ep.airDate > todayStr) return true;
  return ep.sourceConfirmed === true;
}

/**
 * Aplica vereditos de fonte aos episódios lançados. Veredito null =
 * inconclusivo (rede/429/timeout): não marca confirmado nem ausente,
 * a próxima sincronização tenta de novo.
 */
export function applySourceVerdicts<T extends ScheduleEpisodeLike>(
  episodes: T[],
  verdicts: Map<string, SourceVerdict | null>,
  todayStr: string,
): T[] {
  return episodes.map((ep) => {
    if (!isReleasedScheduleEpisode(ep, todayStr)) return ep;
    const verdict = verdicts.get(ep.id);
    if (!verdict) return { ...ep, sourceConfirmed: undefined, audio: undefined };
    return {
      ...ep,
      sourceConfirmed: verdict.playable,
      audio: verdict.playable ? verdict.audio : null,
    };
  });
}

/** Texto do sino: dublagem só é anunciada com fonte dublada confirmada. */
export function notificationAudioLabel(audio: EpisodeAudio | undefined): string {
  if (audio === 'dub') return 'Novo episódio disponível com dublagem PT-BR';
  if (audio === 'sub') return 'Novo episódio disponível legendado';
  return 'Novo episódio disponível';
}

export type SeasonsDisplay =
  | { kind: 'skeleton' }
  | { kind: 'ready'; seasons: number[] }
  | { kind: 'inconclusive' };

/**
 * O que a página de detalhes mostra nas temporadas: enquanto a
 * disponibilidade sincroniza, skeleton — nunca a lista do TMDB que pode
 * sumir 2s depois. Sincronização inconclusiva é estado honesto com
 * retry, não temporada fantasma nem apagar temporada válida já provada.
 */
export function resolveSeasonsDisplay(input: {
  catalogSeasons: number[] | null;
  verified: boolean | null;
}): SeasonsDisplay {
  if (input.catalogSeasons === null || input.verified === null) return { kind: 'skeleton' };
  if (!input.verified || input.catalogSeasons.length === 0) return { kind: 'inconclusive' };
  return { kind: 'ready', seasons: input.catalogSeasons };
}
