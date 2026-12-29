const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('cópia morta: pool roda na sonda/preparo, continuação sem pool', () => {
  const mix = read('server/routes/mixdrop.ts');
  const tape = read('server/routes/streamtapeRoutes.ts');
  assert.match(mix, /if \(downloadIdentity && rangeStart === 0\)/);
  assert.doesNotMatch(mix, /!isProbeRange/);
  assert.match(tape, /if \(identity && rangeStart === 0\)/);
  assert.doesNotMatch(tape, /rangeStart === 0 && !\/\^bytes=0-0/);
});

test('vizer: busca manual anti-SSRF, redirect validado, timer/body fechados', () => {
  const v = read('server/services/vizerResolver.ts');
  assert.match(v, /fetchVizerSearchJson/);
  assert.match(v, /resolveVizerRedirect\(location, url, \{ timeoutMs: 5000 \}\)/);
  assert.match(v, /isVizerCandidateOrigin\(redirUrl\.href\)/);
  assert.match(v, /finally \{ clearTimeout\(r2Timer\); \}/);
  // nenhum fetch da busca sem redirect manual
  const search = v.slice(v.indexOf('fetchVizerSearchJson'), v.indexOf('vizerFetchHtml'));
  assert.doesNotMatch(search, /await fetch\((?:url|appRedirect), \{[^}]*signal: AbortSignal\.timeout\(5000\),\s*\}\)/s);
});

test('XHR reserva: teto 200, status 0 vira rede, listener limpo, prep local', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /xhr\.readyState !== 2/);
  assert.match(svc, /DOWNLOAD_SEGMENT_BYTES \+ 1024 \* 1024/);
  assert.match(svc, /if \(!xhr\.status\) \{ done\(null\); return; \}/);
  assert.doesNotMatch(svc, /status: xhr\.status \|\| 502/);
  assert.match(svc, /catch \{ input\.signal\.removeEventListener\("abort", onAbort\); done\(null\); \}/);
  assert.doesNotMatch(svc, /let lastPrepareState/);
  assert.match(svc, /const prepareState = await prepareDownloadCopy/);
});
