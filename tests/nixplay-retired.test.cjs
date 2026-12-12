/**
 * Guarda de ausência total dos provedores aposentados: nenhuma
 * referência a eles pode voltar a src/, server/ ou server.ts — nem em
 * conteúdo, nem em nome de arquivo (rotas, catálogo, chave de servidor,
 * telemetria, allowlist, admin). Única exceção deliberada: a entrada na
 * blacklist (src/data/serverBlacklist.ts), trava contra reintrodução via
 * fontes de terceiros (AGENTS.md/ADR-0002) — não é servidor funcionando.
 *
 * O padrão é montado por concatenação para esta própria guarda não
 * conter a palavra e não se autoacusar num grep do repositório.
 * Compatibilidade: preferência salva com a chave antiga cai para um
 * servidor válido e o health rejeita a chave antiga com erro limpo
 * (400), sem sondar upstream.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const RETIRED = 'nix' + 'play';
const RETIRED_RE = new RegExp(RETIRED, 'i');
const RETIRED_KEY = `srv_${RETIRED}`;
// Segundo provedor aposentado (blacklist permanente): idem, sem a palavra.
const RETIRED2 = 'vid' + 'src';
const RETIRED2_RE = new RegExp(`${RETIRED2}|series${'flix'}`, 'i');
const RETIRED2_KEY = `srv_${RETIRED2}`;
// Terceiro aposentado (upstream atrás de challenge Cloudflare, decisão do
// dono em 2026-12-12): idem, trava na blacklist como o segundo.
const RETIRED3 = 'vid' + 'moly';
const RETIRED3_RE = new RegExp(`${RETIRED3}|filme${'flix'}`, 'i');
const RETIRED3_KEY = `srv_${RETIRED3}`;
const BLACKLIST_FILE = path.join('src', 'data', 'serverBlacklist.ts');

function loadTsModule(entryContents) {
  const build = esbuild.buildSync({
    stdin: { contents: entryContents, loader: 'ts', resolveDir: ROOT },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
  });
  const filename = path.join(ROOT, 'tests/virtual-retired-guard.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(build.outputFiles[0].text, filename);
  return compiled.exports;
}

function collectFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('ausência total: nenhuma referência ao provedor aposentado em src/, server/ e server.ts', () => {
  const files = [
    ...collectFiles(path.join(ROOT, 'src')),
    ...collectFiles(path.join(ROOT, 'server')),
    path.join(ROOT, 'server.ts'),
  ];
  const offenders = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    if (RETIRED_RE.test(rel)) {
      offenders.push(`${rel} (nome de arquivo)`);
      continue;
    }
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes('\0')) continue; // binário
    if (RETIRED_RE.test(content)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `referências restantes: ${offenders.join(', ')}`);
});

test('ausência total do segundo provedor aposentado, exceto a trava na blacklist', () => {
  const files = [
    ...collectFiles(path.join(ROOT, 'src')),
    ...collectFiles(path.join(ROOT, 'server')),
    path.join(ROOT, 'server.ts'),
  ];
  const offenders = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    if (rel === BLACKLIST_FILE) continue; // exceção deliberada (trava)
    if (RETIRED2_RE.test(rel)) {
      offenders.push(`${rel} (nome de arquivo)`);
      continue;
    }
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes('\0')) continue; // binário
    if (RETIRED2_RE.test(content)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `referências restantes: ${offenders.join(', ')}`);
  // A trava continua existindo: é ela que impede a reintrodução.
  assert.match(read(BLACKLIST_FILE), RETIRED2_RE);
});

test('ausência total do terceiro provedor aposentado, exceto a trava na blacklist', () => {
  const files = [
    ...collectFiles(path.join(ROOT, 'src')),
    ...collectFiles(path.join(ROOT, 'server')),
    path.join(ROOT, 'server.ts'),
  ];
  const offenders = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    if (rel === BLACKLIST_FILE) continue; // exceção deliberada (trava)
    if (RETIRED3_RE.test(rel)) {
      offenders.push(`${rel} (nome de arquivo)`);
      continue;
    }
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes('\0')) continue; // binário
    if (RETIRED3_RE.test(content)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `referências restantes: ${offenders.join(', ')}`);
  assert.match(read(BLACKLIST_FILE), RETIRED3_RE);
});

test('arquivos dos provedores aposentados removidos; bridge genérica permanece', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, `server/routes/${RETIRED}Routes.ts`)));
  assert.ok(!fs.existsSync(path.join(ROOT, `server/services/${RETIRED}Catalog.ts`)));
  assert.ok(!fs.existsSync(path.join(ROOT, `server/routes/${RETIRED2}Routes.ts`)));
  assert.ok(!fs.existsSync(path.join(ROOT, `server/routes/filme${'flix'}Routes.ts`)));
  assert.ok(!fs.existsSync(path.join(ROOT, `server/services/filme${'flix'}Resolver.ts`)));
  const server = read('server.ts');
  assert.doesNotMatch(server, RETIRED2_RE);
  assert.match(server, /nativePlayerRoutes/);
  assert.match(read('server/routes/nativePlayerRoutes.ts'), /\/api\/native-player/);
});

test('preferência salva com a chave antiga cai para servidor válido', () => {
  const { normalizeVisibleServerKey, preferredPlaybackServer } = loadTsModule(
    "export * from './src/utils/playerIntegration';",
  );
  const servers = [
    { key: 'srv_byse' },
    { key: 'srv_mixdrop' },
    { key: 'srv_vip' },
    { key: 'srv_streamtape', internalOnly: true },
  ];
  const keys = servers.map((s) => s.key);
  // Chaves antigas não são mais selecionáveis nem persistíveis.
  for (const oldKey of [RETIRED_KEY, RETIRED2_KEY, RETIRED3_KEY]) {
    assert.equal(normalizeVisibleServerKey(oldKey, servers), undefined);
    // Startup com preferência salva/explícita antiga escolhe um válido.
    assert.equal(preferredPlaybackServer(keys, null, oldKey), 'srv_byse');
    assert.equal(preferredPlaybackServer(keys, oldKey, oldKey), 'srv_byse');
    assert.ok(keys.includes(preferredPlaybackServer(keys, null, oldKey)));
  }
  // Preferência válida continua respeitada.
  assert.equal(normalizeVisibleServerKey('srv_vip', servers), 'srv_vip');
  assert.equal(preferredPlaybackServer(keys, null, 'srv_vip'), 'srv_vip');
});

test('health com a chave antiga responde 400 limpo, sem sondar upstream', async () => {
  const express = require('express');
  const { router } = loadTsModule(
    "export { default as router } from './server/routes/playbackHealth';",
  );
  const nativeFetch = global.fetch;
  const app = express();
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    let upstreamCalls = 0;
    global.fetch = () => { upstreamCalls++; throw new Error('upstream não deve ser chamado'); };
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const oldKey of [RETIRED_KEY, RETIRED2_KEY, RETIRED3_KEY]) {
      const res = await nativeFetch(
        `${base}/api/playback-health?id=10&type=tv&s=1&e=2&servers=${oldKey}`,
      );
      assert.equal(res.status, 400, oldKey);
    }
    assert.equal(upstreamCalls, 0);
  } finally {
    global.fetch = nativeFetch;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
