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
 * Auditoria 2026-12-27 generalizou o modelo (antes só a T1 do TMDB
 * dividida em partes). Todo mapeamento vira uma lista de SEGMENTOS
 * contíguos (trecho de episódios que mora numa temporada do TMDB e
 * numa temporada da fonte), o que cobre os desenhos encontrados:
 *
 * 1. Split da T1 do TMDB em partes da fonte (Black Clover, Lupin,
 *    Jujutsu Kaisen, Dragon Ball Super, Solo Leveling, ...).
 * 2. Split por temporada do TMDB (Sabrina: TMDB [20,16] vira fonte
 *    [11,9,8,8] — cada temporada do TMDB divide em duas partes).
 * 3. Parte final ABERTA/em exibição (Frieren [28]+resto: a T1 do
 *    TMDB segue crescendo e tudo além do 28 é a T2 da fonte; idem
 *    Ranma, Wind Breaker, Re:Zero). A parte aberta não tem contagem
 *    conhecida: absorve o excedente sem inventar temporada nova.
 * 4. Absoluto: as fronteiras de temporada dos dois lados não
 *    coincidem e só o número global do episódio é comum (Steven
 *    Universo fonte [52,22,28,24,28] x TMDB [49,29,24,24,28] — a T1
 *    da fonte atravessa T1+T2 do TMDB; Naruto fonte é uma T1
 *    absoluta de 220 e o TMDB divide em [52,52,54,62]).
 *
 * Temporadas do TMDB além das conhecidas deslocam pelo offset
 * derivado (temporadas da fonte produzidas - temporadas do TMDB
 * conhecidas): Black Clover TMDB T2 -> fonte T5, JJK uma futura
 * TMDB T2 -> fonte T4, Sabrina TMDB T3 -> fonte T5. Episódio além
 * do total conhecido de uma temporada conhecida fica na última
 * parte/segmento dela (nunca inventa temporada sem evidência) — e o
 * inverso extrapola do mesmo jeito, então ida e volta fecham.
 *
 * Só séries CONHECIDAS entram aqui (evidência no catálogo/TMDB);
 * qualquer outra é identidade. Quem consome episódio/temporada vindo
 * do TMDB (agenda, notificação, alvo recente, próximo episódio) deve
 * mapear ANTES de verificar fonte, exibir ou abrir — a numeração que
 * o app inteiro usa (detalhes, player, histórico) é a da fonte.
 *
 * Fora da tabela de propósito (auditoria 2026-12-27, sem modelo
 * limpo/evidência completa): La Casa de Papel (recorte), Apothecary
 * Diaries e Blue Lock (sobreposto), One Piece e Naruto Shippuden
 * (absoluto sem contagens fechadas), Rent-a-Girlfriend e Pokémon
 * (incompletos). Não adicionar sem as contagens dos dois lados.
 */

/** Trecho contíguo: episódios que moram numa temporada de cada lado. */
interface SeasonSegment {
  tmdbSeason: number;
  /** Primeiro episódio do trecho na numeração do TMDB. */
  tmdbEpisodeStart: number;
  sourceSeason: number;
  /** Primeiro episódio do trecho na numeração da fonte. */
  sourceEpisodeStart: number;
  /** Tamanho do trecho; null = parte aberta (em exibição, sem teto). */
  episodeCount: number | null;
}

interface SeasonMapping {
  segments: SeasonSegment[];
  /** Temporada do TMDB além das conhecidas -> +offset na fonte. */
  followingSeasonOffset: number;
  lastKnownTmdbSeason: number;
  lastKnownSourceSeason: number;
}

/**
 * Declaração por série, num dos dois desenhos:
 * - splits: por temporada do TMDB (na ordem), as partes da fonte em
 *   que ela divide; null = parte final aberta daquela temporada.
 * - absolute: contagens de temporada dos dois lados (fonte pode ser
 *   [null] = uma temporada absoluta aberta, caso Naruto); os
 *   segmentos saem da interseção das fronteiras.
 */
type SeasonMappingSpec =
  | { splits: Array<Array<number | null>> }
  | { absolute: { source: Array<number | null>; tmdb: number[] } };

