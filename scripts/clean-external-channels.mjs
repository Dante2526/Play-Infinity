#!/usr/bin/env node
/**
 * Limpa external-channels.txt:
 * 1. Remove canais sem 'fonte:'
 * 2. Testa cada URL com HEAD request (timeout 8s)
 * 3. Mantém só canais que respondem 2xx/3xx
 * 4. Gera arquivo limpo
 */

import fs from 'fs';
import https from 'https';
import http from 'http';

const INPUT = 'data/external-channels.txt';
const OUTPUT = 'data/external-channels.clean.txt';
const TIMEOUT = 8000;
const CONCURRENCY = 10;

function parseChannels(content) {
  // Parse line by line, grouping by 'canal:' as delimiter
  const lines = content.split('\n').map(l => l.trim());
  const channels = [];
  let current = null;
  
  for (const line of lines) {
    if (line.startsWith('canal:')) {
      // Save previous
      if (current) channels.push(current);
      // Start new
      current = {
        name: line.replace('canal:', '').trim(),
        url: null,
        categoria: 'Variedades',
        logo: '',
        qualidade: 'HD',
        referer: '',
        agente: ''
      };
    } else if (current && line.startsWith('fonte:')) {
      current.url = line.replace('fonte:', '').trim();
    } else if (current && line.startsWith('categoria:')) {
      current.categoria = line.replace('categoria:', '').trim();
    } else if (current && line.startsWith('logo:')) {
      current.logo = line.replace('logo:', '').trim();
    } else if (current && line.startsWith('qualidade:')) {
      current.qualidade = line.replace('qualidade:', '').trim();
    } else if (current && line.startsWith('referer:')) {
      current.referer = line.replace('referer:', '').trim();
    } else if (current && line.startsWith('agente:')) {
      current.agente = line.replace('agente:', '').trim();
    }
    // Empty lines are ignored
  }
  
  // Don't forget last
  if (current) channels.push(current);
  
  return channels;
}

function probeUrl(url) {
  return new Promise((resolve) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.request(url, { 
      method: 'HEAD', 
      timeout: TIMEOUT,
      headers: { 
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': '*/*'
      }
    }, (res) => {
      const ok = res.statusCode >= 200 && res.statusCode < 400;
      resolve({ url, online: ok, status: res.statusCode });
      req.destroy();
    });
    req.on('error', (e) => {
      resolve({ url, online: false, status: 0, error: e.message });
    });
    req.on('timeout', () => {
      resolve({ url, online: false, status: 0, error: 'TIMEOUT' });
      req.destroy();
    });
    req.end();
  });
}

async function testBatch(urls) {
  const results = [];
  for (let i = 0; i < urls.length; i += CONCURRENCY) {
    const batch = urls.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(batch.map(probeUrl));
    results.push(...batchResults);
    // Progress
    process.stderr.write(`\rTestados: ${results.length}/${urls.length}`);
  }
  process.stderr.write('\n');
  return results;
}

async function main() {
  console.log('📖 Lendo', INPUT, '...');
  const content = fs.readFileSync(INPUT, 'utf8');
  const channels = parseChannels(content);
  
  console.log(`📊 Total canais: ${channels.length}`);
  const withUrl = channels.filter(c => c.url);
  const withoutUrl = channels.filter(c => !c.url);
  console.log(`✅ Com fonte: ${withUrl.length}`);
  console.log(`❌ Sem fonte: ${withoutUrl.length} — SERÃO REMOVIDOS`);
  
  if (withoutUrl.length > 0) {
    console.log('\nCanais sem fonte (serão removidos):');
    withoutUrl.forEach(c => console.log(`  - ${c.name}`));
  }
  
  console.log('\n🔍 Testando', withUrl.length, 'URLs...');
  const results = await testBatch(withUrl.map(c => c.url));
  
  const online = results.filter(r => r.online);
  const offline = results.filter(r => !r.online);
  
  console.log(`\n✅ ONLINE: ${online.length}`);
  console.log(`❌ OFFLINE: ${offline.length}`);
  
  if (offline.length > 0) {
    console.log('\nOffline (serão removidos):');
    offline.forEach(r => console.log(`  ${r.status} ${r.error ? '(' + r.error + ')' : ''} ${r.url}`));
  }
  
  // Build clean channels
  const urlToResult = new Map(results.map(r => [r.url, r]));
  const cleanChannels = withUrl.filter(c => urlToResult.get(c.url)?.online);
  
  console.log(`\n💾 Salvando ${cleanChannels.length} canais válidos em ${OUTPUT}...`);
  
  let output = '';
  for (const ch of cleanChannels) {
    output += `canal: ${ch.name}\n`;
    output += `categoria: ${ch.categoria}\n`;
    if (ch.logo) output += `logo: ${ch.logo}\n`;
    output += `fonte: ${ch.url}\n`;
    output += `qualidade: ${ch.qualidade}\n`;
    if (ch.referer) output += `referer: ${ch.referer}\n`;
    if (ch.agente) output += `agente: ${ch.agente}\n`;
    output += '\n';
  }
  
  fs.writeFileSync(OUTPUT, output.trim() + '\n');
  console.log('✅ Pronto!');
  
  // Stats por categoria
  const byCat = {};
  for (const ch of cleanChannels) {
    byCat[ch.categoria] = (byCat[ch.categoria] || 0) + 1;
  }
  console.log('\n📈 Por categoria:');
  for (const [cat, count] of Object.entries(byCat).sort((a,b) => b[1]-a[1])) {
    console.log(`  ${cat}: ${count}`);
  }
}

main().catch(console.error);