import type { Request, Response } from "express";

/**
 * CORS das rotas de mídia ao vivo (live-stream-proxy, iptv, saimo-source,
 * external-channel) — fonte única, antes duplicado em cada rota.
 *
 * Quem lê essas rotas cross-origin:
 *  - o app web (play-infinity.stream e subdomínios), dev local e o app
 *    Android (capacitor/ionic://localhost): origem refletida COM
 *    credenciais, como sempre foi;
 *  - o receiver do Chromecast (Default Media Receiver CC1AD845): a TV
 *    busca manifesto/segmentos com Origin do Google
 *    (https://www.gstatic.com ou https://cast.google.com). Sem refletir
 *    essas origens o receiver morria em CORS/403 e o cast do Live nunca
 *    tocava, embora o mesmo canal tocasse no navegador. Refletida SEM
 *    credenciais: o receiver não manda cookie e a autorização segue
 *    sendo o token/allowlist da rota;
 *  - player em origem opaca (CSP sandbox): Origin "null" recebe "*"
 *    (token/allowlist seguem autorizando), como o live proxy já fazia.
 *
 * Origem estranha não recebe ACAO (o navegador bloqueia a leitura);
 * quem decide recusar com 403 é a rota (live-stream-proxy recusa,
 * rotas de redirect só não liberam a leitura).
 */
const CAST_RECEIVER_ORIGINS = new Set([
  "https://www.gstatic.com",
  "https://cast.google.com",
]);

export function isCastReceiverOrigin(origin: string): boolean {
  return CAST_RECEIVER_ORIGINS.has(origin.trim().toLowerCase());
}

export function isAllowedViewerOrigin(origin: string): boolean {
  return (
    isCastReceiverOrigin(origin) ||
    /^(https?:\/\/)?(localhost(:\d+)?|127\.0\.0\.1(:\d+)?)$/i.test(origin) ||
    /^capacitor:\/\/localhost$/i.test(origin) ||
    /^ionic:\/\/localhost$/i.test(origin) ||
    /^(https?:\/\/)?([a-zA-Z0-9-]+\.)*play-infinity\.stream$/i.test(origin) ||
    /^(https?:\/\/)?play-infinity-[a-zA-Z0-9-]+\.run\.app$/i.test(origin)
  );
}

/**
 * Aplica os headers de CORS da mídia ao vivo. Retorna true quando a
 * origem pode ler a resposta (sem Origin, "null" ou permitida).
 */
export function applyViewerCors(
  req: Pick<Request, "headers">,
  res: Response,
): boolean {
  const origin = req.headers.origin as string | undefined;
  let allowed = true;
  if (!origin || origin === "null") {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (isCastReceiverOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else if (isAllowedViewerOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  } else {
    allowed = false;
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  // Receiver/Shaka lê framing de segmento (BYTERANGE/fMP4): sem expor,
  // o fetch cross-origin esconde Content-Range/Accept-Ranges do player.
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges",
  );
  // ACAO varia por origem: cache compartilhado não pode servir a
  // resposta liberada p/ uma origem como se fosse p/ outra.
  res.setHeader("Vary", "Origin");
  return allowed;
}