const SEASON_MAPPING_SPECS: Record<number, SeasonMappingSpec> = {
  // Black Clover: 170 originais em 51+51+52+16; pós-hiato TMDB T2 = fonte T5.
  73223: { splits: [[51, 51, 52, 16]] },
  // Lupin: Parte 1+2 (5+5) na TMDB T1; Parte 3 = TMDB T2 = fonte S3.
  96677: { splits: [[5, 5]] },
  // O Mundo Sombrio de Sabrina: TMDB [20,16] = fonte [11,9,8,8].
  79242: { splits: [[11, 9], [8, 8]] },
  // Parte final aberta/em exibição: o resto da T1 do TMDB é a
  // próxima temporada da fonte, crescendo junto com o TMDB.
  209867: { splits: [[28, null]] }, // Frieren: [28] + resto = T2
  259140: { splits: [[12, 12, null]] }, // Ranma ½: [12,12] + resto = T3
  223500: { splits: [[13, null]] }, // Wind Breaker: [13] + resto = T2
  65942: { splits: [[25, 25, 16, null]] }, // Re:Zero: [25,25,16] + resto = T4
  // Splits limpos da T1 do TMDB em partes da fonte.
  95479: { splits: [[24, 23, 12]] }, // Jujutsu Kaisen
  62715: { splits: [[18, 9, 19, 30, 55]] }, // Dragon Ball Super
  127532: { splits: [[12, 13]] }, // Solo Leveling
  207468: { splits: [[12, 11]] }, // Kaiju No. 8
  240411: { splits: [[12, 12]] }, // Dandadan
  205050: { splits: [[25, 25]] }, // Shangri-La Frontier
  204832: { splits: [[12, 12]] }, // Mashle
  105009: { splits: [[24, 13, 13, 12]] }, // Tokyo Revengers
  // Absolutos: fronteiras desencontradas, número global comum.
  61175: { absolute: { source: [52, 22, 28, 24, 28], tmdb: [49, 29, 24, 24, 28] } }, // Steven Universo
  46260: { absolute: { source: [null], tmdb: [52, 52, 54, 62] } }, // Naruto: fonte T1 absoluta
};

function buildMapping(spec: SeasonMappingSpec): SeasonMapping {
  const segments: SeasonSegment[] = [];
  if ('splits' in spec) {
    let sourceSeason = 1;
    spec.splits.forEach((parts, tmdbIndex) => {
      let tmdbEpisodeStart = 1;
      for (const partCount of parts) {
        segments.push({
          tmdbSeason: tmdbIndex + 1,
          tmdbEpisodeStart,
          sourceSeason,
          sourceEpisodeStart: 1,
          episodeCount: partCount,
        });
        sourceSeason += 1;
        if (partCount !== null) tmdbEpisodeStart += partCount;
      }
    });
    return {
      segments,
      followingSeasonOffset: (sourceSeason - 1) - spec.splits.length,
      lastKnownTmdbSeason: spec.splits.length,
      lastKnownSourceSeason: sourceSeason - 1,
    };
  }

  const { source, tmdb } = spec.absolute;
  let sourceIndex = 0;
  let tmdbIndex = 0;
  let sourceEpisodeStart = 1;
  let tmdbEpisodeStart = 1;
  let sourceRemaining = source[0] ?? null;
  let tmdbRemaining: number | null = tmdb[0] ?? null;
  while (sourceIndex < source.length && tmdbIndex < tmdb.length) {
    const count = Math.min(sourceRemaining ?? Infinity, tmdbRemaining ?? Infinity);
    // Os dois lados abertos não ocorre nas declarações (o TMDB sempre
    // tem contagem); se ocorresse, o trecho seria aberto.
    segments.push({
      tmdbSeason: tmdbIndex + 1,
      tmdbEpisodeStart,
      sourceSeason: sourceIndex + 1,
      sourceEpisodeStart,
      episodeCount: Number.isFinite(count) ? count : null,
    });
    if (sourceRemaining !== null) sourceRemaining -= count;
    if (tmdbRemaining !== null) tmdbRemaining -= count;
    sourceEpisodeStart += count;
    tmdbEpisodeStart += count;
    if (sourceRemaining === 0) {
      sourceIndex += 1;
      sourceEpisodeStart = 1;
      sourceRemaining = source[sourceIndex] ?? null;
    }
    if (tmdbRemaining === 0) {
      tmdbIndex += 1;
      tmdbEpisodeStart = 1;
      tmdbRemaining = tmdb[tmdbIndex] ?? null;
    }
  }
  // Totais desencontrados (não ocorre nas declarações atuais): o lado
  // que sobrou continua na última temporada do outro, sem inventar
  // temporada nova — mesmo espírito do excedente nas outras funções.
  // Fonte aberta ([null], Naruto) não gera segmento extra: os
  // segmentos finitos do TMDB já a cobrem e o excedente extrapola.
  if (sourceIndex < source.length && sourceRemaining !== null && segments.length > 0) {
    const last = segments[segments.length - 1];
    segments.push({
      tmdbSeason: last.tmdbSeason,
      tmdbEpisodeStart: last.tmdbEpisodeStart + (last.episodeCount ?? 0),
      sourceSeason: sourceIndex + 1,
      sourceEpisodeStart,
      episodeCount: sourceRemaining,
    });
  } else if (tmdbIndex < tmdb.length && segments.length > 0) {
    const last = segments[segments.length - 1];
    segments.push({
      tmdbSeason: tmdbIndex + 1,
      tmdbEpisodeStart,
      sourceSeason: last.sourceSeason,
      sourceEpisodeStart: last.sourceEpisodeStart + (last.episodeCount ?? 0),
      episodeCount: tmdbRemaining,
    });
  }
  return {
    segments,
    followingSeasonOffset: source.length - tmdb.length,
    lastKnownTmdbSeason: tmdb.length,
    lastKnownSourceSeason: source.length,
  };
}

