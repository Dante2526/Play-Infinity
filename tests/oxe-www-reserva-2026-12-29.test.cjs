// OxeAnimes OFFLINE no painel 2026-12-29 (fetch failed da VPS) com o
// domínio vivo fora: reserva www/sem-www em erro de rede + causa no erro.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('fetchText: erro de rede tenta host alternado validado uma vez', () => {
  const src = read('server/services/hqProviders.ts');
  assert.match(src, /let triedAltHost = false;/);
  assert.match(src, /alt\.hostname\.startsWith\("www\."\)/);
  assert.match(src, /validateProviderUrl\(alt\.toString\(\), provider, siteUrl\)/);
  assert.match(src, /triedAltHost = true;/);
});

test('fetchText: causa da rede entra na mensagem honesta', () => {
  const src = read('server/services/hqProviders.ts');
  assert.match(src, /err\?\.cause\?\.code/);
  assert.match(src, /Falha de rede ao consultar/);
});
