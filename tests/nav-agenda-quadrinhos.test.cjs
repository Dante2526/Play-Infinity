const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '..', 'src/App.tsx'), 'utf8');

function slice(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  const end = app.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `trecho ${startMarker} .. ${endMarker}`);
  return app.slice(start, end);
}

function assertOrder(haystack, needles, label) {
  const positions = needles.map((n) => {
    const i = haystack.indexOf(n);
    assert.ok(i >= 0, `${label}: não achou ${n}`);
    return i;
  });
  for (let i = 1; i < positions.length; i++) {
    assert.ok(positions[i] > positions[i - 1], `${label}: ${needles[i - 1]} deveria vir antes de ${needles[i]}`);
  }
}

test('desktop: Quadrinhos no lugar do Calendário e Calendário no lugar dos Quadrinhos', () => {
  const desktop = slice('{/* HEADER DESKTOP */}', '{/* MOBILE BRANDING ON TOP */}');
  assertOrder(desktop, [
    "navigateTo({ type: 'live-tv' })",
    "navigateTo({ type: 'comics' })",
    "navigateTo({ type: 'downloads' })",
    "navigateTo({ type: 'calendar' })",
  ], 'desktop');
  // Quadrinhos segue fora do Kids no desktop.
  assert.match(desktop, /activeProfile\.kind !== 'kids' && \(\s*<DesktopNavButton\s*onClick=\{\(\) => navigateTo\(\{ type: 'comics' \}\)\}/);
  // 7 abas + 5 ações à direita cabem na pílula desktop sem vazar o avatar pra fora da borda.
  assert.match(desktop, /max-w-7xl[\s\S]{0,120}gap-2 xl:gap-4/);
  const desktopNav = desktop.slice(desktop.indexOf('<nav'), desktop.indexOf('</nav>'));
  assert.doesNotMatch(desktopNav, /xl:px-5/, 'xl:px-5 nos 7 itens estourava o container em 1280px');
});

test('mobile topo: Agenda no lugar dos Quadrinhos, só fora do Kids (sem duplicar)', () => {
  const top = slice('{/* MOBILE BRANDING ON TOP */}', 'app-bg-scene');
  assert.doesNotMatch(top, /navigateTo\(\{ type: 'comics' \}\)/, 'topo mobile sem Quadrinhos');
  assert.match(top, /activeProfile\.kind !== 'kids' && \([\s\S]{0,300}navigateTo\(\{ type: 'calendar' \}\)/, 'Agenda do topo só não-Kids');
  assert.match(top, /aria-label="Agenda"/);
  assertOrder(top, ["navigateTo({ type: 'calendar' })", "navigateTo({ type: 'downloads' })"], 'mobile topo');
});

test('mobile bottom: Quadrinhos no lugar da Agenda; Kids mantém Agenda sem Quadrinhos', () => {
  const bottom = slice('{/* MOBILE BOTTOM NAVIGATION', '<VirtualRemote');
  assert.match(
    bottom,
    /activeProfile\.kind === 'kids' \? \(\s*<NavItem onClick=\{\(\) => navigateTo\(\{ type: 'calendar' \}\)\} icon=\{<CalendarDays \/>\} label="Agenda"/,
    'Kids: Agenda no bottom'
  );
  assert.match(
    bottom,
    /<NavItem onClick=\{\(\) => navigateTo\(\{ type: 'comics' \}\)\} icon=\{<BookOpen \/>\} label="Quadrinhos"/,
    'não-Kids: Quadrinhos no bottom'
  );
  assertOrder(bottom, [
    "navigateTo({ type: 'live-tv' })",
    "label=\"Agenda\"",
    "label=\"Quadrinhos\"",
    "navigateTo({ type: 'search' })",
  ], 'mobile bottom');
});

test('rodapé: Quadrinhos e Calendário trocam de posição, Quadrinhos fora do Kids', () => {
  const footer = slice('{/* Footer Area */}', '{/* MOBILE BOTTOM NAVIGATION');
  assertOrder(footer, [
    '{ label: "TV Ao Vivo", type: "live-tv" }',
    '{ label: "Quadrinhos", type: "comics" }',
    '{ label: "Favoritos", type: "favorites" }',
    '{ label: "Downloads", type: "downloads" }',
    '{ label: "Calendário", type: "calendar" }',
    '{ label: "Buscar", type: "search" }',
  ], 'rodapé');
  assert.match(footer, /activeProfile\.kind !== 'kids' \? \[\{ label: "Quadrinhos", type: "comics" \}\] : \[\]/);
});
