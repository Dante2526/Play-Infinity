/**
 * Mapeamento de numeração TMDB -> fonte (Encontrei/Vizer) para séries
 * cuja fonte numera por "partes" e o TMDB agrupa diferente.
 *
 * Caso real (2026-12-27): Black Clover (73223). O TMDB agrupa os 170
 * episódios originais na T1 e a temporada pós-hiato é a T2 dele; a
 * fonte divide o original em T1..T4 (51+51+52+16) e a pós-hiato é a
 * T5. A agenda/notificação montada direto do TMDB anunciava "T2E13"
 * e a confirmação de fonte checava T2E13 no catálogo — episódio
 * ANTIGO da parte 2, com fonte — então notificava episódio errado
 * como novo e o clique abria o antigo.
 *
 * Lupin (96677) é o mesmo desenho: fonte por partes (S1..S4), TMDB
 * funde Parte 1+2 (5+5) na T1, Parte 3 vira T2 e Parte 4 vira T3.
 *
 * Só séries CONHECIDAS entram aqui (evidência no catálogo/TMDB);
 * qualquer outra é identidade. Quem consome episódio/temporada vindo
 * do TMDB (agenda, notificação, alvo recente, próximo episódio) deve
 * mapear ANTES de verificar fonte, exibir ou abrir — a numeração que
 * o app inteiro usa (detalhes, player, histórico) é a da fonte.
 */

interface SourceSeasonSplit {
  /** TMDB T1 dividida nestas temporadas da fonte, nesta ordem. */
  firstSeasonParts: number[];
  /** Deslocamento das temporadas TMDB seguintes (T2 -> T2+offset). */
  followingSeasonOffset: number;
}

const SOURCE_SEASON_SPLITS: Record<number, SourceSeasonSplit> = {
  // Black Clover: 170 originais em 51+51+52+16; pós-hiato TMDB T2 = fonte T5.
  73223: { firstSeasonParts: [51, 51, 52, 16], followingSeasonOffset: 3 },
  // Lupin: Parte 1+2 (5+5) na TMDB T1; Parte 3 = TMDB T2 = fonte S3.
  96677: { firstSeasonParts: [5, 5], followingSeasonOffset: 1 },
};

export interface SourceSeasonEpisode {
  season: number;
  episode: number;
}

/** Episódio na numeração do TMDB -> numeração da fonte. */
export function mapTmdbEpisodeToSource(
  tmdbId: number | null | undefined,
  season: number,
  episode: number,
): SourceSeasonEpisode {
  const s = Number(season);
  const e = Number(episode);
  if (!Number.isInteger(s) || s < 1 || !Number.isInteger(e) || e < 1) {
    return { season: s, episode: e };
  }
  const split = SOURCE_SEASON_SPLITS[Number(tmdbId)];
  if (!split) return { season: s, episode: e };
  if (s > 1) return { season: s + split.followingSeasonOffset, episode: e };
  let remaining = e;
  for (let i = 0; i < split.firstSeasonParts.length; i++) {
    const partCount = split.firstSeasonParts[i];
    if (remaining <= partCount) return { season: i + 1, episode: remaining };
    remaining -= partCount;
  }
  // Além do total conhecido da T1 do TMDB: fica na última parte da
  // fonte (nunca inventa temporada seguinte sem evidência).
  return { season: split.firstSeasonParts.length, episode: remaining + split.firstSeasonParts[split.firstSeasonParts.length - 1] };
}

export interface SourceSeasonTmdbRange {
  /** Temporada do TMDB onde os episódios desta temporada da fonte moram. */
  tmdbSeason: number;
  /** Episódio da fonte N = episódio (episodeOffset + N) no TMDB. */
  episodeOffset: number;
  /** Tamanho conhecido da parte (só nas partes da T1 do TMDB). */
  episodeCount?: number;
}

/**
 * Temporada na numeração da fonte -> onde ela mora no TMDB.
 * Inverso de mapTmdbEpisodeToSource: é o que permite buscar nome,
 * sinopse, still e DATA DE LANÇAMENTO reais de cada episódio da
 * grade (ex.: Black Clover fonte T4 = TMDB T1 E155..170; fonte T5 =
 * TMDB T2). Sem split conhecido devolve null (identidade é do caller).
 */
export function mapSourceSeasonToTmdb(
  tmdbId: number | null | undefined,
  sourceSeason: number,
): SourceSeasonTmdbRange | null {
  const split = SOURCE_SEASON_SPLITS[Number(tmdbId)];
  const s = Number(sourceSeason);
  if (!split || !Number.isInteger(s) || s < 1) return null;
  if (s <= split.firstSeasonParts.length) {
    const episodeOffset = split.firstSeasonParts
      .slice(0, s - 1)
      .reduce((sum, count) => sum + count, 0);
    return { tmdbSeason: 1, episodeOffset, episodeCount: split.firstSeasonParts[s - 1] };
  }
  return { tmdbSeason: s - split.followingSeasonOffset, episodeOffset: 0 };
}

export interface TmdbSeasonInfoLike {
  season_number?: number | null;
  episode_count?: number | null;
  air_date?: string | null;
}

/**
 * Lista de temporadas do TMDB reescrita na numeração da fonte
 * (contagens divididas/deslocadas), p/ quem decide próximo episódio
 * ou temporada recente a partir dos detalhes do TMDB.
 */
export function mapTmdbSeasonsToSource<T extends TmdbSeasonInfoLike>(
  tmdbId: number | null | undefined,
  seasons: T[] | null | undefined,
): T[] {
  const list = Array.isArray(seasons) ? seasons : [];
  const split = SOURCE_SEASON_SPLITS[Number(tmdbId)];
  if (!split) return list;
  const out: T[] = [];
  for (const season of list) {
    const s = Number(season?.season_number);
    const count = Number(season?.episode_count);
    if (!Number.isInteger(s) || s < 1) {
      out.push(season);
      continue;
    }
    if (s > 1) {
      out.push({ ...season, season_number: s + split.followingSeasonOffset });
      continue;
    }
    // T1 do TMDB vira as partes da fonte; contagem menor que o total
    // conhecido (TMDB ainda cadastrando) corta na parte corrente.
    let remaining = Number.isInteger(count) && count > 0 ? count : 0;
    for (let i = 0; i < split.firstSeasonParts.length; i++) {
      const partCount = Math.min(split.firstSeasonParts[i], remaining);
      if (partCount <= 0 && remaining <= 0 && i > 0) break;
      out.push({ ...season, season_number: i + 1, episode_count: partCount });
      remaining -= partCount;
      if (remaining <= 0) break;
    }
    if (remaining > 0) {
      // TMDB contou mais que as partes conhecidas: excedente fica na
      // última parte, sem inventar temporada nova.
      const last = out[out.length - 1];
      if (last) last.episode_count = Number(last.episode_count || 0) + remaining;
    }
  }
  return out;
}
