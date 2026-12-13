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
