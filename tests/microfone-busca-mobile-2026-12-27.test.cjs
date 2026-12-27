const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.resolve(__dirname, '../src/App.tsx'), 'utf8');
const mobile = app.slice(app.indexOf('{/* MOBILE BRANDING ON TOP */}'), app.indexOf('app-bg-scene'));

test('microfone de busca aparece no topo mobile (Android), mesmo motor do desktop', () => {
  assert.match(mobile, /BUSCA POR VOZ \(MOBILE\)/);
  assert.match(mobile, /isVoiceSearchSupported && viewState\.type !== 'search'/);
  assert.match(mobile, /onClick=\{toggleVoiceSearch\}/);
  assert.match(mobile, /aria-label=\{isVoiceSearchListening \? "Parar de ouvir" : "Buscar por voz"\}/);
  // ordem espelha o desktop: mic antes do sino/perfil/avatar
  assert.ok(mobile.indexOf('BUSCA POR VOZ (MOBILE)') < mobile.indexOf('BOTÃO DE NOTIFICAÇÕES (MOBILE)'));
});

test('aviso Ouvindo/erro fora dos headers: visível no mobile também', () => {
  const aviso = app.indexOf('AVISO DA BUSCA POR VOZ');
  assert.ok(aviso > app.indexOf('{/* MOBILE BRANDING ON TOP */}'));
  const slice = app.slice(aviso, app.indexOf('app-bg-scene'));
  assert.match(slice, /Ouvindo…/);
  assert.match(slice, /voiceSearchError/);
  assert.match(slice, /max-w-\[calc\(100vw-2rem\)\]/);
  // desktop não duplica o aviso dentro do header escondido no mobile
  const desktop = app.slice(app.indexOf('{/* HEADER DESKTOP */}'), app.indexOf('{/* MOBILE BRANDING ON TOP */}'));
  assert.doesNotMatch(desktop, /Ouvindo…/);
});

test('topo mobile compacta abaixo de 380px pra logo + ações caberem sem cortar', () => {
  assert.match(mobile, /text-base min-\[380px\]:text-xl/);
  assert.match(mobile, /gap-1 min-\[380px\]:gap-1\.5/);
  assert.match(mobile, /p-1\.5 min-\[380px\]:p-2/);
  assert.match(mobile, /w-8 h-8 min-\[380px\]:w-9 min-\[380px\]:h-9/);
});
