// Evidência de qualidade CAM (imagem de cinema) — lógica pura.
//
// Verdade na interface: CAM só com evidência. Fontes aceitas:
//  1. qualidade explícita da fonte (CAM/TS/HDTS/TELESYNC no rótulo ou
//     marcador isolado no nome do release);
//  2. lançamento só em cinema no TMDB (theatrical já estreou e nenhum
//     digital/físico/TV/streaming estreou ainda).
// Digital/streaming lançado ou fonte HD normal VENCE qualquer rótulo
// CAM velho (caso Homem-Aranha: já no streaming, capa seguia CAM).
// Desconhecido/transitório = sem tag e sem popup (nunca inventa).

export type CamEvidence = 'cam' | 'normal' | 'unknown';

const CAM_MARKER = /(^|[^A-Z0-9])(CAM|HDCAM|HDTS|TS|TELESYNC)(?=$|[^A-Z0-9])/;
const NORMAL_QUALITY = /(^|[^A-Z0-9])(4K|UHD|2160P?|1080P?|FHD|FULL ?HD|720P?|HD|WEB[- ]?DL|WEBRIP|BLURAY|BDRIP)(?=$|[^A-Z0-9])/;

/** Marcador CAM isolado no título do release (não casa Caminho/Cats). */
export function titleHasCamMarker(title?: string | null): boolean {
  if (!title) return false;
  return CAM_MARKER.test(title.toUpperCase());
}

/**
 * Qualidade declarada pela fonte. Só vale quando quem chama sabe que o
 * rótulo veio da fonte — "HD" padrão inventado no mapeamento do card
 * NÃO é evidência (por isso o parâmetro `declaredBySource`).
 */
export function classifySourceQuality(
  quality?: string | null,
  title?: string | null,
  declaredBySource = false,
): CamEvidence {
  const q = String(quality || '').toUpperCase().trim();
  if (q && CAM_MARKER.test(q)) return 'cam';
  if (titleHasCamMarker(title)) return 'cam';
  if (declaredBySource && q && NORMAL_QUALITY.test(q)) return 'normal';
  return 'unknown';
}

type ReleaseDateEntry = { release_date?: string; type?: number };
type ReleaseDatesResult = { iso_3166_1?: string; release_dates?: ReleaseDateEntry[] };
type ProviderEntry = { provider_id?: number; provider_name?: string };
type ProviderRegion = {
  flatrate?: ProviderEntry[]; free?: ProviderEntry[]; ads?: ProviderEntry[];
  rent?: ProviderEntry[]; buy?: ProviderEntry[];
};

export interface TmdbReleaseEvidenceInput {
  release_dates?: { results?: ReleaseDatesResult[] } | null;
  'watch/providers'?: { results?: Record<string, ProviderRegion> } | null;
  watchProviders?: { results?: Record<string, ProviderRegion> } | null;
  release_date?: string | null;
  first_air_date?: string | null;
}

const dayOf = (value: unknown): string | null => {
  const s = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

/**
 * Evidência de lançamento do TMDB.
 * Tipos TMDB: 1 estreia, 2 cinema limitado, 3 cinema, 4 digital,
 * 5 físico, 6 TV. Digital/físico/TV já lançado (qualquer país) ou
 * streaming no BR (flatrate/free/ads; aluguel/compra também é cópia
 * digital normal) = 'normal'. Cinema já lançado sem nenhum digital
 * lançado = 'cam' (só existe cópia de cinema). Só futuro/sem dados =
 * 'unknown' — transitório não apaga nem inventa.
 */
export function classifyTmdbReleaseEvidence(
  details: TmdbReleaseEvidenceInput | null | undefined,
  today: string = new Date().toISOString().slice(0, 10),
): CamEvidence {
  if (!details || typeof details !== 'object') return 'unknown';

  const providers = details['watch/providers']?.results || details.watchProviders?.results;
  if (providers && typeof providers === 'object') {
    // BR primeiro; sem BR, qualquer região com streaming prova cópia
    // digital normal (o filme saiu do cinema em algum lugar).
    const regions = [providers.BR, ...Object.values(providers)].filter(Boolean) as ProviderRegion[];
    for (const region of regions) {
      const lists = [region.flatrate, region.free, region.ads, region.rent, region.buy];
      if (lists.some((list) => Array.isArray(list) && list.length > 0)) return 'normal';
    }
  }

  let theatricalLaunched = false;
  let digitalLaunched = false;
  let sawAnyReleaseDate = false;
  for (const result of details.release_dates?.results || []) {
    for (const entry of result?.release_dates || []) {
      const day = dayOf(entry?.release_date);
      if (!day) continue;
      sawAnyReleaseDate = true;
      if (day > today) continue; // lançamento futuro não prova nada ainda
      if (entry.type === 4 || entry.type === 5 || entry.type === 6) digitalLaunched = true;
      if (entry.type === 2 || entry.type === 3) theatricalLaunched = true;
    }
  }
  if (digitalLaunched) return 'normal';
  if (theatricalLaunched) return 'cam';
  // Sem release_dates utilizável: data de estreia sozinha não distingue
  // cinema de streaming (day-and-date existe) — desconhecido.
  void sawAnyReleaseDate;
  return 'unknown';
}

/**
 * Resolve a evidência final. Normal (digital/streaming/HD de fonte)
 * vence CAM velho; CAM explícito vence desconhecido; sem evidência,
 * desconhecido (sem tag).
 */
export function resolveCamEvidence(input: {
  source?: CamEvidence | null;
  tmdb?: CamEvidence | null;
  stored?: CamEvidence | null;
}): CamEvidence {
  const all = [input.source, input.tmdb, input.stored];
  if (all.includes('normal')) return 'normal';
  if (all.includes('cam')) return 'cam';
  return 'unknown';
}

/** Candidato a verificação: marcado CAM ou filme recente/futuro. */
export function isCamCandidate(input: {
  type?: string | null;
  quality?: string | null;
  title?: string | null;
  releaseDate?: string | null;
  year?: number | null;
}, today: string = new Date().toISOString().slice(0, 10)): boolean {
  if (classifySourceQuality(input.quality, input.title) === 'cam') return true;
  const type = String(input.type || '').toLowerCase();
  if (type && type !== 'movie') return false; // série/anime: só fonte explícita
  const day = dayOf(input.releaseDate);
  if (day) {
    const diffDays = (Date.parse(day) - Date.parse(today)) / 86400000;
    // Janela de cinema: estreou há até ~6 meses ou estreia em breve.
    return diffDays >= -180 && diffDays <= 60;
  }
  const year = Number(input.year);
  if (Number.isInteger(year) && year > 1900) {
    const currentYear = Number(today.slice(0, 4));
    return year >= currentYear - 1 && year <= currentYear + 1;
  }
  return false;
}

/** Chave do aviso na sessão: um título, uma vez por sessão. */
export function camNoticeSessionKey(type: string | null | undefined, id: number | string | null | undefined, title?: string | null): string {
  const kind = String(type || 'movie').toLowerCase() === 'series' || String(type).toLowerCase() === 'tv' ? 'tv' : 'movie';
  const ident = id !== null && id !== undefined && String(id) !== '' && String(id) !== '0'
    ? String(id)
    : String(title || '').trim().toLowerCase();
  return `playinfinity:cam-notice:${kind}:${ident}`;
}

export function hasSeenCamNotice(key: string, storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const store = storage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    return store?.getItem(key) === '1';
  } catch { return false; }
}

export function markCamNoticeSeen(key: string, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const store = storage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    store?.setItem(key, '1');
  } catch { /* sessão sem storage: aviso pode repetir, não quebra */ }
}
