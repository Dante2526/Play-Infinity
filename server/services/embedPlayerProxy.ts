import type { Request, Response } from "express";
import { getMinhaTelaEmbedHosts } from "./minhatelaCatalog";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { readTextWithCap, EMBED_HTML_SANDBOX_CSP } from "../utils/httpSecurity";
import { isPrivateOrLocalHost, isPrivateOrLocalIp } from "../utils/helpers";
import { deriveWatchRequestOrigin } from "./watchHlsProxy";
import { isAntiCopyBlockPage } from "./playerErrorPage";

/**
 * Hosts mortos, que retornam erro (403/404/502), caem em telas brancas com anúncio
 * ou bloqueiam conexões. Usado pelo probe para marcar e expurgar do player.
 */
export const DEAD_OR_BROKEN_EMBED_HOSTS = new Set<string>([
  "sporturbo.link",
  "nossoplayeronlinehd.ink",
  "dadinhodetapioca.fun",
  "localhost70.xyz",
  "rdembed.sbs",
  "vaiagora.vip",
  "vivlar.me",
  "s13-s1001604.lat",
  "s25-cloudfront-net.lat",
]);

/**
 * Proxy sanitizador de páginas embed de TV ao vivo (fontes MinhaTela:
 * rdcanais, embedtv, meuplayeronlinehd, sporturbo, redecanaistv...).
 *
 * Problema: cada fonte é uma página de player DE TERCEIROS cheia de
 * publicidade hostil — popunder com camada transparente sobre o player
 * (window.open no primeiro clique), âncoras target=_blank, frame-busting
 * (top.location=...) e detectores de sandbox que bloqueiam o player quando
 * o iframe usa o atributo sandbox (ex.: rdcanais "sbChecker").
 *
 * Solução: o LivePlayerModal aponta o iframe para
 *   /api/embed-player?url=<embed original>
 * e este serviço:
 *   1. Busca o HTML no servidor (UA de browser, segue redirects HTTP e
 *      stubs meta-refresh/location.replace — cadeia do redecanaistv.pk).
 *   2. Remove os blocos <script> de detecção de sandbox e frame-busting.
 *   3. Injeta, ANTES de qualquer script deles, um sanitizador que:
 *        - trava window.open permanentemente (popunder morto);
 *        - shima localStorage/sessionStorage/document.cookie (a página roda
 *          com origem opaca por causa do sandbox do iframe);
 *        - neutraliza cliques em âncoras e submits de form;
 *        - TAKEOVER de layout: o container do player (ou o maior iframe)
 *          vira position:fixed fullscreen com object-fit:contain — a página
 *          deles "se adapta" ao nosso player sem mexer no player deles.
 *   4. Serve com <base href> do site original (recursos relativos seguem
 *      funcionando) e Referrer-Policy: no-referrer.
 *
 * Fallback: se o servidor não conseguir buscar a página (Cloudflare 403
 * para IP de datacenter, timeout etc.), devolve um stub que faz o próprio
 * iframe navegar (location.replace) para a URL original — o sandbox do
 * iframe continua ativo, então os pop-ups seguem bloqueados no navegador,
 * apenas sem a adaptação de layout.
 *
 * Segurança:
 *   - Entry URL precisa ser https pública com host no allowlist dinâmico
 *     (hosts das fontes do snapshot MinhaTela + EMBED_PLAYER_EXTRA_HOSTS).
 *   - Saltos de redirect aceitam qualquer https público (anti-SSRF).
 *   - A página é servida da NOSSA origem mas o iframe usa sandbox sem
 *     allow-same-origin → origem opaca → o script deles não acessa a app,
 *     cookies ou tokens do Play Infinity. sandbox sem allow-popups e sem
 *     allow-top-navigation → pop-ups e sequestro de aba bloqueados a nível
 *     de navegador.
 */

const FETCH_TIMEOUT_MS = 9000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const REDIRECT_HOPS = 3;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 400;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Origem nossa p/ absolutizar /api/embed-player em iframe filho: o
 * <base href> do upstream sequestra caminho root-relative (resolve
 * contra o host deles → 404/tela preta). Sem Host confiável (probe
 * interno, testes) cai na origem de produção — nunca relativo.
 */
export const DEFAULT_EMBED_PROXY_ORIGIN = "https://play-infinity.stream";

export function normalizeEmbedProxyOrigin(origin?: string | null): string {
  const o = String(origin || "").trim();
  return /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i.test(o)
    ? o
    : DEFAULT_EMBED_PROXY_ORIGIN;
}

// ---------------------------------------------------------------------------
// Allowlist de hosts (entry URLs)
// ---------------------------------------------------------------------------

/**
 * https público, sem hosts privados/loopback (defesa anti-SSRF, síncrona).
 * Reusa a classificação completa de helpers (CGNAT, benchmark, ULA/link-
 * local IPv6, metadata, *.localhost, notação hex/octal) — a regex antiga
 * deixava passar 100.64/10, 198.18/15, fd00::/8 etc. DNS que resolve pra
 * privado é barrado na hora do fetch (isPrivateOrLocalHost em fetchHtml).
 */
