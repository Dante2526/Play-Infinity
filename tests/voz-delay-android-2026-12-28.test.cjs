const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function compileVoiceCapture() {
  const output = await esbuild.build({
    stdin: { contents: `export * from './src/utils/voiceCapture.ts';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
  });
  const filename = path.join(root, 'tests/virtual-voz-delay.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

// Delay 5-10s no Android (relato 2026-12-28 18:27): caminho serial
// worklet(rede) + captura + POST + retry + fallback só no fim, com o
// microfone preso durante o STT. PC usa Web Speech nativa em streaming.
test('voz: busca one-shot prefere nativa (caminho rápido do PC); Live/player não', () => {
  const capture = read('src/utils/voiceCapture.ts');
  const search = read('src/hooks/useVoiceSearch.ts');
  const liveTv = read('src/components/LiveTvPage.tsx');
  const liveModal = read('src/components/LivePlayerModal.tsx');
  // preferNative nunca força motor inexistente: sem Web Speech o
  // WebAudio vem primeiro (furo pego na revisão dual 2026-12-28).
  assert.match(capture, /!webSpeech \|\| opts\.preferWebAudio \|\|/);
  assert.doesNotMatch(capture, /webAudio && !opts\.preferNative &&/);
  assert.match(search, /preferNative = true/);
  assert.match(search, /preferNative,/);
  // Fallback nativo acompanha preferNative: TV ao vivo não disputa AudioFocus.
  assert.match(search, /allowNativeFallback: preferNative/);
  assert.doesNotMatch(search, /allowNativeFallback: true/);
  // TV ao vivo atrás da busca: sem disputar AudioFocus.
  assert.match(liveTv, /preferNative: false/);
  assert.doesNotMatch(liveModal, /preferNative:\s*true/);
});

test('voz: worklet inline via Blob, sem ida à VPS a cada captura', async () => {
  const { VOICE_WORKLET_SOURCE, createVoiceWorkletNode } = await compileVoiceCapture();
  assert.match(VOICE_WORKLET_SOURCE, /registerProcessor\('voice-capture-processor'/);
  assert.equal(typeof createVoiceWorkletNode, 'function');
  const capture = read('src/utils/voiceCapture.ts');
  const player = read('src/hooks/usePlayerVoiceAssistant.ts');
  assert.match(capture, /createVoiceWorkletNode\(ctx, bufferSize, processAudioFrame\)/);
  assert.match(player, /createVoiceWorkletNode\(ctx, bufferSize, processAudioFrame\)/);
  // Arquivo público só como fallback dentro do helper.
  assert.equal((capture.match(/await \(ctx as any\)\.audioWorklet\.addModule\('\/voice-capture-worklet\.js'\)/g) || []).length, 1);
  assert.doesNotMatch(player, /addModule\('\/voice-capture-worklet\.js'\)/);
});

test('voz: microfone solta ao fechar a frase, antes do POST do STT', () => {
  const capture = read('src/utils/voiceCapture.ts');
  const sendAt = capture.indexOf('const sendUtterance');
  const releaseAt = capture.indexOf('releaseCapture();', sendAt);
  const postAt = capture.indexOf('postVoiceSttWithRetry({', sendAt);
  assert.ok(sendAt > 0 && releaseAt > sendAt && postAt > releaseAt,
    'releaseCapture tem que rodar antes do postVoiceSttWithRetry');
});

test('voz: endpointing one-shot alinhado ao player e token em paralelo', () => {
  const capture = read('src/utils/voiceCapture.ts');
  const player = read('src/hooks/usePlayerVoiceAssistant.ts');
  assert.match(capture, /silenceMs >= 340/);
  assert.match(capture, /utteranceMs >= 4500/);
  assert.doesNotMatch(capture, /utteranceMs >= 6000/);
  assert.match(capture, /void getVoiceIdToken\(\)\.catch/);
  assert.match(player, /void getVoiceIdToken\(\)\.catch/);
});

test('voz: tentativa one-shot pendurada aborta em 8s, não 15s x3', async () => {
  const { postVoiceSttWithRetry } = await compileVoiceCapture();
  const started = Date.now();
  await assert.rejects(
    postVoiceSttWithRetry({
      apiBase: '', lang: 'pt-BR', body: new Uint8Array(32000),
      fetchFn: () => new Promise(() => {}), // pendura para sempre
      getToken: async () => 'token-teste',
      timeoutMs: 120,
      sleep: async () => {}
    }),
    (err) => err.name === 'VoiceSttTimeoutError'
  );
  assert.ok(Date.now() - started < 2000, 'timeout por tentativa tem que valer');
  const capture = read('src/utils/voiceCapture.ts');
  assert.match(capture, /timeoutMs: 11000/, 'margem acima dos 8s do servidor pro 502 acionar o retry (auditoria v177)');
});

test('voz: cancelar durante carga do worklet não vaza captura no player', () => {
  const player = read('src/hooks/usePlayerVoiceAssistant.ts');
  const awaitAt = player.indexOf('processor = await createVoiceWorkletNode');
  const guardAt = player.indexOf('if (isStaleStart() || (!isContinuousRef.current && !oneShotPendingRef.current))', awaitAt);
  const legacyAt = player.indexOf('if (!processor)', awaitAt);
  assert.ok(awaitAt > 0 && guardAt > awaitAt && legacyAt > guardAt,
    'guard de cancelamento tem que ficar fora do if (processor), antes do ScriptProcessor');
  assert.doesNotMatch(player, /if \(processor\) \{\s*isWorkletNode = true;\s*if \(!isContinuousRef/);
});
