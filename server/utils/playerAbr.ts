/**
 * Estimativa inicial de ABR (abrEwmaDefaultEstimate) compartilhada por
 * todos os wrappers HLS próprios (myembed, anime, saimo, byse, watch
 * injetor, streamberry, anidigital).
 *
 * É uma EXPRESSÃO JS (string) porque os wrappers são HTML gerado no
 * servidor: ela é interpolada direto no objeto de config do hls.js e
 * avaliada no navegador, onde navigator.connection existe.
 *
 * Regra:
 * - saveData ou rede 2g/slow-2g: 800 kbps (não gastar dados do cliente
 *   nem começar alto numa rede declaradamente fraca);
 * - downlink declarado (Mbps): 70% dele, com piso de 800 kbps e teto
 *   de 8 Mbps — nunca acima do que a rede declarou;
 * - sem sinal (Safari/Firefox/sem Network Information API): 4 Mbps,
 *   o default histórico dos wrappers.
 */
export const ABR_ESTIMATE_EXPRESSION =
  "(function(){try{var c=navigator.connection||navigator.mozConnection||navigator.webkitConnection;" +
  "if(c&&(c.saveData||/^(slow-)?2g$/.test(String(c.effectiveType||\"\").toLowerCase())))return 800000;" +
  "var d=c&&Number(c.downlink);" +
  "if(isFinite(d)&&d>0)return Math.round(Math.min(8000000,Math.max(800000,d*1000000*0.7)));" +
  "}catch(e){}return 4000000;})()";
