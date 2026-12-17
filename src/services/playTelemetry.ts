import { getApiBaseUrl } from "../utils/apiBaseUrl";
import type { PlayTelemetryEvent } from "./playTelemetryShared";

export { createPlayTelemetrySession } from "./playTelemetryShared";
export type { PlayTelemetryEvent, PlayTelemetrySession } from "./playTelemetryShared";

/**
 * Envia UM evento agregado de play (sucesso/falha + servidor + faixa de
 * tempo). Sem título, id, usuário ou posição — ver playTelemetryShared.
 * Fire-and-forget com keepalive: nunca bloqueia nem quebra o player, e
 * offline simplesmente descarta (telemetria não vale fila/retry).
 */
export function sendPlayTelemetry(event: PlayTelemetryEvent): void {
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    fetch(`${getApiBaseUrl()}/api/play-telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    /* telemetria nunca quebra o player */
  }
}

/**
 * Envia UM evento agregado de troca de episódio (faixa de tempo,
 * servidor, preparado ou não, desfecho). Sem título, id, usuário ou
 * posição — a normalização no servidor descarta qualquer campo extra.
 * Mesmo canal/teto do play-telemetry; fire-and-forget com keepalive.
 */
export function sendTransitionTelemetry(detail: {
  server: string;
  transitionBucket: string;
  outcome: string;
  prepared: boolean;
}): void {
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    fetch(`${getApiBaseUrl()}/api/play-telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "transition",
        server: detail.server,
        bucket: detail.transitionBucket,
        prepared: detail.prepared === true,
        outcome: detail.outcome,
      }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    /* telemetria nunca quebra o player */
  }
}
