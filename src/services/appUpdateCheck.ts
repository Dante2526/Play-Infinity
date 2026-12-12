/**
 * Detecção de deploy novo para sessões longas (SPA aberta / WebView do
 * Capacitor retomado do segundo plano nunca recarrega o index.html, então
 * sem isto o aparelho fica no bundle antigo indefinidamente — foi o caso
 * do painel do Byte exibindo a UI anterior após o deploy).
 *
 * O sinal é o campo `release` de GET /api/health (APP_RELEASE_ID da
 * release em produção). A primeira leitura vira a linha de base; uma
 * release diferente só é CONFIRMADA após duas leituras seguidas iguais,
 * porque durante o deploy em cluster as instâncias podem alternar entre
 * release velha e nova por alguns segundos.
 */

export interface ReleaseWatchState {
  /** Release do bundle em execução (primeira leitura válida). */
  baseline: string | null;
  /** Release diferente vista uma vez, aguardando confirmação. */
  candidate: string | null;
  /** Release nova confirmada (duas leituras seguidas). */
  confirmed: string | null;
}

export const INITIAL_RELEASE_WATCH: ReleaseWatchState = {
  baseline: null,
  candidate: null,
  confirmed: null,
};

/** Releases que não representam deploy de produção. */
function isIgnorableRelease(release: unknown): boolean {
  return (
    typeof release !== "string" ||
    release.trim() === "" ||
    release === "development" ||
    release === "legacy"
  );
}

export function advanceReleaseWatch(
  state: ReleaseWatchState,
  release: unknown
): ReleaseWatchState {
  if (isIgnorableRelease(release)) return state;
  const current = release as string;
  if (!state.baseline) {
    return { baseline: current, candidate: null, confirmed: null };
  }
  if (current === state.baseline) {
    // Voltou à release em execução (alternância do cluster): descarta a
    // candidatura, mas mantém uma confirmação já feita.
    return state.candidate ? { ...state, candidate: null } : state;
  }
  if (state.confirmed === current) return state;
  if (state.candidate === current) {
    return { ...state, candidate: null, confirmed: current };
  }
  return { ...state, candidate: current };
}

/** Lê a release em produção; null em qualquer falha (rede fora etc.). */
export async function fetchServerRelease(): Promise<string | null> {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return typeof data?.release === "string" ? data.release : null;
  } catch {
    return null;
  }
}
