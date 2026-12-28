const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

async function compileVoiceCapture() {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: { contents: `export * from './src/utils/voiceCapture.ts';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
  });
  const filename = path.join(root, 'tests/virtual-voz-retry.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

const noSleep = async () => {};
const baseOpts = (fetchFn) => ({
  apiBase: '', lang: 'pt-BR', body: new Uint8Array(32000),
  fetchFn, getToken: async () => 'token-teste', sleep: noSleep
});

test('voz: conexão derrubada 2x e sucesso na 3ª (caso do print 16:42)', async () => {
  const { postVoiceSttWithRetry } = await compileVoiceCapture();
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    if (calls < 3) throw new TypeError('Failed to fetch');
    return { status: 200, ok: true };
  };
  const r = await postVoiceSttWithRetry(baseOpts(fetchFn));
  assert.equal(r.status, 200);
  assert.equal(calls, 3);
});

test('voz: 502/503 transitório repete; 401/429 não', async () => {
  const { postVoiceSttWithRetry } = await compileVoiceCapture();
  let calls = 0;
  const flaky = async () => ({ status: ++calls < 3 ? 502 : 200, ok: calls >= 3 });
  assert.equal((await postVoiceSttWithRetry(baseOpts(flaky))).status, 200);
  assert.equal(calls, 3);

  for (const status of [401, 429]) {
    let n = 0;
    const once = async () => { n++; return { status, ok: false }; };
    assert.equal((await postVoiceSttWithRetry(baseOpts(once))).status, status);
    assert.equal(n, 1, `HTTP ${status} não pode repetir`);
  }
});

test('voz: sem token não repete e marca cooldown', async () => {
  const { postVoiceSttWithRetry } = await compileVoiceCapture();
  let calls = 0;
  await assert.rejects(
    postVoiceSttWithRetry({ ...baseOpts(async () => { calls++; return { status: 200, ok: true }; }), getToken: async () => '' }),
    (err) => err.sttCooldown === true
  );
  assert.equal(calls, 0);
});

test('voz: busca one-shot libera fallback nativo no mobile; player não', () => {
  const root = path.resolve(__dirname, '..');
  const capture = fs.readFileSync(path.join(root, 'src/utils/voiceCapture.ts'), 'utf8');
  const search = fs.readFileSync(path.join(root, 'src/hooks/useVoiceSearch.ts'), 'utf8');
  const live = fs.readFileSync(path.join(root, 'src/components/LivePlayerModal.tsx'), 'utf8');
  assert.match(capture, /opts\.allowNativeFallback \|\| !isMobileAudioFocusSensitive\(\)/);
  // Fallback nativo só sem vídeo atrás: acompanha preferNative (revisão dual).
  assert.match(search, /allowNativeFallback: preferNative/);
  assert.doesNotMatch(live, /allowNativeFallback/);
});

test('voz: assistente do player usa o mesmo retry', () => {
  const root = path.resolve(__dirname, '..');
  const player = fs.readFileSync(path.join(root, 'src/hooks/usePlayerVoiceAssistant.ts'), 'utf8');
  assert.match(player, /postVoiceSttWithRetry\(\{/);
});
