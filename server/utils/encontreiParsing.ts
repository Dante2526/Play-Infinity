/**
 * Funções puras de parsing/normalização do catálogo Encontrei/Vizer
 * (extraídas de encontreiLookup.ts na refatoração Fase 1, sem mudança
 * de comportamento; encontreiLookup re-exporta para compatibilidade).
 */

/**
 * Extrai a temporada de um episódio retornado por `do=episodesList` (Vizer/Encontrei).
 * O JSON oficial do Vizer NÃO envia `e.season`/`e.season_number` — a temporada vem na URL
 * (`.../big-little-lies-2x1-dublado-91138/`). Nunca assume `1` quando ausente, para não
 * descartar episódios legítimos de temporadas 2+.
 */
export function parseEpisodesListSeason(e: any): number | null {
  const direct = parseInt(e?.season, 10) || parseInt(e?.season_number, 10);
  if (Number.isInteger(direct) && direct > 0) return direct;
  const urlMatch = String(e?.url || "").match(/(?:-|\/)(\d+)x\d+(?:-|\/|$)/i);
  if (urlMatch) {
    const fromUrl = parseInt(urlMatch[1], 10);
    if (Number.isInteger(fromUrl) && fromUrl > 0) return fromUrl;
  }
  return null;
}

/** Extrai pares { slug, id } únicos de listagens/buscas Videobox. */
export function parseVideoboxSearchLinks(
  html: string,
  kind: "series" | "movies"
): Array<{ slug: string; id: number }> {
  const segment = kind === "series" ? "series" : "filmes";
  const regex = new RegExp(
    `href="(?:https:\\/\\/(?:www\\.)?(?:vizer\\.[a-z]+|encontrei\\.me))?\\/${segment}\\/online\\/([a-z0-9-]+)-(\\d+)\\/"`,
    "gi"
  );
  const out: Array<{ slug: string; id: number }> = [];
  const seen = new Set<number>();
  for (const m of String(html || "").matchAll(regex)) {
    const id = parseInt(m[2], 10);
    if (id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push({ slug: m[1], id });
    }
  }
  return out;
}

export function cleanCatalogFileId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || !/^[a-zA-Z0-9_-]{1,100}$/.test(t) || /^(hide|hidden|none|null|undefined|false|off|0)$/i.test(t)) return null;
  return t;
}

/** Extrai servidores de um playerData JSON com prioridade estrita PT-BR
 * POR PROVEDOR: servers_dub vence, mas provedor que só existe em
 * servers_leg NÃO é descartado (antes o conjunto dub inteiro escondia
 * byse/streamtape legendados). server_audio diz o áudio de cada um;
 * `audio` é o melhor áudio presente (compat). */
export function pickMixdrop(d: any): { mixdrop: string; streamtape?: string | null; doodstream?: string | null; byse?: string | null; audio: "Dublado" | "Legendado"; server_audio: Record<string, "Dublado" | "Legendado"> } | null {
  if (!d || typeof d !== "object") return null;
  const extract = (raw: unknown) => {
    const s = String(raw || "").replace(/&amp;/g, "&");
    return {
      mixdrop: cleanCatalogFileId(s.match(/(?:^|&)mixdrop=([a-zA-Z0-9_-]+)/i)?.[1]) || "",
      streamtape: cleanCatalogFileId(s.match(/(?:^|&)streamtape=([a-zA-Z0-9_-]+)/i)?.[1]),
      doodstream: cleanCatalogFileId(s.match(/(?:^|&)doodstream=([a-zA-Z0-9_-]+)/i)?.[1]),
      byse: cleanCatalogFileId(s.match(/(?:^|&)byse=([a-zA-Z0-9_-]+)/i)?.[1]),
    };
  };
  const dub = extract(d.servers_dub);
  const leg = extract(d.servers_leg);
  const merged = {
    mixdrop: dub.mixdrop || leg.mixdrop,
    streamtape: dub.streamtape || leg.streamtape,
    doodstream: dub.doodstream || leg.doodstream,
    byse: dub.byse || leg.byse,
  };
  if (!merged.mixdrop && !merged.streamtape && !merged.doodstream && !merged.byse) return null;
  const server_audio: Record<string, "Dublado" | "Legendado"> = {};
  for (const provider of ["mixdrop", "streamtape", "doodstream", "byse"] as const) {
    if (dub[provider]) server_audio[provider] = "Dublado";
    else if (leg[provider]) server_audio[provider] = "Legendado";
  }
  const anyDub = Object.values(server_audio).includes("Dublado");
  return { ...merged, audio: anyDub ? "Dublado" : "Legendado", server_audio };
}

