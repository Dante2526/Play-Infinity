/**
 * Item 2 da bateria (playerflix/myembed): opção sem embed entrava em
 * availablePlayers com url undefined e a ordenação punha "sem popups"
 * antes do idioma — legendado WatchPlay vencia dublado de outro
 * servidor e virava bestPlayer/playerUrl.
 *
 * Contrato: sem embed/blacklisted nunca entra; idioma manda
 * (dublado > desconhecido > legendado), limpo só desempata no mesmo
 * idioma. Mesmo contrato do /api/myembed-stream.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

let api;
before(async () => {
  try {
    const esbuild = require('esbuild');
    const output = await esbuild.build({
      stdin: {
        contents: "export { selectPlayerflixOptions, classifyVipLang } from './server/services/playbackHealth';",
        resolveDir: root,
        loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    });
    const filename = path.join(root, 'tests/virtual-playerflix-options.cjs');
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = module.paths;
    compiled._compile(output.outputFiles[0].text, filename);
    api = compiled.exports;
  } catch {
    const { pathToFileURL } = require('node:url');
    api = await import(pathToFileURL(path.join(root, 'server/services/playbackHealth.ts')).href);
  }
});

const dub = { embed: 'https://outro.example/embed/dub', lang: 'pt-br', label: 'Outro' };
const legClean = { embed: 'https://watchplay.example/embed/leg', lang: 'en', label: 'Watch' };
const dubClean = { embed: 'https://watchplay.example/embed/dub', lang: 'pt-br', label: 'Watch' };
const unknown = { embed: 'https://outro.example/embed/x', label: 'Outro' };

test('opção sem embed nunca entra na lista (nada de url undefined)', () => {
  const out = api.selectPlayerflixOptions([
    { lang: 'pt-br', label: 'SemEmbed' },
    { embed: '', lang: 'pt-br' },
    { embed: '   ', lang: 'pt-br' },
    { embed: null, lang: 'pt-br' },
    { embed: 42, lang: 'pt-br' },
    dub,
  ]);
  assert.deepEqual(out, [dub]);
  assert.ok(out.every(o => typeof o.embed === 'string' && o.embed.length > 0));
});

test('blacklisted nunca entra, mesmo dublado', () => {
  const blocked = { embed: 'https://blocked.example/embed/dub', lang: 'pt-br' };
  const out = api.selectPlayerflixOptions([blocked, legClean], u => u.includes('blocked'));
  assert.deepEqual(out, [legClean]);
});

test('legendado limpo NÃO vence dublado de outro servidor (bestPlayer é o dublado)', () => {
  const out = api.selectPlayerflixOptions([legClean, dub]);
  assert.equal(out[0], dub);
  assert.equal(out[1], legClean);
});

test('dublado > desconhecido > legendado; limpo só desempata no mesmo idioma', () => {
  const out = api.selectPlayerflixOptions([legClean, unknown, dub, dubClean]);
  assert.deepEqual(out, [dubClean, dub, unknown, legClean]);
});

test('lista vazia/nula não quebra', () => {
  assert.deepEqual(api.selectPlayerflixOptions([]), []);
  assert.deepEqual(api.selectPlayerflixOptions(null), []);
  assert.deepEqual(api.selectPlayerflixOptions(undefined), []);
  assert.deepEqual(api.selectPlayerflixOptions([{ lang: 'pt-br' }]), []);
});

test('wiring: rota extract-player usa o helper e não ordena clean antes do idioma', () => {
  const diag = read('server/routes/diagnostics.ts');
  assert.match(diag, /selectPlayerflixOptions\(ajaxData\.data\.options, isServerBlacklisted\)/);
  assert.doesNotMatch(diag, /aIsClean !== bIsClean/);
  // Rótulo de áudio honesto: desconhecido não vira "Legendado".
  assert.match(diag, /Áudio não confirmado/);
});
