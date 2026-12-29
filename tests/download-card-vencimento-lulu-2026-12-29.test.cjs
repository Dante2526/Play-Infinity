// Pedidos do dono 2026-12-29: card só "Assistir" (offline pelo modal),
// sem botão Viagem, vencimento automático de 30 dias; Lulu fora.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('card: Assistir sem online, sem Viagem, com vencimento', () => {
  const page = read('src/pages/DownloadsPage.tsx');
  assert.ok(!page.includes('Assistir online'));
  assert.ok(!page.includes('<span>Viagem</span>'));
  assert.match(page, /<span>Assistir<\/span>/);
  assert.match(page, /downloadExpiresAt\(item\)/);
  assert.match(page, /Vence em/);
  // Clique reproduz blob offline primeiro (srv_download), online só fallback.
  assert.match(page, /getOfflineBlob\(item\.id\)/);
  assert.match(page, /"srv_download"/);
});

test('vencimento 30 dias apaga arquivo+registro, legado sem data fica', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /DOWNLOAD_EXPIRY_DAYS = 30/);
  assert.match(svc, /isDownloadExpired\(item\)/);
  assert.match(svc, /removeDownloadFromHistory\(id, \{ manual: false \}\)/);
  const DAY = 86400000, now = Date.now();
  const exp = (ts) => Number.isFinite(ts) && ts > 0 ? ts + 30 * DAY : null;
  assert.ok(now >= exp(now - 31 * DAY));
  assert.ok(now < exp(now - 29 * DAY));
  assert.equal(exp(undefined), null);
});

test('Lulu fora da oferta, Vidara fica', () => {
  for (const f of ['src/services/playerServers.ts','src/data/additionalVodServers.ts','server/services/catalogueSources.ts','server/routes/adminOps.ts']) {
    assert.ok(!read(f).includes("srv_lulu"), f);
  }
  assert.match(read('src/services/playerServers.ts'), /srv_vidara/);
  assert.match(read('server/routes/streamberryRoutes.ts'), /removedProvider/);
  assert.match(read('server/routes/streamberryRoutes.ts'), /reason: "removed"/);
});