export function isSafePublicHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== "443") return false;
    const h = u.hostname.toLowerCase().replace(/\.+$/, "");
    if (!h.includes(".") && !h.includes(":")) return false;
    if (isPrivateOrLocalIp(h)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Hosts permitidos: fontes do snapshot MinhaTela + variável de ambiente. */
function extraHosts(): string[] {
  return (process.env.EMBED_PLAYER_EXTRA_HOSTS || "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Hosts conhecidos e provedores internos de iframes MinhaTela
const KNOWN_EMBED_HOSTS = new Set([
  "embedcanaisdetv.xyz",
  "rdcanais.org",
  "embedtv.lat",
  "ww5.embedtv.lat",
  "embedtv.cc",
  "ww5.embedtv.cc",
  "redecanaistv.by",
  "redecanaistv.pk",
  "meuplayeronlinehd.com",
]);

// Host descoberto via redirect/iframe de fonte autorizada vale por
// janela curta — antes entrava pra allowlist pra sempre (até restart),
// virando entry point permanente pra host que só apareceu uma vez.
const DISCOVERED_HOST_TTL_MS = 30 * 60 * 1000;
const discoveredHosts = new Map<string, number>();
function pruneDiscoveredHosts(now = Date.now()) {
  for (const [host, expiresAt] of discoveredHosts) if (expiresAt <= now) discoveredHosts.delete(host);
}
function hasDiscoveredHost(host: string): boolean {
  pruneDiscoveredHosts();
  return discoveredHosts.has(host);
}

/** Host (ou subdomínio dele) está na lista de hosts mortos/quebrados? */
export function isDeadOrBrokenEmbedHost(hostname: string): boolean {
  const host = String(hostname || "").trim().toLowerCase();
  if (!host) return false;
  for (const dead of DEAD_OR_BROKEN_EMBED_HOSTS) {
    if (host === dead || host.endsWith("." + dead)) return true;
  }
  return false;
}

/**
 * Registra host descoberto de iframes/redirects de fontes autorizadas.
 * Só registra o que o handler depois aceitaria: https público, fora da
 * lista de mortos e fora da blacklist de servidores (checada por hostname,
 * para um path legítimo contendo uma palavra banida não derrubar o host).
 * Retorna true se o host ficou registrado (ou já estava).
 */
export function recordDiscoveredEmbedHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (isDeadOrBrokenEmbedHost(host)) return false;
    if (isServerBlacklisted(host)) return false;
    if (u.protocol !== "https:" || !isSafePublicHttpsUrl(u.href)) return false;
    pruneDiscoveredHosts();
    if (discoveredHosts.size >= 500 && !discoveredHosts.has(host)) {
      const first = discoveredHosts.keys().next().value;
      if (first) discoveredHosts.delete(first);
    }
    discoveredHosts.set(host, Date.now() + DISCOVERED_HOST_TTL_MS);
    return true;
  } catch {
    return false;
  }
}

/**
 * Entry URL válida? Precisa ser https pública E o host precisa estar no
 * allowlist (catálogo MinhaTela vivo). Impede o uso como proxy aberto de
 * HTML arbitrário (phishing etc.). Hosts na blocklist são sempre rejeitados.
 */
export function isAllowedEmbedUrl(raw: string): boolean {
  if (!isSafePublicHttpsUrl(raw)) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (isDeadOrBrokenEmbedHost(host)) return false;
    if (isServerBlacklisted(host)) return false;
    if (getMinhaTelaEmbedHosts().has(host)) return true;
    if (KNOWN_EMBED_HOSTS.has(host)) return true;
    if (hasDiscoveredHost(host)) return true;
    return extraHosts().includes(host);
  } catch {
    return false;
  }
}

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Hosts que o handler aceitaria neste momento (MinhaTela + conhecidos +
 * descobertos + extras do env), sem mortos/blacklist e só com hostname
 * bem-formado — a lista é injetada no sanitizador para o interceptador de
 * iframes dinâmicos NÃO reescrever filhos para hosts que o handler
 * recusaria com 403 (tela preta). `baseUrl` (URL final da página) entra
 * quando ela própria seria aceita pelo handler.
 */
export function getEmbedPlayerAllowedHosts(baseUrl?: string): string[] {
  const hosts = new Set<string>();
  const add = (host: string) => {
    const h = String(host || "").trim().toLowerCase();
    if (!HOSTNAME_RE.test(h)) return;
    if (isDeadOrBrokenEmbedHost(h) || isServerBlacklisted(h)) return;
    hosts.add(h);
  };
  for (const h of getMinhaTelaEmbedHosts()) add(h);
  for (const h of KNOWN_EMBED_HOSTS) add(h);
  pruneDiscoveredHosts();
  for (const h of discoveredHosts.keys()) add(h);
  for (const h of extraHosts()) add(h);
  if (baseUrl && isAllowedEmbedUrl(baseUrl)) {
    try {
      add(new URL(baseUrl).hostname);
    } catch {}
  }
  return [...hosts].sort();
}

/**
 * Um iframe filho (estático ou criado dinamicamente) pode ser reescrito
 * para /api/embed-player? Só https (ou protocol-relative, que herda https
 * da nossa página) cujo host esteja na allowlist do handler. Qualquer
 * outro caso (http, host desconhecido/morto/blacklist, URL relativa ou
 * já proxied) NÃO reescreve: o filho carrega direto, herdando o sandbox
 * do iframe pai, em vez de cair no 403 do handler.
 */