const SEASON_MAPPINGS: Record<number, SeasonMapping> = Object.fromEntries(
  Object.entries(SEASON_MAPPING_SPECS).map(([tmdbId, spec]) => [tmdbId, buildMapping(spec)]),
);

function mappingFor(tmdbId: number | null | undefined): SeasonMapping | null {
  return SEASON_MAPPINGS[Number(tmdbId)] ?? null;
}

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
  const mapping = mappingFor(tmdbId);
  if (!mapping) return { season: s, episode: e };
  if (s > mapping.lastKnownTmdbSeason) {
    return { season: s + mapping.followingSeasonOffset, episode: e };
  }
  const seasonSegments = mapping.segments.filter(segment => segment.tmdbSeason === s);
  for (const segment of seasonSegments) {
    if (segment.episodeCount === null || e < segment.tmdbEpisodeStart + segment.episodeCount) {
      return {
        season: segment.sourceSeason,
        episode: segment.sourceEpisodeStart + (e - segment.tmdbEpisodeStart),
      };
    }
  }
  // Além do total conhecido da temporada: fica no último segmento
  // dela (nunca inventa temporada seguinte sem evidência).
  const last = seasonSegments[seasonSegments.length - 1];
  return {
    season: last.sourceSeason,
    episode: last.sourceEpisodeStart + (e - last.tmdbEpisodeStart),
  };
}

export interface SourceSeasonTmdbSegment {
  /** Primeiro episódio do trecho na numeração da fonte. */
  sourceEpisodeStart: number;
  /** Temporada do TMDB onde este trecho mora. */
  tmdbSeason: number;
  /** Episódio da fonte N = episódio (episodeOffset + N) no TMDB. */
  episodeOffset: number;
  /** Tamanho conhecido do trecho (ausente = parte aberta). */
  episodeCount?: number;
}

export interface SourceSeasonTmdbRange {
  /** Temporada do TMDB onde os episódios desta temporada da fonte moram. */
  tmdbSeason: number;
  /** Episódio da fonte N = episódio (episodeOffset + N) no TMDB. */
  episodeOffset: number;
  /** Tamanho conhecido da parte (só nas partes fechadas). */
  episodeCount?: number;
  /**
   * Só quando a temporada da fonte ATRAVESSA temporadas do TMDB
   * (absolutos: Steven T1/T3, Naruto T1): todos os trechos, na
   * ordem. Os campos acima descrevem o primeiro trecho; quem busca
   * metadado episódio a episódio precisa percorrer os trechos —
   * uma temporada do TMDB só não cobre a temporada da fonte inteira.
   */
  segments?: SourceSeasonTmdbSegment[];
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
  const mapping = mappingFor(tmdbId);
  const s = Number(sourceSeason);
  if (!mapping || !Number.isInteger(s) || s < 1) return null;
  if (s > mapping.lastKnownSourceSeason) {
    return { tmdbSeason: s - mapping.followingSeasonOffset, episodeOffset: 0 };
  }
  const seasonSegments = mapping.segments.filter(segment => segment.sourceSeason === s);
  const toRangeSegment = (segment: SeasonSegment): SourceSeasonTmdbSegment => ({
    sourceEpisodeStart: segment.sourceEpisodeStart,
    tmdbSeason: segment.tmdbSeason,
    episodeOffset: segment.tmdbEpisodeStart - segment.sourceEpisodeStart,
    ...(segment.episodeCount !== null ? { episodeCount: segment.episodeCount } : {}),
  });
  const first = toRangeSegment(seasonSegments[0]);
  const range: SourceSeasonTmdbRange = {
    tmdbSeason: first.tmdbSeason,
    episodeOffset: first.episodeOffset,
    ...(first.episodeCount !== undefined ? { episodeCount: first.episodeCount } : {}),
  };
  if (seasonSegments.length > 1) range.segments = seasonSegments.map(toRangeSegment);
  return range;
}

