/**
 * Lógica pura do motor de legendas externas: contexto do servidor
 * (hardsub/embutida), correção de drift por fps, offset por servidor e
 * escolha de alternativa pela duração real do stream.
 * Sem React/DOM — testável em Node puro (tests/subtitle-helpers.test.cjs).
 */

export interface SubtitleAlternative {
  url: string;
  label: string;
  /** Fonte da legenda: "opensubtitles-v3" | "subtitlecat" (quando conhecida). */
  source?: string;
  /** Língua REAL da faixa ("pt-BR" | "pt-PT" | "pt"); ausente = não provada.
   *  Nunca presumir PT-BR: pt-PT rotulado PT-BR é estado falso (item 40). */
  lang?: string;
  /** Release de origem: "WEB-DL", "HDTV", "BluRay"... (quando conhecido). */
  release?: string;
  /** fps da legenda x1000 (23976, 24000, 25000) quando conhecido. */
  fpsMilli?: number;
  /** Forçada (só placas/músicas): sinalizada, nunca principal havendo completa. */
  forced?: boolean;
  /** Parcial (cobertura curta): idem — completa vence na escolha automática. */
  partial?: boolean;
  /** Fim do último cue (s): proxy da duração para a qual a legenda foi sincronizada. */
  lastCueEndSec?: number;
  cueCount?: number;
}

/** Faixa completa = nem forçada nem parcial (o que a escolha automática prefere). */
export function isCompleteSubtitleAlternative(
  alternative: Pick<SubtitleAlternative, "forced" | "partial"> | null | undefined,
): boolean {
  return Boolean(alternative) && alternative!.forced !== true && alternative!.partial !== true;
}

/**
 * Índice da alternativa que a escolha AUTOMÁTICA deve usar: a primeira
 * completa; forçada/parcial só quando é tudo o que existe (e aí o
 * rótulo dela sinaliza). O servidor já ordena assim, mas cache antigo/
 * coleta parcial pode devolver forced na frente — o cliente não promove.
 */
export function pickPreferredSubtitleAlternativeIndex(
  alternatives: readonly Pick<SubtitleAlternative, "forced" | "partial">[],
): number {
  if (!alternatives.length) return 0;
  const complete = alternatives.findIndex((alt) => isCompleteSubtitleAlternative(alt));
  return complete >= 0 ? complete : 0;
}

/** Rótulo honesto da língua: só afirma a variante provada. */
export function subtitleLangLabel(lang: string | null | undefined): string | null {
  const clean = String(lang || "").trim().toLowerCase().replace("_", "-");
  if (!clean) return null;
  if (clean === "pt-br" || clean === "pob") return "PT-BR";
  if (clean === "pt-pt") return "PT-PT";
  if (clean === "pt" || clean === "por" || clean === "portuguese") return "Português";
  return clean.toUpperCase();
}

/**
 * Sufixo da versão da legenda (hash curto do rótulo): identidade da
 * sincronia p/ offset/escala. Compartilhado entre player (useSubtitleCues)
 * e download (offset guardado junto do VTT offline precisa da MESMA chave).
 */
export function subtitleVersionSuffix(versionKey: string | null | undefined): string {
  if (!versionKey) return "";
  let hash = 0;
  for (let i = 0; i < versionKey.length; i++) {
    hash = ((hash << 5) - hash + versionKey.charCodeAt(i)) | 0;
  }
  return `_v${(hash >>> 0).toString(36)}`;
}

/**
 * Patch do toggle "Legendas ativadas" das Configurações (item 28):
 * o player só trata `subtitleEnabled` como preferência explícita
 * quando há `subtitleLanguage` (sem ele, é o default e o auto de
 * anime manda) — gravar só o booleano deixava o toggle inerte nos
 * dois sentidos. Preserva a versão preferida já escolhida no player;
 * sem nenhuma, carimba o rótulo genérico que o lookup usa.
 */
export function subtitleSettingsPatch(
  next: boolean,
  currentLanguage: string | null | undefined,
): { subtitleEnabled: boolean; subtitleLanguage: string } {
  return {
    subtitleEnabled: next,
    subtitleLanguage: currentLanguage || "Legenda PT-BR",
  };
}

/**
 * Índice da alternativa protegida (escolha manual ou versão preferida
 * restaurada) numa lista nova do mesmo título (refresh/re-busca):
 * a escolha não some porque a lista foi refeita. -1 = não está mais lá.
 */
