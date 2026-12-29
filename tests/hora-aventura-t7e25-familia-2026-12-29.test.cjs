const {test}=require('node:test'),assert=require('node:assert/strict'),esbuild=require('esbuild'),Module=require('node:module'),path=require('node:path'),fs=require('node:fs');
const build=esbuild.buildSync({entryPoints:[path.join(__dirname,'../src/services/playbackStartup.ts')],bundle:true,platform:'node',format:'cjs',write:false,define:{'import.meta.env.VITE_PROXY_URL':'""'}});
const m=new Module(__filename,module);m._compile(build.outputFiles[0].text,__filename);const api=m.exports;

// Caso Near 2026-12-29: Hora de Aventura T7E25 só existe no Saimo, mas
// candidates lista srv_saimo + srv_saimo_mp4 + srv_saimo_hls (mesma
// família/catálogo). Contar variante como "outra listada" desligava o
// soleProven e o corte sem-metadados caía pra 8s contra seleção fria
// medida de ~10,5s em produção — a única fonte morria antes do frame.
const cand=['srv_saimo_hls','srv_saimo_mp4','srv_watchplay'];
const hints={srv_saimo:{listed:true,warm:true,audioPriority:0},srv_saimo_mp4:{listed:true,warm:true,audioPriority:0},srv_saimo_hls:{listed:true,warm:true,audioPriority:0}};

test('T7E25: variantes Saimo contam como uma fonte só (soleProven)',()=>{
  assert.equal(api.isSoleProvenFamily('srv_saimo_hls',cand,new Set(),{},hints),true);
  assert.equal(api.isSoleProvenFamily('srv_saimo_mp4',cand,new Set(),{srv_saimo_hls:{state:'available'}},hints),true);
  // Outra família listada/provada desliga de verdade.
  assert.equal(api.isSoleProvenFamily('srv_saimo_mp4',[...cand,'srv_mixdrop'],new Set(),{},{...hints,srv_mixdrop:{listed:true,warm:true}}),false);
  assert.equal(api.isSoleProvenFamily('srv_saimo_mp4',[...cand,'srv_mixdrop'],new Set(['srv_mixdrop']),{},{...hints,srv_mixdrop:{listed:true,warm:true}}),true,'outra família já tentada não conta');
});

test('T7E25: sem-metadados não corta em 8s por variante da mesma família',()=>{
  assert.equal(api.startupNoMetadataLimit('srv_saimo_hls',cand,new Set(),{},{hints}),15000,'única família listada ganha 15s');
  assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),{srv_saimo_mp4:{state:'unknown'}},{hints}),15000);
  // Irmão: outra família listada mantém o corte rápido.
  assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',[...cand,'srv_vidara'],new Set(),{},{hints:{...hints,srv_vidara:{listed:true,warm:true}}}),8000);
});

test('modal usa soleProven por família',()=>{
  const modal=fs.readFileSync(path.join(__dirname,'../src/components/VideoPlayerModal.tsx'),'utf8');
  assert.match(modal,/isSoleProvenFamily\(selectedServerKey,plan\.candidates/);
});
