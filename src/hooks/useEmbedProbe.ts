import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { embedProbeStatusFromResult, type EmbedProbeStatus, type LiveChannel } from '../data/liveChannels';

// Probe de vida dos servidores embed + auto-troca quando o embed atual está
// morto. O estado embedStatus continua no LivePlayerModal (switchToNextServer
// lê dele); este hook é dono apenas dos dois efeitos, na mesma ordem.
// Extraído de LivePlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

export type EmbedServerStatus = EmbedProbeStatus;

/**
 * Deadline de cada probe: sem teto, um /api/embed-probe pendurado
 * deixava o servidor em 'probing' para sempre (menu sem veredito e
 * auto-troca de embed morto nunca disparava). Estourou = 'unknown'
 * (nunca 'dead': timeout não prova morte) e o fetch é abortado.
 */
export const EMBED_PROBE_TIMEOUT_MS = 8000;

interface UseEmbedProbeOptions {
  channelId: string;
  servers: LiveChannel['servers'];
  proxyBase: string;
  currentServer: LiveChannel['servers'][number] | undefined;
  selectedServerIndex: number;
  embedStatus: Record<number, EmbedServerStatus>;
  setEmbedStatus: Dispatch<SetStateAction<Record<number, EmbedServerStatus>>>;
  failedServersRef: MutableRefObject<Set<number>>;
  showServerNotice: (message: string, ms?: number, onEmbed?: boolean) => void;
  switchToNextServer: (reason?: string) => void;
  /**
   * Índice que o usuário escolheu MANUALMENTE mesmo marcado 'dead'
   * ("tentando mesmo assim"): a auto-troca não desfaz a escolha dele
   * na hora. Limpo ao trocar de canal/servidor manualmente.
   */
  manualOverrideIndexRef?: MutableRefObject<number | null>;
  /** Cast ativo barra a auto-troca; ao encerrar, o efeito reavalia. */
  castActive?: boolean;
}

export function useEmbedProbe({
  channelId,
  servers,
  proxyBase,
  currentServer,
  selectedServerIndex,
  embedStatus,
  setEmbedStatus,
  failedServersRef,
  showServerNotice,
  switchToNextServer,
  manualOverrideIndexRef,
  castActive,
}: UseEmbedProbeOptions) {
  // ─────────────────────────────────────────────────────────────────────────
  // Probe de vida dos servidores embed — dispara em paralelo quando o canal
  // muda. Reusa o cache 5min do proxy sanitizador server-side.
  // ─────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (servers.length === 0) return;
    const embedIndices: number[] = [];
    servers.forEach((s, idx) => { if (s.isEmbed && s.url) embedIndices.push(idx); });
    if (embedIndices.length === 0) {
      setEmbedStatus({});
      return;
    }

    // Reset do mapa ao trocar de canal.
    const initial: Record<number, EmbedServerStatus> = {};
    embedIndices.forEach((idx) => { initial[idx] = 'probing'; });
    setEmbedStatus(initial);

    let cancelled = false;
    const controllers: AbortController[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    embedIndices.forEach((idx) => {
      const url = servers[idx].url as string;
      const probeUrl = `${proxyBase}/api/embed-probe?url=${encodeURIComponent(url)}`;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) controllers.push(controller);
      let settled = false;
      const settle = (status: EmbedServerStatus) => {
        if (settled) return;
        settled = true;
        if (cancelled) return;
        setEmbedStatus((prev) => ({ ...prev, [idx]: status }));
      };
      // Watchdog do deadline: vale mesmo se o fetch ignorar o abort
      // (resposta tardia depois do teto não sobrescreve o unknown).
      timers.push(setTimeout(() => {
        try { controller?.abort(); } catch { /* abort best-effort */ }
        settle('unknown');
      }, EMBED_PROBE_TIMEOUT_MS));
      fetch(probeUrl, {
        headers: { accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      })
        .then(async (r) => ({ ok: r.ok, data: await r.json().catch(() => null) }))
        .then(({ ok, data }) => {
          // Só alive===false válido é dead; probe falho é unknown.
          settle(embedProbeStatusFromResult(ok, data));
        })
        .catch(() => {
          settle('unknown');
        });
    });

    return () => {
      cancelled = true;
      timers.forEach((t) => clearTimeout(t));
      controllers.forEach((c) => { try { c.abort(); } catch { /* best-effort */ } });
    };
  }, [channelId, servers, proxyBase]);

  // Auto-troca quando o servidor EMBED atual é marcado como morto pelo
  // probe. Roda só quando o status muda (não a cada render) e respeita o
  // fluxo existente de failedServersRef (não entra em loop infinito).
  useEffect(() => {
    if (castActive) return;
    if (!currentServer?.isEmbed) return;
    const status = embedStatus[selectedServerIndex];
    if (status !== 'dead') return;
    // Escolha manual explícita do servidor morto: respeita o usuário.
    if (manualOverrideIndexRef?.current === selectedServerIndex) return;
    if (failedServersRef.current.has(selectedServerIndex)) return;
    if (servers.length <= 1) {
      // Servidor único: avisa e segue (não dá pra trocar).
      showServerNotice('Este servidor não está respondendo agora — transmissão pode estar indisponível.', 12000, true);
      return;
    }
    showServerNotice(`Servidor ${selectedServerIndex + 1} sem sinal — mudando para o próximo disponível...`, 8000, true);
    switchToNextServer('embed morto (probe /api/embed-probe)');
  }, [embedStatus, selectedServerIndex, currentServer, servers, showServerNotice, switchToNextServer, castActive]);
}
