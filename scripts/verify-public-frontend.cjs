const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const digest = value => createHash('sha256').update(value).digest('hex');
const dist = path.join(process.argv[2], 'dist');
const html = fs.readFileSync(path.join(dist, 'index.html'));
const expected = digest(html);
const assets = [...new Set([...html.toString().matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map(m => m[1]))];
const url = new URL(process.argv[3]);
url.searchParams.set('deploy-check', path.basename(process.argv[2]));
const REQ_TIMEOUT_MS = 20000;
(async () => {
  let lastReason = 'html_mismatch';
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(REQ_TIMEOUT_MS) });
      if (!response.ok) {
        lastReason = response.status >= 500 ? 'network' : 'html_mismatch';
      } else if (digest(Buffer.from(await response.arrayBuffer())) !== expected) {
        lastReason = 'html_mismatch';
      } else {
        let assetMismatch = false;
        // Sequencial: evita rajada de 6 bundles gzip simultâneos no Express logo após pm2 reload.
        for (const asset of assets) {
          const remote = await fetch(new URL(asset, url), { signal: AbortSignal.timeout(REQ_TIMEOUT_MS) });
          if (!remote.ok) {
            if (remote.status >= 500) { lastReason = 'network'; assetMismatch = true; break; }
            lastReason = 'asset_mismatch'; assetMismatch = true; break;
          }
          if (digest(Buffer.from(await remote.arrayBuffer())) !== digest(fs.readFileSync(path.join(dist, asset)))) {
            lastReason = 'asset_mismatch'; assetMismatch = true; break;
          }
        }
        if (!assetMismatch) {
          console.log('HTML público corresponde à versão implantada.'); return;
        }
      }
    } catch {
      /* Report only the final bounded failure, no URLs or HTML. */
      lastReason = 'network';
    }
    if (lastReason !== 'network' && attempt >= 2) break;
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, lastReason === 'network' ? 2000 : 1000));
  }
  if (lastReason === 'network') {
    throw new Error('Backend atualizado, mas a verificação do HTML/assets públicos falhou por timeout/rede.');
  }
  if (lastReason === 'asset_mismatch') {
    throw new Error('Backend atualizado, mas um asset público difere da versão. Verifique o root/cache do Nginx antes de declarar deploy completo.');
  }
  throw new Error('Backend atualizado, mas o HTML público difere da versão. Verifique o root/cache do Nginx antes de declarar deploy completo.');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
