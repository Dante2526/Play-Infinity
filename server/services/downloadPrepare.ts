import { createHash, randomBytes } from "node:crypto";
import { createSharedFileCache } from "./sharedFileCache";

/**
 * Preparo do download (Frisco King, 2026-12-29): a sonda do aparelho
 * morria em 0% mesmo com cópias vivas — o pré-headers (pool + token +
 * peek) disputava com o caminho aparelho↔nginx e resetava sem status.
 * Ajuste de timeout não fechou; a solução estrutural é separar as
 * fases: o cliente pede POST /api/download-prepare, o servidor aquece
 * a cópia em background (loopback na própria rota /api/download com
 * Range bytes=0-0, exercitando pool/token/peek reais e populando os
 * caches compartilhados), o cliente faz polling curto do estado e só
 * abre o fetch de bytes quando "ready". Prepare falhou/expirou =
 * fallback honesto pro caminho direto atual (nunca pior que hoje).
 *
 * Estado em cache compartilhado entre workers PM2 (polling pode cair
 * no outro worker). Nenhum ticket/URL/uid no estado nem na telemetria:
 * só provedor, etapa, status HTTP e tempo.
 */

export type DownloadPrepareState = "preparing" | "ready" | "failed";

export interface DownloadPrepareEntry {
  state: DownloadPrepareState;
  provider: string;
  status: number;
  ms: number;
  at: number;
}

/** Pronto vale 3min (caches aquecidos); preparando expira junto. */
export const DOWNLOAD_PREPARE_TTL_MS = 3 * 60 * 1000;
/** Aquecimento em background tem teto próprio, fora do socket do cliente. */
export const DOWNLOAD_PREPARE_WARM_TIMEOUT_MS = 90_000;

const isEntry = (value: unknown): value is DownloadPrepareEntry => {
  const v = value as DownloadPrepareEntry | null;
  return !!v && typeof v === "object" &&
    (v.state === "preparing" || v.state === "ready" || v.state === "failed") &&
    typeof v.provider === "string" && typeof v.at === "number";
};

const store = createSharedFileCache<DownloadPrepareEntry | string>({
  name: "download-prepare-cache.json",
  maxEntries: 500,
  validate: (value): value is DownloadPrepareEntry | string =>
    typeof value === "string" || isEntry(value),
});

const hashKey = (raw: string) => createHash("sha256").update(raw).digest("hex").slice(0, 32);

/**
 * Telemetria mínima do download: uma linha JSON por evento no log do
 * servidor (pm2 logs), sem PII/token/URL/fileId — só o que fecha
 * diagnóstico: provedor, etapa, status e tempo.
 */
export function logDownloadTelemetry(event: {
  provider: string;
  stage: string;
  status: number;
  ms: number;
  attempt?: number;
}): void {
  const safe = {
    provider: String(event.provider || "unknown").slice(0, 24),
    stage: String(event.stage || "download").slice(0, 32),
    status: Number(event.status) || 0,
    ms: Math.max(0, Math.round(Number(event.ms) || 0)),
    ...(event.attempt !== undefined ? { attempt: Number(event.attempt) || 0 } : {}),
  };
  console.log(`[download-telemetry] ${JSON.stringify(safe)}`);
}

export function downloadProviderOf(rawTarget: string): string {
  if (rawTarget.startsWith("streamtape:")) return "streamtape";
  if (rawTarget.startsWith("saimo:")) return "saimo";
  return "mixdrop";
}

/**
 * Cria (ou reusa, dedupe por uid+alvo) um preparo e dispara o
 * aquecimento em background. Dois downloads do mesmo título/episódio
 * compartilham o preparo; episódios diferentes têm alvos diferentes.
 */
export function startDownloadPrepare(input: {
  uid: string;
  claimId: string;
  provider: string;
  warm: () => Promise<number>;
}): { prepareId: string; state: DownloadPrepareState } {
  const dedupeKey = "d:" + hashKey(`${input.uid}:${input.claimId}`);
  const existingId = store.get(dedupeKey);
  if (typeof existingId === "string") {
    const existing = store.get("p:" + existingId);
    if (isEntry(existing) && existing.state !== "failed") {
      return { prepareId: existingId, state: existing.state };
    }
  }
  const prepareId = randomBytes(24).toString("base64url");
  const startedAt = Date.now();
  store.set("p:" + prepareId, {
    state: "preparing", provider: input.provider, status: 0, ms: 0, at: startedAt,
  }, startedAt + DOWNLOAD_PREPARE_TTL_MS);
  store.set(dedupeKey, prepareId, startedAt + DOWNLOAD_PREPARE_TTL_MS);
  logDownloadTelemetry({ provider: input.provider, stage: "prepare-start", status: 0, ms: 0 });
  void (async () => {
    let status = 0;
    try {
      status = await input.warm();
    } catch {
      status = 0;
    }
    const ms = Date.now() - startedAt;
    const ready = status === 200 || status === 206;
    store.set("p:" + prepareId, {
      state: ready ? "ready" : "failed",
      provider: input.provider, status, ms, at: Date.now(),
    }, Date.now() + DOWNLOAD_PREPARE_TTL_MS);
    logDownloadTelemetry({
      provider: input.provider,
      stage: ready ? "prepare-ready" : "prepare-failed",
      status, ms,
    });
  })();
  return { prepareId, state: "preparing" };
}

export function getDownloadPrepare(prepareId: string): DownloadPrepareEntry | null {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(prepareId || ""))) return null;
  const entry = store.get("p:" + prepareId);
  return isEntry(entry) ? entry : null;
}
