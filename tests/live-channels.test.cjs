// Canais Live: merge com settings do admin + apresentação de probe.
// Religado à produção (antes reimplementava merge/move/probe localmente).
// mergeChannelsWithSettings é extraída do fonte real e executada; a
// reordenação/badge vivem inline no componente React (sem função pura
// exportada), então são verificadas por wiring sobre o fonte real —
// se o swap, o guard de limites ou a prioridade do probing sumirem, quebra.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

// Dependências livres do merge (helpers de identidade/bloqueio) são
// extraídas da produção quando existem e injetadas — o merge não é
// reimplementado aqui.
const helperNames = [
  'normalizeLiveSearchText', 'BLOCKED_KEY_QUALITY_TOKENS', 'liveChannelIdentityKey',
  'liveChannelNameFromExternalId', 'isLiveChannelBlocked', 'dedupeLiveServers',
  'mergeCustomLiveServers',
].filter((n) => fs.readFileSync(path.join(ROOT, 'src/data/liveChannels.ts'), 'utf8').includes(n));
const helpers = helperNames.length
  ? loadProduction('src/data/liveChannels.ts', helperNames)
  : {};
const { mergeChannelsWithSettings } = loadProduction(
  'src/services/liveChannelService.ts',
  ['mergeChannelsWithSettings'],
  helpers,
);
const admin = fs.readFileSync(path.join(ROOT, 'src/components/AdminLiveChannels.tsx'), 'utf8');

test('mergeChannelsWithSettings (produção) filtra bloqueados quando includeBlocked=false', () => {
  const raw = [
    { id: 'sportv-1', name: 'SporTV 1', servers: [{ name: 'S1', url: '/api/iptv/1' }] },
    { id: 'fox-sports', name: 'Fox Sports', servers: [{ name: 'S1', url: '/api/iptv/2' }] },
    { id: 'globo', name: 'Globo', servers: [{ name: 'S1', url: '/api/iptv/3' }] },
  ];
  const settings = { blockedChannelIds: ['fox-sports'], customServers: {} };
  const publicResult = mergeChannelsWithSettings(raw, settings, false);
  assert.equal(publicResult.length, 2);
  assert.equal(publicResult.some((c) => c.id === 'fox-sports'), false);
  const adminResult = mergeChannelsWithSettings(raw, settings, true);
  assert.equal(adminResult.length, 3);
  assert.equal(adminResult.some((c) => c.id === 'fox-sports'), true);
});

test('mergeChannelsWithSettings (produção) substitui servidores customizados', () => {
  const raw = [{ id: 'sportv-3', name: 'SporTV 3', servers: [{ name: 'Original', url: '/api/iptv/old' }] }];
  const settings = {
    blockedChannelIds: [],
    customServers: {
      'sportv-3': [
        { name: 'Novo Servidor 1', url: '/api/iptv/296212' },
        { name: 'Novo Servidor 2', url: '/api/iptv/1224' },
      ],
    },
  };
  const result = mergeChannelsWithSettings(raw, settings, false);
  const urls = result[0].servers.map((srv) => srv.url);
  assert.ok(urls.includes('/api/iptv/296212'), 'servidor custom 1 presente');
  assert.ok(urls.includes('/api/iptv/1224'), 'servidor custom 2 presente');
  assert.equal(result[0].isCustom, true);
  // customServers vazio não marca custom nem troca os servidores.
  const untouched = mergeChannelsWithSettings(raw, { blockedChannelIds: [], customServers: { 'sportv-3': [] } }, false);
  assert.equal(untouched[0].servers[0].url, '/api/iptv/old');
  assert.equal(untouched[0].isCustom, undefined);
});

test('subir prioridade (AdminLiveChannels): guard idx>0 e swap com idx-1', () => {
  assert.match(admin, /\{idx > 0 && \(/);
  assert.match(admin, /const copy = \[\.\.\.editServers\];\s*const tmp = copy\[idx\];\s*copy\[idx\] = copy\[idx - 1\];\s*copy\[idx - 1\] = tmp;\s*setEditServers\(copy\);/);
});

test('descer prioridade (AdminLiveChannels): guard último e swap com idx+1', () => {
  assert.match(admin, /\{idx < editServers\.length - 1 && \(/);
  assert.match(admin, /const copy = \[\.\.\.editServers\];\s*const tmp = copy\[idx\];\s*copy\[idx\] = copy\[idx \+ 1\];\s*copy\[idx \+ 1\] = tmp;\s*setEditServers\(copy\);/);
});

test('badge de probe: probing tem prioridade sobre online/offline (sem falso Fora do Ar)', () => {
  // Card do canal: anyProbing é checado antes de onlineCount/Fora do Ar.
  const card = admin.slice(admin.indexOf('const anyProbing'), admin.indexOf('const hasTestedServers') + 200);
  assert.match(card, /const anyProbing = probedDirect\.some\(p => p\.probing\);/);
  const render = admin.slice(admin.indexOf('{hasTestedServers && ('), admin.indexOf('{hasTestedServers && (') + 1200);
  assert.ok(render.indexOf('anyProbing ?') > -1, 'branch anyProbing existe');
  assert.ok(render.indexOf('anyProbing ?') < render.indexOf('onlineCount > 0'), 'probing antes de online');
  assert.ok(render.indexOf('onlineCount > 0') < render.indexOf('Fora do Ar'), 'online antes de fora do ar');
  assert.match(render, /Verificando\.\.\./);
  // Badge por servidor: probe.probing antes de probe.online.
  assert.match(admin, /probe\.probing \? \([\s\S]{0,900}?probe\.online \? '200 OK' : probe\.inconclusive \? `SEM PROVA \(\$\{probe\.status\}\)` : `OFF \(\$\{probe\.status\}\)`/);
  assert.match(admin, /disabled=\{probe\?\.probing\}/);
});

test('agregação onlineCount (AdminLiveChannels): diretos online + externos available', () => {
  assert.match(admin, /const probedDirect = directServers\.map\(s => probeResults\[s\.url\]\)\.filter\(Boolean\);/);
  assert.match(admin, /const onlineExternal = externalSources\.filter\(s => s\.state === 'available'\)\.length;/);
  assert.match(admin, /const onlineCount = probedDirect\.filter\(p => p\.online\)\.length \+ onlineExternal;/);
});

test('filtros do admin em grade 2 colunas no celular, sem scroll horizontal', () => {
  const users = fs.readFileSync(path.join(ROOT, 'src/components/admin/AdminUsersList.tsx'), 'utf8');
  // Vencimento (Todos/Em Dia/Vencendo/Vencidos) e redes de indicação:
  // grade 2 colunas no celular, fileira no desktop.
  assert.match(users, /grid grid-cols-2 sm:flex sm:items-center gap-2 mb-6/);
  assert.match(users, /grid grid-cols-2 sm:flex sm:items-center sm:flex-wrap gap-2/);
  assert.doesNotMatch(users, /overflow-x-auto/);
  // Filtros de canais Live: mesmo padrão; sugestões quebram linha.
  assert.match(admin, /grid grid-cols-2 sm:flex sm:items-center gap-1\.5 sm:overflow-x-auto/);
  assert.match(admin, /flex flex-wrap items-center gap-1\.5 text-xs/);
});
