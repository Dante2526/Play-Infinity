// Decisões puras da reprodução de trailer (YouTube) nos detalhes:
// pausa dos mini-players locais e fallback quando o embed é bloqueado.
// Sem React — testável isolado.
//
// Contexto (v1.5.106): abrir o modal de trailer (autoplay=1) não
// pausava o mini VOD nem o mini Live — dois áudios sobrepostos. E um
// trailer com embed desativado (playableInEmbed=false, comum em canal
// oficial) ficava em 1º mostrando "Vídeo indisponível", sem pular p/
// o próximo candidato — inclusive trailer vindo do TMDB.

export interface MiniPlayerPauseEvent {
  type: string;
  detail?: { action: string; source: string };
}

/**
 * Mesmos eventos que o cast já usa p/ calar o aparelho local
 * (DetailsPage.openCastWithLease / App.pauseLocalPlayback):
 * VOD ouve "playinfinity:screen-limit-pause" na skin (pausa local,
 * posição preservada, inclusive guest); Live ouve pipControlAction
 * etiquetado source:"live" (<video> pausa; embed suspende/desmonta).
 * Pausar é idempotente: mini já pausado pelo usuário continua pausado.
 */
export function buildPauseMiniPlayerEvents(): MiniPlayerPauseEvent[] {
  return [
    { type: "playinfinity:screen-limit-pause" },
    { type: "pipControlAction", detail: { action: "pause", source: "live" } },
  ];
}

export function pauseLocalMiniPlayers(
  target: Pick<EventTarget, "dispatchEvent"> | undefined =
    typeof window !== "undefined" ? window : undefined,
): void {
  if (!target) return;
  for (const event of buildPauseMiniPlayerEvents()) {
    try {
      target.dispatchEvent(
        event.detail
          ? new CustomEvent(event.type, { detail: event.detail })
          : new CustomEvent(event.type),
      );
    } catch {
      // Player trocando de estado não pode impedir o trailer de abrir.
    }
  }
}

// Sem retomada automática ao fechar o trailer, pelo padrão do app:
// o cast pausa os minis e não retoma ao fechar o seletor; a retomada
// do screen-limit só acontece no gesto explícito "Continuar aqui".
// Retomar aqui despausaria um mini que o PRÓPRIO usuário tinha
// pausado antes do trailer (o estado anterior não é conhecido) e
// soltaria áudio sem gesto. O mini segue visível e pausado; quem
// retoma é o usuário no próprio mini.

// --- Mensagens do player do YouTube (enablejsapi=1 + handshake) ---

export interface YoutubePlayerMessage {
  event: string;
  info?: unknown;
}

/** postMessage do iframe chega como string JSON (ou objeto). */
export function parseYoutubePlayerMessage(data: unknown): YoutubePlayerMessage | null {
  let parsed: unknown = data;
  if (typeof data === "string") {
    try {
      parsed = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const event = (parsed as { event?: unknown }).event;
  if (typeof event !== "string" || !event) return null;
  return { event, info: (parsed as { info?: unknown }).info };
}

/** onStateChange info=1 é "playing" na API do YouTube. */
export function isYoutubePlayingMessage(message: YoutubePlayerMessage | null): boolean {
  return Boolean(message && message.event === "onStateChange" && Number(message.info) === 1);
}

/**
 * onError definitivo p/ ESTE vídeo neste embed: 100 (removido/
 * privado), 101 e 150 (dono desativou reprodução incorporada).
 * 2 (parâmetro inválido) e 5 (erro do player HTML5, transitório de
 * rede/codec) NÃO descartam o candidato: transitório não é ausência,
 * e pular o PT-BR por uma falha passageira rebaixaria o trailer à toa.
 */
export function isYoutubeEmbedBlockedError(message: YoutubePlayerMessage | null): boolean {
  if (!message || message.event !== "onError") return false;
  const code = Number(message.info);
  return code === 100 || code === 101 || code === 150;
}

/**
 * Próximo candidato após um embed bloqueado: o seguinte na ordem
 * ranqueada que ainda não falhou (com volta ao início p/ não perder
 * candidato anterior nunca tentado). null = todos falharam.
 */
export function nextTrailerIndexAfterError(input: {
  keys: string[];
  currentIndex: number;
  failedKeys: ReadonlySet<string> | readonly string[];
}): number | null {
  const { keys, currentIndex } = input;
  if (!keys.length) return null;
  const failed = input.failedKeys instanceof Set ? input.failedKeys : new Set(input.failedKeys);
  for (let step = 1; step <= keys.length; step++) {
    const index = (currentIndex + step) % keys.length;
    if (index === currentIndex) continue;
    if (!failed.has(keys[index])) return index;
  }
  return null;
}
