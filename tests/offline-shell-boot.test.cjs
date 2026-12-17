/**
 * Offline de verdade (decisão do dono 2026-12-16): sem rede o app
 * abre (shell em cache no SW), pousa em Downloads e toca o arquivo
 * local — sem travar em login/loading quando há sessão/downloads.
 * Decisões puras reais via _prod-extract (sem bun/deps) + guardas de
 * fiação do SW/App/Capacitor.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const shell = loadProduction('src/services/offlineShell.ts', [
  'canEnterOfflineLocalMode',
  'shouldLandOnDownloadsOffline',
  'shouldRegisterOfflineShell',
]);
const downloads = loadProduction('src/services/downloadService.ts', [
  'hasPlayableOfflineDownloads',
]);

test('modo local offline: só sem rede, sem sessão, com sessão anterior e download', () => {
  const base = {
    online: false, wasLoggedIn: true, hasOfflineDownloads: true,
    authInitialized: true, hasUser: false,
  };
  assert.equal(shell.canEnterOfflineLocalMode(base), true);
  // Voltou a rede: login volta a mandar.
  assert.equal(shell.canEnterOfflineLocalMode({ ...base, online: true }), false);
  // Sessão restaurada: fluxo normal, sem modo local.
  assert.equal(shell.canEnterOfflineLocalMode({ ...base, hasUser: true }), false);
  // Nunca logou / sem download: login (nada local p/ tocar).
  assert.equal(shell.canEnterOfflineLocalMode({ ...base, wasLoggedIn: false }), false);
  assert.equal(shell.canEnterOfflineLocalMode({ ...base, hasOfflineDownloads: false }), false);
  // Auth ainda resolvendo: não decide antes da hora.
  assert.equal(shell.canEnterOfflineLocalMode({ ...base, authInitialized: false }), false);
});

test('pouso offline em Downloads só sem rede e com download tocável', () => {
  assert.equal(shell.shouldLandOnDownloadsOffline({ online: false, hasOfflineDownloads: true }), true);
  assert.equal(shell.shouldLandOnDownloadsOffline({ online: true, hasOfflineDownloads: true }), false);
  assert.equal(shell.shouldLandOnDownloadsOffline({ online: false, hasOfflineDownloads: false }), false);
});

test('download tocável = blob pronto e não incompatível', () => {
  assert.equal(downloads.hasPlayableOfflineDownloads([]), false);
  assert.equal(downloads.hasPlayableOfflineDownloads([{ hasOfflineBlob: false }]), false);
  assert.equal(
    downloads.hasPlayableOfflineDownloads([{ hasOfflineBlob: true, downloadState: 'external' }]),
    true,
  );
  assert.equal(
    downloads.hasPlayableOfflineDownloads([{ hasOfflineBlob: true, downloadState: 'incompatible' }]),
    false,
  );
  assert.equal(
    downloads.hasPlayableOfflineDownloads([
      { hasOfflineBlob: false, downloadState: 'interrupted' },
      { hasOfflineBlob: true },
    ]),
    true,
  );
});

test('SW registra só em produção com suporte e http(s)', () => {
  const ok = { isProd: true, hasServiceWorker: true, protocol: 'https:' };
  assert.equal(shell.shouldRegisterOfflineShell(ok), true);
  assert.equal(shell.shouldRegisterOfflineShell({ ...ok, isProd: false }), false);
  assert.equal(shell.shouldRegisterOfflineShell({ ...ok, hasServiceWorker: false }), false);
  assert.equal(shell.shouldRegisterOfflineShell({ ...ok, protocol: 'capacitor:' }), false);
});

test('SW: shell cacheia navegação/assets, nunca API/mídia/Range, push preservado', () => {
  const sw = read('public/firebase-messaging-sw.js');
  assert.ok(sw.includes('onBackgroundMessage'), 'push continua');
  assert.ok(sw.includes('notificationclick'), 'clique do push continua');
  assert.ok(sw.includes('play-infinity-shell-'));
  assert.ok(sw.includes('request.mode === "navigate"'));
  assert.ok(sw.includes('url.pathname.startsWith("/assets/")'));
  // Guardas do que nunca entra no cache.
  assert.ok(sw.includes('url.pathname.startsWith("/api/")'));
  assert.ok(sw.includes('request.method !== "GET"'));
  assert.ok(sw.includes('request.headers.has("range")'));
  // FCM sem rede no install não derruba o shell.
  assert.ok(sw.includes('messaging = null'));
});

test('boot: main registra shell e aquece chunks; App pousa/modo local/isenção offline', () => {
  const main = read('src/main.tsx');
  assert.ok(main.includes('registerOfflineShell()'));
  assert.ok(main.includes('warmOfflineChunks('));
  const app = read('src/App.tsx');
  assert.ok(app.includes('shouldLandOnDownloadsOffline'));
  assert.ok(app.includes('canEnterOfflineLocalMode'));
  assert.ok(app.includes('!offlineLocalMode'), 'login não trava o modo local');
  // Arquivo baixado não é cortado por plano vencido/não confirmado.
  assert.ok(app.includes('isOfflinePlaybackUrl(playerModal.url)'));
  assert.ok(app.includes('offlineLocalModeRef.current && !isOfflinePlaybackUrl(url)'));
});

test('Android: errorPath local lista/toca downloads sem recurso externo', () => {
  const config = read('capacitor.config.ts');
  assert.ok(config.includes("errorPath: 'offline.html'"));
  const page = read('public/offline.html');
  assert.ok(page.includes('Plugins.Filesystem'));
  assert.ok(page.includes('convertFileSrc'));
  assert.ok(page.includes('downloads'));
  assert.ok(!/src="https?:\/\//.test(page), 'nenhum script externo (offline de verdade)');
  assert.ok(!/href="https?:\/\//.test(page), 'nenhum CSS/fonte externo');
});

test('Downloads sem cópia local no modo avião avisa em vez de streaming condenado', () => {
  const page = read('src/pages/DownloadsPage.tsx');
  assert.ok(page.includes('não tem cópia offline neste aparelho'));
});
