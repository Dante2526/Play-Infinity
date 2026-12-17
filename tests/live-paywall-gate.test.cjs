/**
 * Trava do Live: TV ao vivo/jogos exigem o mesmo acesso do VOD
 * (premium/vitalício/admin ou trial vigente). Antes, openLiveChannel e
 * handlePlayChannel não checavam assinatura — cliente vencido (ou que
 * nunca pagou) assistia Live de graça.
 *
 * Critério único em canStartPlayback (subscriptionStatus): acesso
 * confirmado OU assinatura ainda resolvendo (abertura otimista igual à
 * do VOD, sem cobrança fantasma no boot). Sessão que começou com acesso
 * confirmado continua no mini-player/zapping; fechar encerra a concessão.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

async function loadAccessHelpers() {
  const output = await esbuild.build({
    stdin: {
      contents: "export {canStartPlayback, hasConfirmedPlaybackAccess, deriveStatus, playbackCutDecision} from './src/utils/subscriptionStatus';",
      resolveDir: root, loader: 'ts'
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-live-gate.cjs');
  const compiled = new Module(filename, module); compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

const base = { subscriptionLoading: false, isPremium: false, isTrialActive: false, isDevEnvironment: false };

test('live gate: sem premium/trial e fora do loading, não reproduz', async () => {
  const { canStartPlayback, hasConfirmedPlaybackAccess } = await loadAccessHelpers();
  assert.equal(canStartPlayback(base), false);
  assert.equal(hasConfirmedPlaybackAccess(base), false);
});

test('live gate: premium, trial vigente e dev reproduzem (mesmo critério do VOD)', async () => {
  const { canStartPlayback } = await loadAccessHelpers();
  assert.equal(canStartPlayback({ ...base, isPremium: true }), true);
  assert.equal(canStartPlayback({ ...base, isTrialActive: true }), true);
  assert.equal(canStartPlayback({ ...base, isDevEnvironment: true }), true);
});

test('live gate: loading da assinatura abre otimista, mas não é acesso confirmado', async () => {
  const { canStartPlayback, hasConfirmedPlaybackAccess } = await loadAccessHelpers();
  const loading = { ...base, subscriptionLoading: true };
  assert.equal(canStartPlayback(loading), true);
  assert.equal(hasConfirmedPlaybackAccess(loading), false);
});

test('live gate: vitalício/admin derivam isPremium e passam', async () => {
  const { canStartPlayback, deriveStatus } = await loadAccessHelpers();
  const vitalicio = deriveStatus({ tipoAcesso: 'vitalicio', assinatura: 'INATIVA' });
  assert.equal(canStartPlayback({ ...base, isPremium: vitalicio.isPremium }), true);
  const expirado = deriveStatus({ assinatura: 'ATIVA', dataExpiracao: '2020-01-01' });
  assert.equal(canStartPlayback({ ...base, isPremium: expirado.isPremium, isTrialActive: expirado.trial.isTrialActive }), false);
});

test('live gate wiring: abertura, zapping e fullscreen passam pela trava', () => {
  const app = read('src/App.tsx');
  const livePage = read('src/components/LiveTvPage.tsx');
  // Abertura (hero/favoritos/busca/voz da página convergem p/ openLiveChannel)
  // leaseOpts opcional = takeover do limite de telas; contrato
  // síncrono boolean p/ a página segue o mesmo.
  assert.match(app, /const openLiveChannel = useCallback\(\(\s*channel: LiveChannel,\s*allChannels: LiveChannel\[\],\s*leaseOpts\?: \{ takeover\?: boolean \},\s*\): boolean => \{/);
  assert.match(app, /if \(!liveAccessAllowed\(\)\) \{\s*openPaywallRef\.current\(\);\s*return false;/);
  // Zapping/gaveta/voz dentro do player (onSelectChannel)
  assert.match(app, /onSelectChannel=\{\(newChan\) => \{[\s\S]*?if \(!liveAccessAllowed\(\)\)/);
  // Sem concessão de sessão: nenhum liveSessionGranted no App
  assert.doesNotMatch(app, /liveSessionGranted/);
  assert.match(app, /playbackCutDecision\(\{/);
  // Kids continua filtrado antes da trava: abertura resolve p/ versão
  // só-oficiais (null = não abre) e zapping barra fora do Infantil.
  assert.match(app, /const effectiveChannel = kidsLiveRef\.current \? resolveKidsLiveChannel\(channel\) : channel;\s*\n\s*if \(!effectiveChannel\) return false;/);
  assert.match(app, /if \(kidsLiveRef\.current && !isLiveChannelAllowedForKids\(newChan\)\) return false;/);
  // Página Live: fullscreen/último canal só se a abertura foi aceita;
  // navegação na página em si não é travada.
  assert.match(livePage, /if \(!onPlayChannel\(channel, visibleChannelsRef\.current\)\) return;/);
  assert.match(livePage, /onPlayChannel: \(channel: LiveChannel, allChannels: LiveChannel\[\]\) => boolean;/);
});

test('sem graça pós-vencimento: confirmado sem acesso corta na hora (VOD e Live)', async () => {
  const { playbackCutDecision } = await loadAccessHelpers();
  assert.equal(playbackCutDecision({ ...base, accessState: 'confirmed' }), 'cut-now');
  assert.equal(playbackCutDecision({ ...base, isPremium: true, accessState: 'confirmed' }), 'keep');
  assert.equal(playbackCutDecision({ ...base, isTrialActive: true, accessState: 'confirmed' }), 'keep');
  assert.equal(playbackCutDecision({ ...base, subscriptionLoading: true, accessState: 'pending' }), 'keep');
  // Snapshot nunca chegou: espera verificação, não é graça de vencimento
  assert.equal(playbackCutDecision({ ...base, accessState: 'unverified' }), 'wait-unverified');
});
