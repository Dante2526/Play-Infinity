// Chaves de servidor do player VOD e detecção de URL bloqueada.
// Extraído de VideoPlayerModal.tsx (Fase 1 da refatoração, sem mudança de comportamento).

// Saimo TV VOD tem duas variantes de servidor (srv_saimo_hls = ABR +
// multi-áudio, srv_saimo_mp4 = início rápido). A chave legada srv_saimo
// (APKs antigos / URLs salvas) é tratada por todas as verificações.
export const isSaimoServerKey = (key: string | null | undefined): boolean =>
  key === 'srv_saimo' || key === 'srv_saimo_hls' || key === 'srv_saimo_mp4';

// AnimesDigital: catálogo de anime FHD por HLS direto da CDN
// (SRV que sempre usa a skin Netflix — wrapper próprio com protocolo WATCHPLAY).
export const isAnidigitalServerKey = (key: string | null | undefined): boolean => key === 'srv_anidigital';
export const isSkinSupportedServerKey = (key: string | null | undefined): boolean =>
  key === 'srv_watchplay' || key === 'srv_vip' || key === 'srv_mixdrop' ||
  key === 'srv_streamtape' || key === 'srv_byse' || key === 'srv_vidsrc' || key === 'srv_vidmoly' || key === 'srv_vidara' || key === 'srv_lulu' || isSaimoServerKey(key) || isAnidigitalServerKey(key);


const SUPERFLIX_REGEX = /superflix[a-z0-9-]*\.(top|net|org|com|shop|site|app|api|online|link|xyz|cc|to|vip|pro)/i;

export function isSuperflixUrl(url: string): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return SUPERFLIX_REGEX.test(url) || lower.includes("superflix") || lower.includes("sfapi");
}

export function isBlockedByAdmin(key: string | null | undefined, blockedSet: Set<string>): boolean {
  if (!key || blockedSet.size === 0) return false;
  if (blockedSet.has(key)) return true;
  if (blockedSet.has("srv_saimo") && isSaimoServerKey(key)) return true;
  return false;
}
