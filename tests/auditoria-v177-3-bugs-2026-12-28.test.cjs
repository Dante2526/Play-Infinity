/**
 * Auditoria do commit e9ba393 (v1.5.177), 3 bugs:
 * 1. Vazamento de mic/AudioContext + envios duplicados + loop sem backoff
 *    no destravamento de isStartingRef (usePlayerVoiceAssistant).
 * 2. Colisão de compId em balloonMaskFromPixels (componente descartado
 *    mantinha o id no compMap e o próximo aceito herdava o focusFactor).
 * 3. Corrida timeout 8000 cliente vs 8000 servidor anulava o retry de
 *    502 na busca por voz one-shot.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');

async function loadBalloon() {
  const output = await esbuild.build({
    stdin: { contents: "export * from './src/services/hqBalloonMode';", resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const filename = path.join(root, 'tests/virtual-hq-balloon-v177.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('voz player: geração invalida start órfão e permissão não é travamento', () => {
  const src = read('src/hooks/usePlayerVoiceAssistant.ts');
  assert.match(src, /webAudioStartGenRef/, 'token de geração do start WebAudio');
  assert.match(src, /const startGen = \+\+webAudioStartGenRef\.current/);
  // Stop invalida a geração em voo.
  assert.match(
    src,
    /safeStopCurrentRecognition = useCallback\(\(\)[^{]*\{[^}]*webAudioStartGenRef\.current \+= 1/s,
    'safeStop invalida geração pendente'
  );
  // Após getUserMedia e após worklet, geração velha fecha stream/ctx.
  const staleGuards = src.match(/isStaleStart\(\) \|\| \(!isContinuousRef\.current/g) || [];
  assert.ok(staleGuards.length >= 2, 'guard stale após getUserMedia e após worklet');
  // Sessão anterior parada antes de sobrescrever refs.
  assert.match(
    src,
    /if \(webAudioSessionRef\.current\) \{\s*try \{ webAudioSessionRef\.current\.stop\(\)/,
    'para sessão anterior antes de atribuir refs'
  );
  // Limiar por fase: permissão 30s, worklet 15s, rec.start nativo 2s.
  assert.match(src, /awaitingMicPermissionRef\.current\s*\?\s*30000/);
  assert.match(src, /webAudioStartInFlightRef\.current\s*\?\s*15000/);
  // rec.start travado: streak + backoff progressivo + migração p/ WebAudio.
  assert.match(src, /stuckStartStreakRef\.current \+= 1/);
  assert.match(src, /computeVoiceBackoffMs\(stuckStartStreakRef\.current\)/);
  assert.match(src, /stuckStartStreakRef\.current >= 2 && hasWebAudioSttSupport\(\)/);
  // Sucesso zera o streak nos dois motores.
  assert.ok((src.match(/stuckStartStreakRef\.current = 0/g) || []).length >= 2);
});

test('balão: compId monotônico, descartado não colide com aceito', async () => {
  const src = read('src/services/hqBalloonMode.ts');
  assert.match(src, /let nextCompId = 0;/);
  assert.match(src, /const compId = nextCompId\+\+;/);
  assert.doesNotMatch(src, /const compId = components\.length;/);

  // Funcional: caixa amarela central com miolo branco pequeno (<0,8%,
  // descartado) perto do foco + vizinho branco maior à direita. Com a
  // colisão, o vizinho herdava o id do miolo e o focusFactor 30x.
  const balloon = await loadBalloon();
  const W = 360; const H = 240;
  const data = new Uint8ClampedArray(W * H * 4);
  const set = (x, y, r, g, b) => { const i = (y * W + x) * 4; data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255; };
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) set(x, y, 50, 90, 150);
  for (let y = 70; y <= 160; y += 1) for (let x = 110; x <= 250; x += 1) {
    const edge = x < 114 || x > 246 || y < 74 || y > 156;
    if (edge) set(x, y, 10, 10, 10); else set(x, y, 245, 200, 40);
  }
  // Miolo branco pequeno dentro da caixa, perto do centro/foco.
  for (let y = 108; y <= 118; y += 1) for (let x = 172; x <= 188; x += 1) set(x, y, 252, 252, 250);
  // Vizinho branco bem maior encostando na direita.
  for (let y = 20; y <= 220; y += 1) for (let x = 285; x <= 355; x += 1) set(x, y, 252, 252, 250);
  const mask = balloon.balloonMaskFromPixels(data, W, H);
  assert.ok(mask, 'máscara extraída');
  const alphaAt = (x, y) => { const mx = x - mask.x; const my = y - mask.y; return (mx < 0 || my < 0 || mx >= mask.width || my >= mask.height) ? 0 : mask.alpha[my * mask.width + mx]; };
  assert.equal(alphaAt(150, 90), 255, 'caixa amarela é a forma principal');
  assert.equal(alphaAt(320, 120), 0, 'vizinho não vence pelo id colidido');
});

test('voz one-shot: timeout do cliente acima do timeout do servidor', () => {
  const client = read('src/utils/voiceCapture.ts');
  const server = read('server/routes/subtitlesRoutes.ts');
  const clientTimeout = Number(client.match(/timeoutMs: (\d+),/)?.[1]);
  const serverTimeout = Number(server.match(/controller\.abort\(\), (\d+)\)/)?.[1]);
  assert.ok(serverTimeout > 0, 'timeout do servidor encontrado');
  assert.ok(
    clientTimeout > serverTimeout,
    `cliente ${clientTimeout}ms precisa dar margem pro 502 do servidor (${serverTimeout}ms) chegar e acionar o retry`
  );
  // Retry de 5xx continua existindo e timeout duro segue sem retry.
  assert.match(client, /response\.status === 502/);
  assert.match(client, /VoiceSttTimeoutError/);
});
