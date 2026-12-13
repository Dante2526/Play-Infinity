/*
 * Service Worker do Firebase Cloud Messaging (Push Web — Play Infinity)
 * A versão do SDK importado deve casar com a versão do pacote `firebase` do projeto (12.19.0).
 */
importScripts("https://www.gstatic.com/firebasejs/12.19.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/12.19.0/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyAvv3XgTuTfUHUH8pRdRJ8XiH98uCUcSAs",
  authDomain: "play-infinity-63eaa.firebaseapp.com",
  projectId: "play-infinity-63eaa",
  storageBucket: "play-infinity-63eaa.firebasestorage.app",
  messagingSenderId: "341774996820",
  appId: "1:341774996820:web:871c91206a157cce6ce4c1"
});

const messaging = firebase.messaging();

// Mensagens de dados em background: exibe com logotipo oficial e vibração
messaging.onBackgroundMessage((payload) => {
  const data = payload.data || {};
  const title = (payload.notification && payload.notification.title) || data.title || "Play Infinity";
  const body = (payload.notification && payload.notification.body) || data.body || "";
  // Destino do clique: só caminho interno; sem url é a home. Push de
  // cliente NUNCA cai em /admin (era o padrão antigo p/ episódio novo,
  // lançamento e retenção). Alerta do Byte traz url /admin?tab= explícita.
  const rawUrl = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/";
  const url = data.tmdbId && rawUrl === "/" ? `/?pushTmdbId=${encodeURIComponent(data.tmdbId)}` : rawUrl;
  // Tag por tipo/título: episódio de uma série não substitui o de outra
  // nem lançamento/retenção na bandeja (antes tudo era a mesma tag).
  const tag =
    data.tag ||
    (payload.notification && payload.notification.tag) ||
    (data.type === "new_episode" && data.tmdbId ? `new_episode_${data.tmdbId}` : null) ||
    data.type ||
    (url.startsWith("/admin") ? "play-infinity-sentinel" : `play-infinity-${Date.now()}`);

  self.registration.showNotification(title, {
    body,
    icon: "/logo.png",
    badge: "/favicon.png",
    data: { url, tmdbId: data.tmdbId || null, type: data.type || null },
    tag,
    vibrate: [200, 100, 200],
    renotify: true
  });
});

// Ação de toque na notificação (Samsung Internet / Chrome Mobile)
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const urlToOpen = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/";

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (!("focus" in client)) continue;
        if (urlToOpen.startsWith("/admin")) {
          if (client.navigate) client.navigate(urlToOpen);
          return client.focus();
        }
        // Aba do app aberta: entrega o destino p/ navegar sem recarregar
        // (handler em pushNotifications.ts abre os detalhes do título).
        client.postMessage({ type: "playinfinity:push-click", url: urlToOpen, tmdbId: data.tmdbId || null });
        return client.focus();
      }
      // Sem aba aberta: abre já com o destino na URL (o app lê
      // ?pushTmdbId= na inicialização e abre os detalhes).
      if (clients.openWindow) {
        return clients.openWindow(urlToOpen);
      }
    })
  );
});