export function shouldRewriteChildEmbedUrl(rawUrl: string, allowedHosts: Iterable<string>): boolean {
  const raw = String(rawUrl || "").trim();
  if (!raw || raw.includes("/api/embed-player")) return false;
  const absolute = raw.startsWith("//") ? `https:${raw}` : raw;
  if (!/^https:\/\//i.test(absolute)) return false;
  if (!isSafePublicHttpsUrl(absolute)) return false;
  try {
    const host = new URL(absolute).hostname.toLowerCase();
    if (isDeadOrBrokenEmbedHost(host) || isServerBlacklisted(host)) return false;
    for (const allowed of allowedHosts) {
      if (String(allowed).trim().toLowerCase() === host) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sanitizador injetado (roda ANTES de qualquer script da página)
// ---------------------------------------------------------------------------

// Sem backticks/`${}` deliberadamente — é embutido numa template literal TS.
const SANITIZER_JS = [
"(function () {",
"  'use strict';",
"  var MAXZ = 2147483647;",
"",
"  /* 1) Popunder killer: window.open travado permanentemente */",
"  var fakeWin = null;",
"  function makeFakeWin() {",
"    if (fakeWin) return fakeWin;",
"    var doc = {",
"      write: function () {}, writeln: function () {},",
"      open: function () { return makeFakeWin().document; },",
"      close: function () {},",
"      createElement: function () { return { style: {}, setAttribute: function () {}, appendChild: function () {} }; },",
"      body: { appendChild: function () {} }",
"    };",
"    fakeWin = {",
"      closed: false, name: '', opener: null, document: doc,",
"      location: { href: 'about:blank', assign: function () {}, replace: function () {} },",
"      close: function () {}, focus: function () {}, blur: function () {},",
"      moveTo: function () {}, resizeTo: function () {}, postMessage: function () {},",
"      setTimeout: function () { return 0; }, setInterval: function () { return 0; },",
"      clearTimeout: function () {}, clearInterval: function () {}",
"    };",
"    return fakeWin;",
"  }",
"  try {",
"    Object.defineProperty(window, 'open', {",
"      writable: false, configurable: false,",
"      value: function () { return makeFakeWin(); }",
"    });",
"  } catch (e) { try { window.open = function () { return null; }; } catch (e2) {} }",
"",
"  /* 2) Shims de storage p/ origem opaca (sandbox sem allow-same-origin) */",
"  function shimStorage(name) {",
"    try { window[name].getItem(''); }",
"    catch (e) {",
"      var mem = {};",
"      try {",
"        Object.defineProperty(window, name, {",
"          configurable: true,",
"          get: function () {",
"            return {",
"              getItem: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },",
"              setItem: function (k, v) { mem[k] = String(v); },",
"              removeItem: function (k) { delete mem[k]; },",
"              clear: function () { mem = {}; },",
"              key: function (i) { return Object.keys(mem)[i] || null; },",
"              get length() { return Object.keys(mem).length; }",
"            };",
"          }",
"        });",
"      } catch (e2) {}",
"    }",
"  }",
"  shimStorage('localStorage');",
"  shimStorage('sessionStorage');",
"  try { document.cookie; } catch (e) {",
"    try {",
"      Object.defineProperty(document, 'cookie', { configurable: true, get: function () { return ''; }, set: function () {} });",
"    } catch (e2) {}",
"  }",
"",
"    /* 3) Anti-sandbox detector shims */",
  "  try {",
  "    var realDom = '';",
  "    try { realDom = document['domain'] || ''; } catch (_) {}",
  "    Object.defineProperty(document, 'domain', {",
  "      configurable: true, enumerable: true,",
  "      get: function () { return realDom; },",
  "      set: function () { /* no-op: previne SecurityError em sandbox */ }",
  "    });",
  "  } catch (_) {}",
  "  try {",
  "    Object.defineProperty(window, 'frame' + 'Element', {",
  "      configurable: true, enumerable: true,",
  "      get: function () { return null; }",
  "    });",
  "  } catch (_) {}",
  "  try {",
  "    var sbSt = document.createElement('style');",
  "    sbSt.textContent = '#sb-message, [id*=\"sb-message\"], .sb-message { display: none !important; visibility: hidden !important; pointer-events: none !important; }';",
  "    (document.head || document.documentElement).appendChild(sbSt);",
  "  } catch (_) {}",
  "",
  "  /* 4) Shims de search / URLSearchParams para players que leem parâmetros (?id=...) */",
  "  try {",
  "    var origS = window.__EMBED_SEARCH__ || '';",
  "    if (origS && typeof window.URLSearchParams !== 'undefined') {",
  "      var RealUSP = window.URLSearchParams;",
  "      window.URLSearchParams = function (init) {",
  "        if (!init || init === window.location.search || init === window.location.href) {",
  "          init = origS;",
  "        } else if (typeof init === 'string') {",
  "          if (init.indexOf('url=') >= 0 && init.indexOf('id=') < 0) {",
  "            try {",
  "              var p = new RealUSP(init);",
  "              var innerU = p.get('url');",
  "              if (innerU) {",
  "                var u = new URL(innerU);",
  "                if (u.search) init = u.search;",
  "              }",
  "            } catch (_) {}",
  "          }",
  "        }",
  "        return new RealUSP(init);",
  "      };",
  "      window.URLSearchParams.prototype = RealUSP.prototype;",
  "    }",
  "  } catch (_) {}",
  "",
  "  /* 5) Interceptador dinâmico de iframes: roteia filhos para /api/embed-player",
  "        SOMENTE se o host estiver na allowlist injetada pelo servidor",
  "        (__EMBED_ALLOWED_HOSTS__). Host desconhecido/http NÃO é reescrito:",
  "        o handler recusaria com 403 (tela preta); o filho carrega direto,",
  "        herdando o sandbox do iframe pai. */",
  "  try {",
  "    var EMBED_HOSTS = window.__EMBED_ALLOWED_HOSTS__ || [];",
  "    function rewriteChildSrc(v) {",
  "      if (typeof v !== 'string') return v;",
  "      var raw = v.replace(/^\\s+|\\s+$/g, '');",
  "      if (!raw || raw.indexOf('/api/embed-player') >= 0) return v;",
  "      var abs = raw.indexOf('//') === 0 ? 'https:' + raw : raw;",
  "      if (!/^https:\\/\\//i.test(abs)) return v;",
  "      try {",
  "        var host = new URL(abs).hostname.toLowerCase();",
  "        if (EMBED_HOSTS.indexOf(host) < 0) return v;",
  "      } catch (e) { return v; }",
  "      return (window.__EMBED_PROXY_ORIGIN__ || '') + '/api/embed-player?url=' + encodeURIComponent(abs);",
  "    }",
  "    var origSetAttr = HTMLIFrameElement.prototype.setAttribute;",
  "    HTMLIFrameElement.prototype.setAttribute = function (n, v) {",
  "      if (String(n).toLowerCase() === 'src') v = rewriteChildSrc(v);",
  "      return origSetAttr.call(this, n, v);",
  "    };",
  "    var srcDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');",
  "    if (srcDesc && srcDesc.set) {",
  "      var origSrcSet = srcDesc.set;",
  "      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {",
  "        configurable: true, enumerable: true,",
  "        get: srcDesc.get,",
  "        set: function (v) { return origSrcSet.call(this, rewriteChildSrc(v)); }",
  "      });",
  "    }",
  "  } catch (_) {}",
  "",
  "  /* 6) Âncoras e forms não navegam (popunder de primeiro clique) */",
"  document.addEventListener('click', function (e) {",
"    try {",
"      var t = e.target;",
"      while (t && t !== document) {",
"        if (t.tagName === 'A') { e.preventDefault(); e.stopPropagation(); return; }",
"        t = t.parentNode;",
"      }",
"    } catch (_) {}",
"  }, true);",
"  document.addEventListener('submit', function (e) {",
"    try {",
"      var a = e.target && e.target.action;",
"      if (a && /^https?:/i.test(a)) { e.preventDefault(); e.stopPropagation(); }",
"    } catch (_) {}",
"  }, true);",
"",
"  /* 4) Takeover: adapta o layout deles ao nosso player */",
"  var took = false;",
"  function rectArea(r) { return Math.max(0, r.width) * Math.max(0, r.height); }",
"  function classId(el) {",
"    try {",
"      var c = el.className;",
"      if (c && c.baseVal !== undefined) c = c.baseVal;",
"      return ((c || '') + ' ' + (el.id || '')).toLowerCase();",
"    } catch (e) { return ''; }",
"  }",
"  var PLAYER_RE = /player|jw|vjs|video|bitmovin|shaka|plyr|dplayer|flowplayer|fluid|media|stage|container|holder|embed/;",
"  function playerRoot(el) {",
"    var cur = el, any = false;",
"    for (var i = 0; i < 6; i++) {",
"      var p = cur.parentElement;",
"      if (!p || p === document.documentElement || p === document.body) break;",
"      if (PLAYER_RE.test(classId(p))) { cur = p; any = true; }",
"      else if (!any && i === 0) { cur = p; } /* inclui wrapper de controles */",
"      else break;",
"    }",
"    return cur;",
"  }",
"  function takeover(root, media) {",
"    if (took) return;",
"    took = true;",
"    try {",
"      var st = document.createElement('style');",
"      st.textContent = 'html{overflow:hidden!important;background:#000!important}body{margin:0!important;padding:0!important;overflow:hidden!important;min-height:100vh!important;background:#000!important}';",
"      document.documentElement.appendChild(st);",
"    } catch (e) {}",
"    try {",
"      var r = (root === document.body || root === document.documentElement) ? media : root;",
"      r.setAttribute('style', (r.getAttribute('style') || '') + ';position:fixed!important;top:0!important;left:0!important;width:100vw!important;height:100vh!important;max-width:100vw!important;max-height:100vh!important;margin:0!important;padding:0!important;border:0!important;z-index:' + MAXZ + '!important;background:#000!important;transform:none!important');",
"      if (media && media !== r) {",
"        media.setAttribute('style', (media.getAttribute('style') || '') + ';position:relative!important;display:block!important;width:100%!important;height:100%!important;margin:0!important;border:0!important' + (media.tagName === 'VIDEO' ? ';object-fit:contain!important' : ''));",
"      }",
"    } catch (e) {}",
"  }",
"  function scan() {",
"    if (took) return true;",
"    var vids = [];",
"    try { vids = Array.prototype.slice.call(document.querySelectorAll('video')); } catch (e) {}",
"    var best = null, bestA = 0;",
"    for (var i = 0; i < vids.length; i++) {",
"      var v = vids[i];",
"      var a = rectArea(v.getBoundingClientRect());",
"      if (a > bestA) { bestA = a; best = v; }",
"    }",
"    if (best && bestA >= 10000) { takeover(playerRoot(best), best); return true; }",
"    /* sem <video> ainda: wrapper de iframe (cadeia rdcanais) */",
"    var ifr = [];",
"    try { ifr = Array.prototype.slice.call(document.querySelectorAll('iframe')); } catch (e) {}",
"    var bestF = null, bestFA = 0;",
"    for (var j = 0; j < ifr.length; j++) {",
"      var f = ifr[j];",
"      var fa = rectArea(f.getBoundingClientRect());",
"      if (fa > bestFA) { bestFA = fa; bestF = f; }",
"    }",
"    if (bestF && bestFA >= 0.3 * window.innerWidth * window.innerHeight) { takeover(playerRoot(bestF), bestF); return true; }",
"    return false;",
"  }",
"  var tries = 0;",
"  function tick() {",
"    if (took) { if (timer) clearInterval(timer); return; }",
"    tries++;",
"    if (scan() || tries > 40) { if (timer) clearInterval(timer); }",
"  }",
"  var timer = setInterval(tick, 500);",
"  try {",
"    var mo = new MutationObserver(function () { if (!took) scan(); });",
"    mo.observe(document.documentElement, { childList: true, subtree: true });",
"    setTimeout(function () { try { mo.disconnect(); } catch (e) {} }, 30000);",
"  } catch (e) {}",
"  if (document.readyState === 'loading') {",
"    document.addEventListener('DOMContentLoaded', function () { scan(); });",
"  } else { scan(); }",
"  /* 7) Tela azul anti-cópia do host do embed (cliente em TV, 2026-12-29):",
"        o host recusa exibir fora do site dele e mostra o aviso em vez do",
"        player. Nasce via JS no aparelho (referer opaco/sandbox/TV), então",
"        o probe do servidor não vê — quem detecta é este scan do texto",
"        renderizado. Detectou: esconde a tela e avisa o pai (Live troca de",
"        servidor) em vez de deixar o aviso azul na frente do cliente. */",
"  try {",
"    var antiCopyRe = /copies videos without permission|open it on the original website|in a regular browser/i;",
"    var antiCopyReported = false;",
"    var antiCopyTries = 0;",
"    var antiCopyTimer = setInterval(function () {",
"      antiCopyTries++;",
"      if (antiCopyReported || antiCopyTries > 60) { clearInterval(antiCopyTimer); return; }",
"      var txt = '';",
"      try { txt = (document.body && (document.body.innerText || document.body.textContent)) || ''; } catch (e) {}",
"      if (!antiCopyRe.test(txt)) return;",
"      antiCopyReported = true;",
"      clearInterval(antiCopyTimer);",
"      try { document.documentElement.style.setProperty('visibility', 'hidden', 'important'); } catch (e) {}",
"      try { document.documentElement.style.setProperty('background', '#000', 'important'); } catch (e) {}",
"      var msg = { type: 'EMBED_ANTI_COPY_BLOCK', reason: 'anti_copy_block' };",
"      try { if (window.top && window.top !== window) window.top.postMessage(msg, '*'); } catch (e) {}",
"      try { if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*'); } catch (e) {}",
"    }, 500);",
"  } catch (_) {}",
"})();",
].join("\n");

/**
 * Remove <script> inline que detectam sandbox (rdcanais sbChecker:
 * frameElement + document.domain + hasAttribute('sandbox')) ou fazem
 * frame-busting (top.location = / parent.location =).
 */
function stripAdversarialScripts(html: string): string {
  let cleaned = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (whole: string, attrs: string, body: string) => {
    const sandboxDetect =
      /hasAttribute\s*\(\s*['"]sandbox/i.test(body) ||
      /sbChecker/i.test(body) ||
      /disable-devtool/i.test(attrs) ||
      (/document\s*\.\s*domain/.test(body) && /frameElement/.test(body)) ||
      /MOiB|sb-message|acesso\s+bloqueado/i.test(body);
    const frameBust =
      /(top|parent)\s*\.\s*location\s*(=|\.href\s*=|\.replace\s*\(|\.assign\s*\()/.test(body);
    return sandboxDetect || frameBust ? "" : whole;
  });
  cleaned = cleaned.replace(/<div\b[^>]*id=['"]sb-message['"][^>]*>[\s\S]*?<\/div>/gi, "");
  return cleaned;
}

/**
 * Reescreve tags <iframe> estáticas no HTML para passarem pelo
 * /api/embed-player — mas só quando o host, depois de registrado como
 * descoberto (de forma segura), seria aceito pelo handler. Filho http,
 * morto, blacklist ou privado fica com o src original (carrega direto,
 * herdando o sandbox) em vez de virar 403/tela preta no handler.
 */
export function rewriteChildIframes(html: string, proxyOrigin?: string): string {
  const origin = normalizeEmbedProxyOrigin(proxyOrigin);
  return html.replace(/(<iframe\b[^>]*?\s)src=['"]([^'"]+)['"]([^>]*)>/gi, (whole, before, src, after) => {
    const decoded = src.replace(/&amp;/g, "&").trim();
    const absolute = decoded.startsWith("//") ? `https:${decoded}` : decoded;
    if (!/^https:\/\//i.test(absolute) || absolute.includes("/api/embed-player")) return whole;
    recordDiscoveredEmbedHost(absolute);
    if (!isAllowedEmbedUrl(absolute)) return whole;
    const safeUrl = absolute.replace(/[&]/g, "%26").replace(/#/g, "%23");
    return `${before}src="${origin}/api/embed-player?url=${safeUrl}"${after}>`;
  });
}

/**
 * href do <base> injetado: o DIRETÓRIO da URL final (não a raiz do host),
 * para recursos relativos (player.js, ../assets) resolverem como na página
 * original. Ex.: https://host/myplay/watch2.html?id=x → https://host/myplay/
 * Retorna null para URL não-https/inválida.
 */
export function embedBaseHref(finalUrl: string): string | null {
  try {
    const u = new URL(finalUrl);
    if (u.protocol !== "https:") return null;
    const path = u.pathname || "/";
    const dir = path.endsWith("/") ? path : path.slice(0, path.lastIndexOf("/") + 1) || "/";
    return `${u.origin}${dir}`.replace(/"/g, "%22");
  } catch {
    return null;
  }
}

/** Desempacota URLs de wrappers conhecidos para o player direto */
export function unwrapKnownEmbedUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.toLowerCase() === "meuplayeronlinehd.com" && u.pathname.includes("/watch.html")) {
      u.pathname = u.pathname.replace("/watch.html", "/watch2.html");
      return u.href;
    }
  } catch {}
  return rawUrl;
}

/** Injeta <base> + sanitizador o mais cedo possível no <head>. */
export function sanitizeEmbedHtml(html: string, baseUrl: string, proxyOrigin?: string): string {
  const origin = normalizeEmbedProxyOrigin(proxyOrigin);
  let out = stripAdversarialScripts(html);
  out = rewriteChildIframes(out, origin);

  let origSearch = "";
  let origHref = baseUrl;
  try {
    const u = new URL(baseUrl);
    origSearch = u.search || "";
    origHref = u.href;
  } catch {}

  if (origSearch) {
    out = out.replace(/(?:window\.)?location\.search/g, "(window.__EMBED_SEARCH__ || location.search)");
  }

  let baseTag = "";
  if (!/<base\s/i.test(out)) {
    const href = embedBaseHref(baseUrl);
    if (href) baseTag = `<base href="${href}">`;
    /* sem base válida — página com URLs absolutas */
  }

  // Allowlist vigente do handler, para o interceptador dinâmico só
  // reescrever iframes filhos que o handler aceitaria (ver SANITIZER_JS §5).
  // Hostnames já filtrados por HOSTNAME_RE; o replace de "<" é defesa extra
  // contra quebra do bloco <script>.
  const allowedHostsJson = JSON.stringify(getEmbedPlayerAllowedHosts(baseUrl)).replace(/</g, "\\u003c");
  // JSON.stringify NÃO escapa "</script>": search/href vêm da URL do embed
  // (query do cliente) e quebravam o bloco injetado (XSS refletido).
  const scriptJson = (v: string) => JSON.stringify(v).replace(/</g, "\\u003c");
  const searchInitJs = `window.__EMBED_SEARCH__ = ${scriptJson(origSearch)}; window.__EMBED_HREF__ = ${scriptJson(origHref)}; window.__EMBED_ALLOWED_HOSTS__ = ${allowedHostsJson}; window.__EMBED_PROXY_ORIGIN__ = ${scriptJson(origin)};`;
  const inject = `${baseTag}<script>${searchInitJs}\n${SANITIZER_JS}</script>`;
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (m) => m + inject);
  } else if (/<html[^>]*>/i.test(out)) {
    out = out.replace(/<html[^>]*>/i, (m) => m + inject);
  } else if (/<body[^>]*>/i.test(out)) {
    out = out.replace(/<body[^>]*>/i, (m) => m + inject);
  } else {
    out = inject + out;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Redirects tipo stub (redecanaistv.pk → .by, hex-encoded)
// ---------------------------------------------------------------------------

/**
 * Extrai a URL de stubs de redirect (meta refresh ou location.replace),
 * decodificando escapes hex (%72%65..., \\x3d). Só considera páginas
 * pequenas — página grande com meta refresh não é stub.
 */
export function extractRedirectUrl(html: string, currentUrl?: string): string | null {
  if (!html) return null;
  if (/<video\b/i.test(html)) return null;
  if (currentUrl && /meuplayeronlinehd\.com\/myplay\/watch\.html/i.test(currentUrl) && (html.includes("watch2.html") || /id\s*=\s*getParameterByName/i.test(html))) {
    try {
      const u = new URL(currentUrl);
      u.pathname = u.pathname.replace("/watch.html", "/watch2.html");
      return u.href;
    } catch {}
  }
  if (html.length > 4096) return null;
  let raw: string | undefined;
  const meta = html.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["']?[^"']*url=([^"'>\s]+)/i);
  if (meta) raw = meta[1];
  if (!raw) {
    const js = html.match(/location\s*\.\s*(?:replace|assign)\s*\(\s*['"]([^'"]+)['"]/i);
    if (js) raw = js[1];
  }
  if (!raw) return null;
  let u = raw.replace(/\\x([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  u = u.replace(/&amp;/g, "&");
  try {
    u = decodeURIComponent(u);
  } catch {
    /* hex parcial — segue com o que decodificou */
  }
  if (!/^https?:\/\//i.test(u)) return null;
  return u;
}

// ---------------------------------------------------------------------------
// Fetch + ressanitização da cadeia
// ---------------------------------------------------------------------------

interface FetchHtmlResult {
  html: string | null;
  /** Status HTTP do upstream (0 em erro de rede/timeout). */
  status: number;
  /** URL final após redirects HTTP (res.url), ou a pedida. */
  finalUrl: string;
}

/** Status que indicam que a página sumiu/foi barrada: invalida cache. */
export function shouldInvalidateEmbedCache(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/** Cache-Control da resposta do handler: fallback nunca é cacheável. */
export function embedCacheControl(fellBack: boolean): string {
  return fellBack ? "no-store" : "public, max-age=300";
}

/**
 * Cache-Control do /api/embed-probe: só probe saudável (alive sem
 * fallback) merece 5 min público. Fallback é falha transitória de
 * fetch — no-store, senão o browser congela o canal como morto por
 * 5 min depois do sinal voltar. Morto sem fallback: TTL curto privado.
 */
export function embedProbeCacheControl(result: { alive: boolean; fallback: boolean }): string {
  if (result.fallback) return "no-store";
  return result.alive ? "public, max-age=300" : "private, max-age=15";
}

async function fetchHtml(url: string, referer?: string): Promise<FetchHtmlResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    // Redirect manual: cada salto precisa ser https público fora da
    // blacklist/mortos — follow cego era SSRF pra host interno via 302.
    let currentUrl = url;
    let res: Awaited<ReturnType<typeof fetch>> | null = null;
    for (let hop = 0; hop < 4; hop++) {
      if (!isSafePublicHttpsUrl(currentUrl)) return { html: null, status: 403, finalUrl: currentUrl };
      try {
        const host = new URL(currentUrl).hostname.toLowerCase();
        if (isDeadOrBrokenEmbedHost(host) || isServerBlacklisted(host)) {
          return { html: null, status: 403, finalUrl: currentUrl };
        }
        // DNS rebinding: host allowlistado/descoberto que resolve pra
        // IP privado/local/metadata não é buscado (checagem síncrona
        // acima não vê resolução).
        if (await isPrivateOrLocalHost(host)) {
          return { html: null, status: 403, finalUrl: currentUrl };
        }
      } catch { return { html: null, status: 403, finalUrl: currentUrl }; }
      res = await fetch(currentUrl, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": BROWSER_UA,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
          referer: referer || url,
        },
      });
      if (res.status < 300 || res.status >= 400) break;
      const location = res.headers.get("location") || "";
      try { await res.body?.cancel(); } catch {}
      try { currentUrl = new URL(location, currentUrl).toString(); }
      catch { return { html: null, status: 403, finalUrl: currentUrl }; }
      res = null;
    }
    if (!res) return { html: null, status: 502, finalUrl: currentUrl };
    const finalUrl = currentUrl;
    if (!res.ok) return { html: null, status: res.status, finalUrl };
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct && !/text\/html|application\/xhtml/.test(ct)) return { html: null, status: res.status, finalUrl };
    // Leitura limitada em stream: arrayBuffer() baixava o corpo inteiro
    // (GBs) antes de conferir o teto de 2MB.
    const { text: html, exceeded } = await readTextWithCap(res, MAX_HTML_BYTES);
    if (exceeded || html.length === 0) return { html: null, status: res.status, finalUrl };
    return { html, status: res.status, finalUrl };
  } catch {
    return { html: null, status: 0, finalUrl: url };
  } finally {
    clearTimeout(timer);
  }
}

/** Stub de fallback: o iframe navega para a URL original (sandbox ativo). */
export function buildEmbedFallbackHtml(url: string): string {
  const safe = JSON.stringify(url).replace(/</g, "\\u003c");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#000;overflow:hidden}</style></head><body><script>location.replace(${safe});</script></body></html>`;
}

export interface EmbedPlayerHtmlMeta {
  /** HTML sanitizado pronto para servir (ou o stub de fallback). */
  html: string;
  /** true quando o fetch falhou e `html` é o stub de fallback. */
  fellBack: boolean;
  /** HTML cru pré-sanitização (regra do rawHtml); null no fallback. */
  rawHtml: string | null;
}

// O cache guarda o meta completo {html, fellBack, rawHtml} — nunca só o
// HTML — para o probe continuar detectando player no rawHtml mesmo em hit
// de cache (nunca no HTML sanitizado). Fallback NÃO é cacheado: uma falha
// transitória (403/timeout) não pode virar "sucesso" por 5 minutos.
const htmlCache = new Map<string, { at: number; value: EmbedPlayerHtmlMeta; bytes: number }>();
// Orçamento em BYTES além do teto de entradas: cada entrada guarda
// html+rawHtml (até ~4MB) e 400 entradas cheias estourariam o heap.
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
let htmlCacheBytes = 0;

function cacheDelete(key: string): void {
  const hit = htmlCache.get(key);
  if (hit) htmlCacheBytes -= hit.bytes;
  htmlCache.delete(key);
}

function cacheGet(key: string): EmbedPlayerHtmlMeta | null {
  const hit = htmlCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cacheDelete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key: string, value: EmbedPlayerHtmlMeta): void {
  if (value.fellBack) return;
  const bytes = (value.html?.length || 0) + (value.rawHtml?.length || 0);
  if (bytes > CACHE_MAX_BYTES) return;
  cacheDelete(key);
  while (htmlCache.size >= CACHE_MAX_ENTRIES || htmlCacheBytes + bytes > CACHE_MAX_BYTES) {
    const oldest = htmlCache.keys().next().value;
    if (oldest === undefined) break;
    cacheDelete(oldest);
  }
  htmlCache.set(key, { at: Date.now(), value, bytes });
  htmlCacheBytes += bytes;
}

/** Remove uma entrada do cache (ex.: upstream respondeu 401/403/404/410). */
export function invalidateEmbedCache(url: string): void {
  // Chave inclui a origem (HTML absolutizado difere localhost × produção):
  // invalida todas as variantes da URL.
  for (const key of [...htmlCache.keys()]) {
    if (key === url || key.endsWith(`\n${url}`)) cacheDelete(key);
  }
}

/**
 * Resolve a página embed: segue redirects HTTP + stubs meta-refresh (até
 * REDIRECT_HOPS saltos), sanitiza a página final e devolve o HTML pronto.
 * Em caso de falha devolve o stub de fallback (location.replace original).
 */
export async function resolveEmbedPlayerHtml(url: string, proxyOrigin?: string): Promise<string> {
  const { html } = await resolveEmbedPlayerHtmlWithMeta(url, proxyOrigin);
  return html;
}

/**
 * Variante que devolve metadata sobre o resultado — usada pelo probe
 * /api/embed-probe para saber se o HTML veio do stub de fallback (fetch
 * falhou) ou de uma página real sanitizada. Sucesso é cacheado com o meta
 * completo; fallback nunca entra no cache.
 */
export async function resolveEmbedPlayerHtmlWithMeta(url: string, proxyOrigin?: string): Promise<EmbedPlayerHtmlMeta> {
  const origin = normalizeEmbedProxyOrigin(proxyOrigin);
  const cacheKey = `${origin}\n${url}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  let current = unwrapKnownEmbedUrl(url);
  recordDiscoveredEmbedHost(current);
  let html: string | null = null;
  let lastHopUrl = current;
  for (let hop = 0; hop < REDIRECT_HOPS; hop++) {
    const page = await fetchHtml(current, hop > 0 ? lastHopUrl : undefined);
    if (page.html == null) {
      if (shouldInvalidateEmbedCache(page.status)) {
        invalidateEmbedCache(url);
        invalidateEmbedCache(current);
        invalidateEmbedCache(page.finalUrl);
      }
      html = null;
      break;
    }
    html = page.html;
    lastHopUrl = current;
    // URL final após redirects HTTP: é dela que saem <base>, host
    // descoberto e a resolução de stubs — não da URL pedida.
    if (page.finalUrl && page.finalUrl !== current && isSafePublicHttpsUrl(page.finalUrl)) {
      current = page.finalUrl;
      recordDiscoveredEmbedHost(current);
    }
    const next = extractRedirectUrl(page.html, current);
    if (next && next !== current && isSafePublicHttpsUrl(next)) {
      current = unwrapKnownEmbedUrl(next);
      recordDiscoveredEmbedHost(current);
      continue;
    }
    break;
  }

  if (html != null) {
    const meta: EmbedPlayerHtmlMeta = { html: sanitizeEmbedHtml(html, current, origin), fellBack: false, rawHtml: html };
    cacheSet(cacheKey, meta);
    return meta;
  }
  return { html: buildEmbedFallbackHtml(url), fellBack: true, rawHtml: null };
}

// ---------------------------------------------------------------------------
// Handler express
// ---------------------------------------------------------------------------

function buildDeniedHtml(): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#000;color:#555;display:flex;align-items:center;justify-content:center;font:13px system-ui,sans-serif}</style></head><body><div>Fonte não permitida.</div></body></html>`;
}

export async function handleEmbedPlayerRequest(req: Request, res: Response): Promise<void> {
  const raw = typeof req.query.url === "string" ? req.query.url : "";
  // Navegação top-level (URL colada na aba) não é player: sem o iframe
  // sandbox do LivePlayerModal, o HTML de terceiro rodaria same-origin.
  // Sec-Fetch-Dest=document só vem em navegação de documento; iframe
  // (inclusive filho reescrito) manda dest=iframe e cliente antigo sem
  // Sec-Fetch segue protegido pelo CSP sandbox abaixo.
  if (String(req.headers?.["sec-fetch-dest"] || "").toLowerCase() === "document") {
    res.status(403)
      .set("Content-Type", "text/html; charset=utf-8")
      .set("Cache-Control", "no-store")
      .set("Referrer-Policy", "no-referrer")
      .set("X-Content-Type-Options", "nosniff")
      .set("Content-Security-Policy", EMBED_HTML_SANDBOX_CSP)
      .send(buildDeniedHtml());
    return;
  }
  if (!raw || !isAllowedEmbedUrl(raw)) {
    res.status(403)
      .set("Content-Type", "text/html; charset=utf-8")
      .set("Cache-Control", "no-store")
      .set("Referrer-Policy", "no-referrer")
      .set("X-Content-Type-Options", "nosniff")
      .set("Content-Security-Policy", EMBED_HTML_SANDBOX_CSP)
      .send(buildDeniedHtml());
    return;
  }
  try {
    const requestOrigin = deriveWatchRequestOrigin(
      req.headers?.host,
      req.headers?.["x-forwarded-proto"] as string | undefined,
      req.protocol,
    );
    const { html, fellBack } = await resolveEmbedPlayerHtmlWithMeta(raw, requestOrigin);
    res.status(200)
      .set("Content-Type", "text/html; charset=utf-8")
      .set("Cache-Control", embedCacheControl(fellBack))
      .set("Referrer-Policy", "no-referrer")
      .set("X-Content-Type-Options", "nosniff")
      .set("Content-Security-Policy", EMBED_HTML_SANDBOX_CSP)
      .send(html);
  } catch {
    res.status(502)
      .set("Content-Type", "text/html; charset=utf-8")
      .set("Cache-Control", "no-store")
      .set("Referrer-Policy", "no-referrer")
      .set("X-Content-Type-Options", "nosniff")
      .set("Content-Security-Policy", EMBED_HTML_SANDBOX_CSP)
      .send(buildEmbedFallbackHtml(raw));
  }
}

/** [TESTES] Limpa o cache em memória. */
export function __clearEmbedCacheForTests(): void {
  htmlCache.clear();
  htmlCacheBytes = 0;
}

/** [TESTES] Limpa os hosts descobertos em memória. */
export function __clearDiscoveredEmbedHostsForTests(): void {
  discoveredHosts.clear();
}

// ---------------------------------------------------------------------------
// Probe de vida (sem servir o HTML) — usado pelo LivePlayerModal para
// saber quais servidores embed estão realmente funcionando antes de
// setar o iframe src. Reaproveita o mesmo cache 5min/400 do proxy.
// ---------------------------------------------------------------------------

export interface EmbedProbeResult {
  /** URL original consultada. */
  url: string;
  /** Resposta HTTP geral (deny/fetch_failed/ok). */
  status: "ok" | "denied" | "fetch_failed";
  /** true quando o proxy caiu no stub de fallback (location.replace) — página original não foi buscada. */
  fallback: boolean;
  /** Tamanho do HTML sanitizado servido pelo proxy (bytes UTF-8). */
  sizeBytes: number;
  /** HTML tem indícios de player (video tag, iframe aninhado, libs como jwplayer/videojs/clappr/hls.js...). */
  hasPlayer: boolean;
  /** Veredito final: o iframe provavelmente vai renderizar um player. */
  alive: boolean;
  /** Timestamp do probe (ms). */
  probedAt: number;
}

const PLAYER_RE =
  /<(?:video|iframe)\b|jwplayer|videojs|video\.js|clappr|dplayer|plyr|bitmovin|shaka(?:-player)?|flowplayer|fluidplayer|hls\.js|\.m3u8|hlsjs/i;

/**
 * Probeia uma URL embed: resolve via o mesmo pipeline do proxy (cache +
 * redirects + sanitização) e devolve um veredito sem servir o HTML.
 *
 * - status "denied": host fora do allowlist (não é fonte MinhaTela).
 * - status "fetch_failed" + fallback true: o servidor não conseguiu buscar
 *   a página original (404, 403 Cloudflare, timeout) — caiu no stub.
 * - status "ok" + hasPlayer true: a página tem player real → alive.
 * - status "ok" + hasPlayer false + sizeBytes grande: página carregou mas
 *   não encontramos player → indeterminado (conservadoramente alive).
 * - status "ok" + sizeBytes pequeno: provável stub → !alive.
 */
export async function probeEmbedPlayer(url: string, proxyOrigin?: string): Promise<EmbedProbeResult> {
  const probedAt = Date.now();
  if (!isAllowedEmbedUrl(url)) {
    return { url, status: "denied", fallback: false, sizeBytes: 0, hasPlayer: false, alive: false, probedAt };
  }
  let html: string;
  let rawHtml: string | null;
  let fellBack: boolean;
  try {
    const meta = await resolveEmbedPlayerHtmlWithMeta(url, proxyOrigin);
    html = meta.html;
    rawHtml = meta.rawHtml;
    fellBack = meta.fellBack;
    // O cache é responsabilidade do resolve (sucesso com meta completo;
    // fallback nunca é cacheado).
  } catch {
    return { url, status: "fetch_failed", fallback: true, sizeBytes: 0, hasPlayer: false, alive: false, probedAt };
  }
  // hasPlayer examina SOMENTE o HTML cru pré-sanitização (regra do
  // rawHtml, AGENTS.md §8) — nunca o HTML sanitizado, cujo JS injetado
  // contém nomes de libs (bitmovin, shaka...) e daria falso positivo.
  // Sem rawHtml (fallback) não há player para detectar.
  const probeHtml = rawHtml ?? "";
  // Para meuplayeronlinehd.com/myplay/watch(.html|2.html)?id=X:
  // watch2.html é um arquivo único de 262KB com dezenas de branches `if (id === "...")`.
  // Avaliar apenas o bloco correspondente ao `id` consultado (evita falso-positivo OFF 200
  // causado por `localhost70.xyz` em outros canais, e detecta IDs ausentes/mortos como `bmec`).
  let targetSnippet = probeHtml;
  try {
    const parsedUrl = new URL(url);
    if (
      !fellBack &&
      parsedUrl.hostname.toLowerCase().endsWith("meuplayeronlinehd.com") &&
      /\/myplay\/watch2?\.html$/i.test(parsedUrl.pathname) &&
      /\bid\s*===?\s*["'][a-z0-9_-]+["']/i.test(probeHtml)
    ) {
      const chId = parsedUrl.searchParams.get("id");
      if (chId) {
        const escapedId = chId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const idBranchRe = new RegExp(`\\bid\\s*===?\\s*["']${escapedId}["']`);
        const match = idBranchRe.exec(probeHtml);
        if (!match) {
          return {
            url,
            status: "fetch_failed",
            fallback: false,
            sizeBytes: Buffer.byteLength(html, "utf-8"),
            hasPlayer: false,
            alive: false,
            probedAt,
          };
        }
        const rest = probeHtml.slice(match.index);
        const closeBrace = rest.indexOf("}");
        targetSnippet = closeBrace > 0 ? rest.slice(0, closeBrace + 1) : rest.slice(0, 450);
      }
    }
  } catch {}
  // Detecção de alvos quebrados / telas brancas de anúncio embutidas em iframes
  const isBrokenTarget = /dadinhodetapioca\.fun|localhost70\.xyz|s25-cloudfront-net\.lat\/stream\/[^\s"'<>]+\/error\.txt/i.test(targetSnippet)
    // Tela azul anti-cópia já no HTML cru: fonte morta pra nós, não player.
    || isAntiCopyBlockPage(targetSnippet);
  const hasPlayer = !isBrokenTarget && PLAYER_RE.test(targetSnippet);
  const probeBytes = Buffer.byteLength(targetSnippet, "utf-8");
  // vivo: NÃO caiu no stub de fallback E NÃO é alvo quebrado E (tem player OU HTML cru grande
  // o suficiente pra ser uma página real).
  const alive = !fellBack && !isBrokenTarget && (hasPlayer || probeBytes >= 4000);
  const sizeBytes = Buffer.byteLength(html, "utf-8");
  return {
    url,
    status: fellBack ? "fetch_failed" : "ok",
    fallback: fellBack,
    sizeBytes,
    hasPlayer,
    alive,
    probedAt,
  };
}
