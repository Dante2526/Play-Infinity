/**
 * Payload FCM padrão do Play Infinity (web + Android nativo).
 *
 * Por que o bloco `android` é obrigatório: sem ele, a mensagem chega ao app
 * Capacitor sem channelId/priority — o Android joga no canal fallback do FCM
 * (importância baixa, sem heads-up e, em vários aparelhos, nem aparece na
 * bandeja/status bar, só dentro do app). Com channelId casando com o canal
 * criado no MainActivity (play_infinity_updates, IMPORTANCE_HIGH) +
 * priority high, a notificação aparece na status bar mesmo com o app
 * fechado. O payload `notification` (não data-only) é o que o sistema
 * exibe sozinho em background/killed.
 */
export const ANDROID_PUSH_CHANNEL_ID = "play_infinity_updates";

/**
 * Só estes códigos provam que o TOKEN morreu (app desinstalado / token
 * rotacionado). `messaging/invalid-argument` NÃO entra: ele também é o
 * erro de payload malformado — podar por ele apagaria os tokens de todo
 * mundo num bug de payload. Idem mismatched-credential/sender-id-mismatch
 * (problema de credencial do servidor, não do aparelho).
 */
export function isDeadFcmTokenError(error: unknown): boolean {
  const code = String(
    (error as any)?.code || (error as any)?.message || error || "",
  ).toLowerCase();
  return (
    code.includes("registration-token-not-registered") ||
    code.includes("invalid-registration-token") ||
    code.includes("unregistered")
  );
}

/**
 * Horário de silêncio para push de MARKETING (lançamentos, retenção):
 * 22h–08h America/Sao_Paulo. Episódio novo de série acompanhada e alerta
 * do Byte são transacionais/urgentes e não passam por aqui. Quem chama
 * deve adiar o ciclo SEM consumir estado/cooldown — o próximo ciclo
 * diurno anuncia tudo junto.
 */
export function isMarketingQuietHours(now: Date = new Date()): boolean {
  try {
    const hour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Sao_Paulo",
        hour: "numeric",
        hour12: false,
      }).format(now),
    );
    return hour >= 22 || hour < 8;
  } catch {
    return false;
  }
}

/** Só a instância primária do cluster PM2 roda watchers de push. */
export function isPrimaryPushInstance(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const instance = env.NODE_APP_INSTANCE;
  return instance === undefined || instance === "0";
}

export function buildPushPayload(
  title: string,
  body: string,
  tokens: string[],
  data?: Record<string, string>
): Record<string, unknown> {
  // Clique abre o destino certo: data.url relativo vira link do webpush e
  // vai no data p/ o service worker / clique nativo. Sem url, home — nunca
  // /admin (push de cliente não pode cair no login do painel).
  const url =
    typeof data?.url === "string" && data.url.startsWith("/")
      ? data.url
      : "/";
  const tag =
    typeof data?.tag === "string" && data.tag ? data.tag : undefined;
  return {
    notification: { title, body },
    data: { ...(data || {}), url },
    android: {
      priority: "high",
      ...(tag ? { collapseKey: tag } : {}),
      notification: {
        channelId: ANDROID_PUSH_CHANNEL_ID,
        priority: "high",
        visibility: "public",
        defaultSound: true,
        defaultVibrateTimings: true,
        ...(tag ? { tag } : {}),
      },
    },
    webpush: {
      notification: {
        icon: "/logo.png",
        badge: "/favicon.png",
        ...(tag ? { tag } : {}),
      },
      fcmOptions: { link: `https://play-infinity.stream${url}` },
    },
    tokens,
  };
}
