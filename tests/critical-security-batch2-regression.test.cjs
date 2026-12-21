/**
 * Regressão do lote segurança/infra: sem fallback de credencial no código,
 * sem URL upstream pública, deploy SSH com verificação de host key e sem
 * IP/chave documentados. Nenhum valor secreto é impresso nas asserções.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('Xtream: sem fallback hardcoded de host/usuário/senha', () => {
  const src = read('server/routes/iptv.ts');
  assert.ok(!/XTREAM_(HOST|USER|PASS)\s*\|\|\s*["'][^"']+["']/.test(src), 'fallback hardcoded Xtream não deve existir');
  assert.match(src, /XtreamNotConfiguredError/);
  assert.match(src, /status\(503\)/);
  // Redirect do canal vai para o proxy com token opaco, nunca direto ao
  // upstream nem com a credencial visível no url=.
  assert.match(src, /live-stream-proxy/);
  assert.match(src, /createOpaqueProxyToken\(streamUrl\)/);
  assert.ok(!/url:\s*streamUrl/.test(src));
});

test('live: format=json não devolve URL upstream (directUrl/url crua)', () => {
  const external = read('server/routes/externalRoutes.ts');
  const saimo = read('server/routes/saimoLiveRoutes.ts');
  assert.ok(!/directUrl\s*:/.test(external), 'padrão proibido encontrado');
  assert.ok(!/url:\s*source\.url/.test(saimo), 'padrão proibido encontrado');
  assert.ok(!/referer:\s*source\.referer/.test(saimo), 'padrão proibido encontrado');
  assert.match(saimo, /url:\s*targetProxyUrl/);
});

test('deploy SSH: verificação de host key e sem IP hardcoded nos workflows', () => {
  for (const rel of ['.github/workflows/main.yml', '.github/workflows/build-android.yml']) {
    const yml = read(rel);
    assert.ok(!/StrictHostKeyChecking=no/.test(yml), rel);
    assert.doesNotMatch(yml, /UserKnownHostsFile=\/dev\/null/, rel);
    assert.match(yml, /StrictHostKeyChecking=yes/, rel);
    assert.match(yml, /ssh-keyscan/, rel);
    assert.match(yml, /known_hosts/, rel);
    assert.ok(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(yml), `${rel} não deve conter IP hardcoded`);
    assert.ok(!/ORACLE_HOST\s*\|\|/.test(yml), `${rel} não deve ter fallback de host`);
  }
});

test('AGENTS.md: sem IP, arquivo de chave ou fluxo de token documentados', () => {
  const agents = read('AGENTS.md');
  assert.ok(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(agents), 'padrão proibido encontrado');
  assert.ok(!/[\w.-]+\.key\b/.test(agents), 'padrão proibido encontrado');
  assert.ok(!/GH_TOKEN\s*=/.test(agents), 'padrão proibido encontrado');
  // Regras de produto continuam presentes.
  assert.match(agents, /lista negra|blacklist/i);
  assert.match(agents, /PT-BR|Português/);
  assert.match(agents, /git push/);
});

test('README, .env.example e package.json alinhados', () => {
  const readme = read('README.md');
  assert.match(readme, /Play Infinity/);
  assert.match(readme, /npm test/);
  assert.match(readme, /XTREAM_HOST/);
  const envExample = read('.env.example');
  for (const name of ['XTREAM_HOST=', 'XTREAM_USER=', 'XTREAM_PASS=']) {
    assert.ok(envExample.includes(name), `.env.example deve documentar ${name}`);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.name, 'play-infinity');
  const gradle = read('android/app/build.gradle');
  const versionName = gradle.match(/versionName\s+"([^"]+)"/)?.[1];
  assert.ok(versionName, 'versionName do Android deve existir');
  // Trava Android: versão web avança sem novo APK (Capacitor carrega
  // site remoto); versionName nunca à frente da web, pode ficar atrás
  // até o próximo build Android acompanhar a versão vigente.
  const cmp = versionName.split('.').map(Number).reduce((acc, n, i) => acc || n - Number(pkg.version.split('.')[i]), 0);
  assert.ok(cmp <= 0, `versionName ${versionName} à frente da versão web ${pkg.version}`);
});

test('Xtream sem env: rotas respondem 503 sem vazar detalhe', async (t) => {
  let esbuild;
  let express;
  try {
    esbuild = require('esbuild');
    express = require('express');
  } catch {
    t.skip('dependências não instaladas neste ambiente');
    return;
  }
  const saved = {
    XTREAM_HOST: process.env.XTREAM_HOST,
    XTREAM_USER: process.env.XTREAM_USER,
    XTREAM_PASS: process.env.XTREAM_PASS,
  };
  delete process.env.XTREAM_HOST;
  delete process.env.XTREAM_USER;
  delete process.env.XTREAM_PASS;
  let server;
  try {
    const output = await esbuild.build({
      stdin: {
        contents: `export { default } from './server/routes/iptv';`,
        resolveDir: root,
        loader: 'ts',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      write: false,
    });
    const filename = path.join(root, 'tests/virtual-iptv-security.cjs');
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = module.paths;
    compiled._compile(output.outputFiles[0].text, filename);
    const app = express();
    app.use(compiled.exports.default);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const channel = await fetch(`${base}/api/iptv/123`, { redirect: 'manual' });
    assert.equal(channel.status, 503);
    const channelBody = await channel.text();
    assert.doesNotMatch(channelBody, /player_api|username=|password=/i);

    const streams = await fetch(`${base}/api/admin/iptv-streams`);
    assert.equal(streams.status, 503);
    const streamsBody = await streams.text();
    assert.doesNotMatch(streamsBody, /player_api|username=|password=/i);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
