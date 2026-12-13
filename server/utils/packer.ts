/**
 * Unpacker Dean Edwards (packer) SEM executar código do upstream:
 * parser puro da forma eval(function(p,a,c,k,e,d){...}('payload',radix,
 * count,'k|k|k'.split('|'))) com substituição de tokens por índice em
 * base `a`. Antes o MixDrop rodava `new Function` sobre o HTML do
 * provedor — código arbitrário de terceiro dentro do processo.
 * Limites duros de tamanho/radix/count contra payload abusivo.
 */
export function unpackDeanEdwards(html: string): string {
  const pm = String(html || "").match(
    /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([^']+)'\.split\('\|'\)/
  );
  if (!pm) return "";
  if (pm[1].length > 512 * 1024 || pm[4].length > 256 * 1024) return "";
  let p = pm[1].replace(/\\'/g, "'");
  const a = Number(pm[2]);
  let c = Number(pm[3]);
  const k = pm[4].split("|");
  if (!Number.isFinite(a) || a < 2 || a > 36 || !Number.isFinite(c) || c > 2000) return "";
  while (c--) {
    if (k[c]) {
      p = p.replace(new RegExp(`\\b${c.toString(a)}\\b`, "g"), k[c]);
    }
  }
  return p;
}
