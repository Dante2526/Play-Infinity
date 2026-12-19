const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'src/index.css'), 'utf8');
const details = fs.readFileSync(path.join(ROOT, 'src/pages/DetailsPage.tsx'), 'utf8');

function animationOf(cls) {
  const m = css.match(new RegExp('\\.' + cls + '\\s*\\{[^}]*animation:\\s*([^;}]+)'));
  assert.ok(m, `classe .${cls} sem animation no index.css`);
  return m[1];
}

// Regressão 18/12/2026 (trailer GUERRA): áudio tocava, tela só embaçada.
// A raiz dos detalhes usa animate-in com fill "both": reter translate/
// scale pra sempre torna o elemento bloco contêiner de descendentes
// fixed, então o modal do trailer centrava no documento inteiro, fora
// da viewport. Entrada termina no estado natural => fill backwards.
test('animações de entrada não retêm translate/scale (fill backwards)', () => {
  const entrance = [
    'animate-in', 'animate-fade-in', 'animate-scale-up',
    'pi-admin-row-in', 'pi-admin-toast-in', 'pi-admin-modal-in',
    'pi-admin-section-in', 'pi-admin-expand-in', 'pi-admin-created-in',
    'pi-admin-empty-in',
    'pi-site-page-in', 'pi-site-row-in', 'pi-site-card-in',
    'pi-site-hero-in', 'pi-site-content-in', 'pi-site-empty-in',
    'pi-site-drawer-in',
  ];
  for (const cls of entrance) {
    assert.match(animationOf(cls), /\bbackwards\b/, `.${cls} precisa de fill backwards`);
    assert.doesNotMatch(animationOf(cls), /\bboth\b/, `.${cls} não pode reter fill both`);
  }
});

test('animações de saída mantêm fill both (terminam invisíveis)', () => {
  for (const cls of ['pi-site-modal-out', 'pi-site-toast-out', 'pi-site-remove-exit',
    'pi-admin-modal-out', 'pi-admin-toast-out', 'pi-admin-panel-out']) {
    assert.match(animationOf(cls), /\bboth\b/, `.${cls} precisa manter both`);
  }
});

test('modal do trailer renderiza em portal no body', () => {
  assert.match(details, /import \{ createPortal \} from "react-dom";/);
  const modal = details.slice(details.indexOf('Modal Cinematográfico de Trailer'));
  assert.match(modal, /isTrailerModalOpen && createPortal\(/);
  assert.match(modal, /document\.body,\s*\n\s*\)\}/);
  // iframe do modal continua autoplay dentro do portal
  assert.match(modal, /modal-yt-\$\{activeTrailer\.key\}[\s\S]*?autoplay=1/);
});
