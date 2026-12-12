/**
 * Blindagem do POST /api/voice-stt (comando de voz):
 * - chave do provedor STT somente via env GOOGLE_SPEECH_API_KEY, sem
 *   fallback embutido no repositório (sem env = 503 limpo);
 * - autenticação obrigatória no padrão dos endpoints de usuário
 *   (Firebase ID token em Authorization: Bearer; sem/inválido = 401);
 * - rate-limit por usuário (fallback IP) = 429 com Retry-After;
 * - teto de tamanho/duração do áudio = 413.
 *
 * Testes funcionais sobre a cadeia de middlewares
 * (server/utils/voiceSttGuard.ts) com verificador de token injetado —
 * nenhuma chave real é usada aqui.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

let guardPromise = null;
function loadGuard() {
  if (!guardPromise) {
    guardPromise = (async () => {
      const output = await esbuild.build({
        stdin: {
          contents: "export * from './server/utils/voiceSttGuard.ts';",
          resolveDir: root,
          loader: 'ts',
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        write: false,
      });
      const filename = path.join(root, 'tests/virtual-voice-stt-guard.cjs');
      const compiled = new Module(filename, module);
      compiled.filename = filename;
      compiled.paths = module.paths;
      compiled._compile(output.outputFiles[0].text, filename);
      return compiled.exports;
    })();
  }
  return guardPromise;
}

// Sobe um app mínimo com a mesma cadeia da rota real e um handler final
// que só confirma que a requisição passou pelo guard.
async function startApp(guard, deps) {
  const app = express();
  app.post('/api/voice-stt', ...guard.createVoiceSttGuard(deps), (req, res) => {
    const rejection = Buffer.isBuffer(req.body)
      ? guard.voiceSttAudioRejection(req.body.length, Number(req.query.rate || 16000))
      : 400;
    if (rejection) return res.status(rejection).json({ success: false, alternatives: [] });
    return res.json({ success: true, alternatives: [], uid: req.voiceSttUid });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const validAudio = () => Buffer.alloc(32000); // 1 s de PCM 16-bit mono a 16 kHz
const okVerifier = async token => (token === 'token-valido' ? { uid: 'user-1' } : null);

function post(base, { token, body = validAudio(), rate = 16000 } = {}) {
  const headers = { 'Content-Type': 'audio/l16; rate=16000' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${base}/api/voice-stt?lang=pt-BR&rate=${rate}`, { method: 'POST', headers, body });
}

test('sem token de autenticação responde 401', async t => {
  const guard = await loadGuard();
  const { server, base } = await startApp(guard, {
    verifyToken: okVerifier,
    getApiKey: () => 'chave-de-teste',
  });
  t.after(() => server.close());

  const res = await post(base);
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.equal(data.success, false);
  assert.deepEqual(data.alternatives, []);
});

test('token inválido responde 401', async t => {
  const guard = await loadGuard();
  const { server, base } = await startApp(guard, {
    verifyToken: okVerifier,
    getApiKey: () => 'chave-de-teste',
  });
  t.after(() => server.close());

  const res = await post(base, { token: 'token-invalido' });
  assert.equal(res.status, 401);
});

test('sem GOOGLE_SPEECH_API_KEY responde 503 limpo (autenticado)', async t => {
  const guard = await loadGuard();
  const { server, base } = await startApp(guard, {
    verifyToken: okVerifier,
    getApiKey: () => '',
  });
  t.after(() => server.close());

  const res = await post(base, { token: 'token-valido' });
  assert.equal(res.status, 503);
  const data = await res.json();
  assert.equal(data.success, false);
  assert.deepEqual(data.alternatives, []);
});

test('autenticado com env configurada passa pelo guard', async t => {
  const guard = await loadGuard();
  const { server, base } = await startApp(guard, {
    verifyToken: okVerifier,
    getApiKey: () => 'chave-de-teste',
  });
  t.after(() => server.close());

  const res = await post(base, { token: 'token-valido' });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.uid, 'user-1');
});

test('rate-limit por usuário responde 429 com Retry-After', async t => {
  const guard = await loadGuard();
  const { server, base } = await startApp(guard, {
    verifyToken: okVerifier,
    getApiKey: () => 'chave-de-teste',
    rateMaxPerWindow: 2,
    rateWindowMs: 60_000,
  });
  t.after(() => server.close());

  assert.equal((await post(base, { token: 'token-valido' })).status, 200);
  assert.equal((await post(base, { token: 'token-valido' })).status, 200);
  const res = await post(base, { token: 'token-valido' });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) >= 1);
});

test('payload acima do teto absoluto responde 413', async t => {
  const guard = await loadGuard();
  const { server, base } = await startApp(guard, {
    verifyToken: okVerifier,
    getApiKey: () => 'chave-de-teste',
  });
  t.after(() => server.close());

  const res = await post(base, {
    token: 'token-valido',
    body: Buffer.alloc(guard.VOICE_STT_MAX_BYTES + 1),
  });
  assert.equal(res.status, 413);
});

test('áudio acima da duração máxima na taxa declarada responde 413', async t => {
  const guard = await loadGuard();
  const { server, base } = await startApp(guard, {
    verifyToken: okVerifier,
    getApiKey: () => 'chave-de-teste',
  });
  t.after(() => server.close());

  // 7 s a 16 kHz = 224.000 bytes: abaixo do teto absoluto, acima dos 6 s.
  const res = await post(base, { token: 'token-valido', body: Buffer.alloc(7 * 32000) });
  assert.equal(res.status, 413);
});

test('rota real usa o guard com verifyFirebaseUserToken e sem chave embutida', () => {
  const routes = read('server/routes/subtitlesRoutes.ts');
  assert.match(routes, /createVoiceSttGuard\(\{\s*verifyToken: verifyFirebaseUserToken\s*\}\)/);
  assert.doesNotMatch(routes, /DEFAULT_CHROMIUM_STT_KEY/);
  assert.doesNotMatch(routes, /GOOGLE_SPEECH_API_KEY\s*\|\|/);

  const guardSrc = read('server/utils/voiceSttGuard.ts');
  assert.match(guardSrc, /process\.env\.GOOGLE_SPEECH_API_KEY/);

  const envExample = read('.env.example');
  assert.match(envExample, /^GOOGLE_SPEECH_API_KEY=$/m);
});

test('cliente envia Authorization Bearer e trata 503 com cooldown', () => {
  const hook = read('src/hooks/usePlayerVoiceAssistant.ts');
  assert.match(hook, /Authorization: `Bearer \$\{idToken\}`/);
  assert.match(hook, /getVoiceIdToken\(\)/);
  assert.match(hook, /r\.status === 503/);
  assert.match(hook, /sttCooldownUntilRef/);
});
