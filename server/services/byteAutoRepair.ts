// Robô Byte — auto-reparo de provedor/fonte degradado (2026-12-29).
//
// Casos que motivaram: Vizer trocou de domínio e o monitor só avisava;
// OxeAnimes morreu no host pelado (fetch failed) com o www vivo; Saimo
// ficou SEM PROVA porque o título de prova estava lento e a sonda era
// curta; Lulu morreu na origem (521) sem cura possível. A regra do Near:
// o Byte tenta sozinho, em runtime e sem deploy, as curas seguras já
// provadas — e só alerta quando nada curar, com a causa nomeada.
//
// Guardas invioláveis:
// - Sucessor de domínio só da mesma família (mesmo rótulo registrável,
//   TLD diferente), https, sem credencial/porta exótica, fora da
//   blacklist, nunca IP/localhost/nosso domínio — e só é adotado depois
//   de prova forte de quem chama (catálogo/mídia reais; parked,
//   challenge e login nunca passam na prova).
// - Verde nunca é inventado aqui: a escada só devolve "curado" quando a
//   verificação de quem chama prova de novo (mídia verificada, lista
//   real). Sem prova, o estado continua âmbar/vermelho com causa.
// - Limite de tentativas por escada + cooldown por alvo: provedor morto
//   não vira martelo no upstream nem loop de re-sonda.
// - Cada tentativa e cada cura são logadas ([byte-auto-repair]).
import { isServerBlacklisted } from "../../src/data/serverBlacklist";

export type ByteRepairKind =
  | "dominio-sucessor"
  | "host-alternado"
  | "titulo-prova"
  | "orcamento-sonda"
  | "re-sonda";

export interface ByteRepairStep {
  kind: ByteRepairKind;
  /** Tenta a cura e VERIFICA de novo. true só com prova fresca. */
  run: () => Promise<boolean>;
}

export interface ByteRepairOutcome {
  cured: boolean;
  curedBy: ByteRepairKind | null;
  attempts: Array<{ kind: ByteRepairKind; ok: boolean }>;
  /** true quando o cooldown barrou a escada (alvo já falhou há pouco). */
  cooledDown: boolean;
}

const MAX_STEPS = 4;
const COOLDOWN_MS = 5 * 60 * 1000;
const lastFailureAt = new Map<string, number>();
const cureLog: Array<{ target: string; kind: ByteRepairKind; at: number }> = [];

export function getByteCureLog(): ReadonlyArray<{ target: string; kind: ByteRepairKind; at: number }> {
  return cureLog;
}

/** Só pra teste: zera cooldown/log entre simulações. */
export function resetByteAutoRepairState(): void {
  lastFailureAt.clear();
  cureLog.length = 0;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Roda a escada de curas em ordem, parando na primeira que provar.
 * Backoff curto entre tentativas; teto de passos; cooldown por alvo
 * depois de uma escada inteira sem curar (alerta, não martelo).
 */
export async function runByteRepairLadder(
  target: string,
  steps: ByteRepairStep[],
  options: { backoffMs?: number; cooldownMs?: number; now?: () => number } = {},
): Promise<ByteRepairOutcome> {
  const now = options.now || Date.now;
  const cooldownMs = options.cooldownMs ?? COOLDOWN_MS;
  const failedAt = lastFailureAt.get(target) || 0;
  if (failedAt && now() - failedAt < cooldownMs) {
    return { cured: false, curedBy: null, attempts: [], cooledDown: true };
  }
  const attempts: ByteRepairOutcome["attempts"] = [];
  for (const step of steps.slice(0, MAX_STEPS)) {
    let ok = false;
    try {
      ok = await step.run();
    } catch {
      ok = false;
    }
    attempts.push({ kind: step.kind, ok });
    console.log(`[byte-auto-repair] ${target} ${step.kind} -> ${ok ? "curado (prova fresca)" : "sem cura"}`);
    if (ok) {
      lastFailureAt.delete(target);
      cureLog.push({ target, kind: step.kind, at: now() });
      if (cureLog.length > 100) cureLog.shift();
      return { cured: true, curedBy: step.kind, attempts, cooledDown: false };
    }
    if (options.backoffMs) await sleep(options.backoffMs);
  }
  lastFailureAt.set(target, now());
  return { cured: false, curedBy: null, attempts, cooledDown: false };
}

/** Mesmo host com/sem www (mesma raiz). Null quando não alterna. */
export function alternateWwwUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.hostname = url.hostname.startsWith("www.")
      ? url.hostname.slice(4)
      : `www.${url.hostname}`;
    return url.toString();
  } catch {
    return null;
  }
}

