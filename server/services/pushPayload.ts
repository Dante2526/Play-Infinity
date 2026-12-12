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

export function buildPushPayload(
  title: string,
  body: string,
  tokens: string[],
  data?: Record<string, string>
): Record<string, unknown> {
  return {
    notification: { title, body },
    ...(data ? { data } : {}),
    android: {
      priority: "high",
      notification: {
        channelId: ANDROID_PUSH_CHANNEL_ID,
        priority: "high",
        visibility: "public",
        defaultSound: true,
        defaultVibrateTimings: true,
      },
    },
    webpush: {
      notification: { icon: "/logo.png", badge: "/favicon.png" },
      fcmOptions: { link: "https://play-infinity.stream" },
    },
    tokens,
  };
}