export function resolveProtectedSubtitleIndex(
  alternatives: readonly Pick<SubtitleAlternative, "label">[],
  protectedLabel: string | null | undefined,
): number {
  if (!protectedLabel) return -1;
  return alternatives.findIndex((alt) => alt.label === protectedLabel);
}

export type SubtitleServerAudio = "dub" | "leg" | "unknown" | string | null | undefined;

export interface ServerSubtitleContext {
  serverKey?: string | null;
  /** Áudio confirmado do servidor neste título: dub | leg | unknown. */
  audio?: SubtitleServerAudio;
  /** Faixa embutida conhecida (ex.: subtitle do provedor no anime direto). */
  hasEmbeddedSubtitle?: boolean;
}

/**
 * O servidor já entrega legenda própria (hardsub ou faixa embutida)?
 * - faixa embutida conhecida => sim;
 * - Saimo legendado confirmado => sim (o player dele seleciona a
 *   faixa PT do manifesto);
 * - AnimesDigital/MeusAnimes/anime direto sem dublado confirmado =>
 *   sim (hardsub; desconhecido é conservador: o resolver cai p/
 *   legendado hardsub sem avisar o cliente);
 * - legendado genérico (Byse/MixDrop/StreamTape/etc.) => NÃO: é só
 *   áudio original, sem PT no stream — quem legenda é a externa.
 *   Tratar todo "leg" como legenda própria deixava a versão
 *   legendada sem legenda nenhuma (Near, 2026-12-30).
 */
export function serverProvidesOwnSubtitle(ctx: ServerSubtitleContext): boolean {
  if (ctx.hasEmbeddedSubtitle) return true;
  const audio = String(ctx.audio || "").trim().toLowerCase();
  const key = String(ctx.serverKey || "").trim().toLowerCase();
  if ((key === "srv_anidigital" || key === "srv_meusanimes" || key === "srv_consumet") && audio !== "dub" && audio !== "dublado") {
    return true;
  }
  if (key.startsWith("srv_saimo") && ["leg", "sub", "legendado", "legendada"].includes(audio)) return true;
  return false;
}

export interface SubtitleAutoContext extends ServerSubtitleContext {
  /** Preferência salva do usuário; ausente = sem pref gravada. */
  preferredEnabled?: boolean;
  isAnime?: boolean;
}

/**
 * Legenda externa liga sozinha neste contexto? (Near, 2026-12-30:
 * "a versão legendada já vem com legendas ligadas".)
 * - servidor com legenda própria (hardsub/faixa PT) => não sobrepõe;
 * - áudio legendado confirmado => SIM, mesmo com pref desligada
 *   (áudio original sem legenda é incompreensível; desligar manual
 *   neste contexto continua vencendo na skin);
 * - dublado/desconhecido => respeita a preferência (sem pref, auto
 *   só em anime, como antes) — nunca força no dublado.
 */
export function subtitleAutoEnabled(ctx: SubtitleAutoContext): boolean {
  if (serverProvidesOwnSubtitle(ctx)) return false;
  const audio = String(ctx.audio || "").trim().toLowerCase();
  if (["leg", "sub", "legendado", "legendada"].includes(audio)) return true;
  return ctx.preferredEnabled ?? Boolean(ctx.isAnime);
}

export type ConfirmedServerAudio = "dub" | "leg" | "unknown";

export interface StableActiveAudio {
  /** Titulo/episodio + servidor: troca de contexto zera a trava. */
  key: string;
  audio: ConfirmedServerAudio;
}

/**
 * Audio ativo estavel p/ o auto da legenda: evidencia transitoria
 * some (serversList esvazia no skeleton do seletor, health expira
 * p/ unknown) e o auto piscava leg->unknown->leg, ligando/desligando
 * a legenda no meio do filme. No mesmo titulo+servidor, unknown/nulo
 * nao apaga o ultimo audio CONFIRMADO; audio novo confirmado
 * (dub<->leg) troca na hora; contexto novo comeca unknown.
 */
export function stableActiveAudio(
  previous: StableActiveAudio | null,
  key: string,
  audio: ConfirmedServerAudio | null | undefined,
): StableActiveAudio {
  if (audio === "dub" || audio === "leg") return { key, audio };
  if (previous && previous.key === key) return previous;
  return { key, audio: "unknown" };
}

