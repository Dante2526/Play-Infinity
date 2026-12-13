// Prioridade 4 Live/Byte: auto-remoção com re-sondagem fresca, guarda
// anti-tranches, dispensa respeitada, servidor único com teto/backoff,
// voz só da hipótese primária, troca externa sem vazar servidor/embed,
// embed honesto, referer/UA, DASH sem canal fixo, prev/next fora da
// lista, snapshot vivo, bloqueado que não ressuscita em rename e cópia
// custom que não congela URL antiga. Hermético: sem rede/streams.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

// Padrão da casa: esbuild -> bun build -> Node importa o .ts direto
// (type stripping, CI sem bun). Módulos puros carregam nos três caminhos.
async function loadModule(entry) {
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    return mod.exports;
  } catch {
    try {
      const tmp = path.join(os.tmpdir(), `playinfinity-p4-${path.basename(entry)}.cjs`);
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      return require(tmp);
    } catch {
      return import(path.join(root, `${entry}.ts`));
    }
  }
}

let shared, voice, liveData, streamUrl;
before(async () => {
  shared = await loadModule('server/services/sentinelShared');
  voice = await loadModule('src/utils/liveVoiceCommands');
  liveData = await loadModule('src/data/liveChannels');
  streamUrl = await loadModule('src/services/liveStreamUrl');
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const mkAlert = (id, source = 'saimo-externo') => ({
  id: `channel:${id}`, category: 'tv', level: 'error', title: id, message: '',
  detectedAt: 1000,
  metadata: { channelId: id, channelName: id, source, sourceLabel: source, statusCode: 502, lastSeenAt: 2000 },
});
const confirmedOf = (ids) => Object.fromEntries(ids.map((id, i) => [`channel:${id}`, 1000 + i]));

// ── Byte #12/#13 + dispensa ────────────────────────────────────────────────
test('byte: confirmação persistida sem re-sondagem fresca não remove', () => {
  const alerts = [mkAlert('velho'), mkAlert('fresco')];
  const sel = shared.selectAutoRemovalTargets(alerts, confirmedOf(['velho', 'fresco']), {
    sourceTotals: { 'saimo-externo': 328 },
    freshAlertIds: ['channel:fresco'],
  });
  assert.deepEqual(Array.from(sel.targets, (t) => t.channelId), ['fresco']);
  assert.equal(sel.deferredStale, 1);
});

test('byte: guarda anti-tranches conta removidos recentes da mesma fonte', () => {
  // Tranche anterior removeu 79 de 100 (79%, abaixo do limiar). Restam
  // 21 visíveis, 16 confirmados: sem memória seriam 76% e removeria de
  // novo, esvaziando a fonte aos poucos. Com a janela: 95/100 = segurada.
  const ids = Array.from({ length: 16 }, (_, i) => `r${i}`);
  const sel = shared.selectAutoRemovalTargets(ids.map((id) => mkAlert(id)), confirmedOf(ids), {
    sourceTotals: { 'saimo-externo': 21 },
    recentlyRemovedBySource: { 'saimo-externo': 79 },
  });
  assert.equal(sel.targets.length, 0);
  assert.equal(sel.heldSources.length, 1);
  assert.equal(sel.heldSources[0].total, 100);
  assert.equal(sel.heldSources[0].confirmedDown, 95);
  assert.equal(sel.heldSources[0].recentRemoved, 79);
  // Sem removidos recentes na janela, o mesmo quadro não segura.
  const semMemoria = shared.selectAutoRemovalTargets(ids.map((id) => mkAlert(id)), confirmedOf(ids), {
    sourceTotals: { 'saimo-externo': 21 },
  });
  assert.equal(semMemoria.heldSources.length, 0);
  // Caso normal do dono continua removendo: 72 de 328, sem tranche prévia.
  const normais = Array.from({ length: 72 }, (_, i) => `n${i}`);
  const normal = shared.selectAutoRemovalTargets(normais.map((id) => mkAlert(id)), confirmedOf(normais), {
    sourceTotals: { 'saimo-externo': 328 },
    recentlyRemovedBySource: { 'saimo-externo': 0 },
  });
  assert.equal(normal.targets.length, 72);
  assert.equal(normal.heldSources.length, 0);
});

test('byte: auto-remoção respeita dispensa do admin', () => {
  const alerts = [mkAlert('dispensado'), mkAlert('morto')];
  const sel = shared.selectAutoRemovalTargets(alerts, confirmedOf(['dispensado', 'morto']), {
    sourceTotals: { 'saimo-externo': 328 },
    dismissedAlertIds: ['channel:dispensado'],
  });
  assert.deepEqual(Array.from(sel.targets, (t) => t.channelId), ['morto']);
});

test('byte wiring: re-sonda persistidos antes de remover e exige frescor', () => {
  const src = read('server/services/adminSentinel.ts');
  assert.match(src, /reprobePersistedConfirmed/);
  assert.match(src, /freshSince: reprobeStartedAt/);
  assert.match(src, /freshSince: now0/);
  assert.match(src, /dismissedAlertIds: dismissedChannelAlertIds/);
  assert.match(src, /recentlyRemovedBySource: recentlyRemovedBySource/);
  assert.match(src, /lastConclusiveDeadAt\.delete\(alertId\)/);
  // Auto-remoção continua ligada por padrão.
  assert.match(src, /autoRemove: process\.env\.SENTINEL_AUTO_REMOVE !== "0"/);
});

// ── Voz #15 + mudo + número solto ──────────────────────────────────────────
const CHANNELS = [
  { id: 'globo', name: 'Globo HD' },
  { id: 'sportv', name: 'SporTV' },
  { id: 'sportv5', name: 'SporTV 5' },
  { id: 'premiere5', name: 'Premiere 5' },
  { id: 'record', name: 'Record TV' },
];

test('voz: nome de canal só da hipótese primária', () => {
  assert.equal(voice.parseBestLiveVoiceAlternative(['coloca na globo', 'coloca na record'], CHANNELS)?.channelId, 'globo');
  // Secundária fantasiosa casando nome não troca o canal.
  assert.equal(voice.parseBestLiveVoiceAlternative(['blablabla qualquer', 'coloca na globo'], CHANNELS), null);
  assert.equal(voice.parseBestLiveVoiceAlternative(['hmm', 'globo'], CHANNELS), null);
  // Comando explícito em hipótese secundária continua valendo.
  assert.equal(voice.parseBestLiveVoiceAlternative(['proximo canau', 'próximo canal'], CHANNELS)?.action, 'NEXT_CHANNEL');
});

test('voz: "tira o mudo" ativa o som (não silencia)', () => {
  assert.equal(voice.parseLiveVoiceCommand('tira o mudo', CHANNELS)?.action, 'MUTE_OFF');
  assert.equal(voice.parseLiveVoiceCommand('tirar o mudo', CHANNELS)?.action, 'MUTE_OFF');
  assert.equal(voice.parseLiveVoiceCommand('tirar do mudo', CHANNELS)?.action, 'MUTE_OFF');
  assert.equal(voice.parseLiveVoiceCommand('mudo', CHANNELS)?.action, 'MUTE_ON');
  assert.equal(voice.parseLiveVoiceCommand('tirar o som', CHANNELS)?.action, 'MUTE_ON');
});

test('voz: "canal 5" não pega o primeiro canal com token 5', () => {
  assert.equal(voice.parseLiveVoiceCommand('canal 5', CHANNELS), null);
  assert.equal(voice.matchLiveChannelByName('5', CHANNELS), null);
  assert.equal(voice.parseLiveVoiceCommand('premiere 5', CHANNELS)?.channelId, 'premiere5');
  assert.equal(voice.parseLiveVoiceCommand('sportv 5', CHANNELS)?.channelId, 'sportv5');
});

// ── Bloqueado x rename / custom fresco / prev-next ─────────────────────────
test('bloqueado não ressuscita quando o sync renomeia o canal', () => {
  const blocked = ['saimo-globo%20hd', 'saimo-globo%20news', 'premiere-1'];
  assert.equal(liveData.isLiveChannelBlocked({ id: 'saimo-globo', name: 'Globo' }, blocked), true);
  assert.equal(liveData.isLiveChannelBlocked({ id: 'saimo-globonews', name: 'GloboNews' }, blocked), true);
  assert.equal(liveData.isLiveChannelBlocked({ id: 'premiere-1', name: 'Premiere Clubes' }, blocked), true);
  assert.equal(liveData.isLiveChannelBlocked({ id: 'saimo-sportv%202', name: 'SporTV 2' }, ['saimo-sportv']), false);
  assert.equal(liveData.isLiveChannelBlocked({ id: 'record', name: 'Record' }, blocked), false);
});

test('cópia custom não congela URL/token antigo nem parâmetro pré-rename', () => {
  const catalogue = [
    { name: 'Servidor 1', url: 'https://cdn.exemplo/live.m3u8?token=novo', isProxy: true, referer: 'https://ref.exemplo/' },
    { name: 'Servidor 2', url: '/api/external-channel?name=Globo', isProxy: false },
    { name: 'Servidor 3', url: 'https://outro.exemplo/x.m3u8', isProxy: false },
  ];
  const custom = [
    { name: 'Servidor 1', url: 'https://cdn.exemplo/live.m3u8?token=velho', isProxy: true },
    { name: 'Servidor 2', url: '/api/external-channel?name=Globo%20HD', isProxy: false },
    { name: 'Servidor 3', url: 'https://editado.exemplo/y.m3u8', isProxy: false },
    { name: 'Backup meu', url: 'https://meu.exemplo/z.m3u8', isProxy: true },
  ];
  const merged = liveData.mergeCustomLiveServers(catalogue, custom);
  assert.equal(merged[0].url, 'https://cdn.exemplo/live.m3u8?token=novo');
  assert.equal(merged[0].referer, 'https://ref.exemplo/');
  assert.equal(merged[1].url, '/api/external-channel?name=Globo');
  // Edição de verdade (outro host) e servidor novo do admin preservados.
  assert.equal(merged[2].url, 'https://editado.exemplo/y.m3u8');
  assert.equal(merged[3].url, 'https://meu.exemplo/z.m3u8');
});

test('prev/next com canal fora da lista usa a última posição conhecida', () => {
  const r = liveData.resolveAdjacentChannelIndex;
  assert.equal(r({ listLength: 10, currentIndex: 3, lastKnownIndex: 3, direction: 1 }), 4);
  assert.equal(r({ listLength: 9, currentIndex: -1, lastKnownIndex: 3, direction: 1 }), 3);
  assert.equal(r({ listLength: 9, currentIndex: -1, lastKnownIndex: 3, direction: -1 }), 2);
  assert.equal(r({ listLength: 9, currentIndex: -1, lastKnownIndex: 9, direction: 1 }), 8);
  assert.equal(r({ listLength: 9, currentIndex: -1, lastKnownIndex: 0, direction: -1 }), 8);
  assert.equal(r({ listLength: 0, currentIndex: -1, lastKnownIndex: -1, direction: 1 }), -1);
});

// ── Referer/UA ─────────────────────────────────────────────────────────────
test('referer/userAgent do canal vão ao proxy, não são descartados', () => {
  const d = streamUrl.deriveLiveStreamUrl(
    { url: 'https://cdn.exemplo/live.m3u8', isProxy: false, referer: 'https://ref.exemplo/', userAgent: 'UA-Teste/1.0' },
    0, false,
  );
  assert.match(d.streamUrl, /^\/api\/live-stream-proxy\?url=/);
  assert.match(d.streamUrl, /&referer=https%3A%2F%2Fref\.exemplo%2F/);
  assert.match(d.streamUrl, /&agente=UA-Teste%2F1\.0/);
  // Rota interna resolve headers no servidor: intocada.
  const interna = streamUrl.deriveLiveStreamUrl({ url: '/api/external-channel?name=Globo', referer: 'https://ref.exemplo/' }, 0, false);
  assert.equal(interna.streamUrl, '/api/external-channel?name=Globo&retry=0&_cb=0');
});

// ── Wiring do player ───────────────────────────────────────────────────────
test('wiring: servidor único com teto/backoff/erro, sem reload infinito', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  assert.match(modal, /singleServerReloadsRef/);
  assert.match(modal, /decideLiveFreezeRecovery\(\{\s*reloadsUsed: singleServerReloadsRef\.current/);
  assert.match(modal, /Parando reload automático/);
  assert.match(modal, /Trocar de Canal/);
  assert.doesNotMatch(modal, /Servidor único falhou \(\$\{reason\}\)\. Recarregando master playlist\.\.\.`\);\s*setReloadNonce/);
});

test('wiring: troca externa reseta servidor/embedStatus sem remontar vídeo', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  assert.match(modal, /serverChannelId !== channel\.id/);
  assert.match(modal, /setSelectedServerIndex\(0\);\s*setEmbedStatus\(\{\}\)/);
  // <video> continua único e sem key por canal (mini player não remonta).
  assert.equal((modal.match(/<video\s*\n\s*ref=\{videoRef\}/g) || []).length, 1);
  assert.doesNotMatch(modal, /<video[^>]*key=/);
});

test('wiring: embed sem overlay eterno, controles honestos, override manual', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  const controls = read('src/components/live/LivePlayerControls.tsx');
  const probe = read('src/hooks/useEmbedProbe.ts');
  // Embed tratado antes do retorno por video null.
  assert.ok(modal.indexOf('if (isEmbedStream) {') < modal.indexOf('const video = videoRef.current;\n    if (!video || !streamUrl) return;'));
  assert.match(modal, /!isEmbedStream && isLoading && !isPlaying/);
  assert.match(modal, /embedControlNotice/);
  assert.match(modal, /&_r=\$\{reloadNonce\}/);
  assert.match(controls, /disabled=\{isEmbedStream\}/);
  assert.match(probe, /manualOverrideIndexRef\?\.current === selectedServerIndex/);
  assert.match(modal, /manualEmbedOverrideRef\.current = isDead \? idx : null/);
});

test('wiring: DASH sem parâmetro não toca canal fixo', () => {
  const dash = read('src/services/liveDashEngine.ts');
  assert.doesNotMatch(dash, /\|\| 'premiereclubes'/);
  assert.match(dash, /Stream DASH sem parâmetro canal/);
});

test('wiring: snapshot vivo no App e rota filtrando bloqueados', () => {
  const app = read('src/App.tsx');
  assert.match(app, /subscribeLiveChannelSettings/);
  assert.match(app, /mergeChannelsWithSettings\(base, liveSettingsRef\.current\)/);
  const route = read('server/routes/externalRoutes.ts');
  assert.match(route, /isLiveChannelBlocked\(ch, blockedIds\)/);
  assert.match(route, /includeBlocked/);
  assert.match(route, /requireAdminAuth/);
  const service = read('src/services/liveChannelService.ts');
  assert.match(service, /mergeCustomLiveServers\(ch\.servers, custom\)/);
  assert.match(service, /referer\?: string/);
});
