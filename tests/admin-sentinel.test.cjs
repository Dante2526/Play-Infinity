const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

describe("Admin Sentinel & Guardião Byte Tests", () => {
  test("1. Verifica existência e exportações do serviço adminSentinel.ts", () => {
    const sentinelFile = path.join(__dirname, "..", "server", "services", "adminSentinel.ts");
    assert.ok(fs.existsSync(sentinelFile), "adminSentinel.ts deve existir");

    const content = fs.readFileSync(sentinelFile, "utf-8");
    assert.match(content, /export function getSentinelStatus/, "Deve exportar getSentinelStatus");
    assert.match(content, /export async function runSentinelCheck/, "Deve exportar runSentinelCheck");
    assert.match(content, /export async function registerAdminPushToken/, "Deve exportar registerAdminPushToken");
    assert.match(content, /export async function sendPushToAdmins/, "Deve exportar sendPushToAdmins");
    assert.match(content, /export function startAdminSentinel/, "Deve exportar startAdminSentinel");
  });

  test("2. Humor do Mascote Byte vem do status real (happy/warning/alert)", () => {
    // Religado à produção: antes reimplementava calculateMood localmente.
    // O mood é calculado em getSentinelStatus (adminSentinel.ts), sem
    // função pura exportada — wiring sobre o fonte real, na ordem certa:
    // error -> alert, qualquer alerta -> warning, senão happy.
    const content = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(content, /let mood: SentinelStatus\["mood"\] = "happy";\s*if \(sorted\.some\(\(a\) => a\.level === "error"\)\) mood = "alert";\s*else if \(sorted\.length > 0\) mood = "warning";/);
  });

  test("3. Anti-spam por assinatura de estado (sem cooldown): mesmo estado não re-pusha", () => {
    // Religado à produção: o cooldown de 2h foi substituído por assinatura
    // de estado (letra E). alertStateSignature real é extraída e executada;
    // needsPush é verificado por wiring.
    const { loadProduction } = require("./_prod-extract.cjs");
    const { alertStateSignature } = loadProduction("server/services/sentinelShared.ts", ["alertStateSignature"]);
    const channel = { id: "channel:premiere-1", category: "tv", level: "error", metadata: {} };
    assert.strictEqual(alertStateSignature(channel), "tv|error");
    // Mesmo episódio/estado -> mesma assinatura -> needsPush falso.
    assert.strictEqual(alertStateSignature({ ...channel }), alertStateSignature(channel));
    // Mudança de nível/domínio/contagem muda a assinatura -> novo push.
    assert.notStrictEqual(alertStateSignature({ ...channel, level: "warning" }), alertStateSignature(channel));
    assert.strictEqual(
      alertStateSignature({ id: "bug:pending_reports", category: "bug", level: "warning", metadata: { count: 3 } }),
      "bug|warning|count:3"
    );
    const content = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(content, /function needsPush\(alert: SentinelAlert, forcePush: boolean\): boolean \{\s*if \(forcePush\) return true;\s*const stored = notifiedState\.get\(alert\.id\);\s*if \(!stored\) return true;/);
    assert.match(content, /return stored !== alertStateSignature\(alert\);/);
    assert.strictEqual(/PUSH_COOLDOWN_MS/.test(content), false, "Sem re-push por cooldown");
  });

  test("4. Service Worker possui tratador de clique para abrir o painel admin na aba certa", () => {
    const swFile = path.join(__dirname, "..", "public", "firebase-messaging-sw.js");
    assert.ok(fs.existsSync(swFile), "firebase-messaging-sw.js deve existir");

    const content = fs.readFileSync(swFile, "utf-8");
    assert.match(content, /notificationclick/, "Deve registrar o evento notificationclick");
    assert.match(content, /urlToOpen/, "Deve extrair a URL de destino da notificação");
    assert.match(content, /clients\.openWindow/, "Deve abrir a janela com openWindow caso o browser esteja em segundo plano");
    assert.match(content, /\/logo\.png/, "Deve usar o logotipo oficial do Play Infinity");
  });

  test("5. Componente AdminMascotWidget renderiza estados e botões de ação Mobile-First", () => {
    const widgetFile = path.join(__dirname, "..", "src", "components", "AdminMascotWidget.tsx");
    assert.ok(fs.existsSync(widgetFile), "AdminMascotWidget.tsx deve existir");

    const content = fs.readFileSync(widgetFile, "utf-8");
    assert.match(content, /AdminMascotWidget/, "Deve exportar o componente AdminMascotWidget");
    assert.match(content, /onSelectSection/, "Deve receber a prop onSelectSection");
    assert.match(content, /\/api\/admin\/sentinel\/status/, "Deve consultar o status do Sentinela");
    assert.match(content, /\/api\/admin\/sentinel\/check-now/, "Deve permitir checagem manual imediata");
    assert.match(content, /ShieldCheck/, "Deve renderizar o ícone de guardião ShieldCheck");
    assert.match(content, /Testar Agora/, "Deve conter o botão centralizado de teste manual");
    assert.strictEqual(content.includes("Testar Push"), false, "Botão Testar Push deve ser removido da UI");
    assert.match(content, /viewBox="0 0 100 100"/, "Deve renderizar o SVG oficial do mascote Byte");
  });

  test("6. Rotas de Sentinela integradas no adminOpsRouter", () => {
    const opsFile = path.join(__dirname, "..", "server", "routes", "adminOps.ts");
    assert.ok(fs.existsSync(opsFile), "adminOps.ts deve existir");

    const content = fs.readFileSync(opsFile, "utf-8");
    assert.match(content, /\/sentinel\/status/, "Deve expor a rota /sentinel/status");
    assert.match(content, /\/sentinel\/check-now/, "Deve expor a rota /sentinel/check-now");
    assert.match(content, /\/sentinel\/register-token/, "Deve expor a rota /sentinel/register-token");
    assert.match(content, /\/sentinel\/test-push/, "Deve expor a rota /sentinel/test-push");
  });

  test("7. Inicialização do Sentinela integrada no boot do server.ts", () => {
    const serverFile = path.join(__dirname, "..", "server.ts");
    assert.ok(fs.existsSync(serverFile), "server.ts deve existir");

    const content = fs.readFileSync(serverFile, "utf-8");
    assert.match(content, /startAdminSentinel/, "server.ts deve importar e inicializar startAdminSentinel");
  });

  test("8. Monitoramento e alerta de mudança de domínio do Vizer", () => {
    const vizerFile = path.join(__dirname, "..", "server", "services", "vizerDomains.ts");
    assert.ok(fs.existsSync(vizerFile), "vizerDomains.ts deve existir");
    const vizerContent = fs.readFileSync(vizerFile, "utf-8");
    assert.match(vizerContent, /detectedNewDomain/, "Deve capturar o novo domínio ao detectar redirecionamento");

    const sentinelFile = path.join(__dirname, "..", "server", "services", "adminSentinel.ts");
    const sentinelContent = fs.readFileSync(sentinelFile, "utf-8");
    assert.match(sentinelContent, /checkVizerHealth/, "Sentinela deve invocar checkVizerHealth");
    assert.match(sentinelContent, /scraper:vizer_domain/, "Sentinela deve gerar alerta scraper:vizer_domain");
    assert.match(sentinelContent, /domínio não validado/, "Alerta só quando o domínio novo não passa na validação automática");
    assert.match(vizerContent, /adoptVizerDomain/, "Migração válida é adotada automaticamente, sem deploy");
  });

  test("9. Reteste de confirmação anti-falso-positivo e delay de boot de 45s", () => {
    const sentinelFile = path.join(__dirname, "..", "server", "services", "adminSentinel.ts");
    const content = fs.readFileSync(sentinelFile, "utf-8");
    assert.match(content, /recuperado na retentativa \(falso alarme evitado\)/, "Sentinela deve executar retentativa antes de disparar alerta");
    assert.match(content, /(45000|45\s*\*\s*1000)/, "Boot deve aguardar 45s para estabilização de caches e SQLite");
  });

  test("10. Suporte a Pluto TV / AES-128 e atualização de catálogo de TV", () => {
    const extCatFile = path.join(__dirname, "..", "server", "services", "externalCatalog.ts");
    const content = fs.readFileSync(extCatFile, "utf-8");
    assert.match(content, /pluto\.tv/, "RELIABLE_CDN_PATTERNS deve incluir pluto.tv");
    assert.match(content, /#EXT-X-KEY:/, "Deve validar chave AES (EXT-X-KEY) do stream criptografado, sem exigir magic bytes do segmento cifrado");
    assert.match(content, /METHOD=NONE/, "Chave só é sondada quando o método não é NONE (AES-128 real)");

    // Verifica se o arquivo de canais existe localmente (pode não ter dados da VPS)
    const channelsPath = path.join(__dirname, "..", "data", "external-channels.txt");
    if (fs.existsSync(channelsPath)) {
      const channelsTxt = fs.readFileSync(channelsPath, "utf-8");
      // DreamWorks descontinuado não deve estar no catálogo
      assert.strictEqual(/canal:\s*DreamWorks/i.test(channelsTxt), false, "DreamWorks descontinuado deve estar removido do catalogo");
      // Pelo menos alguns canais Pluto TV devem estar presentes
      assert.match(channelsTxt, /pluto\.tv/i, "Catálogo deve conter canais Pluto TV");
    }
  });

  test("11. Trava anti-duplicação em cluster PM2 e supressão de push no boot frio", () => {
    const sentinelFile = path.join(__dirname, "..", "server", "services", "adminSentinel.ts");
    const content = fs.readFileSync(sentinelFile, "utf-8");
    assert.match(content, /NODE_APP_INSTANCE/, "Sentinela deve verificar NODE_APP_INSTANCE para prevenir duplicidade no cluster PM2");
    assert.match(content, /runSentinelCheck\(false,\s*true\)/, "Boot inicial deve executar com skipPush=true para evitar falsos alarmes no reinício");
    assert.match(content, /setTimeout\(resolve,\s*2500\)/, "Reteste deve aguardar janela ampliada de 2500ms");
  });

  test("12. Push de canal só após 2 rodadas consecutivas de falha", () => {
    const content = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(content, /CHANNEL_FAILS_BEFORE_PUSH = 2/, "Deve exigir 2 falhas seguidas");
    assert.match(content, /confirmedDown/, "Push deve depender da confirmação de queda");
    assert.match(content, /channelConsecutiveFails\.delete\(alertId\)/, "Contador deve zerar quando o canal volta");
  });

  test("13. Push-resumo: confirmações escalonadas (>= 2) viram 1 resumo agrupado por fonte", () => {
    const content = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(content, /channelAlerts.length >= 2/, "2+ confirmações na mesma rodada agrupam");
    assert.match(content, /mass_outage/, "Deve criar notificação resumo");
    assert.match(content, /groupChannelAlerts\(channelAlerts\)/, "Resumo é agrupado por fonte/base");
    // Re-notificação só em mudança de estado (assinatura), sem cooldown de re-push
    assert.match(content, /notifiedState/, "Assinatura do estado notificado é persistida");
    assert.strictEqual(/PUSH_COOLDOWN_MS/.test(content), false, "Re-push por cooldown foi removido");
  });

  test("14. Bateria de verificação a cada 20 minutos (aumentado de 15)", () => {
    const content = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(content, /CHECK_INTERVAL_MS = 20 \* 60 \* 1000/, "Intervalo entre baterias deve ser de 20 minutos");
    assert.strictEqual(/CHECK_INTERVAL_MS = 15/.test(content), false, "Intervalo antigo de 15 minutos deve ter sido removido");
    // A dupla verificação continua exigindo 2 baterias com erro (20 min entre elas)
    assert.match(content, /CHANNEL_FAILS_BEFORE_PUSH = 2/, "Confirmação de queda continua exigindo 2 rodadas seguidas");
  });

  test("15. Abrir/recarregar/fechar o painel NÃO dispara verificação e NÃO reseta o ciclo", () => {
    const opsFile = path.join(__dirname, "..", "server", "routes", "adminOps.ts");
    const ops = fs.readFileSync(opsFile, "utf-8");

    // Handler da rota de status é SOMENTE LEITURA: nunca chama runSentinelCheck
    const statusBlock = ops.slice(ops.indexOf('"/sentinel/status"'), ops.indexOf('"/sentinel/check-now"'));
    assert.match(statusBlock, /getSentinelStatus/, "GET /sentinel/status deve ler o status");
    assert.strictEqual(
      statusBlock.includes("runSentinelCheck"),
      false,
      "GET /sentinel/status deve ser leitura pura (sem rodar bateria)"
    );

    // Widget: no mount e no polling de 30s consulta apenas o status; check-now
    // só existe no handler do botão manual "Testar Agora"
    const widgetFile = path.join(__dirname, "..", "src", "components", "AdminMascotWidget.tsx");
    const widget = fs.readFileSync(widgetFile, "utf-8");
    // Bloco do useEffect de mount/polling (o que contém o interval de 30s)
    const pollStart = widget.lastIndexOf("useEffect(() => {", widget.indexOf("30000"));
    const mountBlock = widget.slice(pollStart, widget.indexOf("30000"));
    assert.strictEqual(
      mountBlock.includes("check-now"),
      false,
      "Carregar a página NÃO deve chamar check-now (nenhuma verificação no load)"
    );
    assert.match(mountBlock, /fetchStatus/, "Mount/polling deve apenas ler o status (leitura pura)");
    const checkNowCalls = (widget.match(/check-now/g) || []).length;
    assert.strictEqual(checkNowCalls, 1, "check-now deve existir apenas no botão manual Testar Agora");
    // A única ocorrência de check-now está dentro do handler do botão manual
    const hIdx = widget.indexOf("const handleCheckNow");
    const cnIdx = widget.indexOf("check-now");
    assert.ok(
      hIdx > -1 && cnIdx > hIdx && cnIdx < hIdx + 1500,
      "check-now deve estar dentro de handleCheckNow (botão manual), não no load"
    );

    // A checagem manual é silenciosa: não conta rodada nem dispara push
    assert.match(ops, /requestSentinelCheck\(forcePush\)/, "check-now deve passar pela solicitação entre instâncias (manual, sem push salvo forcePush)");
    const sentinelSrc = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinelSrc, /runSentinelCheck\(forcePush, !forcePush, true\)/, "Na primária, check manual roda sem push salvo forcePush");
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /manual[^]{0,600}não conta para o ciclo de 20 min/s, "Bateria manual não deve contar para o ciclo");
  });

  test("16. Ciclo persistido no Firestore: sobrevive a restarts e mantém cluster coerente", () => {
    const sentinelFile = path.join(__dirname, "..", "server", "services", "adminSentinel.ts");
    const content = fs.readFileSync(sentinelFile, "utf-8");

    assert.match(content, /async function persistCycleState/, "Deve exportar persistência do ciclo");
    assert.match(content, /async function restoreCycleState/, "Deve exportar restauração do ciclo");
    assert.match(content, /sentinel_cycle/, "Deve usar o doc system_settings/sentinel_cycle");

    // Restaura no início da bateria (antes de qualquer decisão de push)
    assert.match(content, /await restoreCycleState\(\)/, "Toda bateria deve restaurar o ciclo antes de decidir push");
    // Persiste no fim (fire-and-forget, sem derrubar a bateria em caso de falha)
    assert.match(content, /persistCycleState\(\)\.catch/, "Fim da bateria deve persistir o ciclo em fire-and-forget");
    // Mescla conservadora entre instâncias/restarts: maior streak e anti-spam mais recente
    assert.match(content, /channelFails/, "Streaks de falha devem ser persistidos");
    assert.match(content, /notifiedState/, "Assinaturas de push devem ser persistidas");
    assert.match(content, /lastBatteryAt/, "Hora da última bateria deve ser persistida");
  });

  test("17. Isolamento estrito: alertas do Painel Admin NUNCA vão para o aplicativo de conta comum de assistir (mesmo compartilhando o e-mail naylanmoreira350@gmail.com)", () => {
    const sentinelFile = path.join(__dirname, "..", "server", "services", "adminSentinel.ts");
    const sentinel = fs.readFileSync(sentinelFile, "utf-8");

    // getAdminPushTokens deve ler exclusivamente de system_settings/admin_push_tokens
    // e NUNCA consultar a coleção "usuarios" para puxar fcmToken/fcmTokens da conta de assistir
    const getTokensBlock = sentinel.slice(
      sentinel.indexOf("export async function getAdminPushTokens"),
      sentinel.indexOf("export async function sendPushToAdmins")
    );
    assert.match(getTokensBlock, /admin_push_tokens/, "getAdminPushTokens deve ler system_settings/admin_push_tokens");
    assert.strictEqual(
      getTokensBlock.includes('collection("usuarios")'),
      false,
      "getAdminPushTokens NUNCA deve puxar fcmToken/fcmTokens da coleção usuarios (conta de assistir)"
    );

    // sendPushToAdmins deve enviar apenas webpush.notification + data (sem notification top-level nativo Android)
    const sendPushBlock = sentinel.slice(
      sentinel.indexOf("export async function sendPushToAdmins"),
      sentinel.indexOf("export async function runSentinelCheck")
    );
    assert.match(sendPushBlock, /webpush:\s*\{\s*notification:/s, "sendPushToAdmins deve usar webpush.notification para o Painel Admin");
    assert.strictEqual(
      /const message\s*=\s*\{\s*notification:/s.test(sendPushBlock),
      false,
      "sendPushToAdmins não deve ter notification top-level que acione o APK nativo de assistir"
    );

    // Frontend: registerAdminFcmToken bloqueia Capacitor.isNativePlatform() e não escreve fcmTokens em usuarios
    const pushFile = path.join(__dirname, "..", "src", "services", "pushNotifications.ts");
    const pushSrc = fs.readFileSync(pushFile, "utf-8");
    const regAdminBlock = pushSrc.slice(pushSrc.indexOf("export async function registerAdminFcmToken"));
    assert.match(
      regAdminBlock,
      /if\s*\(Capacitor\.isNativePlatform\(\)\)\s*\{\s*return null;\s*\}/s,
      "registerAdminFcmToken deve retornar null imediatamente no app nativo de assistir"
    );
    assert.match(regAdminBlock, /FCM_ADMIN_LOCAL_TOKEN_KEY/, "Deve usar chave local separada para o token do Painel Admin");
    assert.strictEqual(
      regAdminBlock.includes('doc(db, "usuarios"'),
      false,
      "registerAdminFcmToken não deve gravar token do Painel Admin no documento usuarios da conta de assistir"
    );
  });

  // -----------------------------------------------------------------------
  // Letras A–F: agrupamento, probe justo, anti-fantasma, instância,
  // dispensa e poda.
  // -----------------------------------------------------------------------
  function loadTsModule(relPath, extraGlobals = {}) {
    let ts;
    try {
      ts = require("typescript");
    } catch {
      return null; // sem node_modules local: unidade roda no CI
    }
    const vm = require("node:vm");
    const source = fs.readFileSync(path.join(__dirname, "..", relPath), "utf-8");
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    const exports = {};
    // URL/setTimeout são globais do Node que o contexto VM não herda
    // (channelSourceInfo usa new URL; sem isso caía no catch 'outra').
    vm.runInNewContext(js, { exports, console, URL, setTimeout, clearTimeout, ...extraGlobals });
    return exports;
  }

  test("18. (A) Agrupamento por fonte/base e badge canais/grupos", (t) => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (!shared) return t.skip('typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa');
    const mk = (id, source, label, code, detectedAt) => ({
      id: `channel:${id}`, category: "tv", level: "error", title: id, message: "",
      detectedAt, metadata: { channelId: id, source, sourceLabel: label, statusCode: code, lastSeenAt: detectedAt + 1000 },
    });
    const alerts = [
      mk("a", "saimo-externo", "Saimo (catálogo externo)", 502, 100),
      mk("b", "saimo-externo", "Saimo (catálogo externo)", 502, 50),
      mk("c", "saimo", "Saimo (fonte dinâmica)", 404, 200),
      { id: "bug:pending_reports", category: "bug", level: "warning", title: "bug", message: "", detectedAt: 300, metadata: { count: 2 } },
    ];
    const groups = shared.groupChannelAlerts(alerts);
    assert.strictEqual(groups.length, 2);
    assert.strictEqual(groups[0].key, "saimo-externo");
    assert.strictEqual(groups[0].count, 2);
    assert.strictEqual(groups[0].statusCodes["502"], 2);
    assert.strictEqual(groups[0].oldestDetectedAt, 50);
    const badge = shared.sentinelBadge(alerts, 1);
    assert.deepStrictEqual(
      { channelsDown: badge.channelsDown, channelGroups: badge.channelGroups, otherAlerts: badge.otherAlerts, dismissedDown: badge.dismissedDown },
      { channelsDown: 3, channelGroups: 2, otherAlerts: 1, dismissedDown: 1 }
    );
    const widget = fs.readFileSync(path.join(__dirname, "..", "src", "components", "AdminMascotWidget.tsx"), "utf-8");
    // Visual original do Byte (pedido do dono): sem grupos/categorias/
    // filtros dentro dele — agrupamento segue só no backend/push-resumo.
    assert.match(widget, /ocorrências que precisam de atenção no painel/, "Balão original");
    assert.doesNotMatch(widget, /Filtrar por fonte|Filtrar por status|Dispensar grupo/, "Sem categorias/filtros na UI");
  });

  test("19. (B) Probe justo: hairpin local com timeout, 403/timeout inconclusivos, orçamento do proxy", async (t) => {
    const probeMod = loadTsModule("server/services/liveChannelProbe.ts", {
      process: { env: { PORT: "3000" } },
      AbortSignal,
      fetch: async (url, opts) => {
        assert.match(String(url), /^http:\/\/127\.0\.0\.1:3000\/api\/external-channel/, "Resolve via 127.0.0.1, sem hairpin público");
        assert.ok(opts.signal, "Fetch de resolução tem timeout (AbortSignal)");
        return { ok: true, status: 200, json: async () => ({ success: true, url: "/api/live-stream-proxy?url=x&sig=y" }) };
      },
    });
    if (!probeMod) return t.skip('typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa');
    assert.ok(probeMod.PROBE_BUDGETS_MS.resolveLocalProxy >= 8000, "Timeout de resolução cobre deadline do resolver (8s)");
    assert.ok(probeMod.PROBE_BUDGETS_MS.viaLiveStreamProxy >= 8000, "Timeout via proxy cobre upstream do live-stream-proxy (8s)");

    const budgets = [];
    const ok = await probeMod.probeChannelServers(
      [{ url: "/api/external-channel?name=X" }],
      async (url, timeout) => { budgets.push(timeout); return { online: true, statusCode: 200 }; }
    );
    assert.strictEqual(ok.online, true);
    assert.ok(budgets[0] >= 8000, "Re-sondagem usa orçamento >= proxy");

    // Mix morto conclusivo + inconclusivo = inconclusivo (não é prova de morte)
    const mixed = await probeMod.probeChannelServers(
      [{ url: "https://a.example.com/x.m3u8" }, { url: "https://b.example.com/y.m3u8" }],
      async (url) => url.includes("a.example")
        ? { online: false, statusCode: 404 }
        : { online: false, inconclusive: true, reason: "forbidden", statusCode: 403 }
    );
    assert.strictEqual(mixed.online, false);
    assert.strictEqual(mixed.inconclusive, true);

    // 502 é transitório de upstream/CDN: inconclusivo, nunca morte
    // (item 21 — 401/408/502/503 contavam como morte e removiam canal).
    const upstream = await probeMod.probeChannelServers(
      [{ url: "https://a.example.com/x.m3u8" }],
      async () => ({ online: false, statusCode: 502 })
    );
    assert.strictEqual(upstream.inconclusive, true);
    assert.strictEqual(upstream.statusCode, 502);

    // Todos mortos conclusivos (404) = morto
    const dead = await probeMod.probeChannelServers(
      [{ url: "https://a.example.com/x.m3u8" }],
      async () => ({ online: false, statusCode: 404 })
    );
    assert.strictEqual(dead.inconclusive, undefined);
    assert.strictEqual(dead.statusCode, 404);

    // Fonte/base do canal para agrupamento
    assert.strictEqual(probeMod.channelSourceInfo([{ url: "/api/saimo-source?channel=x" }]).key, "saimo");
    assert.strictEqual(probeMod.channelSourceInfo([{ url: "/api/external-channel?name=X" }]).key, "saimo-externo");
    assert.strictEqual(probeMod.channelSourceInfo([{ url: "https://cdn.exemplo.com/x.m3u8" }]).key, "host:cdn.exemplo.com");
    assert.strictEqual(probeMod.hasResolverNegativeCache([{ url: "/api/external-channel?name=X" }]), true);

    // Classificação no probeLiveStreamUrl: 403/429/504/timeout/stale inconclusivos
    const iptv = fs.readFileSync(path.join(__dirname, "..", "server", "routes", "iptv.ts"), "utf-8");
    assert.match(iptv, /response\.status === 403 \|\| response\.status === 429 \|\| response\.status === 504/);
    assert.match(iptv, /EXT-X-ENDLIST/, "Playlist encerrada é stale/inconclusiva");
    assert.match(iptv, /reason: "stale"/);
    assert.match(iptv, /inconclusive: true, reason: "timeout"/);

    // Retry fora do cache negativo (52s > 45s) e janela do breaker no Sentinela
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /RECHECK_AFTER_NEGATIVE_CACHE_MS = 52_000/);
    assert.match(sentinel, /SOURCE_BREAKER_WINDOW_MS = 32 \* 60 \* 1000/);
    assert.match(sentinel, /breaker-fonte/);
  });

  test("20. (C) Anti-fantasma: TTL, detectedAt preservado, watchdog do isProbing", () => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (shared) {
      const alert = { id: "channel:x", category: "tv", level: "error", title: "", message: "", detectedAt: 0, metadata: { lastSeenAt: 1000 } };
      assert.strictEqual(shared.isAlertExpired(alert, 1000 + 2 * 60 * 60 * 1000 + 1, 2 * 60 * 60 * 1000), true);
      assert.strictEqual(shared.isAlertExpired(alert, 2000, 2 * 60 * 60 * 1000), false);
    }
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /detectedAt: existing \? existing\.detectedAt : alert\.detectedAt/, "detectedAt original preservado no upsert");
    assert.match(sentinel, /PROBING_MAX_MS = 15 \* 60 \* 1000/, "isProbing tem teto");
    assert.match(sentinel, /INCONCLUSIVE_EXPIRE_STREAK = 3/, "Inconclusivo repetido expira o episódio");
    assert.match(sentinel, /Sem servidor titular/, "Canal sem titular encerra episódio (sem fantasma)");
  });

  test("21. (D) Instância: snapshot compartilhado e check manual com dupla verificação", () => {
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /export async function getSentinelStatusShared/);
    assert.match(sentinel, /export async function requestSentinelCheck/);
    assert.match(sentinel, /snapshot:/, "Primária grava snapshot do painel");
    assert.match(sentinel, /checkRequest/, "Secundária solicita verificação à primária");
    assert.match(sentinel, /if \(!isPrimaryInstance\(\)\) return;/, "Secundária não sobrescreve o snapshot");
    const ops = fs.readFileSync(path.join(__dirname, "..", "server", "routes", "adminOps.ts"), "utf-8");
    assert.match(ops, /getSentinelStatusShared\(\)/, "Status serve o estado compartilhado");
  });

  test("22. (E) Dispensa por episódio: não ressuscita, volta+queda alerta de novo, prazo opcional", () => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (shared) {
      const alert = { id: "channel:x", category: "tv", level: "error", title: "", message: "", detectedAt: 1000, metadata: {} };
      const dismissal = { dismissedAt: 2000, episodeDetectedAt: 1000 };
      assert.strictEqual(shared.isDismissalActive(dismissal, alert, 3000), true, "Mesmo episódio: continua dispensado");
      assert.strictEqual(
        shared.isDismissalActive(dismissal, { ...alert, detectedAt: 5000 }, 6000),
        false,
        "Episódio novo (voltou e caiu): dispensa não vale"
      );
      assert.strictEqual(
        shared.isDismissalActive({ ...dismissal, until: 2500 }, alert, 3000),
        false,
        "Prazo de dispensa vencido: alerta reaparece"
      );
      // Assinatura: statusCode de canal não muda o estado; contagem de bugs muda
      const a1 = { ...alert, metadata: { statusCode: 404 } };
      const a2 = { ...alert, metadata: { statusCode: 502 } };
      assert.strictEqual(shared.alertStateSignature(a1), shared.alertStateSignature(a2));
      const bug1 = { id: "bug:pending_reports", category: "bug", level: "warning", title: "", message: "", detectedAt: 0, metadata: { count: 1 } };
      const bug2 = { ...bug1, metadata: { count: 3 } };
      assert.notStrictEqual(shared.alertStateSignature(bug1), shared.alertStateSignature(bug2));
    }
    const ops = fs.readFileSync(path.join(__dirname, "..", "server", "routes", "adminOps.ts"), "utf-8");
    assert.match(ops, /\/sentinel\/dismiss/, "Rota de dispensa em massa existe");
  });

  test("23. (F/H) Poda por prazo desligada por padrão; auto-remoção ligada; reversível via blockedChannelIds", () => {
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /SENTINEL_PRUNE_AFTER_DAYS/, "Prazo configurável por env/painel");
    assert.match(sentinel, /if \(!pruneConfig\.enabled \|\| pruneConfig\.afterDays <= 0\) return;/, "Sem varredura por prazo enquanto desligada");
    assert.match(sentinel, /autoRemove: process\.env\.SENTINEL_AUTO_REMOVE !== "0"/, "Auto-remoção ligada por padrão (letra H)");
    assert.match(sentinel, /blockedChannelIds/, "Oculta pelo mecanismo existente de ocultos");
    assert.match(sentinel, /prunedRegistry/, "Registro de podados para restaurar");
    assert.match(sentinel, /export async function restorePrunedChannel/, "Restauração pelo admin");
    const ops = fs.readFileSync(path.join(__dirname, "..", "server", "routes", "adminOps.ts"), "utf-8");
    assert.match(ops, /\/sentinel\/prune-config/);
    assert.match(ops, /\/sentinel\/pruned\/restore/);
  });
});
