// Fundo das coberturas de carregamento (abertura/transição, retomada,
// seek, erro final): cadeia de imagens candidatas — still do episódio,
// backdrop, poster, imagem do card — tentadas em ordem. Uma URL que
// falha (404, expirada, rede lenta) nunca derruba a cobertura pra tela
// preta: a próxima candidata entra, e sem nenhuma o fundo é gradiente
// colorido (ver CoverBackdrop.tsx), nunca preto nu.
//
// Módulo puro p/ ser testável em tests/cover-backdrop.test.cjs.

export type CoverImageCandidate = string | null | undefined;

/** Candidatas válidas, sem duplicatas, na ordem de preferência. */
export function normalizeCoverImageCandidates(
  candidates: readonly CoverImageCandidate[] | null | undefined,
): string[] {
  if (!candidates) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    const url = typeof candidate === "string" ? candidate.trim() : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * Primeira candidata que ainda não falhou. Falha é por URL: trocar de
 * episódio/servidor traz URLs novas que não herdam a falha da anterior
 * (o bug antigo era um boolean `imageFailed` que nunca resetava).
 */
export function pickCoverImage(
  candidates: readonly CoverImageCandidate[] | null | undefined,
  failedUrls: ReadonlySet<string> | readonly string[],
): string | null {
  const failed = failedUrls instanceof Set ? failedUrls : new Set(failedUrls);
  for (const url of normalizeCoverImageCandidates(candidates)) {
    if (!failed.has(url)) return url;
  }
  return null;
}