export interface CatalogLookupEntryLike {
  audio?: string;
  server_audio?: Record<string, string>;
  servers?: Record<string, string>;
}

/** Provedores de arquivo do catálogo, na ordem de preferência do lookup. */
export const CATALOG_LOOKUP_PROVIDERS = ["mixdrop", "streamtape", "byse", "doodstream"] as const;

/** Entrada tem alguma fonte real (não só MixDrop: StreamTape/BYSE sozinhos tocam). */
export function catalogEntryHasSource(entry: CatalogLookupEntryLike | null | undefined): boolean {
  return !!entry && CATALOG_LOOKUP_PROVIDERS.some(
    (provider) => !!cleanCatalogFileId(entry.servers?.[provider]),
  );
}

/**
 * Rank de áudio da fonte principal da entrada: dublado 0, desconhecido 1,
 * legendado 2. Sem rótulo NÃO vira "Dublado" — desconhecido fica no meio
 * e nunca passa na frente de dublado provado do outro catálogo.
 */
export function catalogEntryAudioRank(entry: CatalogLookupEntryLike | null | undefined): number {
  if (!entry) return 1;
  const primary = CATALOG_LOOKUP_PROVIDERS.find(
    (provider) => !!cleanCatalogFileId(entry.servers?.[provider]),
  );
  const label = String(
    (primary && entry.server_audio?.[primary]) || entry.audio || "",
  ).toLowerCase();
  if (label.includes("dublad")) return 0;
  if (label.includes("legendad")) return 2;
  return 1;
}

/**
 * Escolhe entre Encontrei e Vizer p/ o lookup: qualquer fonte real entra
 * (antes só MixDrop — episódio só-StreamTape/BYSE era descartado e o
 * lookup caía no live/erro), dublado provado vence, empate fica com o
 * Encontrei (links HD, preferência histórica).
 */
export function chooseCatalogLookupEntry<T extends CatalogLookupEntryLike>(
  encontrei: T | null | undefined,
  vizer: T | null | undefined,
): { entry: T; source: "encontrei" | "vizer" } | null {
  const encOk = catalogEntryHasSource(encontrei);
  const vizOk = catalogEntryHasSource(vizer);
  if (encOk && vizOk) {
    return catalogEntryAudioRank(vizer) < catalogEntryAudioRank(encontrei)
      ? { entry: vizer!, source: "vizer" }
      : { entry: encontrei!, source: "encontrei" };
  }
  if (encOk) return { entry: encontrei!, source: "encontrei" };
  if (vizOk) return { entry: vizer!, source: "vizer" };
  return null;
}

/** Detecta o interstitial "Entre no nosso Discord" (wcchallenge) do encontrei.me sem confundir com cookie expirado do AJAX. */
export function isEncontreiHtmlChallenge(html: string): boolean {
  const s = String(html || "");
  return /data-pageController=['"]wcchallenge['"]|id=['"]dcgSkip['"]|Entre no nosso Discord/i.test(s);
}

/** Normaliza título/slug pra comparação (sem acentos, sem pontuação). */
export function encNormTitle(s: string): string {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Slug da listagem casa com o título pedido? (inclui comparação sem espaços: VisionQuest vs vision-quest) */
export function encSlugMatchesTitle(slug: string, title?: string): boolean {
  if (!title) return true;
  const cleanTitle = title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim();
  const s = encNormTitle(slug.replace(/-(dublado|legendado|nacional)$/i, ""));
  const t = encNormTitle(cleanTitle || title);
  if (!t) return true;
  if (s.includes(t) || t.includes(s)) return true;
  const sCompact = s.replace(/\s+/g, "");
  const tCompact = t.replace(/\s+/g, "");
  return Math.min(sCompact.length, tCompact.length) >= 3 &&
    (sCompact.includes(tCompact) || tCompact.includes(sCompact));
}
