import { getByseTickets } from '../services/byse/tickets';
import { getPlaybackCataloguePresence, getByseSources, recordPlaybackPresence, clearPlaybackPresence } from '../services/catalogueSources';
import { verifyWatchPlayerHtmlStreamVerdict } from './encontreiLookup';
import { hasWarmByseStream, getWarmByseStream, invalidateByseStream } from '../services/byse/core';
import { Router } from 'express';
import { isServerBlacklisted } from '../../src/data/serverBlacklist';
import { getSaimoStore } from '../services/saimoSqliteStore';
import { isMeusAnimesCatalogReady } from '../services/meusanimesSqliteStore';
import { resolveSaimoEpisodeLive, resolveSaimoMovieLive } from '../services/saimoLiveResolver';
import { createPlaybackHealthCache, probeHealthMedia, readHealthPrefix, lookupFailureHealth, playbackHealthBudgetMs, vipAudioFromHtml, watchAudioFromHtml, type PlaybackHealthAudio } from '../services/playbackHealth';
import { createSharedFileCache } from '../services/sharedFileCache';
import { cleanCatalogFileId } from '../utils/encontreiParsing';

const providers = new Set(['srv_streamtape', 'srv_mixdrop', 'srv_watchplay', 'srv_vip','srv_byse', 'srv_saimo', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_anidigital', 'srv_meusanimes', 'srv_vidara']);
const check = createPlaybackHealthCache();
const router = Router();

let activeDiscovery=0;
const discovery=new Map<string,{expires:number,promise:Promise<any[]>,inflight:boolean,sources?:any[]}>();
// Discovery POSITIVA assentada é compartilhada entre workers (fileId de
// catálogo + áudio, sem segredo): o outro worker não re-raspa o título
// por 10min. Negativa NÃO é compartilhada: getByseSources vazio pode ser
// timeout/miss de índice (inconclusivo, sem prova definitiva de ausência)
// — negativo assentado segue só local, como antes. Inflight também é só
// local (Promise não se compartilha).
type DiscoveryPositive={sources:Array<{fileId:string,audio:string}>,expiresAt:number};
const discoveryPositiveShared=createSharedFileCache<DiscoveryPositive>({
  name:'playback-discovery-cache.json',
  maxEntries:1000,
  validate:(value):value is DiscoveryPositive=>{
    const v=value as DiscoveryPositive|null;
    return !!v&&typeof v==='object'&&Array.isArray(v.sources)&&v.sources.length>0&&v.sources.length<=8&&
      v.sources.every(src=>!!src&&typeof src==='object'&&cleanCatalogFileId(src.fileId)===src.fileId&&
        (src.audio==='Dublado'||src.audio==='Legendado'||src.audio===''))&&
      Number.isFinite(v.expiresAt);
  },
});
function recordDiscoveryPositive(key:string,sources:any[],expiresAt:number){
  const normalized=sources.flatMap(src=>{
    const fileId=cleanCatalogFileId(src?.fileId);
    if(!fileId)return[];
    const audio=/dublad/i.test(src?.audio||'')?'Dublado':/legendad/i.test(src?.audio||'')?'Legendado':'';
    return[{fileId,audio}];
  }).slice(0,8);
  if(!normalized.length)return;
  const prev=discoveryPositiveShared.get(key);
  // Dedup de escrita: mesma positiva ainda fresca não regrava o arquivo.
  if(prev&&prev.expiresAt>expiresAt-60000&&
     prev.sources.map(src=>src.fileId+':'+src.audio).join(',')===normalized.map(src=>src.fileId+':'+src.audio).join(','))return;
  discoveryPositiveShared.set(key,{sources:normalized,expiresAt},expiresAt);
}
router.get('/api/playback-candidates',async(req,res)=>{
  const id=Number(req.query.id),type=String(req.query.type),s=Number(req.query.s),e=Number(req.query.e);
  if(!Number.isInteger(id)||id<1||!['movie','tv'].includes(type)||(type==='tv'&&(!Number.isInteger(s)||s<1||s>999||!Number.isInteger(e)||e<1||e>9999)))return res.status(400).json({error:'Invalid content'});
  const name=String(req.query.name||'').slice(0,160),key=`${type}:${id}:${s}:${e}`;
  let hints=getPlaybackCataloguePresence(id,type==='tv'?s:undefined,type==='tv'?e:undefined,name);
  const forceRefresh=req.query.refresh==='1';
  const preferredByse=req.query.preferred==='srv_byse'&&!hints.srv_byse?.listed;
  // Qualquer fonte listada (Saimo/AnimesDigital/Vidara...) já sustenta a
  // abertura: esperar a discovery do Byse/MixDrop/StreamTape só atrasava
  // os hints (T7E25: ~3,9s medidos, perto do teto de 5s do cliente —
  // estourando, a cascata abria cega sem saber que só o Saimo tinha).
  // Discovery segue em background e alimenta a próxima abertura.
  const hasAnyListed=Object.values(hints).some((h:any)=>h?.listed);
  // A2: miss de índice do trio não é ausência confirmada. Discovery
  // dispara (background quando já há fonte listada, sem esperar) sempre
  // que algum do trio não está listado — antes, com Saimo listado, ela
  // nem disparava e listed=false do índice virava absent eterno,
  // excluindo Byse/MixDrop/StreamTape da expansão pra sempre.
  const trioKeys=['srv_byse','srv_mixdrop','srv_streamtape'];
  const trioMissing=trioKeys.some(k=>!hints[k]?.listed);
  if(name&&(forceRefresh||trioMissing||preferredByse)){
    // Discovery (live catalogue scrape) populates the presence cache read by
    // getPlaybackCataloguePresence, so it never has to block this response
    // when a hoster is already listed: answer with current hints now and let
    // discovery finish in background for the next opening. Only when NO
    // catalogue hoster is listed yet do we wait — bounded to 4s, inside the
    // client's 5s hints budget — so a title that exists is not hidden from
    // this opening; discovery keeps running past the wait either way and the
    // next call reads it from cache. Inflight discoveries are deduplicated
    // per title (including forceRefresh, which only bypasses a settled
    // cached result), so repeated openings never burst parallel scrapes.
    for(const [k,v] of discovery)if(!v.inflight&&v.expires<Date.now())discovery.delete(k);
    let entry=discovery.get(key);
    if(entry&&!entry.inflight&&forceRefresh)entry=undefined;
    // Positiva assentada de outro worker vira entry local assentada sem
    // raspar de novo. forceRefresh fura o compartilhado (force preservado).
    if(!entry&&!forceRefresh){
      const shared=discoveryPositiveShared.get(key);
      if(shared&&shared.expiresAt>Date.now()){
        entry={expires:shared.expiresAt,inflight:false,sources:shared.sources,promise:Promise.resolve(shared.sources)};
        discovery.set(key,entry);
      }
    }
    if(!entry&&discovery.size<500&&activeDiscovery<4){
      activeDiscovery++;
      const created:{expires:number,promise:Promise<any[]>,inflight:boolean,sources?:any[],busy?:boolean}={expires:Date.now()+30000,inflight:true,promise:Promise.resolve([])};
      created.promise=getByseSources(id,type==='tv'?s:undefined,type==='tv'?e:undefined,name,forceRefresh)
        .catch((err:any)=>{if(err?.busy===true||err?.code==='DISCOVERY_BUSY')created.busy=true;return[];}).then(sources=>{created.sources=sources;return sources;})
        // Positivo vale 10min. Vazio vale só 60s e NUNCA é ausência
        // definitiva: getByseSources só devolve fontes BYSE — vazio pode
        // ser timeout, título novo fora do índice/fresh listing ou
        // MixDrop/StreamTape presentes sem BYSE. listed=false do trio
        // escondia o MixDrop de estreia (Harry Potter S1E1, 2026-12-25)
        // até uma checagem direta destrancar via presence.
        .finally(()=>{activeDiscovery--;created.inflight=false;
          // Busy não assenta: expira já p/ próxima abertura re-descobrir
          // (vazio assentado por 60s era ausência disfarçada sob carga).
          created.expires=created.busy?0:Date.now()+(created.sources?.length?600000:60000);
          // Só positiva assentada compartilha; negativa (inconclusiva sem
          // prova definitiva) não grava nem apaga positiva de outro worker.
          if(created.sources?.length)recordDiscoveryPositive(key,created.sources,created.expires);});
      discovery.set(key,created);entry=created;
    }
    const mergeSources=(sources:any[])=>{
      if(sources?.length)hints.srv_byse={audioPriority:sources.some((v:any)=>/dublad/i.test(v.audio||''))?0:sources.length&&sources.every((v:any)=>/legendad/i.test(v.audio||''))?2:1,listed:true,warm:false,fileIds:sources.map((v:any)=>v.fileId)};
    };
    if(!hasAnyListed&&entry){
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{const sources=await Promise.race([entry.promise,new Promise<any[]>(r=>{timer=setTimeout(()=>r([]),4000)})]);
        hints=getPlaybackCataloguePresence(id,type==='tv'?s:undefined,type==='tv'?e:undefined,name);
        mergeSources(sources);
      }finally{clearTimeout(timer);}
    }else if(entry?.sources){
      // Settled discovery from a previous opening: re-read hints (the
      // live discovery also populated MixDrop/StreamTape presence) and
      // merge Byse without waiting.
      hints=getPlaybackCataloguePresence(id,type==='tv'?s:undefined,type==='tv'?e:undefined,name);
      mergeSources(entry.sources);
    }
  }
  res.setHeader('Cache-Control','no-store');
  // warm real: Byse pelo cache de stream aquecido; os demais pelo que a
  // presença sabe (store local / mídia verificada por probe recente).
  // Antes todo não-Byse era warm=true fictício.
  res.json({identity:`${type}:${id}:${type==='tv'?`${s}:${e}`:''}`,servers:Object.fromEntries(Object.entries(hints).map(([key,value])=>{
    if(value.listed)return[key,{listed:true,audioPriority:value.audioPriority,warm:key==='srv_byse'?(value.fileIds||[]).some(hasWarmByseStream):value.warm===true}];
    // Trio fora do índice: hint inconclusivo (sem listed nem áudio) —
    // discovery vazia não prova ausência; abertura/seletor sondam
    // MixDrop/StreamTape direto e decidem com prova.
    if(trioKeys.includes(key))return[key,{warm:false}];
    return[key,{listed:value.listed,audioPriority:value.audioPriority,warm:value.warm===true}];
  }))});
});

router.get('/api/playback-health' , async (req, res) => {
  // Health check simples para monitoramento externo (UptimeRobot, Pingdom, etc.)
  if (req.query.ping === '1') {
    return res.json({ status: 'ok', timestamp: new Date().toISOString() });
  }

  const id = String(req.query.id || '');
  const type = String(req.query.type || '');
  const season = Number(req.query.s || 1), episode = Number(req.query.e || 1);
  if (!/^(?:[1-9]\d{0,9}|tt\d{5,12})$/.test(id) || !['movie', 'tv'].includes(type) ||
      !Number.isInteger(season) || season < 1 || season > 999 || !Number.isInteger(episode) || episode < 1 || episode > 9999) {
    return res.status(400).json({ error: 'Conteúdo inválido' });
  }
  const requested = [...new Set(String(req.query.servers || '').split(','))];
  if (!requested.length || requested.length > providers.size || requested.some(key => !providers.has(key) || isServerBlacklisted(key))) {
    return res.status(400).json({ error: 'Servidor inválido' });
  }
  // Origin is constructed locally, never from Host or a client-supplied URL.
  const port = req.socket.localPort;
  const origin = `http://127.0.0.1:${port}`;
  const name = String(req.query.name || '').slice(0, 160);
  const identity = [type, id, type === 'tv' ? season : 0, type === 'tv' ? episode : 0, name].join(':');
  const params = new URLSearchParams({ id, type, s: String(season), e: String(episode), name });
  const json = async (url: string, signal: AbortSignal) => {
    const response = await fetch(url, { signal });
    const bytes = await readHealthPrefix(response, 64 * 1024);
    if (!response.ok) {
      // Status preservado: 404/410 é ausência definitiva, o resto (502 do
      // lookup, 429, 403...) é transitório e vira unknown, não unavailable.
      const error: any = new Error('Resolver unavailable');
      error.status = response.status;
      throw error;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  };
  const numId = Number(id);
  const presenceSeason = type === 'tv' ? season : undefined;
  const presenceEpisode = type === 'tv' ? episode : undefined;
  const audioPriorityOf = (audio?: PlaybackHealthAudio) => audio === 'dub' ? 0 : audio === 'leg' ? 2 : 1;
  const audioOfPriority = (priority?: number): PlaybackHealthAudio => priority === 0 ? 'dub' : priority === 2 ? 'leg' : 'unknown';
  // Lookup já pago por este probe: se ele afirma que há conteúdo, registra
  // presença (warm=false) pros hints/seletor mesmo se a mídia der transitório.
  const recordLookupPresence = (key: string, audio?: PlaybackHealthAudio) => {
    if (Number.isInteger(numId) && numId >= 1) {
      recordPlaybackPresence(numId, presenceSeason, presenceEpisode, key, { audioPriority: audioPriorityOf(audio) });
    }
  };
  // Lookup 200 available=false é definitivo — salvo contradição com hint
  // listado (catálogo/store/presença): aí é transitório/stale, unknown,
  // pra não esconder do seletor quem o catálogo diz que tem o conteúdo.
  const lookupAbsentHealth = (key: string, reason: string) => {
    const hint = Number.isInteger(numId) && numId >= 1
      ? getPlaybackCataloguePresence(numId, presenceSeason, presenceEpisode, name)[key]
      : undefined;
    return hint?.listed
      ? { state: 'unknown' as const, reason: 'lookup_conflicts_catalogue', audio: audioOfPriority(hint.audioPriority) }
      : { state: 'unavailable' as const, reason };
  };
  const localMedia = (raw: string, allowedPaths: string[]) => {
    const parsed = new URL(raw, origin);
    if (!allowedPaths.includes(parsed.pathname) || isServerBlacklisted(raw)) throw new Error('Unexpected media path');
    return origin + parsed.pathname + parsed.search;
  };
  const selected = req.query.startup === '1' ? requested.slice(0,2) : requested.filter(key=>key!=='srv_byse');
  const entries = await Promise.all(selected.map(async key => {
    const value = await check(identity + ':' + key, async signal => {
    if(key==='srv_byse') {
      // id tt (IMDb): catálogo Byse é chaveado por TMDB — Number(tt)=NaN
      // não prova ausência, é inconclusivo.
      if(!Number.isInteger(numId)||numId<1)return {state:'unknown',reason:'imdb_id_unsupported'};
      const hints=getPlaybackCataloguePresence(numId,type==='tv'?season:undefined,type==='tv'?episode:undefined,name);
      if(!hints.srv_byse.fileIds.some(hasWarmByseStream)) {
        return {state:'unknown',reason:'cold_resolution'};
      }
      // Cópias distintas (Encontrei x Vizer) são tentadas uma a uma:
      // placeholder/morta de uma fonte cai pra cópia da outra ainda no
      // Byse, e o ticket preparado sai da cópia que provou mídia.
      const warmCopies=hints.srv_byse.fileIds.map(getWarmByseStream).filter(Boolean);
      if(!warmCopies.length)return {state:'unknown',reason:'cold_resolution'};
      const context=`${type}:${id}:${type==='tv'?`${season}:${episode}`:''}`;
      let lastResult:any=null;
      for(const cached of warmCopies){
        const prepared=getByseTickets().seal(cached.m3u8,cached.fileId,context);
        const result=await probeHealthMedia(origin+'/api/byse-stream?ticket='+encodeURIComponent(prepared),signal);
        lastResult=result;
        if(result.state==='available'){
          const iframeParams=new URLSearchParams({id,name,prepared});if(type==='tv'){iframeParams.set('s',String(season));iframeParams.set('e',String(episode));}
          return {...result,audio:audioOfPriority(hints.srv_byse.audioPriority),iframeUrl:'/api/byse-proxy-iframe?'+iframeParams};
        }
        if(result.state==='unavailable'&&result.reason==='placeholder_media'){
          // Placeholder provado: a cópia quente é tela morta — invalida
          // o cache warm pra candidates parar de anunciar warm=true
          // (fast-path do cliente abria direto nela, log 2027-01-01).
          // Guarda pelo m3u8: renovação concorrente não é apagada.
          invalidateByseStream(cached.fileId,cached.m3u8);
        }
        if(result.state!=='unavailable')break;
      }
      return {...lastResult,audio:audioOfPriority(hints.srv_byse.audioPriority)};
    }
    if (key === 'srv_saimo' || key === 'srv_saimo_hls' || key === 'srv_saimo_mp4') {
      // Saimo TV VOD em duas variantes: HLS (ABR + multi-áudio, default) e
      // MP4 (início rápido). O prefer alinha o health-probe e o iframeUrl
      // com a mesma ordenação do /api/saimo-stream. A chave legada
      // srv_saimo (APKs antigos) fica sem prefer → default HLS do servidor.
      const saimoPrefer = key === 'srv_saimo_hls' ? 'hls' : key === 'srv_saimo_mp4' ? 'mp4' : undefined;
      if (!Number.isInteger(numId) || numId < 1) return { state: 'unknown', reason: 'imdb_id_unsupported' };
      const saimoStore = getSaimoStore();
      const isTv = type === 'tv';
      let item: any = saimoStore
        ? (isTv ? saimoStore.findEpisode(numId, season, episode) : saimoStore.findMovie(numId))
        : null;
      if (!item) {
        item = isTv
          ? await resolveSaimoEpisodeLive(numId, season, episode, { name, signal })
          : await resolveSaimoMovieLive(numId, { name, signal });
      }
      // Store local indisponível E modo live também falhou/sem resposta: transitório de infra.
      if (!saimoStore && !item) return { state: 'unknown', reason: 'catalog_unavailable' };
      const dubUrls: string[] = (item?.servers?.saimo_dub || []).filter((u: string) => u && !u.includes('desativado.invalid') && !isServerBlacklisted(u));
      const legUrls: string[] = (item?.servers?.saimo_leg || []).filter((u: string) => u && !u.includes('desativado.invalid') && !isServerBlacklisted(u));
      const allUrls: string[] = [...dubUrls, ...legUrls];
      if (!item || allUrls.length === 0) {
        return { state: 'unavailable', reason: 'not_in_saimo_catalog' };
      }
      const saimoAudio: PlaybackHealthAudio = dubUrls.length ? 'dub' : 'leg';
      const saimoParams = new URLSearchParams({ id, type });
      if (isTv) {
        saimoParams.set('s', String(season));
        saimoParams.set('e', String(episode));
      }
      if (saimoPrefer) saimoParams.set('prefer', saimoPrefer);
      const result = await probeHealthMedia(origin + '/api/saimo-stream?' + saimoParams, signal);
      if (result.mediaKind) saimoParams.set('prefer', result.mediaKind);
      // Dublado comprovadamente morto (unavailable confirmado, nunca
      // transitório/unknown) com cópia legendada no catálogo: sonda a
      // leg e devolve available SINALIZADO como legendado — a cascata
      // ordena por áudio, então dublado vivo em outro servidor vence.
      if (result.state === 'unavailable' && dubUrls.length && legUrls.length) {
        const legParams = new URLSearchParams(saimoParams);
        legParams.set('audio', 'leg');
        const legResult = await probeHealthMedia(origin + '/api/saimo-stream?' + legParams, signal);
        if (legResult.state === 'available') {
          if (legResult.mediaKind) legParams.set('prefer', legResult.mediaKind);
          return { ...legResult, audio: 'leg' as PlaybackHealthAudio, iframeUrl: `/api/saimo-proxy-iframe?${legParams}` };
        }
      }
      const effectiveAudio: PlaybackHealthAudio = result.audio === 'leg' ? 'leg' : saimoAudio;
      if (effectiveAudio === 'leg' && dubUrls.length) saimoParams.set('audio', 'leg');
      return { ...result, audio: effectiveAudio, ...(result.state === 'available' ? { iframeUrl: `/api/saimo-proxy-iframe?${saimoParams}` } : {}) };
    }
    if (key === 'srv_anidigital') {
      // AnimesDigital: anime FHD via SQLite-first (tmdb_id) com fallback de busca textual.
      // O lookup resolve tmdb_id/nome→episódio→m3u8 (com cache) e devolve o
      // streamUrl assinado; o probe de mídia valida o manifesto de fato.
      const cleanName = name.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim();
      const anidigitalParams = new URLSearchParams({ name: cleanName || name, type, audio: 'dub' });
      if (/^[1-9]\d{0,9}$/.test(id)) {
        anidigitalParams.set('tmdb_id', id);
      }
      if (type === 'tv') {
        anidigitalParams.set('s', String(season));
        anidigitalParams.set('e', String(episode));
      }
      let lookup;
      try { lookup = await json(origin + '/api/anidigital-lookup?' + anidigitalParams, signal); }
      catch (error: any) { return lookupFailureHealth(error?.status); }
      if (!lookup?.available || !lookup.streamUrl) {
        // Falha transitória de resolução não é ausência: unknown
        // re-sondável, nunca unavailable escondendo o servidor.
        if (lookup?.reason === 'transient') return { state: 'unknown', reason: 'transient_lookup' };
        return lookupAbsentHealth(key, 'not_in_anidigital_catalog');
      }
      const audio: PlaybackHealthAudio = lookup.dub ? 'dub' : lookup.leg ? 'leg' : 'unknown';
      recordLookupPresence(key, audio);
      const result = await probeHealthMedia(origin + lookup.streamUrl, signal);
      return { ...result, audio, ...(result.state === 'available' ? { iframeUrl: `/api/anidigital-proxy-iframe?${anidigitalParams}` } : {}) };
    }
    if (key === 'srv_meusanimes') {
      // Trava da sonda: sem catálogo SQLite, fora do seletor sem gastar
      // lookup ao vivo (nem loopback) na abertura/health.
      if (!isMeusAnimesCatalogReady()) return { state: 'unavailable', reason: 'catalog_missing' };
      const cleanName = name.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim();
      const maParams = new URLSearchParams({ name: cleanName || name, type, audio: 'dub' });
      if (/^[1-9]\d{0,9}$/.test(id)) {
        maParams.set('tmdb_id', id);
      }
      if (type === 'tv') {
        maParams.set('s', String(season));
        maParams.set('e', String(episode));
      }
      let lookup;
      try { lookup = await json(origin + '/api/meusanimes-lookup?' + maParams, signal); }
      catch (error: any) { return lookupFailureHealth(error?.status); }
      if (!lookup?.available || !lookup.streamUrl) {
        if (lookup?.reason === 'transient') return { state: 'unknown', reason: 'transient_lookup' };
        return lookupAbsentHealth(key, 'not_in_meusanimes_catalog');
      }
      const audio: PlaybackHealthAudio = lookup.dub ? 'dub' : lookup.leg ? 'leg' : 'unknown';
      recordLookupPresence(key, audio);
      const result = await probeHealthMedia(origin + lookup.streamUrl, signal);
      return { ...result, audio, ...(result.state === 'available' ? { iframeUrl: `/api/meusanimes-proxy-iframe?${maParams}` } : {}) };
    }
    if (key === 'srv_vidara' || key === 'srv_lulu') {
      const cleanName = name.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim();
      if (!cleanName) return { state: 'unknown', reason: 'missing_title' };
      const sbProvider = key === 'srv_lulu' ? 'lulu' : 'vidara';
      const sbParams = new URLSearchParams({ provider: sbProvider, id, type, name: cleanName });
      if (type === 'tv') {
        sbParams.set('s', String(season));
        sbParams.set('e', String(episode));
      }
      let lookup;
      try { lookup = await json(origin + '/api/streamberry-lookup?' + sbParams, signal); }
      catch (error: any) { return lookupFailureHealth(error?.status); }
      if (!lookup?.available || !lookup.streamUrl) {
        // Extração transitória/429 não é ausência: unknown re-sondável,
        // nunca unavailable escondendo Vidara/Lulu do seletor.
        if (lookup?.reason === 'transient' || lookup?.reason === 'rate_limited') {
          return { state: 'unknown', reason: lookup.reason === 'rate_limited' ? 'rate_limited' : 'transient_lookup' };
        }
        return lookupAbsentHealth(key, 'not_in_streamberry');
      }
      const audio: PlaybackHealthAudio = lookup.audio === 'dub' ? 'dub' : lookup.audio === 'leg' && !lookup.audioUnknown ? 'leg' : 'unknown';
      recordLookupPresence(key, audio);
      const result = await probeHealthMedia(origin + lookup.streamUrl, signal);
      return { ...result, audio, ...(result.state === 'available' ? { iframeUrl: `/api/streamberry-proxy-iframe?${sbParams}` } : {}) };
    }
    if (key === 'srv_mixdrop' || key === 'srv_streamtape') {
      let resolved;
      try {
        if (key === 'srv_streamtape') {
          const identity = new URLSearchParams({ id, name });
          if (type === 'tv') { identity.set('s', String(season)); identity.set('e', String(episode)); }
          resolved = await json(origin + '/api/streamtape-resolve?' + identity, signal);
        } else {
          const identity = new URLSearchParams({ id, name, format: 'json' });
          if (type === 'tv') { identity.set('s', String(season)); identity.set('e', String(episode)); }
          resolved = await json(origin + '/api/md-stream?' + identity, signal);
        }
      } catch (error: any) { return lookupFailureHealth(error?.status); }
      if (!resolved?.proxyUrl && !resolved?.videoUrl) {
        return lookupAbsentHealth(key, 'resolver_no_media');
      }
      const hint = Number.isInteger(numId) && numId >= 1
        ? getPlaybackCataloguePresence(numId, presenceSeason, presenceEpisode, name)[key]
        : undefined;
      const audio = audioOfPriority(hint?.audioPriority);
      let mediaUrl: string;
      try { mediaUrl = localMedia(resolved.proxyUrl || resolved.videoUrl, ['/api/md-proxy', '/api/streamtape-stream']); }
      catch { return { state: 'unknown', reason: 'unexpected_media_path', audio }; }
      const result = await probeHealthMedia(mediaUrl, signal);
      return { ...result, audio };
    }
    const watchUrl = type === 'tv' ? `https://v2.watchplay.shop/tvshow/${id}/${episode > 50 && season <= 1 ? 1 : season}/${episode}` : `https://v2.watchplay.shop/movie/${id}`;
    const url = key === 'srv_vip'
      ? origin + '/api/myembed-stream?' + params
      : origin + '/api/watchplayer-stream?' + new URLSearchParams({ url: watchUrl });
    const response = await fetch(url, { signal });
    const html = new TextDecoder().decode(await readHealthPrefix(response, 256 * 1024));
    if (response.status === 404 || response.status === 410) return { state: 'unavailable', reason: 'not_found' };
    if (!response.ok) return { state: 'unknown', reason: 'upstream_' + response.status };
    const source = html.match(/var hlsUrl\s*=\s*["']([^"']+)["']/)?.[1];
    // O literal *_UNAVAILABLE também vive nos handlers de erro do template
    // de SUCESSO (VIP/Watch) — testar a string no HTML inteiro marcava
    // todo título como unavailable, mesmo com fonte válida (era por isso
    // que Watch/VIP nunca provavam no monitor). Ausência de verdade vem
    // com 404 (acima) ou página 200 sem fonte e sem player.
    if (!source && !/createMyPlayer\s*\(/i.test(html) && /type:\s*["'](?:WATCHPLAY_UNAVAILABLE|VIP_UNAVAILABLE)["']/.test(html)) return { state: 'unavailable', reason: 'resolver_unavailable' };
    const htmlAudio: PlaybackHealthAudio = key === 'srv_vip' ? vipAudioFromHtml(html) : watchAudioFromHtml(html);
    if (!source) {
      if (key === 'srv_watchplay' && /createMyPlayer\s*\(/i.test(html)) {
        // Tri-state: playlist morta provada = unavailable (apaga presença);
        // timeout/429/5xx e 401/403 (recusa de assinatura) de CDN =
        // unknown transitório (presença fica — recusa não prova morte, e
        // verde só com #EXTM3U provado). O verde é prova SERVER-SIDE
        // (fetch da VPS); o caminho do cliente é o /api/watch-hls.
        // HTML já reescrito (token relativo): prova pelo caminho do
        // proxy local, o mesmo que o cliente usa — sem expor assinatura.
        const verdict = await verifyWatchPlayerHtmlStreamVerdict(html, 2000, { proxyOrigin: origin });
        if (verdict === 'live') return { state: 'available', reason: 'hls_verified_server_side', audio: htmlAudio };
        return verdict === 'dead'
          ? { state: 'unavailable', reason: 'not_found' }
          : { state: 'unknown', reason: 'cdn_inconclusive', audio: htmlAudio };
      }
      return { state: 'unknown', reason: 'requires_player', audio: htmlAudio };
    }
    // Fonte no HTML é evidência de conteúdo mesmo se a mídia der
    // transitório; áudio só o provado (VIP: lang da opção via marcador;
    // Watch: MyPlayerAudio) — sem prova, unknown, nunca dub fixo (A1).
    recordLookupPresence(key, htmlAudio);
    const media = await probeHealthMedia(localMedia(source, ['/api/anime/hls-proxy', '/api/live-stream-proxy', '/api/byse-stream']), signal);
    return { ...media, audio: htmlAudio };
    }, playbackHealthBudgetMs(key));
    // Evidência já paga alimenta os hints da próxima abertura/seletor sem
    // rede nova: mídia verificada = listed+warm; unavailable definitivo
    // apaga presença registrada; unknown (transitório) não mexe em nada.
    if (Number.isInteger(numId) && numId >= 1) {
      if (value.state === 'available') {
        recordPlaybackPresence(numId, presenceSeason, presenceEpisode, key, {
          audioPriority: audioPriorityOf(value.audio), warm: true, verifiedAt: value.checkedAt,
        });
      } else if (value.state === 'unavailable') {
        clearPlaybackPresence(numId, presenceSeason, presenceEpisode, key);
      }
    }
    return [key, value] as const;
  }));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ identity: `${type}:${id}:${type === 'tv' ? `${season}:${episode}` : ''}`, servers: Object.fromEntries(entries) });
});

export default router;