export interface SubtitlePreferenceSnapshot {
  identity: string;
  preferredEnabled?: boolean;
}

/**
 * Preferência de legenda vale como foto da ABERTURA do título/
 * episódio: ligar/desligar neste episódio persiste p/ o próximo, mas
 * não muda o auto do episódio atual ao trocar de servidor — sem a
 * foto, desligar no servidor dublado gravava pref=false e o servidor
 * legendado (sem legenda própria) abria sem legenda externa; ligar
 * no legendado fazia a externa sobrepor o dublado ao voltar.
 * A escolha manual por contexto de servidor continua vencendo.
 */
export function subtitlePreferenceSnapshot(
  previous: SubtitlePreferenceSnapshot | null,
  identity: string,
  preferredEnabled?: boolean,
): SubtitlePreferenceSnapshot {
  if (previous && previous.identity === identity) return previous;
  return { identity, preferredEnabled };
}

/**
 * Chave da restauração da versão preferida: título entra na chave —
 * só season:episode+rótulos vazava entre séries com o mesmo S:E e os
 * mesmos rótulos ("Legenda PT-BR"), e a versão preferida do título
 * novo nunca era restaurada.
 */
export function subtitleRestoreKey(input: {
  titleIdentity: string;
  labels: readonly string[];
}): string {
  return `${input.titleIdentity}:${input.labels.join("|")}`;
}

/** Modos de correção de ritmo (drift) oferecidos no modal. */
export type SubtitleScaleMode = "auto" | "none" | "25-to-23976" | "24-to-23976";

export const SUBTITLE_SCALE_25_TO_23976 = 23.976 / 25;
export const SUBTITLE_SCALE_24_TO_23976 = 23.976 / 24;

/**
 * Escala aplicada ao tempo do stream antes do lookup nos cues
 * (`lookup = currentTime * scale + offset`). Legenda sincronizada a
 * 25fps num stream 23.976fps: os cues "acabam antes" (drift crescente);
 * escalar por 23.976/25 realinha começo, meio e fim. No modo auto a
 * escala nasce do fps conhecido da legenda (stream VOD padrão 23.976);
 * fps desconhecido/23.976 => sem correção.
 */
export function subtitleScaleForMode(mode: SubtitleScaleMode, fpsMilli?: number | null): number {
  if (mode === "none") return 1;
  if (mode === "25-to-23976") return SUBTITLE_SCALE_25_TO_23976;
  if (mode === "24-to-23976") return SUBTITLE_SCALE_24_TO_23976;
  if (fpsMilli === 25000) return SUBTITLE_SCALE_25_TO_23976;
  if (fpsMilli === 24000) return SUBTITLE_SCALE_24_TO_23976;
  return 1;
}

export function isSubtitleScaleMode(value: unknown): value is SubtitleScaleMode {
  return value === "auto" || value === "none" || value === "25-to-23976" || value === "24-to-23976";
}

/** Teto do offset que propaga p/ a temporada: offset grande é correção
 *  daquele episódio/servidor, não da temporada inteira. */
export const MAX_SEASON_PROPAGATED_OFFSET_SECONDS = 3;

export function shouldPropagateOffsetToSeason(offsetSeconds: number): boolean {
  return Number.isFinite(offsetSeconds)
    && offsetSeconds !== 0
    && Math.abs(offsetSeconds) <= MAX_SEASON_PROPAGATED_OFFSET_SECONDS;
}

/**
 * O que fazer com a chave da temporada ao ajustar o offset do episódio:
 * - pequeno (≠0): propaga;
 * - grande ou zero do EPISÓDIO: só não propaga ("keep") — apagar a
 *   chave destruía o offset aprendido da temporada por um ajuste
 *   local/zerar deste episódio;
 * - "clear" só no reset explícito da temporada.
 */
export function decideSeasonOffsetWrite(
  offsetSeconds: number,
  opts?: { explicitSeasonReset?: boolean },
): "propagate" | "keep" | "clear" {
  if (opts?.explicitSeasonReset) return "clear";
  return shouldPropagateOffsetToSeason(offsetSeconds) ? "propagate" : "keep";
}

/** Offset de temporada restaurável: legado grande (> teto) não volta. */
export function seasonOffsetToRestore(raw: unknown): number | null {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || Math.abs(n) > MAX_SEASON_PROPAGATED_OFFSET_SECONDS) return null;
  return n;
}

