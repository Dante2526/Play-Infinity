// Cópia-placeholder anti-cópia: host entrega um vídeo curto ("This website
// copies videos without permission", ~60s) no lugar do episódio/filme.
// A sonda que só confere #EXTM3U/ftyp marcava media_verified e o cliente
// assistia à tela azul atrás da skin (Reacher T1E6, 2026-12-29: manifesto
// Byse com 6 segmentos = 60s, episódio real 48:41). Duração/tamanho
// absurdamente curtos pra filme/episódio = cópia morta, cai pra próxima.
// Limiares conservadores: episódio curto de anime tem 11min+; especial de
// 3min continua passando. Sem prova de duração, não rejeita (fail-open).
export const PLACEHOLDER_MAX_DURATION_SECONDS = 120;
export const PLACEHOLDER_MAX_MP4_BYTES = 6 * 1024 * 1024;

export function hlsManifestDurationSeconds(manifest: string): number | null {
  let total = 0;
  let found = false;
  for (const match of String(manifest || '').matchAll(/#EXTINF:([\d.]+)/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0) { total += value; found = true; }
  }
  return found ? total : null;
}

export function hlsVariantUrl(manifest: string, baseUrl: string): string | null {
  if (!/#EXT-X-STREAM-INF/.test(manifest)) return null;
  for (const line of String(manifest || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    try { return new URL(trimmed, baseUrl).href; } catch { return null; }
  }
  return null;
}

export function isPlaceholderDuration(durationSeconds: number | null | undefined): boolean {
  return typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)
    && durationSeconds > 0 && durationSeconds < PLACEHOLDER_MAX_DURATION_SECONDS;
}

// Total do arquivo MP4 a partir de Content-Range (bytes 0-1023/TOTAL) ou
// Content-Length de resposta 200. Placeholder de 60s tem poucos MB;
// episódio real, dezenas/centenas. Sem total conhecido, não rejeita.
export function isPlaceholderMp4Size(
  headers: { get(name: string): string | null },
  status?: number,
): boolean {
  const range = headers.get('content-range') || '';
  const totalFromRange = Number(range.split('/')[1]);
  if (Number.isFinite(totalFromRange) && totalFromRange > 0) {
    return totalFromRange < PLACEHOLDER_MAX_MP4_BYTES;
  }
  // 206 sem total numérico (bytes 0-1023/*): Content-Length é só o
  // slice pedido (1024) — usar ele marcava MP4 válido como placeholder.
  // Content-Length só prova tamanho total em resposta 200 sem range.
  if (status !== undefined && status !== 200) return false;
  if (range) return false;
  const total = Number(headers.get('content-length'));
  return Number.isFinite(total) && total > 0 && total < PLACEHOLDER_MAX_MP4_BYTES;
}
