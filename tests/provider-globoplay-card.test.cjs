// Card Globoplay na fileira de streamings (pedido do Near, 2026-12-16):
// Saimo tem as novelas da Globo, então Globoplay entra junto de
// Netflix/Max/Paramount+ sem cortar card nenhum.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('providers: Globoplay na fileira, irmãos intactos', () => {
  const data = read('src/data.ts');
  const block = data.match(/export const providers = \[([\s\S]*?)\];/)[1];
  for (const p of ['NETFLIX', 'Disney+', 'Max', 'Prime Video', 'Apple TV+', 'Paramount+', 'Globoplay']) {
    assert.ok(block.includes(`"${p}"`), `provider ${p} presente`);
  }
  // Catálogo inicial da Globoplay já existia: card não abre vazio.
  assert.ok(data.includes('"Globoplay": ['), 'providerCatalogs Globoplay');
});

test('logo Globoplay no mesmo modelo dos vizinhos, sem corte', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.ok(home.includes('"Globoplay": {'), 'PROVIDER_LOGOS Globoplay');
  assert.ok(home.includes('Globoplay2020_red.svg'), 'logo vermelho lê no fundo escuro');
  // Logo nunca estoura o card; último ímpar ocupa a linha no grid mobile/sm.
  assert.ok(home.includes('max-w-full object-contain'), 'img com max-w-full');
  assert.ok(home.includes('col-span-2 sm:col-span-3 md:col-auto'), 'ímpar sem sobra cortada');
});

test('filtro séries Globoplay cobre novela (TV Globo 60 + Globoplay 3290)', () => {
  const tmdb = read('src/services/tmdb.ts');
  // Avenida Brasil/Vale Tudo são network 60 no TMDB; só 3290 = sem novela.
  assert.ok(tmdb.includes("networkId = '60|3290'"), 'networks TV Globo + Globoplay');
  assert.ok(tmdb.includes('providerId = 307'), 'filmes via watch provider 307');
});

test('ProviderPage: fonte confirmada runtime, kids e selo de áudio', () => {
  const page = read('src/pages/ProviderPage.tsx');
  assert.ok(page.includes('ensureRuntimeSnapshot'), 'busca snapshot runtime');
  assert.ok(page.includes('subscribeAvailabilitySnapshot'), 're-render quando snapshot chega');
  assert.ok(page.includes('isMediaAvailable'), 'só título com fonte confirmada');
  assert.ok(page.includes('filterForKidsProfile'), 'gate kids valendo');
  assert.ok(page.includes('audioBadgeLabel'), 'selo de áudio confirmado');
});