export interface SubtitleOffsetKeyInput {
  isSeries: boolean;
  id: string | number;
  season?: number;
  episode?: number;
  /** Sufixo da versão da legenda (hash do rótulo), "" quando ausente. */
  versionSuffix?: string;
  /** Servidor ativo: offset é por servidor (sincronia muda entre eles). */
  serverKey?: string | null;
}

function serverSuffix(serverKey?: string | null): string {
  const clean = String(serverKey || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
  return clean ? `_srv_${clean}` : "";
}

/** Chave do offset do episódio/filme (por versão E por servidor). */
export function subtitleOffsetStorageKey(input: SubtitleOffsetKeyInput): string {
  const version = input.versionSuffix || "";
  const server = serverSuffix(input.serverKey);
  return input.isSeries
    ? `playinfinity_sub_offset_tv_${input.id}_s${input.season || 1}_e${input.episode || 1}${version}${server}`
    : `playinfinity_sub_offset_movie_${input.id}${version}${server}`;
}

/** Chave do offset propagado da temporada (só séries; por versão+servidor). */
export function subtitleSeasonOffsetStorageKey(input: SubtitleOffsetKeyInput): string | null {
  if (!input.isSeries) return null;
  return `playinfinity_sub_offset_tv_${input.id}_s${input.season || 1}${input.versionSuffix || ""}${serverSuffix(input.serverKey)}`;
}

/**
 * Penalidade (s) de uma alternativa frente à duração real do stream.
 * O último cue termina antes dos créditos: divergência dentro da
 * tolerância (créditos) não penaliza; além dela, penaliza o excesso —
 * é a assinatura de legenda 25fps/corte errado (último cue muito cedo)
 * ou de corte estendido (último cue depois do fim do stream).
 * null = sem metadados/duração curta demais p/ julgar.
 */
export function subtitleDurationFitPenalty(
  alternative: Pick<SubtitleAlternative, "lastCueEndSec">,
  durationSec: number,
): number | null {
  const last = Number(alternative?.lastCueEndSec);
  if (!Number.isFinite(last) || last <= 0) return null;
  if (!Number.isFinite(durationSec) || durationSec < 240) return null;
  const diff = durationSec - last;
  if (diff < -30) return Math.abs(diff) + 120;
  const tolerance = Math.max(75, durationSec * 0.035);
  return Math.max(0, diff - tolerance);
}

/** Índices ordenados por encaixe na duração (empate = ordem do servidor). */
export function rankSubtitleAlternativesByDuration(
  alternatives: readonly Pick<SubtitleAlternative, "lastCueEndSec">[],
  durationSec: number,
): number[] {
  return alternatives
    .map((alt, idx) => ({ idx, penalty: subtitleDurationFitPenalty(alt, durationSec) }))
    .sort((a, b) => {
      const pa = a.penalty === null ? Number.POSITIVE_INFINITY : a.penalty;
      const pb = b.penalty === null ? Number.POSITIVE_INFINITY : b.penalty;
      return pa - pb || a.idx - b.idx;
    })
    .map((entry) => entry.idx);
}

/**
 * Alternativa a escolher conhecendo a duração: só troca a atual quando
 * outra encaixa MUITO melhor (>= 45s de penalidade a menos) — diferença
 * pequena não vence idioma/release que o servidor já ordenou.
 */
export function chooseSubtitleAlternativeForDuration(
  alternatives: readonly Pick<SubtitleAlternative, "lastCueEndSec" | "forced" | "partial">[],
  durationSec: number,
  currentIdx: number,
): number {
  if (!alternatives.length) return currentIdx;
  const current = Math.min(Math.max(currentIdx, 0), alternatives.length - 1);
  const currentComplete = isCompleteSubtitleAlternative(alternatives[current]);
  // Forçada/parcial nunca é PROMOVIDA sobre completa pela duração:
  // o último cue de uma forced pode "encaixar" e mesmo assim ela só
  // traduz placas. Candidatas automáticas = completas, se existirem.
  const completeIdx = alternatives
    .map((alt, idx) => ({ alt, idx }))
    .filter(({ alt }) => isCompleteSubtitleAlternative(alt))
    .map(({ idx }) => idx);
  if (!currentComplete && completeIdx.length > 0) {
    // Atual é forced/parcial e há completa: a automática corrige p/
    // a completa de melhor encaixe (sem metadados, a primeira completa).
    const ranked = rankSubtitleAlternativesByDuration(
      completeIdx.map((idx) => alternatives[idx]), durationSec);
    return completeIdx[ranked[0]] ?? completeIdx[0];
  }
  const currentPenalty = subtitleDurationFitPenalty(alternatives[current], durationSec);
  if (currentPenalty === null) return current;
  const candidates = completeIdx.length > 0 ? completeIdx : alternatives.map((_, idx) => idx);
  const ranked = rankSubtitleAlternativesByDuration(
    candidates.map((idx) => alternatives[idx]), durationSec);
  const bestIdx = candidates[ranked[0]] ?? current;
  const bestPenalty = subtitleDurationFitPenalty(alternatives[bestIdx], durationSec);
  if (bestPenalty === null) return current;
  return currentPenalty - bestPenalty >= 45 ? bestIdx : current;
}

/** Rótulo real da alternativa a partir dos metadados (fallback do cliente
 *  quando o servidor só mandou "Versão N"). */
export function formatSubtitleAlternativeLabel(
  alternative: Partial<SubtitleAlternative>,
  index: number,
): string {
  const label = String(alternative.label || "").trim();
  const langLabel = subtitleLangLabel(alternative.lang);
  const completeness = alternative.forced
    ? "Forçada/parcial"
    : alternative.partial
      ? "Parcial"
      : null;
  const parts: string[] = [];
  if (langLabel) parts.push(langLabel);
  if (alternative.source === "opensubtitles-v3") parts.push("OpenSubtitles");
  else if (alternative.source === "subtitlecat") parts.push("SubtitleCat");
  if (alternative.release) parts.push(alternative.release);
  if (alternative.fpsMilli) {
    parts.push(`${(alternative.fpsMilli / 1000).toString().replace(".", ",")}fps`);
  }
  if (completeness) parts.push(completeness);
  const generic = !label || /^vers[aã]o\s+\d+$/i.test(label);
  if (generic) {
    return parts.length ? parts.join(" • ") : label || `Versão ${index + 1}`;
  }
  // Rótulo do servidor que contradiz a língua provada (pt-PT chamado
  // de PT-BR) ou esconde forced/parcial: reconstrói dos metadados —
  // verdade na interface vence o texto que veio.
  const labelLangConflict = langLabel !== null &&
    ((langLabel !== "PT-BR" && /pt-?br/i.test(label)) ||
      (langLabel !== "PT-PT" && /pt-?pt/i.test(label)));
  const labelHidesCompleteness = completeness !== null &&
    !/for[çc]ada|parcial/i.test(label);
  if ((labelLangConflict || labelHidesCompleteness) && parts.length) {
    return parts.join(" • ");
  }
  return label;
}

/**
 * Normaliza uma alternativa crua do /api/subtitles (item 30/31):
 * repassa lang/forced/partial provados pelo servidor — descartar
 * aqui fazia forced virar principal em silêncio e pt-PT virar PT-BR.
 * null = sem URL utilizável.
 */
export function normalizeSubtitleAlternative(
  raw: any,
  index: number,
  resolveUrl: (url: string) => string,
): SubtitleAlternative | null {
  if (!raw || typeof raw.url !== "string" || !raw.url) return null;
  const alt: SubtitleAlternative = {
    url: resolveUrl(raw.url),
    label: String(raw.label || ""),
    ...(typeof raw.source === "string" && raw.source ? { source: raw.source } : {}),
    ...(typeof raw.lang === "string" && raw.lang ? { lang: raw.lang } : {}),
    ...(typeof raw.release === "string" && raw.release ? { release: raw.release } : {}),
    ...(typeof raw.fpsMilli === "number" && raw.fpsMilli > 0 ? { fpsMilli: raw.fpsMilli } : {}),
    ...(raw.forced === true ? { forced: true } : {}),
    ...(raw.partial === true ? { partial: true } : {}),
    ...(typeof raw.lastCueEndSec === "number" ? { lastCueEndSec: raw.lastCueEndSec } : {}),
    ...(typeof raw.cueCount === "number" ? { cueCount: raw.cueCount } : {}),
  };
  alt.label = formatSubtitleAlternativeLabel(alt, index);
  return alt;
}
