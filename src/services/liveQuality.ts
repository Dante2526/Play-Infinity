// Qualidade adaptativa/manual do player ao vivo (frente B).
// Puro/testável: níveis do hls.js entram como dados, storage por parâmetro.
//
// Regras:
// - Troca manual usa hls.nextLevel (próximo fragmento, sem flush/tela
//   preta); NUNCA currentLevel (flush imediato do buffer).
// - Preferência é ALTURA (ex.: 720), não índice: índice muda por canal.
//   Qualidade preferida indisponível no canal => maior altura <=
//   preferência (não estoura o teto que o usuário escolheu); se todas
//   forem maiores, a menor disponível.
// - Nível com codec declarado sem suporte neste aparelho (HEVC/AV1/
//   AC-3 via MSE) não pode ser o teto do ABR: cap no maior nível
//   decodificável. Codec não declarado = desconhecido, não condena.

export const LIVE_QUALITY_PREF_KEY = "playinfinity_live_quality_height_v1";

export interface LiveLevelLike {
  height?: number;
  width?: number;
  bitrate?: number;
  videoCodec?: string;
  audioCodec?: string;
}

export interface LiveQualityOption {
  /** Índice original em hls.levels. */
  index: number;
  height: number;
  bitrate: number;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Opções únicas por altura (maior bitrate da altura), maior primeiro. */
export function liveQualityOptions(levels: readonly LiveLevelLike[]): LiveQualityOption[] {
  const byHeight = new Map<number, LiveQualityOption>();
  levels.forEach((level, index) => {
    const height = Math.round(Number(level?.height) || 0);
    if (height <= 0) return;
    const bitrate = Number(level?.bitrate) || 0;
    const existing = byHeight.get(height);
    if (!existing || bitrate > existing.bitrate) byHeight.set(height, { index, height, bitrate });
  });
  return [...byHeight.values()].sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
}

/**
 * Índice p/ hls.nextLevel a partir da preferência de altura.
 * null (Auto) => -1. Sem níveis com altura => -1 (ABR decide).
 */
export function resolvePreferredLevelIndex(
  levels: readonly LiveLevelLike[],
  preferredHeight: number | null,
): number {
  if (!preferredHeight || preferredHeight <= 0) return -1;
  const options = liveQualityOptions(levels);
  if (!options.length) return -1;
  const atOrBelow = options.filter((o) => o.height <= preferredHeight);
  // options está desc: primeiro <= preferência é o maior que cabe no teto.
  if (atOrBelow.length) return atOrBelow[0].index;
  return options[options.length - 1].index;
}

/** Altura efetivamente usada p/ uma preferência (p/ rótulo honesto). */
export function effectiveQualityHeight(
  levels: readonly LiveLevelLike[],
  preferredHeight: number | null,
): number | null {
  const index = resolvePreferredLevelIndex(levels, preferredHeight);
  if (index < 0) return null;
  const height = Math.round(Number(levels[index]?.height) || 0);
  return height > 0 ? height : null;
}

export function loadLiveQualityPreference(
  storage: StorageLike | null = defaultStorage(),
): number | null {
  try {
    const raw = storage?.getItem(LIVE_QUALITY_PREF_KEY);
    if (!raw || raw === "auto") return null;
    const height = Math.round(Number(raw));
    return Number.isFinite(height) && height >= 144 && height <= 4320 ? height : null;
  } catch {
    return null;
  }
}

export function saveLiveQualityPreference(
  height: number | null,
  storage: StorageLike | null = defaultStorage(),
): number | null {
  const normalized =
    height && Number.isFinite(height) && height >= 144 && height <= 4320
      ? Math.round(height)
      : null;
  try {
    storage?.setItem(LIVE_QUALITY_PREF_KEY, normalized ? String(normalized) : "auto");
  } catch { /* TV sem storage: preferência só não persiste */ }
  return normalized;
}

/**
 * Estimativa inicial do ABR (bps). Sem sinal de rede, 2.5 Mbps: o
 * default antigo de 1.5 Mbps prendia o início em qualidade baixa e o
 * EWMA demorava a subir. Com downlink declarado, usa 70% dele com
 * piso/teto — nunca acima do que a rede declarou.
 */
export function initialAbrEstimateBps(downlinkMbps?: number | null): number {
  const downlink = Number(downlinkMbps);
  if (Number.isFinite(downlink) && downlink > 0) {
    return Math.round(Math.min(8_000_000, Math.max(800_000, downlink * 1_000_000 * 0.7)));
  }
  return 2_500_000;
}

export interface PlayableLevelVerdict {
  /** Maior índice decodificável p/ hls.autoLevelCapping; -1 = sem cap. */
  capIndex: number;
  /** Vídeo sem suporte em TODOS os níveis: trocar de servidor.
   *  Áudio sozinho não entra aqui — o fluxo AC-3 existente troca de
   *  servidor ou toca mudo com aviso, sem matar o vídeo. */
  allUnsupported: boolean;
  /** Codecs declarados sem suporte (p/ mensagem verdadeira). */
  unsupportedCodecs: string[];
}

/**
 * Veredito de codec por nível. canDecode recebe o codec declarado
 * ("hvc1.1.6...", "ac-3", "mp4a.40.2") e o tipo; retorno null =
 * desconhecido/sem como testar (não condena o nível).
 */
export function playableLevelVerdict(
  levels: readonly LiveLevelLike[],
  canDecode: (codec: string, kind: "video" | "audio") => boolean | null,
): PlayableLevelVerdict {
  const unsupported = new Set<string>();
  let highestPlayable = -1;
  let anyDeclared = false;
  let anyPlayableOrUnknown = false;
  let anyVideoPlayableOrUnknown = false;

  levels.forEach((level, index) => {
    let levelUnsupported = false;
    let levelVideoUnsupported = false;
    const checks: Array<[string | undefined, "video" | "audio"]> = [
      [level?.videoCodec, "video"],
      [level?.audioCodec, "audio"],
    ];
    for (const [declared, kind] of checks) {
      if (!declared) continue;
      for (const codec of String(declared).split(",").map((c) => c.trim()).filter(Boolean)) {
        anyDeclared = true;
        if (canDecode(codec, kind) === false) {
          levelUnsupported = true;
          if (kind === "video") levelVideoUnsupported = true;
          unsupported.add(codec);
        }
      }
    }
    if (!levelVideoUnsupported) anyVideoPlayableOrUnknown = true;
    if (!levelUnsupported) {
      anyPlayableOrUnknown = true;
      if (index > highestPlayable) highestPlayable = index;
    }
  });

  if (!levels.length || !anyDeclared || unsupported.size === 0) {
    return { capIndex: -1, allUnsupported: false, unsupportedCodecs: [] };
  }
  if (!anyVideoPlayableOrUnknown) {
    return { capIndex: -1, allUnsupported: true, unsupportedCodecs: [...unsupported] };
  }
  if (!anyPlayableOrUnknown) {
    // Só o áudio é indecodificável em tudo: sem cap útil, quem decide
    // é o fluxo AC-3 do modal (troca de servidor ou mudo com aviso).
    return { capIndex: -1, allUnsupported: false, unsupportedCodecs: [...unsupported] };
  }
  // Cap só quando o topo é indecodificável; nível ruim no meio da
  // escada com topo bom não é resolvível por cap (codec costuma ser
  // uniforme por escada; HEVC no topo + AVC embaixo é o caso real).
  const capIndex = highestPlayable < levels.length - 1 ? highestPlayable : -1;
  return { capIndex, allUnsupported: false, unsupportedCodecs: [...unsupported] };
}

/** Rótulo honesto: Auto mostra a altura atual; manual, só a altura. */
export function liveQualityLabel(input: {
  preferredHeight: number | null;
  currentHeight?: number | null;
  maxHeight?: number | null;
}): string {
  const current = input.currentHeight && input.currentHeight > 0 ? `${Math.round(input.currentHeight)}p` : null;
  if (input.preferredHeight) return current ?? `${input.preferredHeight}p`;
  if (current) return `Auto · ${current}`;
  if (input.maxHeight && input.maxHeight > 0) return `Auto (até ${Math.round(input.maxHeight)}p)`;
  return "Auto";
}
