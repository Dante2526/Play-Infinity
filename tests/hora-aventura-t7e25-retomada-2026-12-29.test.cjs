const {test}=require('node:test'),assert=require('node:assert/strict'),esbuild=require('esbuild'),Module=require('node:module'),path=require('node:path'),fs=require('node:fs');
const load=(rel)=>{const b=esbuild.buildSync({entryPoints:[path.join(__dirname,rel)],bundle:true,platform:'node',format:'cjs',write:false,external:['express','better-sqlite3'],define:{'import.meta.env.VITE_PROXY_URL':'""'}});const m=new Module(__filename,module);m._compile(b.outputFiles[0].text,__filename);return m.exports;};
const api=load('../src/services/playbackStartup.ts');

// T7E25 medido 2026-12-29 21:13 BRT: candidates só srv_saimo +
// srv_saimo_mp4 listados (warm=false); health available em ~9,5s, mas
// o probe da abertura corta em 4s (soleListed) e chega unknown.
// Erro transitório do stream no aparelho não tinha retomada provada
// (exigia available ou listed+warm) e terminava em Indisponível.
test('única família listada fria ganha uma retomada',()=>{
  const cand=['srv_saimo_mp4','srv_mixdrop','srv_streamtape'];
  const hints={srv_saimo:{listed:true,warm:false,audioPriority:0},srv_saimo_mp4:{listed:true,warm:false,audioPriority:0}};
  const health={srv_saimo_mp4:{state:'unknown',reason:'probe_timeout'}};
  assert.equal(api.provenSourceRetryKey(cand,new Set(['srv_saimo_mp4']),health,new Set(),hints),'srv_saimo_mp4');
  // Já retomada: não repete.
  assert.equal(api.provenSourceRetryKey(cand,new Set(['srv_saimo_mp4']),health,new Set(['srv_saimo_mp4']),hints),undefined);
  // Indisponível confirmado: fora.
  assert.equal(api.provenSourceRetryKey(cand,new Set(['srv_saimo_mp4']),{srv_saimo_mp4:{state:'unavailable'}},new Set(),hints),undefined);
  // Outra família listada: listado frio sozinho não ganha retomada.
  const hints2={...hints,srv_mixdrop:{listed:true,warm:false,audioPriority:0}};
  assert.equal(api.provenSourceRetryKey(cand,new Set(['srv_saimo_mp4']),health,new Set(),hints2),undefined);
});

test('iframe Saimo recarrega uma vez em erro nativo no início',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../server/routes/saimoRoutes.ts'),'utf8');
  assert.ok(!/nativeActive && !nativeRenewedOnce && \(v\.currentTime > 0/.test(src),'sem gate de posição no retry nativo');
  assert.match(src,/if \(nativeActive && !nativeRenewedOnce && !\(formatError/);
});

test('Carbon: outra listada morta não derruba soleProven/retomada; orçamento Saimo cobre 2 seleções',()=>{
  const cand=['srv_saimo_mp4','srv_mixdrop'];
  const hints={srv_saimo_mp4:{listed:true,warm:false},srv_mixdrop:{listed:true,warm:false}};
  const health={srv_saimo_mp4:{state:'unknown'},srv_mixdrop:{state:'unavailable'}};
  assert.equal(api.isSoleProvenFamily('srv_saimo_mp4',cand,new Set(),health,hints),true);
  assert.equal(api.provenSourceRetryKey(cand,new Set(['srv_saimo_mp4']),health,new Set(),hints),'srv_saimo_mp4');
  assert.equal(api.startupMediaLimit('srv_saimo_mp4',true,false,true),28000);
  assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),health,{soleProven:true,hints}),28000);
  assert.equal(api.shouldSkipInconclusiveTailToProvenRetry(['a','b','c','d','srv_saimo_mp4','srv_mixdrop'],new Set(['a','b','c','d']),health,'srv_mixdrop',hints),false);
});
