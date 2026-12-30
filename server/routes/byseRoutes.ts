import { createByseSourcePool } from '../services/byse/sources';
import { Router } from 'express';
import { Readable } from 'node:stream';
import { resolveByseStream, invalidateByseStream, isByseTokenInvalidStatus, allowedByseMediaUrl, buildByseWrapperHtml, rewriteM3u8, BYSE_USER_AGENT } from '../services/byse/core';
import { getByseTickets } from '../services/byse/tickets';
import { buildSilentPlayerErrorPage } from '../services/playerErrorPage';
import { setOwnWrapperHtmlHeaders } from '../utils/httpSecurity';
import { registerPlayerAssetRoutes } from '../utils/playerAssets';
import { getByseSources } from '../services/catalogueSources';
import { getBlockedServerKeysForTmdb } from './serverBlocks';
import { pipeUpstreamToResponse, proxyMediaFraming } from '../utils/proxyStream';
import { resolveLiveSegmentContentType } from '../utils/liveHlsPlaylist';
export function createByseRouter(deps = { resolve: resolveByseStream, sources: getByseSources, tickets: getByseTickets, fetch: (...args: Parameters<typeof fetch>) => fetch(...args) }) {
  const router = Router();
  const pool = createByseSourcePool({resolve:async(id,refresh)=>(await deps.resolve(id,refresh)).m3u8,fetch:deps.fetch});
  const proxy = (url: string, fileId = '') => '/api/byse-stream?ticket=' + deps.tickets().seal(url,fileId);
  // Assets de player same-origin com hash/immutable + compat
  // /api/byse-hls.js (no-cache + ETag): ver utils/playerAssets.
  registerPlayerAssetRoutes(router);
  const select = async (query: any) => {
    const id = Number(query.id || 0), season = query.s === undefined ? undefined : Number(query.s), episode = query.e === undefined ? undefined : Number(query.e);
    if (query.id && (!Number.isInteger(id) || id < 1 || (season === undefined) !== (episode === undefined) || (season !== undefined && (!Number.isInteger(season) || season < 1 || season > 999 || !Number.isInteger(episode) || episode! < 1 || episode! > 9999)))) throw new Error('Invalid identity');
    // Bloqueio do admin é por servidor (srv_byse), não por fileId: o pool
    // só compara exclude com fileIds, então empurrar a chave pra exclude
    // era silenciosamente ignorado. Checar antes de qualquer caminho
    // (inclusive o prepared, que nem passa pelo pool) e como ausência
    // definitiva (404), sem gastar discovery/resolução.
    if (id && (await getBlockedServerKeysForTmdb(id)).has('srv_byse')) {
      const error = new Error('BYSE blocked for this content');
      (error as any).code = 'BYSE_NO_SOURCE';
      throw error;
    }
    if(query.prepared) {
      const media=deps.tickets().openMedia(String(query.prepared));
      const identity=`${season===undefined?'movie':'tv'}:${id}:${season===undefined?'':`${season}:${episode}`}`;
      if(!id||media.context!==identity||!allowedByseMediaUrl(media.url)||!media.fileId)throw Error('Invalid prepared source');
      return {fileId:media.fileId,m3u8:media.url,expiresAt:Date.now()+30000,source:'prepared'};
    }
    // Exclude continua sendo por fileId (cópia morta que o cliente já
    // tentou); bloqueio de servidor foi tratado acima.
    const exclude = String(query.exclude || '').split(',').filter(Boolean);
    const name = String(query.name || '').slice(0,160);
    let sources = id ? await deps.sources(id, season, episode, name) : [{ fileId: String(query.fileId || ''), audio: '', source: 'direct' as const }];
    // Sem nenhuma fonte já na 1ª passada: a discovery acabou de scrapear
    // os catálogos ao vivo (encontrei+vizer+streamberry) — a 2ª passada
    // com refresh repetia o mesmo scrape pra confirmar o vazio e dobrava
    // o tempo do 502. Ausência é definitiva nesta chamada (404), não
    // falha transitória de resolução.
    if (id && !sources.length) {
      const error = new Error('No BYSE source for this content');
      (error as any).code = 'BYSE_NO_SOURCE';
      throw error;
    }
    const tried = new Set<string>();
    const firstSources = sources;
    // Refresh uma vez só (antes era por passada: report(false) dobrado
    // punia a cópia duas vezes pela mesma renovação) e também sem id:
    // iframe aberto só por fileId renovava com refresh+exclude da
    // própria cópia e o select vazio garantia 502 sem nem re-resolver.
    const refreshTarget = query.refresh==='1' ? String(query.fileId||'') : '';
    if(refreshTarget)pool.refresh(refreshTarget);
    for (let pass=0;pass<(id?2:1);pass++) {
      let selected=await pool.select(sources,exclude);
      if(selected)return {...selected,m3u8:selected.directUrl,expiresAt:Date.now()+600000};
      for(const source of sources)tried.add(source.fileId);
      if(id&&pass===0)sources=(await deps.sources(id,season,episode,name,true)).filter(source=>!tried.has(source.fileId));
    }
    // Último recurso da renovação: token expirado ≠ arquivo morto. O
    // wrapper exclui a cópia atual no fatal, mas se ela é a única (ou
    // as outras falharam), re-resolver a MESMA cópia fresca — o
    // pool.refresh acima já forçou token novo e o probe valida o
    // manifesto antes de entregar — é a diferença entre tocar e 502
    // garantido. Só depois de todas as outras cópias/camadas, e só a
    // cópia do refresh volta; os demais excludes seguem definitivos.
    if(refreshTarget && exclude.includes(refreshTarget)){
      const lastResort=[...firstSources,...sources].filter(source=>source.fileId===refreshTarget).slice(0,1);
      if(lastResort.length){
        const selected=await pool.select(lastResort,[]);
        if(selected)return {...selected,m3u8:selected.directUrl,expiresAt:Date.now()+600000};
      }
    }
    throw new Error('No available BYSE source');
  };
  // Dedupe + cache negativo da seleção: dezenas de byse-resolve 502 do
  // MESMO título (prewarm de vários clientes/hover/efeitos) repetiam
  // discovery+resolução inteiras.
  // Requisições idênticas simultâneas compartilham UMA seleção; só
  // ausência definitiva fica negativa (60s) — transitório re-tenta já.
  // Renovação (refresh=1) e
  // prepared NUNCA leem o negativo: são a recuperação explícita de quem
  // já está assistindo. Sucesso não é cacheado aqui (pool já cacheia).
  const selectInflight = new Map<string, Promise<any>>();
  const selectNegative = new Map<string, { until: number; message: string; code?: string }>();
  const selectDeduped = (query: any): Promise<any> => {
    const id = Number(query.id || 0);
    if (!id || query.prepared || query.refresh === '1') return select(query);
    const key = [
      id, query.s ?? '', query.e ?? '',
      String(query.name || '').trim().toLowerCase().slice(0, 160),
      String(query.exclude || '').split(',').filter(Boolean).sort().join(','),
    ].join('|');
    const negative = selectNegative.get(key);
    if (negative && negative.until > Date.now()) {
      const error = new Error(negative.message);
      if (negative.code) (error as any).code = negative.code;
      return Promise.reject(error);
    }
    if (negative) selectNegative.delete(key);
    const inflight = selectInflight.get(key);
    if (inflight) return inflight;
    const promise = select(query).then(
      (value) => { selectNegative.delete(key); return value; },
      (error) => {
        // Só ausência definitiva (sem fonte/bloqueado) fica negativa.
        // Transitório (busy/timeout/5xx/rede) não cacheia: próximo
        // pedido re-seleciona de verdade.
        if ((error as any)?.code === 'BYSE_NO_SOURCE') {
          if (selectNegative.size >= 500) selectNegative.delete(selectNegative.keys().next().value!);
          selectNegative.set(key, {
            until: Date.now() + 60_000,
            message: error instanceof Error ? error.message : String(error),
            code: (error as any)?.code,
          });
        }
        throw error;
      },
    ).finally(() => {
      if (selectInflight.get(key) === promise) selectInflight.delete(key);
    });
    selectInflight.set(key, promise);
    return promise;
  };
  router.get(['/api/byse-resolve','/api/byse-proxy-iframe'], async (req,res) => {
    if (req.path === '/api/byse-proxy-iframe') setOwnWrapperHtmlHeaders(res);
    res.setHeader('Cache-Control','no-store');
    req.setTimeout(50000, () => {
      if (!res.headersSent) res.status(504).send('BYSE resolution timeout');
      req.destroy();
    });
    // Sem restore manual de socket: o Node aplica keepAliveTimeout no
    // fim e restaura server.timeout na próxima requisição do socket
    // (restore em finish sobrescrevia keepAlive e podia rebaixar o
    // timeout de requisição nova no mesmo socket — revisão v180).
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Cold resolution includes catalogue selection, provider authentication
      // and PoW. The modal owns the shorter deadline for switching players;
      // this route must not report a healthy cold source unavailable at 6s.
      const resolved = await Promise.race([selectDeduped(req.query), new Promise<never>((_,reject) => { timer = setTimeout(()=>reject(new Error('timeout')),45000); })]);
      const proxyUrl = proxy(resolved.m3u8,resolved.fileId);
      const identity = new URLSearchParams();
      for (const field of ['id','s','e','name']) if (req.query[field]) identity.set(field,String(req.query[field]));
      identity.set('fileId',resolved.fileId);
      if (req.path === '/api/byse-resolve') return res.json({success:true,fileId:resolved.fileId,source:resolved.source,proxyUrl,iframeUrl:'/api/byse-proxy-iframe?'+identity,expiresIn:Math.max(0,Math.floor((resolved.expiresAt-Date.now())/1000))});
      let html = buildByseWrapperHtml(proxyUrl, resolved.fileId, Math.max(0, Number(req.query.t ?? req.query.start) || 0));
      const renewalIdentity=new URLSearchParams(identity);renewalIdentity.delete('fileId');
      const renewal = '/api/byse-resolve?' + renewalIdentity;
      // Bounded renewals on manifest failure/expiry: at most 8 per session with
      // a 30s cooldown, so a long film can renew on each expiry without
      // looping on a dead source. A guard timer covers the renewed manifest
      // never producing loadedmetadata: without it, the fatal swallowed
      // while renewing would leave an endless spinner.
      // Play pós-renovação usa playOrMutedFallback do wrapper: o fetch
      // estoura a janela do gesto (>5s) e catch cego engolia o
      // NotAllowedError, deixando pausado sem fallback mudo/aviso.
      // Renewal FAILURE (fetch catch / guard expiry) must go straight to
      // the modal fallback, never re-enter the renewal gate: the fetch
      // deadline is 45s and the cooldown is 30s from attempt start, so a
      // timed-out renewal re-entering reportFatal always found the
      // cooldown already elapsed and renewed again — up to 8 cycles
      // (~6min) with no WATCHPLAY_ERROR. renewalFailedFatal latches that
      // direct path. On success the cooldown restarts at loadedmetadata,
      // so a renewed source dying right after a slow fetch also falls
      // back instead of immediately renewing again.
      // Offline guarda: erro/pausa-longa offline NÃO consome renovação,
      // não latcha renewalFailedFatal e não reporta fatal pro modal
      // trocar de servidor sem rede — a renovação fica pendente e
      // reentra no evento online (resume só se o usuário não pausou
      // nesse meio-tempo). Tentativa que caiu offline no meio devolve
      // count/cooldown (consumed=true), senão o reingresso online
      // batia no cooldown de 30s e caía direto no fatal.
      html = html.replace('var fatalReported = false;', `var fatalReported = false; var renewalAttempted = false; var renewalCount = 0; var lastRenewalAt = 0; var renewalGuardTimer = null; var renewalFailedFatal = false; var currentFileId = ${JSON.stringify(resolved.fileId)}; var byseTriedFileIds = [currentFileId]; var pendingOfflineRenewal = null; var renewalVolume = null; var renewalMuted = null; function piByseOffline(){ return typeof navigator !== "undefined" && navigator.onLine === false; } function piByseDeferOffline(reason, resume, consumed){ if(consumed){ renewalCount = Math.max(0, renewalCount - 1); lastRenewalAt = 0; } pendingOfflineRenewal = { reason: reason, resume: !!resume }; } if(window.addEventListener) window.addEventListener("online", function(){ if(!pendingOfflineRenewal || fatalReported || renewing) return; var pending = pendingOfflineRenewal; pendingOfflineRenewal = null; reportFatal(pending.reason, pending.resume && !desiredPaused); });`);
      html = html.replace('function reportFatal(reason, resume) {', `function reportFatal(reason, resume) {
        if (renewing || fatalReported) return;
        if (piByseOffline()) { piByseDeferOffline(reason, resume, false); return; }
        if (!renewalFailedFatal && renewalCount < 8 && (!lastRenewalAt || Date.now() - lastRenewalAt >= 30000)) {
          renewalCount++; renewalAttempted = true; lastRenewalAt = Date.now();
          var position=resume ? pausedPosition : (v.currentTime||pausedPosition||(!appliedInitial?initialSeek:0)||0);
          desiredPaused = resume ? false : v.paused; renewing=true;
          renewalPosition=position; renewalRate=v.playbackRate||1; renewalVolume=(typeof v.volume==='number'?v.volume:1); renewalMuted=!!v.muted;
          var ctl=new AbortController();var deadline=setTimeout(function(){ctl.abort()},45000);
          var guardCleanup=null;
          fetch(${JSON.stringify(renewal)}+'&refresh=1&fileId='+encodeURIComponent(currentFileId)+(resume?'':'&exclude='+encodeURIComponent(byseTriedFileIds.join(','))),{signal:ctl.signal,cache:'no-store'}).then(function(r){if(!r.ok)throw Error('resolve');return r.json()}).then(function(data){
            if(!data.proxyUrl)throw Error('source'); streamUrl=data.proxyUrl;window.__PI_SCRUB_SOURCE__={url:streamUrl,kind:'hls'};if(data.fileId){currentFileId=data.fileId;if(byseTriedFileIds.indexOf(data.fileId)<0)byseTriedFileIds.push(data.fileId);}
            initialSeek=(renewalPosition!==null?renewalPosition:position);appliedInitial=false;
            var settled=false;
            var onMeta=function(){
              if(settled)return; settled=true;
              if(renewalGuardTimer){clearTimeout(renewalGuardTimer);renewalGuardTimer=null;}
              lastRenewalAt=Date.now();
              var target=(renewalPosition!==null?renewalPosition:position);
              /* applySeek (loadedmetadata/MANIFEST_PARSED) já seekou p/
                 initialSeek=target: seek incondicional aqui era o 2º
                 seek, abortando o segmento recém-pedido. Só corrige
                 se ainda estiver longe do alvo. */
              if(Math.abs((v.currentTime||0)-target)>1){try{v.currentTime=target;}catch(e){}}
              pausedPosition=target;
              try{v.playbackRate=renewalRate||v.playbackRate||1;}catch(e){}
              /* Prefs no loadedmetadata: reload (nativo Safari ou
                 hls.js) reseta rate; volume/muted reaplicados aqui —
                 SET_VOLUME/SET_MUTED durante a renovação atualizam
                 renewalVolume/renewalMuted e vencem a captura. */
              try{ if(renewalVolume!==null) v.volume=renewalVolume; if(renewalMuted!==null) v.muted=renewalMuted; }catch(e){}
              renewalPosition=null;renewalRate=null;renewalVolume=null;renewalMuted=null;
              renewing=false;pausedAt=null;
              if(!desiredPaused)playOrMutedFallback();else v.pause();
            };
            guardCleanup=function(){
              if(settled)return; settled=true;
              if(renewalGuardTimer){clearTimeout(renewalGuardTimer);renewalGuardTimer=null;}
              if(v.removeEventListener)v.removeEventListener('loadedmetadata',onMeta);
            };
            renewalGuardTimer=setTimeout(function(){
              if(settled)return; settled=true; renewalGuardTimer=null; renewing=false; renewalPosition=null; renewalRate=null; renewalVolume=null; renewalMuted=null;
              if(v.removeEventListener)v.removeEventListener('loadedmetadata',onMeta);
              if(piByseOffline()){ piByseDeferOffline(reason, resume, true); return; }
              renewalFailedFatal=true; reportFatal(reason, resume);
            },15000);
            v.addEventListener('loadedmetadata',onMeta,{once:true});startHls();
          }).catch(function(){if(guardCleanup)guardCleanup(); renewing=false; renewalPosition=null; renewalRate=null; renewalVolume=null; renewalMuted=null; if(piByseOffline()){ piByseDeferOffline(reason, resume, true); return; } if (resume) { if (!desiredPaused) { var resumePos=v.currentTime||pausedPosition||0; playOrMutedFallback(); setTimeout(function(){ if (!desiredPaused && (v.paused || (v.currentTime||0) <= resumePos + 0.5)) { if(piByseOffline()){ piByseDeferOffline(reason, true, true); return; } renewalFailedFatal=true; reportFatal(reason); } },6000); } } else { renewalFailedFatal=true; reportFatal(reason); } }).finally(function(){clearTimeout(deadline)}); return;
        }`);
      html=html.replace(/type: "WATCHPLAY_ERROR",/g, 'type: "WATCHPLAY_ERROR", byseExhausted: true,');
      res.type('html').send(html);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isTest = process.env.NODE_ENV === 'test' || process.argv.some(a => a.includes('test'));
      const isPrewarm = req.path === '/api/byse-resolve' && req.query.prewarm === '1';
      if (!isTest && !isPrewarm) console.warn(`[byse] ${req.path} 502 (id=${req.query.id || req.query.fileId || '?'} s=${req.query.s || '-'} e=${req.query.e || '-'}): ${msg}`);
      const noSource = (error as any)?.code === 'BYSE_NO_SOURCE';
      const reason = noSource ? 'byse_no_source' : error instanceof Error && error.message === 'timeout' ? 'byse_resolution_timeout' : 'byse_resolution_failed';
      // Prewarm especulativo (Home/hover) responde 200 com unavailable=true
      // para não poluir o console do navegador com 502/404 vermelhos antes
      // mesmo de o usuário dar play. Chamadas reais (player/health) mantêm 404/502.
      if (isPrewarm) {
        return res.status(200).json({ success: false, prewarm: true, unavailable: true, noSource, reason, error: 'BYSE indisponível para este conteúdo.' });
      }
      // 404 = sem fonte (definitivo; health/prewarm tratam como ausência,
      // não transitório). 502 fica pra resolução que falhou de verdade.
      if (req.path === '/api/byse-resolve') return res.status(noSource ? 404 : 502).json({success:false,reason,error:'BYSE indisponível para este conteúdo.'});
      res.status(noSource ? 404 : 502).type('html').send(buildSilentPlayerErrorPage({ reason: "BYSE indisponível", exhaustedKey: "byseExhausted" }));
    } finally { clearTimeout(timer); }
  });
  router.get('/api/byse-stream', async (req,res) => {
    let url: string, fileId = "";
    try { const media=deps.tickets().openMedia(String(req.query.ticket || '')); url=media.url;fileId=media.fileId; if (!allowedByseMediaUrl(url)) throw new Error('host'); }
    catch { return res.status(400).end('Recurso BYSE inválido.'); }
    const isScrub=req.query.__pi_scrub==='1';
    const ticketUrl=url;
    const done=isScrub?()=>{}:pool.begin(fileId);
    const ctl = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    let clientDisconnected = false;
    let saw206Playlist = false;
    const arm = (ms: number) => {clearTimeout(timer);timer=setTimeout(()=>ctl.abort(),ms)};
    const stop = () => {clientDisconnected = true;clearTimeout(timer);ctl.abort()};
    const onResClose = () => { if (!res.writableEnded) stop(); };
    res.once('close',onResClose);
    try {
      let upstream: globalThis.Response | undefined;
      const range = req.headers.range;
      if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return res.status(416).end();
      // 15s também pro 1º byte do segmento (era 8s, o mais apertado
      // dos proxies irmãos — Saimo/Watch/anime usam 15s de idle):
      // CDN lenta-mas-viva estourava o arm, virava 502 pro hls.js e
      // cada retry punia a cópia no pool até o fatal/renovação.
      arm(15000);
      // Range só pra segmento: em manifesto (.m3u8) probe bytes=0-0
      // devolvia 206 "#" e a fonte saudável era reportada morta.
      // Morte provada (token inválido, playlist falsa, redirect fora
      // da allowlist) pune a cópia no pool; transitório (429/5xx,
      // timeout do nosso arm, reset de rede) NÃO — o probe do pool já
      // trata 429/5xx como busy sem punir, mas o stream reportava
      // false pra qualquer falha: 3 retries do hls.js = failures+3,
      // cooldown e cache de medição apagado por soluço da CDN.
      const dead = (msg: string) => Object.assign(new Error(msg), { provenDead: true });
      const fetchHops = async (includeRange: boolean) => {
        let current = url;
        for (let hop=0;hop<4;hop++) {
          if (!allowedByseMediaUrl(current)) throw dead('redirect');
          const sendRange = includeRange && range && !/\.m3u8(?:\?|$)/i.test(current);
          const response = await deps.fetch(current,{redirect:'manual',signal:ctl.signal,headers:{'User-Agent':BYSE_USER_AGENT,'Accept-Encoding':'identity',...(sendRange?{Range:range}:{})}});
          if (response.status<300 || response.status>=400) { url = current; return response; }
          const location=response.headers.get('location');await response.body?.cancel();if(!location||hop===3)throw dead('redirect');current=new URL(location,current).href;
        }
        throw dead('redirect');
      };
      upstream = await fetchHops(true);
      // Manifesto que mesmo assim veio 206 (redirect pra .m3u8 honrando
      // Range): busca inteiro sem Range; 206 nunca invalida/reporta.
      if (upstream.status === 206 && (/\.m3u8(?:\?|$)/i.test(url) || /mpegurl/i.test(upstream.headers.get('content-type')||''))) {
        await upstream.body?.cancel().catch(()=>{});
        arm(15000);
        upstream = await fetchHops(false);
      }
      if (!upstream?.ok || !upstream.body || /text\/html|application\/json/i.test(upstream.headers.get('content-type')||'')) {
        // Token morto provado pelo upstream: invalida a resolução cacheada
        // para a próxima tentativa re-resolver em vez de repetir o m3u8 morto.
        // Com o m3u8 do ticket como guarda: segmento/manifesto velho
        // falhando tarde não apaga token novo já cacheado por uma
        // renovação concorrente (segmento não casa com o master
        // cacheado e segue invalidando — limitação conhecida).
        if (upstream && upstream.status !== 206) invalidateByseStream(fileId, /\.m3u8(?:\?|$)/i.test(ticketUrl) ? ticketUrl : undefined, upstream.status);
        const provenDead = !!upstream && upstream.status !== 206 &&
          (isByseTokenInvalidStatus(upstream.status) || (upstream.ok && /text\/html|application\/json/i.test(upstream.headers.get('content-type')||'')));
        throw Object.assign(new Error('upstream'), { provenDead });
      }
      res.setHeader('Cache-Control','no-store');res.setHeader('X-Accel-Buffering','no');
      if (/\.m3u8(?:\?|$)/i.test(url) || /mpegurl/i.test(upstream.headers.get('content-type')||'')) {
        const reader=upstream.body.getReader();const chunks:Uint8Array[]=[];let size=0;
        try {while(true){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>512*1024)throw dead('size');chunks.push(part.value);arm(15000)}}finally{await reader.cancel().catch(()=>{})}
        const body=Buffer.concat(chunks).toString();if(!body.trimStart().startsWith('#EXTM3U')){if(upstream.status===206)saw206Playlist=true;throw dead('playlist');}
        return res.type('application/vnd.apple.mpegurl').send(rewriteM3u8(body,url,target=>proxy(target,fileId)));
      }
      // Segmento/init: framing (CL/CR/CE) validado ANTES de comprometer
      // headers — repassar cru era o ERR_CONTENT_LENGTH_MISMATCH do
      // Saimo MP4 (206 com CL total, gzip descomprimido pelo fetch com
      // CL da representação codificada, 206 sem CR ou em offset errado).
      // Inválido é determinístico pra esta cópia/segmento (retry do
      // hls.js repetiria o mismatch): morte provada, pune no pool e
      // 502 sem header de mídia — transitório (429/5xx/stall/reset
      // pré-headers) segue sem punir, como acima. 200 codificado segue
      // chunked sem CL/CR (corpo já descomprimido pelo fetch).
      const framing=proxyMediaFraming({
        status:upstream.status,
        contentLength:upstream.headers.get('content-length'),
        contentRange:upstream.headers.get('content-range'),
        contentEncoding:upstream.headers.get('content-encoding'),
        requestedRange:range??null,
      });
      if(!framing.ok){await upstream.body?.cancel().catch(()=>{});throw dead('framing');}
      res.status(framing.status);
      // Segmento mascarado (image/png/text/css) sob nosniff quebra HLS
      // nativo: normaliza pela extensão, preservando .m4s/.aac/.vtt/.key.
      res.setHeader('content-type',resolveLiveSegmentContentType(url,upstream.headers.get('content-type')||''));
      {const value=upstream.headers.get('accept-ranges');if(value)res.setHeader('accept-ranges',value)}
      if(framing.contentLength!==null)res.setHeader('content-length',String(framing.contentLength));
      if(framing.contentRange)res.setHeader('content-range',framing.contentRange);
      const stream=Readable.fromWeb(upstream.body as any);
      // Idle só esperando byte do upstream (arm-on-data + pipe derrubava
      // cliente pausado/buffer cheio); 15s como os proxies irmãos.
      // Timeout do pipe resolve sem rejeitar: resposta destruída pro
      // hls.js retentar, sem punir a cópia por stall transitório — por
      // isso onIncomplete ignora o timeout (onTimeout roda antes dele
      // no pipe). Truncado de verdade (EOF/erro curto contra o CL
      // prometido) marca a cópia falha no pool: medição apagada +
      // cooldown, próxima seleção/renovação não repete a mesma cópia.
      // Excedente além do CL é cortado no pipe e encerra limpo.
      let pipeTimedOut=false;
      clearTimeout(timer);
      await pipeUpstreamToResponse(stream,res,{
        idleMs:15000,
        expectedBytes:framing.expectedBytes,
        onTimeout:()=>{pipeTimedOut=true;ctl.abort();},
        onIncomplete:()=>{if(!pipeTimedOut&&!isScrub&&!clientDisconnected)pool.report(fileId,false);},
      });
    } catch (error) {
      const isClientCancellation = clientDisconnected || req.destroyed || res.destroyed || res.writableEnded;
      if (!isClientCancellation && !isScrub && !saw206Playlist && (error as any)?.provenDead) {
        pool.report(fileId,false);
      }
      if (res.headersSent) {
        res.destroy();
      } else if (!isClientCancellation) {
        res.status(502).end('Falha no recurso BYSE.');
      } else {
        res.end();
      }
    }
    finally {done();stop();res.off('close',onResClose)}
  });
  return router;
}
export default createByseRouter();
