/**
 * Auditoria de regressões das rodadas 1-4 + trava Plus (2026-12-13):
 * Plus expirado no paywall, cache de assinatura vencido/de outra conta,
 * arquivo offline reusado após reinício, commit IDB, despejo rastreado,
 * timer do fallback, assinatura de container, STT json, leave com donos.
 * Determinístico, sem bun: funções puras reais via _prod-extract.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Cache de assinatura com storage falso injetado.
function loadSubscriptionCache() {
  const store = new Map();
  const safeLocalStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const api = loadProduction('src/utils/subscriptionStatus.ts', [
    'SUBSCRIPTION_CACHE_KEY',
    'SUBSCRIPTION_CACHE_TTL_MS',
    'readCachedSubscription',
    'writeCachedSubscription',
    'deriveStatus',
    'isAdminEmail',
    'ADMIN_EMAILS',
    'parseTrialTimestamp',
    'NO_TRIAL',
    'TRIAL_DURATION_MS',
  ], { safeLocalStorage });
  return { api, store };
}

test('cache: Plus vencido não segue premium só pelo TTL de 7 dias', () => {
  const { api } = loadSubscriptionCache();
  api.writeCachedSubscription({
    isPremium: true, isPlus: true, isVitalicio: false,
    uid: 'u1', expiresAt: Date.now() - 1000,
  });
  const cached = api.readCachedSubscription();
  assert.equal(cached.isPremium, false, 'vencido: premium cai na leitura');
  // Venceu, cortou (2026-12-16): cache vencido não segue Plus nem p/
  // download/smart no boot offline. O plano no DOC continua plus
  // (deriveStatus abaixo) — renovação lê o snapshot, não o cache.
  assert.equal(cached.isPlus, false, 'vencido: Plus cai no cache (sem graça)');
  const docStatus = api.deriveStatus({
    assinatura: 'ATIVA', plano: 'plus',
    dataExpiracao: new Date(Date.now() - 1000).toISOString(),
  });
  assert.equal(docStatus.isPlus, true, 'plano no doc continua plus (p/ renovar)');
  assert.equal(docStatus.isPremium, false, 'doc vencido não é premium');
  assert.equal(cached.uid, 'u1');
});

test('cache: Plus vigente e vitalício seguem premium; deriveStatus expõe expiresAt', () => {
  const { api } = loadSubscriptionCache();
  const future = Date.now() + 86400000;
  api.writeCachedSubscription({
    isPremium: true, isPlus: true, isVitalicio: false, uid: 'u1', expiresAt: future,
  });
  assert.equal(api.readCachedSubscription().isPremium, true);
  api.writeCachedSubscription({
    isPremium: true, isPlus: false, isVitalicio: true, uid: 'u1', expiresAt: Date.now() - 1000,
  });
  assert.equal(api.readCachedSubscription().isPremium, true, 'vitalício não vence');
  const status = api.deriveStatus({
    assinatura: 'ATIVA', plano: 'plus',
    dataExpiracao: new Date(future).toISOString(),
  });
  assert.equal(status.isPlus, true);
  assert.equal(status.expiresAt, future);
  assert.equal(api.deriveStatus({ tipoAcesso: 'vitalicio' }).expiresAt, null);
});

test('paywall Plus: expirado (isPlus sem premium) não confirma nem fecha sozinho', () => {
  const src = read('src/components/PaywallModal.tsx');
  assert.match(src, /const confirmed = !allowResubscribe && \(isPlusPlan \? \(\(isPlus && isPremium\) \|\| isVitalicio\) : isPremium\);/);
  assert.equal((src.match(/\(status\.isPlus && status\.isPremium\) \|\| status\.isVitalicio/g) || []).length, 2);
  assert.doesNotMatch(src, /isPlusPlan \? \(isPlus \|\| isVitalicio\)/);
});

test('trava: smart só usa cache do dono logado; troca de conta reseta o hook', () => {
  const smart = read('src/services/smartDownloads.ts');
  assert.match(smart, /if \(!uid\) return false;/);
  assert.match(smart, /if \(cached\.uid && cached\.uid !== uid\) return false;/);
  const hook = read('src/hooks/useSubscription.ts');
  // Troca de conta: dono anterior é o uidRef OU o dono do cache inicial
  // (hook montado já na conta B com cache da A) — reset + limpa cache.
  assert.match(hook, /const previousUid = uidRef\.current \?\? initialCache\?\.uid \?\? null;/);
  assert.match(hook, /if \(previousUid && previousUid !== user\.uid\) \{[\s\S]{0,900}setIsPlus\(false\);[\s\S]{0,300}clearCachedSubscription\(\);\s*\}/);
  assert.match(hook, /uid: uidRef\.current,\s*\n\s*expiresAt: status\.expiresAt,/);
  // Ação pendente do gate expira (não baixa título anterior).
  const gate = read('src/components/PlusDownloadGate.tsx');
  assert.match(gate, /Date\.now\(\) - pending\.at > 15_000/);
});

const dl = loadProduction('src/services/downloadService.ts', ['validateDownloadedBody']);
const headOf = (bytes) => {
  const head = new Uint8Array(16);
  head.set(bytes.slice(0, 16), 0);
  return head;
};
const ftyp = headOf([0, 0, 0, 24, ...[...'ftypisom'].map((c) => c.charCodeAt(0))]);
const ebml = headOf([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);

test('download: container conhecido vence extensão renomeada; JSON disfarçado cai', () => {
  const base = { receivedBytes: 500000, contentLength: 500000, contentType: 'application/octet-stream' };
  assert.equal(dl.validateDownloadedBody({ ...base, fileName: 'filme.mp4', head: ebml }).ok, true, 'MKV renomeado .mp4 é vídeo');
  assert.equal(dl.validateDownloadedBody({ ...base, fileName: 'filme.mkv', head: ftyp }).ok, true, 'MP4 renomeado .mkv é vídeo');
  const json = headOf([...'{"error":"nope"}'].map((c) => c.charCodeAt(0)));
  assert.equal(dl.validateDownloadedBody({ ...base, fileName: 'filme', head: json }).ok, false);
  const garbage = headOf([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(dl.validateDownloadedBody({ ...base, fileName: 'filme.mp4', head: garbage }).ok, false);
});

test('offline: nome único entre reinícios, commit IDB e despejo rastreado', () => {
  const offline = read('src/services/offlineStorage.ts');
  assert.match(offline, /Date\.now\(\)\.toString\(36\)/);
  assert.match(offline, /Math\.random\(\)\.toString\(36\)/);
  assert.doesNotMatch(offline, /`g\$\{options\.generation\}`/);
  assert.match(offline, /tx\.oncomplete = \(\) => \{ db\.close\(\); resolve\(true\); \};/);
  const service = read('src/services/downloadService.ts');
  // Despejo pelo teto passa por deleteBlobUnlessInUse: rastreado via
  // trackPendingBlobDelete e adiado se o despejado está tocando agora.
  assert.match(service, /deleteBlobUnlessInUse\(old\.id\);/);
  assert.match(service, /function deleteBlobUnlessInUse\(id: string\): void \{[\s\S]{0,200}trackPendingBlobDelete\(id, deleteBlob\(id\)\);/);
  // Sem piso de velocidade (2026-12-16): fallback sem reader não tem
  // prazo TOTAL (o antigo 4x stall cancelava download lento mas vivo);
  // stall de verdade é detectado no caminho com reader e retoma com
  // backoff (isRetryableDownloadError), sem cancelar de vez.
  assert.doesNotMatch(service, /blobTimer/);
  assert.match(service, /const blob = await input\.response\.blob\(\);/);
  assert.match(service, /readChunkWithStallTimeout\(reader, DOWNLOAD_STALL_TIMEOUT_MS\)/);
  assert.match(service, /const scheduleRetry = \(err: unknown\)[\s\S]{0,2200}planDownloadRetry\(\{/); assert.match(service, /attempt >= DOWNLOAD_STALL_MAX_RETRIES/);
  // Head acumulado entre chunks minúsculos.
  assert.match(service, /headFromChunks\(chunks\)/);
});

test('STT: corpo json também dentro do prazo nos dois motores', () => {
  assert.match(read('src/hooks/usePlayerVoiceAssistant.ts'), /return runVoiceSttRequest\(\(\) => r\.json\(\)\);/);
  assert.match(read('src/utils/voiceCapture.ts'), /return runVoiceSttRequest\(\(\) => r\.json\(\)\);/);
});

test('watch party: leave só quando o último dono da sala sai', () => {
  const src = read('src/hooks/useWatchParty.ts');
  assert.match(src, /const roomOwners = new Map<string, Set<symbol>>\(\);/);
  assert.match(src, /if \(!releaseRoomOwnership\(currentCode, ownerRef\.current\)\) return;/);
  assert.match(src, /claimRoomOwnership\(nextCode, ownerRef\.current\);/);
  assert.match(src, /if \(codeRef\.current\) releaseRoomOwnership\(codeRef\.current, ownerRef\.current\);/);
});
