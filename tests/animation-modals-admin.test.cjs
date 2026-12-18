/**
 * Guarda de regressao da cacada de animacao (modais/admin/paywall/perfis/
 * downloads/Byte/watch party).
 *
 * Bugs confirmados que esta guarda impede de voltar:
 *  1. WhatsNewModal: early-return antes do AnimatePresence desmontava a
 *     arvore ao fechar -> animacao de saida nunca rodava (fechamento seco).
 *  2. ReportBugModal: timer de sucesso sem cleanup fechava o modal
 *     reaberto e apagava texto recem-digitado.
 *  3. Byte: balao de alertas com animate-bounce infinito; Encontrei/
 *     Health: card inteiro (texto/link/botao) com animate-pulse infinito.
 *  4. AdminDeployMonitor: caixa quadrada girando (animate-spin no
 *     container) em vez de so o icone.
 *  5. ProfileSwitcherModal e painel da WatchParty abriam sem animacao.
 *  6. Toasts/feedback "copiado/sucesso": timer antigo apagava o feedback
 *     novo cedo demais ao repetir a acao; sem cleanup no unmount.
 *  7. PlusDownloadGate desmontava o PaywallModal junto com o fechamento,
 *     cortando a saida; NotificationModal marcava lido mesmo fechando
 *     antes dos 500ms.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('WhatsNewModal mantem AnimatePresence montado e respeita reduced-motion', () => {
  const src = read('src/components/WhatsNewModal.tsx');
  assert.ok(!src.includes('if (!isOpen) return null;'), 'early-return mata a saida');
  assert.match(src, /<AnimatePresence>\s*\{isOpen && \(/);
  assert.match(src, /useReducedMotion/);
  assert.ok(!/(?<!motion-safe:)animate-pulse/.test(src), 'sparkles so motion-safe');
});

test('ReportBugModal limpa o timer de sucesso ao fechar/desmontar', () => {
  const src = read('src/components/ReportBugModal.tsx');
  assert.match(src, /successTimerRef/);
  assert.match(src, /useEffect\(\(\) => \(\) => \{\s*if \(successTimerRef\.current\) clearTimeout/);
  assert.match(src, /useBackInterceptor\(isOpen, handleClose\)/);
  assert.ok(!src.includes('onClick={onClose}'), 'X/cancelar passam pelo handleClose');
});

test('nenhum card inteiro pulsa/balanca infinito (Byte, Encontrei, Health)', () => {
  const byte = read('src/components/AdminMascotWidget.tsx');
  assert.ok(!byte.includes('animate-bounce'), 'balao do Byte nao balanca infinito');
  const encontrei = read('src/components/EncontreiCookieAlert.tsx');
  assert.ok(!/shadow-xl animate-pulse/.test(encontrei), 'card do cookie nao pulsa inteiro');
  const health = read('src/components/AdminHealthMonitor.tsx');
  assert.ok(!health.includes('hover:border-amber-500/60 animate-pulse'), 'card de saude nao pulsa inteiro');
});

test('AdminDeployMonitor gira o icone, nao a caixa', () => {
  const src = read('src/components/AdminDeployMonitor.tsx');
  assert.ok(!/rounded-(xl|lg) animate-spin/.test(src), 'container nao gira');
  assert.match(src, /RotateCw className="w-5 h-5 motion-safe:animate-spin"/);
  assert.ok(!/(?<!motion-safe:)animate-(pulse|ping|spin)/.test(src), 'loops so motion-safe');
});

test('seletor de perfil e painel da watch party entram animados', () => {
  const profiles = read('src/components/ProfileSettings.tsx');
  assert.match(profiles, /slide-in-from-bottom-4 duration-200 motion-reduce:animate-none/);
  const party = read('src/components/player/WatchPartyPanel.tsx');
  assert.match(party, /zoom-in-95 duration-200 motion-reduce:animate-none/);
});

test('timers de feedback reiniciam e tem cleanup (copiado/sucesso/toast)', () => {
  for (const rel of [
    'src/components/player/WatchPartyPanel.tsx',
    'src/components/PaywallModal.tsx',
    'src/components/GlobalErrorModal.tsx',
    'src/components/WebhookPanelModal.tsx',
    'src/components/AppUpdateBanner.tsx',
    'src/components/AdminBugReports.tsx',
    'src/components/ServerBlocksAdmin.tsx',
  ]) {
    const src = read(rel);
    assert.match(src, /TimerRef|toastTimersRef/, `${rel}: timer em ref`);
    assert.match(src, /clearTimeout\(.*Timer/, `${rel}: limpa timer anterior/unmount`);
  }
  // Nenhum setTimeout solto apagando feedback nesses arquivos.
  for (const rel of ['src/components/AdminBugReports.tsx', 'src/components/ServerBlocksAdmin.tsx']) {
    const foraDoHelper = read(rel).split('\n').filter((l) => !l.includes('flashSuccess =') && !l.includes('flashError =')).join('\n');
    assert.ok(!/setTimeout\(\(\) => set(ActionSuccess|ActionError|Success)\(null\)/.test(foraDoHelper), rel);
  }
});

test('PlusDownloadGate nao desmonta o Paywall ao fechar (saida roda)', () => {
  const src = read('src/components/PlusDownloadGate.tsx');
  assert.match(src, /paywallMounted/);
  assert.match(src, /<PaywallModal isOpen=\{showPaywall\}/);
});

test('NotificationModal nao marca lido se fechar antes dos 500ms', () => {
  const src = read('src/components/NotificationModal.tsx');
  assert.match(src, /const timer = setTimeout/);
  assert.match(src, /return \(\) => clearTimeout\(timer\)/);
  assert.match(src, /group-focus-visible:opacity-100/, 'icone play visivel no foco de teclado');
});

test('ConfirmModal entra e sai com animacao do admin (sem classe orfa)', () => {
  const src = read('src/components/ConfirmModal.tsx');
  assert.match(src, /pi-admin-modal-in/);
  assert.match(src, /pi-admin-modal-out/);
  assert.match(src, /motion-reduce:animate-none/);
});

test('CustomDatePicker nao paga blur sobre fundo opaco', () => {
  const src = read('src/components/CustomDatePicker.tsx');
  assert.ok(!src.includes('backdrop-blur-xl'), 'bg opaco nao precisa de backdrop-blur');
});