const COMPOUND_SUFFIXES = new Set([
  "com.br", "net.br", "org.br", "gov.br", "edu.br", "mil.br",
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au",
  "co.jp", "co.kr", "com.mx", "com.ar", "com.co", "co.nz", "com.tr",
]);

/**
 * Rótulo registrável estrito: host (sem www) tem que ser exatamente
 * <label>.<tld> ou <label>.<sufixo composto conhecido>. Subdomínio
 * sobre domínio de terceiro (oxeanimes.evil.com,
 * oxeanimes.127.0.0.1.nip.io) NÃO é família — era bypass anti-SSRF
 * com adoção persistente (auditoria v1.5.198).
 */
function familyLabel(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  const labels = host.split(".").filter(Boolean);
  if (labels.length === 2) return labels[0];
  if (labels.length === 3 && COMPOUND_SUFFIXES.has(labels.slice(1).join("."))) return labels[0];
  return "";
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":");
}

/**
 * Candidato a sucessor é da mesma família do domínio atual? Mesmo
 * rótulo registrável (vizer.futbol -> vizer.loan, oxeanimes.com.br ->
 * oxeanimes.net, mangalivre.to -> mangalivre.lat), https, sem
 * credencial, porta só 443, fora da blacklist, nunca IP/localhost/
 * nosso domínio. Isto NÃO adota nada: só autoriza contactar pra prova
 * forte de quem chama. Fora da família nunca é contactado (anti-SSRF).
 */
export function isSameFamilySuccessor(currentRaw: string, candidateRaw: string): boolean {
  try {
    const current = new URL(currentRaw);
    const candidate = new URL(candidateRaw, current);
    if (candidate.protocol !== "https:") return false;
    if (candidate.username || candidate.password) return false;
    if (candidate.port && candidate.port !== "443") return false;
    const host = candidate.hostname.toLowerCase().replace(/\.$/, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      isIpLiteral(host) ||
      host === "play-infinity.stream" ||
      host.endsWith(".play-infinity.stream") ||
      isServerBlacklisted(host)
    ) {
      return false;
    }
    const label = familyLabel(current.hostname);
    return !!label && label.length >= 4 && familyLabel(host) === label && host !== current.hostname.toLowerCase();
  } catch {
    return false;
  }
}

/** Título de página que denuncia parked/challenge/login — nunca prova. */
export const BYTE_BLOCKED_TITLE =
  /<title[^>]*>[^<]*(?:just a moment|access denied|attention required|sign in|log in|domain for sale|parked|comprar este dominio)/i;

/**
 * Orçamento de sonda escalado com teto seguro: dobra a cada tentativa
 * sem passar do teto (sonda curta demais cortava mídia a caminho;
 * sonda infinita pendura o painel).
 */
export function escalateProbeBudget(baseMs: number, attempt: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
}

/**
 * Ordem de títulos de prova: o último que provou vai primeiro (título
 * lento/morto não pinta o card amarelo pra sempre), resto na ordem.
 */
export function orderProofTitles<T extends { label: string }>(
  titles: T[],
  lastGoodLabel: string | null | undefined,
): T[] {
  if (!lastGoodLabel) return [...titles];
  const good = titles.filter((t) => t.label === lastGoodLabel);
  return good.length ? [...good, ...titles.filter((t) => t.label !== lastGoodLabel)] : [...titles];
}
