const {test}=require('node:test'),assert=require('node:assert/strict'),esbuild=require('esbuild'),Module=require('node:module'),path=require('node:path'),fs=require('node:fs');
const out=esbuild.buildSync({entryPoints:[path.join(__dirname,'../server/services/mediaSourcePool.ts')],bundle:true,platform:'node',format:'cjs',write:false});
const m=new Module(__filename+'.compiled',module);m._compile(out.outputFiles[0].text,__filename);
const {createMediaSourcePool}=m.exports;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const src=(fileId,audio='Dublado')=>({fileId,source:'encontrei',audio});

// Item 3 — pool: quentes em paralelo, frios em série com parada no 1º válido.

test('pool: warm valid wins without resolving cold candidates (no extra PoW)',async()=>{
  const resolved=[];
  const pool=createMediaSourcePool({expensiveColdResolution:true,resolve:async id=>{resolved.push(id);return 'https://cdn.invalid/'+id+'.m3u8'},probe:async()=>true});
  assert.equal((await pool.select([src('warm')])).fileId,'warm');
  assert.deepEqual(resolved,['warm']);
  assert.equal((await pool.select([src('warm'),src('cold')])).fileId,'warm');
  assert.deepEqual(resolved,['warm'],'cold candidate must not be resolved while a warm one works');
});

test('pool: cold candidates resolve serially, stop at first valid, never in parallel',async()=>{
  const resolved=[];let concurrent=0,maxConcurrent=0;
  const pool=createMediaSourcePool({expensiveColdResolution:true,
    resolve:async id=>{resolved.push(id);concurrent++;maxConcurrent=Math.max(maxConcurrent,concurrent);await delay(5);concurrent--;return 'https://cdn.invalid/'+id+'.m3u8'},
    probe:async url=>!String(url).includes('bad'),
  });
  const pick=await pool.select([src('bad'),src('good'),src('never')]);
  assert.equal(pick.fileId,'good');
  assert.equal(maxConcurrent,1,'cold resolves (PoW) must not overlap');
  assert.ok(!resolved.includes('never'),'resolution stops at the first valid cold candidate');
});

test('pool: loaded warm source yields to a cold candidate (balancing preserved)',async()=>{
  const resolved=[];
  const pool=createMediaSourcePool({expensiveColdResolution:true,resolve:async id=>{resolved.push(id);return 'https://cdn.invalid/'+id+'.m3u8'},probe:async()=>true});
  assert.equal((await pool.select([src('busy')])).fileId,'busy');
  const done=pool.begin('busy');
  assert.equal((await pool.select([src('busy'),src('idle')])).fileId,'idle');
  assert.ok(resolved.includes('idle'));
  done();
});

test('pool: PT-BR tier beats warm legendado; warm latency comparison preserved',async()=>{
  // Relógio fake: a latência medida é wall-clock (now()-started) e delays
  // reais de 1ms vs 40ms invertem sob runner lento/paralelo (o timer de 1ms
  // dispara com dezenas de ms de atraso e o "fast" pontua pior que o
  // "slow"). Avançar o relógio dentro do probe torna a latência exata
  // (40 vs 1) sem esperar tempo real — invariante idêntica, determinística.
  let clock=0;
  const pool=createMediaSourcePool({expensiveColdResolution:true,now:()=>clock,
    resolve:async id=>'https://cdn.invalid/'+id+'.m3u8',
    probe:async url=>{clock+=String(url).includes('slow')?40:1;return true},
  });
  assert.equal((await pool.select([src('leg','Legendado')])).fileId,'leg');
  assert.equal((await pool.select([src('leg','Legendado'),src('dub')])).fileId,'dub','dublado cold is resolved before accepting warm legendado');
  assert.equal((await pool.select([src('slow')])).fileId,'slow');
  assert.equal((await pool.select([src('fast')])).fileId,'fast');
  assert.equal((await pool.select([src('slow'),src('fast')])).fileId,'fast','among warm candidates the better score still wins');
});

test('pool: 6-probe admission cap preserved under concurrent cold selects',async()=>{
  let started=0;const releases=[];
  const pool=createMediaSourcePool({expensiveColdResolution:true,
    resolve:id=>{started++;return new Promise(r=>releases.push(()=>r('https://cdn.invalid/'+id+'.m3u8')))},
    probe:async()=>true,
  });
  const picks=Array.from({length:8},(_,i)=>pool.select([src('cold'+i)]));
  await delay(20);
  assert.equal(started,6,'at most 6 simultaneous probes/resolutions');
  releases.forEach(release=>release());
  const results=await Promise.all(picks);
  assert.equal(results.filter(Boolean).length,6);
  assert.equal(results.filter(r=>r===null).length,2,'over-cap selects fail fast instead of queueing PoWs');
});

test('pool: default (MixDrop/StreamTape) measures cold copies in parallel, faster wins',async()=>{
  let concurrent=0,maxConcurrent=0;
  const pool=createMediaSourcePool({
    resolve:async id=>{concurrent++;maxConcurrent=Math.max(maxConcurrent,concurrent);await delay(id==='slow'?40:1);concurrent--;return 'https://cdn.invalid/'+id+'.m3u8'},
    probe:async()=>true,
  });
  const pick=await pool.select([src('slow'),src('fast')]);
  assert.equal(maxConcurrent,2,'without expensiveColdResolution cold copies race in parallel');
  assert.equal(pick.fileId,'fast','faster verified copy wins regardless of catalogue order');
});

// Item 6 — candidates rápido: discovery não bloqueia hints com hoster listado.
// (Asserções de fonte no padrão de tests/encontrei-live-discovery.test.cjs; o
// handler depende de catálogos/stores reais e não é isolável sem refactor.)

test('playback-candidates: discovery only blocks when nothing at all is listed',()=>{
  const route=fs.readFileSync(path.join(__dirname,'../server/routes/playbackHealth.ts'),'utf8');
  const handler=route.slice(route.indexOf("router.get('/api/playback-candidates'"),route.indexOf("router.get('/api/playback-health'"));
  // Qualquer fonte listada (Saimo inclusive) sustenta a abertura: esperar
  // discovery de Byse/MixDrop/StreamTape com Saimo listado atrasava os
  // hints até perto do teto do cliente (T7E25 só tinha Saimo).
  assert.match(handler,/hasAnyListed=Object\.values\(hints\)\.some/,'any listed source counts');
  assert.match(handler,/if\(!hasAnyListed&&entry\)\{/,'bounded wait only when nothing is listed');
  assert.match(handler,/created\.sources\?\.length\?600000:300000/,'discovery assentada: positiva 10min, negativa 5min (A2), sem re-scrape a cada abertura');
  assert.match(handler,/setTimeout\(\(\)=>r\(\[\]\),4000\)/,'wait stays inside the client 5s hints budget');
  assert.doesNotMatch(handler,/7000/,'old 7s blocking discovery wait is gone');
  assert.match(handler,/inflight/,'inflight discovery is deduplicated per title');
  assert.match(handler,/activeDiscovery<4/,'discovery concurrency cap preserved');
  // Formato da resposta intacto; warm real (Byse pelo cache aquecido, demais
  // pela presença/store — sem warm fictício pra não-Byse); frio nunca sondado aqui.
  assert.match(handler,/if\(value\.listed\)return\[key,\{listed:true,audioPriority:value\.audioPriority,warm:key==='srv_byse'\?\(value\.fileIds\|\|\[\]\)\.some\(hasWarmByseStream\):value\.warm===true\}\]/);
  assert.doesNotMatch(handler,/probeHealthMedia|getWarmByseStream/,'candidates never probes/resolves a cold stream');
});
