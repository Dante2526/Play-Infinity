/*
 * Service Worker do Play Infinity: Push Web (FCM) + shell offline.
 * Um escopo = um registro: o cache do shell mora NESTE arquivo p/ não
 * substituir o registro do push (nem o contrário). A versão do SDK
 * importado deve casar com a versão do pacote `firebase` (12.19.0).
 *
 * Shell offline (modo avião): navegação network-first com fallback
 * p/ o index cacheado; /assets/* (hash imutável) cache-first com
 * preenchimento em runtime — chunk lazy visitado online (Downloads,
 * player) fica disponível offline. API, mídia, Range e qualquer
 * método != GET NUNCA entram no cache: download/stream/auth são
 * sempre rede, e resposta autenticada não fica guardada no aparelho
 * além do que o app já guarda.
 */
let messaging = null;
try {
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

  messaging = firebase.messaging();
} catch (err) {
  // Sem o SDK do FCM (rede caiu no install/update) o push fica
  // dormente nesta versão do SW, mas o shell offline instala igual;
  // o próximo update com rede tenta de novo.
  messaging = null;
}

// Mensagens de dados em background: exibe com logotipo oficial e vibração
if (messaging) messaging.onBackgroundMessage((payload) => {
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

// ------------------------------------------------------------------
// Shell offline
// ------------------------------------------------------------------
const SHELL_CACHE = "play-infinity-shell-v1";
const SHELL_MAX_ENTRIES = 320;
const SHELL_PRECACHE = ["/", "/manifest.json", "/logo.png", "/favicon.png"];

async function trimShellCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length <= SHELL_MAX_ENTRIES) return;
    // keys() vem em ordem de inserção: apaga os mais antigos, mas
    // nunca o index (é ele que abre o app sem rede).
    let excess = keys.length - SHELL_MAX_ENTRIES;
    for (const request of keys) {
      if (excess <= 0) break;
      const path = new URL(request.url).pathname;
      if (path === "/" || path === "/index.html") continue;
      await cache.delete(request);
      excess -= 1;
    }
  } catch {}
}

async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE);
  // Index primeiro: dele saem os assets com hash desta release.
  let indexHtml = "";
  try {
    const indexResponse = await fetch("/", { cache: "no-cache" });
    if (indexResponse && indexResponse.ok) {
      indexHtml = await indexResponse.clone().text();
      await cache.put("/", indexResponse);
    }
  } catch {}
  const assetUrls = new Set(SHELL_PRECACHE.slice(1));
  if (indexHtml) {
    const re = /(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g;
    let match;
    while ((match = re.exec(indexHtml)) !== null) assetUrls.add(match[1]);
  }
  // Best-effort por arquivo: um asset que falhar não derruba o
  // install inteiro (o runtime cache completa no uso online).
  await Promise.allSettled(
    [...assetUrls].map(async (url) => {
      const response = await fetch(url);
      if (response && response.ok) await cache.put(url, response);
    }),
  );
  await trimShellCache(cache);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    precacheShell()
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith("play-infinity-shell-") && name !== SHELL_CACHE)
          .map((name) => caches.delete(name)),
      );
      await clients.claim();
    })(),
  );
});

function isCacheableShellRequest(request, url) {
  if (request.method !== "GET") return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/api/")) return false;
  if (request.headers.has("range")) return false;
  if (request.destination === "video" || request.destination === "audio") return false;
  return true;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (!isCacheableShellRequest(request, url)) return;

  // Navegação: rede primeiro (release nova entra na hora); sem rede,
  // o index cacheado abre o app e ele decide (downloads locais).
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          // Só a raiz alimenta o shell: /privacidade e afins são
          // HTML próprio e não podem virar o index offline.
          if (response && response.ok && url.pathname === "/") {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put("/", response.clone());
          }
          return response;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          const cached = await cache.match("/");
          if (cached) return cached;
          throw new Error("offline sem shell cacheado");
        }
      })(),
    );
    return;
  }

  // Assets com hash + estáticos do shell: cache-first, preenche no
  // uso. É isto que guarda Downloads/player p/ o modo avião depois
  // de visitados (ou aquecidos) online.
  if (
    url.pathname.startsWith("/assets/") ||
    SHELL_PRECACHE.includes(url.pathname)
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match(request, { ignoreSearch: false });
        if (cached) return cached;
        const response = await fetch(request);
        if (response && response.ok) {
          await cache.put(request, response.clone());
          await trimShellCache(cache);
        }
        return response;
      })(),
    );
  }
});
