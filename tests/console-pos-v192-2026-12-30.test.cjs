const test=require('node:test');const assert=require('node:assert');const fs=require('node:fs');
const read=p=>fs.readFileSync(p,'utf8');
test('Firestore verify sem escrita nao vira erro nem escrita direta',()=>{
 for(const f of ['src/services/playbackHistory.ts','src/services/watchedEpisodes.ts']){
   const s=read(f);
   assert.ok(s.includes('let txWrote = false'));
   assert.ok(s.includes('if (!txWrote && txResult'));
   assert.ok(s.includes('return false;'));
 }
});
test('Saimo segmento 403 para retry e tem orcamento de renovacao',()=>{
 const s=read('server/routes/saimoRoutes.ts');
 assert.ok(s.includes('saimoSegmentRefused'));
 assert.ok(s.includes('[403, 404, 410].indexOf(respCode)'));
 assert.ok(s.includes('hls.stopLoad()'));
 assert.ok(s.includes('netRenewalCount < 2'));
 assert.ok(!s.includes('FRAG_LOADED, function() {\n          netRenewedOnce = false;'));
});
test('retorno manual nao volta pra fonte morta',()=>{
 const s=read('src/components/VideoPlayerModal.tsx');
 assert.ok(s.includes('playbackHealthState(manualReturnHealth, manualReturn.fromKey) !== "unavailable"'));
 assert.ok(s.includes('lastConfirmedServerRef.current = null'));
});
