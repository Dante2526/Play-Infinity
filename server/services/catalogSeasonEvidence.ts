/**
 * Evidência local de temporadas/episódios de TODOS os catálogos.
 *
 * Contrato quebrado (Hilda Furacão, 2027-01-01): catálogo/batch/presença
 * enxergavam Saimo/AniDigital/MeusAnimes, mas as rotas da grade
 * (/api/series-seasons-available, /api/catalog-season, /api/check-season)
 * só somavam Encontrei+Vizer — título só-Saimo entrava no catálogo e a
 * página de detalhes dizia "Temporadas não confirmadas".
 *
 * Fonte única: as três rotas leem daqui. Só leitura local (índices/SQLite),
 * sem rede. MeusAnimes entra pela temporada da UI já mapeada
 * (getMeusAnimesSeasonEpisodesForUiSeason); Saimo/AniDigital pela
 * numeração direta do catálogo deles.
 */
import {
  loadCatalogs,
  getEncontreiSeasonEpisodes,
  getEncontreiSeriesSeasonsIndex,
  getVizerEpisodeIndex,
  getVizerSeriesSeasonsIndex,
} from "./catalogueStore";
import { SqliteEpisodeIndex } from "./vizerSqliteStore";
import { getSaimoStore } from "./saimoSqliteStore";
import { getAnidigitalStore } from "./anidigitalSqliteStore";
import { getMeusAnimesStore } from "./meusanimesSqliteStore";
import { getMeusAnimesSeasonEpisodesForUiSeason } from "./meusanimesResolver";

/** União ordenada de números válidos (temporadas ou episódios). */
export function mergeCatalogNumbers(...lists: Array<Iterable<number> | null | undefined>): number[] {
  const out = new Set<number>();
  for (const list of lists) {
    if (!list) continue;
    for (const n of list) {
      if (Number.isInteger(n) && n >= 1 && n <= 9999) out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function vizerSeasonEpisodes(tmdbId: number, season: number): number[] {
  const index = getVizerEpisodeIndex();
  if (index instanceof SqliteEpisodeIndex) return index.seasonEpisodes(tmdbId, season);
  const prefix = `${tmdbId}:${season}:`;
  const numbers: number[] = [];
  for (const [k, ep] of index as Map<string, any>) {
    if (k.startsWith(prefix) && Number.isInteger(ep?.episode) && ep.episode > 0) numbers.push(ep.episode);
  }
  return numbers;
}

/**
 * Episódios confirmados localmente para (tmdbId, season) somando
 * Encontrei + Vizer + Saimo + AniDigital + MeusAnimes (UI mapeada).
 * Store indisponível não derruba as demais fontes.
 */
export function getCatalogSeasonEpisodes(tmdbId: number, season: number): number[] {
  loadCatalogs();
  const parts: number[][] = [];
  try { parts.push(getEncontreiSeasonEpisodes(tmdbId, season)); } catch { /* segue */ }
  try { parts.push(vizerSeasonEpisodes(tmdbId, season)); } catch { /* segue */ }
  try { parts.push(getSaimoStore()?.episodeIndex.seasonEpisodes(tmdbId, season) || []); } catch { /* segue */ }
  try { parts.push(getAnidigitalStore()?.episodeIndex.seasonEpisodes(tmdbId, season) || []); } catch { /* segue */ }
  try { parts.push(getMeusAnimesSeasonEpisodesForUiSeason(tmdbId, season)); } catch { /* segue */ }
  return mergeCatalogNumbers(...parts);
}

/**
 * Temporadas confirmadas localmente somando todos os catálogos.
 * MeusAnimes: a temporada crua dele pode não ser a da UI (Black Clover
 * MA T2 = UI T5), então confirma temporada da UI com episódio mapeado —
 * sonda até além das candidatas/cruas pra descobrir a próxima da fonte.
 */
export function getCatalogSeasons(tmdbId: number, candidateSeasons: number[] = []): number[] {
  loadCatalogs();
  const parts: number[][] = [];
  try { parts.push(getVizerSeriesSeasonsIndex().get(tmdbId) || []); } catch { /* segue */ }
  try { parts.push(getEncontreiSeriesSeasonsIndex().get(tmdbId) || []); } catch { /* segue */ }
  try { parts.push(getSaimoStore()?.seriesSeasonsIndex.get(tmdbId) || []); } catch { /* segue */ }
  try { parts.push(getAnidigitalStore()?.seriesSeasonsIndex.get(tmdbId) || []); } catch { /* segue */ }
  try {
    const rawSeasons = getMeusAnimesStore()?.seriesSeasonsIndex.get(tmdbId) || [];
    if (rawSeasons.length > 0) {
      const knownMax = Math.max(0, ...candidateSeasons, ...rawSeasons, ...parts.flat());
      const probeUntil = Math.min(999, knownMax + rawSeasons.length + 2);
      const uiSeasons: number[] = [];
      for (let s = 1; s <= probeUntil; s++) {
        if (getMeusAnimesSeasonEpisodesForUiSeason(tmdbId, s).length > 0) uiSeasons.push(s);
      }
      // Mapeamento UI vazio (offset/limite filtrando tudo) não pode
      // cegar título que o batch confirma pela temporada crua listada
      // (grupo "sem servidor nomeado" da varredura): crua é a evidência.
      parts.push(uiSeasons.length > 0 ? uiSeasons : rawSeasons);
    }
  } catch { /* segue */ }
  return mergeCatalogNumbers(...parts).filter((s) => s <= 999);
}