/**
 * Episódio na numeração da fonte -> numeração do TMDB (identidade
 * sem split conhecido). Quem consulta serviço externo indexado por
 * TMDB/IMDb a partir do episódio que o app exibe precisa disto:
 * marcador de abertura/créditos do Black Clover fonte T5E2 mora no
 * TheIntroDB como T2E2 (intro 174s-262s); consultando T5E2 direto
 * não voltava marcador nenhum e o botão "Pular abertura" nunca
 * aparecia na temporada pós-hiato (relato 2026-12-27).
 */
export function mapSourceEpisodeToTmdb(
  tmdbId: number | null | undefined,
  season: number,
  episode: number,
): SourceSeasonEpisode {
  const s = Number(season);
  const e = Number(episode);
  if (!Number.isInteger(s) || s < 1 || !Number.isInteger(e) || e < 1) {
    return { season: s, episode: e };
  }
  const mapping = mappingFor(tmdbId);
  if (!mapping) return { season: s, episode: e };
  if (s > mapping.lastKnownSourceSeason) {
    return { season: s - mapping.followingSeasonOffset, episode: e };
  }
  const seasonSegments = mapping.segments.filter(segment => segment.sourceSeason === s);
  for (const segment of seasonSegments) {
    if (segment.episodeCount === null || e < segment.sourceEpisodeStart + segment.episodeCount) {
      return {
        season: segment.tmdbSeason,
        episode: segment.tmdbEpisodeStart + (e - segment.sourceEpisodeStart),
      };
    }
  }
  // Além do total conhecido da temporada da fonte: extrapola do
  // último trecho (inverso do excedente de mapTmdbEpisodeToSource).
  const last = seasonSegments[seasonSegments.length - 1];
  return {
    season: last.tmdbSeason,
    episode: last.tmdbEpisodeStart + (e - last.sourceEpisodeStart),
  };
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
 *
 * Contagem menor que o total conhecido (TMDB ainda cadastrando/
 * exibindo) corta no segmento corrente; maior que o conhecido deixa
 * o excedente no último segmento da temporada — na parte aberta é
 * assim que a temporada em exibição da fonte cresce. Segmentos de
 * temporadas diferentes do TMDB que caem na mesma temporada da
 * fonte (absolutos) somam numa entrada só, herdando os demais
 * campos da primeira temporada do TMDB que contribuiu.
 */
export function mapTmdbSeasonsToSource<T extends TmdbSeasonInfoLike>(
  tmdbId: number | null | undefined,
  seasons: T[] | null | undefined,
): T[] {
  const list = Array.isArray(seasons) ? seasons : [];
  const mapping = mappingFor(tmdbId);
  if (!mapping) return list;
  const out: T[] = [];
  const bySourceSeason = new Map<number, T>();
  const addToSourceSeason = (template: T, sourceSeason: number, count: number) => {
    const existing = bySourceSeason.get(sourceSeason);
    if (existing) {
      existing.episode_count = Number(existing.episode_count || 0) + count;
      return;
    }
    const entry = { ...template, season_number: sourceSeason, episode_count: count };
    bySourceSeason.set(sourceSeason, entry);
    out.push(entry);
  };
  for (const season of list) {
    const s = Number(season?.season_number);
    const count = Number(season?.episode_count);
    if (!Number.isInteger(s) || s < 1) {
      out.push(season);
      continue;
    }
    if (s > mapping.lastKnownTmdbSeason) {
      const sourceSeason = s + mapping.followingSeasonOffset;
      if (bySourceSeason.has(sourceSeason) && Number.isInteger(count) && count > 0) {
        addToSourceSeason(season, sourceSeason, count);
      } else {
        const entry = { ...season, season_number: sourceSeason };
        bySourceSeason.set(sourceSeason, entry);
        out.push(entry);
      }
      continue;
    }
    const seasonSegments = mapping.segments.filter(segment => segment.tmdbSeason === s);
    let remaining = Number.isInteger(count) && count > 0 ? count : 0;
    for (let i = 0; i < seasonSegments.length; i++) {
      const segment = seasonSegments[i];
      const segmentCount = segment.episodeCount === null
        ? remaining
        : Math.min(segment.episodeCount, remaining);
      if (segmentCount <= 0 && remaining <= 0 && i > 0) break;
      addToSourceSeason(season, segment.sourceSeason, segmentCount);
      remaining -= segmentCount;
      if (remaining <= 0) break;
    }
    if (remaining > 0) {
      // TMDB contou mais que os segmentos conhecidos: excedente fica
      // no último segmento, sem inventar temporada nova.
      addToSourceSeason(season, seasonSegments[seasonSegments.length - 1].sourceSeason, remaining);
    }
  }
  return out;
}
