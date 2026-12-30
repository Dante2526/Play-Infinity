// Pré-busca dos ativos da troca de episódio (legenda externa + foto
// grande da cobertura), disparada quando a preparação do próximo
// episódio confirma fonte — sem fonte confirmada não pré-busca à toa.
//
// Regras (mesmas da preparação atual):
// - economia de dados/2G: não pré-busca (a troca busca na hora, como hoje);
// - aba oculta: não pré-busca;
// - episódio baixado/offline: sem rede (legenda local e cobertura já
//   resolvem sem fetch; o chamador nem prepara nesses casos);
// - servidor do próximo episódio com legenda própria (hardsub/faixa
//   embutida: AnimesDigital sem dublado, Saimo legendado): NÃO busca
//   legenda externa — ela nunca pode sobrepor a do servidor;
// - legendado genérico auto-liga a externa PT (Near, 2026-12-30),
//   então pré-busca mesmo sem preferência; nos demais, só quando o
//   usuário usa legenda (preferência ligada ou anime).
//
// A decisão é pura/testável; o fetch da legenda vive no cache de
// useSubtitleLookup (prefetchSubtitleLookup) e a foto é aquecida no
// cache HTTP do navegador com a MESMA URL que a cobertura usa (w780).

import { serverProvidesOwnSubtitle } from "../utils/subtitleSync";

export interface NextEpisodePrefetchInput {
  /** Prepare confirmou fonte do próximo episódio (selected válido). */
  sourcePrepared: boolean;
  /** Próximo episódio baixado (troca local, sem rede). */
  downloaded?: boolean;
  online?: boolean;
  visible?: boolean;
  saveData?: boolean;
  effectiveType?: string;
  /** Usuário usa legenda externa (pref ligada ou anime auto-liga). */
  subtitleWanted: boolean;
  /** Servidor escolhido p/ o próximo episódio no plano preparado. */
  selectedServerKey?: string | null;
  /** Áudio do servidor escolhido: "dub" | "leg" | "unknown". */
  selectedAudio?: string | null;
}

export interface NextEpisodePrefetchDecision {
  subtitle: boolean;
  image: boolean;
}

export function decideNextEpisodePrefetch(
  input: NextEpisodePrefetchInput,
): NextEpisodePrefetchDecision {
  const none = { subtitle: false, image: false };
  if (!input.sourcePrepared || input.downloaded) return none;
  if (input.online === false || input.visible === false) return none;
  const slow =
    input.saveData === true ||
    input.effectiveType === "2g" ||
    input.effectiveType === "slow-2g";
  if (slow) return none;
  const ownSubtitle = serverProvidesOwnSubtitle({
    serverKey: input.selectedServerKey,
    audio: input.selectedAudio,
  });
  const legAuto = String(input.selectedAudio || "").trim().toLowerCase() === "leg";
  return {
    subtitle: (input.subtitleWanted || legAuto) && !ownSubtitle,
    image: true,
  };
}

/** Áudio a partir do audioPriority dos hints (0 dub, 2 leg, resto ?). */
export function audioFromPriority(
  audioPriority: number | null | undefined,
): "dub" | "leg" | "unknown" {
  if (audioPriority === 0) return "dub";
  if (audioPriority === 2) return "leg";
  return "unknown";
}

// ── Foto grande da cobertura ─────────────────────────────────────────
// Aquece o cache HTTP com a URL exata da cobertura (still w780 ou
// backdrop). Dedupe por URL; descarte (troca manual de servidor/seek
// p/ longe) limpa o dedupe p/ uma próxima preparação poder reaquecer.

const prefetchedImages = new Set<string>();
const MAX_PREFETCHED_IMAGES = 12;

export function prefetchTransitionImage(url: string | null | undefined): boolean {
  const clean = String(url || "").trim();
  if (!clean || prefetchedImages.has(clean)) return false;
  if (typeof Image === "undefined") return false;
  if (prefetchedImages.size >= MAX_PREFETCHED_IMAGES) {
    const oldest = prefetchedImages.values().next().value;
    if (oldest) prefetchedImages.delete(oldest);
  }
  prefetchedImages.add(clean);
  try {
    const img = new Image();
    img.decoding = "async";
    // fetchPriority baixa: nunca disputa banda com o vídeo atual.
    (img as any).fetchPriority = "low";
    img.src = clean;
    // decode() força baixar+decodificar já; falha é silenciosa (a
    // cobertura mantém a cadeia de fallback de imagens).
    img.decode?.().catch(() => undefined);
  } catch {
    return false;
  }
  return true;
}

export function clearTransitionImagePrefetch(url?: string | null): void {
  if (url) prefetchedImages.delete(String(url).trim());
  else prefetchedImages.clear();
}

export function hasPrefetchedTransitionImage(url: string | null | undefined): boolean {
  return prefetchedImages.has(String(url || "").trim());
}
