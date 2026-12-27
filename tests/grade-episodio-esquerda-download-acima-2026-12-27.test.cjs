// Pedido do Near (print Black Clover T5 + Dexter baixando):
// 1) T:E e data logo abaixo da prévia, alinhados à esquerda no
//    mobile, ano curto (26); ícones permanecem onde estão.
// 2) Card flutuante de download acima do botão Controle Smart TV.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('grade mobile: coluna esquerda prévia -> T:E -> data curta', () => {
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /flex flex-col items-start gap-1 shrink-0/);
  assert.match(details, /sm:hidden text-\[11px\] font-bold text-orange-400\/90[\s\S]*?T\{selectedSeason\}:E\{ep\.ep\}/);
  assert.match(details, /sm:hidden text-\[11px\] text-neutral-400[\s\S]*?\{airDateFormatted\}/);
  // Desktop mantém T:E/data na linha do título.
  assert.match(details, /hidden sm:flex items-center gap-2 flex-wrap mb-0\.5/);
  // Ícones de ação intactos à direita.
  assert.match(details, /flex items-center gap-2 sm:gap-2\.5 shrink-0 ml-2 sm:ml-3/);
});

test('data do episódio com ano de 2 dígitos', () => {
  const util = read('src/utils/playerIntegration.ts');
  assert.match(util, /return `\$\{day\}\/\$\{month\}\/\$\{year\.slice\(2\)\}`;/);
});

test('card de download acima do Controle Smart TV (z 9999)', () => {
  const widget = read('src/components/FloatingDownloadWidget.tsx');
  const remote = read('src/components/VirtualRemote.tsx');
  const widgetZ = Number(widget.match(/fixed bottom-20[^"]*z-\[(\d+)\]/)[1]);
  const remoteZ = Number(remote.match(/virtual-remote-btn[^"]*z-\[(\d+)\]/)[1]);
  assert.ok(widgetZ > remoteZ, `download z=${widgetZ} deve ficar acima do Smart TV z=${remoteZ}`);
});
