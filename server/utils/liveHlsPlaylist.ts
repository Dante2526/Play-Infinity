/**
 * Helpers puros de playlist live (extraídos de videoScrapers.ts na
 * refatoração Fase 1, sem mudança de comportamento).
 */

/**
 * Filtra as linhas de uma playlist live: remove lixo HTML/WARNING e variantes
 * #EXT-X-STREAM-INF abaixo de 480p (o ABR pode cair até 480p em rede instável).
 *
 * Se TODAS as variantes forem <480p (canal só SD), mantém ao menos a menor —
 * antes o master saía sem nenhuma variante e o canal nunca abria. Variante
 * sem RESOLUTION é mantida (não dá para afirmar que é baixa).
 *
 * A MESMA função é aplicada no rewrite do master e na renovação de variante
 * (vidx): o índice que o player vê é o da playlist filtrada, então a
 * renovação precisa contar sobre a lista filtrada, senão uma variante <480p
 * removida desalinhava o vidx e a renovação devolvia a variante errada.
 */
export function filterLivePlaylistLines(lines: string[]): string[] {
  const variantHeight = (trimmed: string): number | null => {
    const match = trimmed.match(/RESOLUTION=\d+x(\d+)/i);
    return match ? parseInt(match[1], 10) : null;
  };
  const isJunk = (trimmed: string): boolean =>
    trimmed.startsWith("<") || trimmed.includes("</") || trimmed.includes("WARNING");

  // 1ª passada: quais tags STREAM-INF ficam.
  const keptVariantTags = new Set<number>();
  let smallestLowTag = -1;
  let smallestLowHeight = Number.POSITIVE_INFINITY;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("#EXT-X-STREAM-INF:")) continue;
    const height = variantHeight(trimmed);
    if (height === null || height >= 480) {
      keptVariantTags.add(i);
    } else if (height < smallestLowHeight) {
      smallestLowHeight = height;
      smallestLowTag = i;
    }
  }
  if (keptVariantTags.size === 0 && smallestLowTag >= 0) {
    keptVariantTags.add(smallestLowTag);
  }

  // 2ª passada: monta a saída pulando tag removida + sua URI associada.
  const filteredLines: string[] = [];
  let skipNextLine = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      filteredLines.push(line);
      continue;
    }
    if (isJunk(trimmed)) continue;

    if (skipNextLine && !trimmed.startsWith("#")) {
      skipNextLine = false;
      continue; // URI da variante removida
    }
    skipNextLine = false;

    if (trimmed.startsWith("#EXT-X-STREAM-INF:") && !keptVariantTags.has(i)) {
      skipNextLine = true;
      continue;
    }
    filteredLines.push(line);
  }
  return filteredLines;
}

/**
 * Extrai a URL absoluta da variante `vidx` de um master live recém-buscado,
 * contando na MESMA ordem filtrada que o rewrite entregou ao player
 * (filterLivePlaylistLines). Só contam URIs logo após #EXT-X-STREAM-INF;
 * master malformado sem essas tags cai no comportamento legado (toda linha
 * não-# é candidata). Retorna "" se o índice não existir.
 */
export function extractLiveMasterVariantUrl(masterText: string, vidx: string, baseUrl: string): string {
  const wanted = parseInt(vidx, 10);
  if (!Number.isInteger(wanted) || wanted < 0) return "";
  const lines = filterLivePlaylistLines(String(masterText || "").split("\n"));
  const variantUris: string[] = [];
  const looseUris: string[] = [];
  let lastTag = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) {
      lastTag = trimmed.split(":")[0];
      continue;
    }
    looseUris.push(trimmed);
    if (lastTag === "#EXT-X-STREAM-INF") variantUris.push(trimmed);
  }
  const uri = (variantUris.length > 0 ? variantUris : looseUris)[wanted];
  if (!uri) return "";
  try {
    return uri.startsWith("http") ? uri : new URL(uri, baseUrl).toString();
  } catch {
    return "";
  }
}

/**
 * Content-Type de um segmento live explícito. A extensão manda quando o
 * upstream mascara o tipo (CDN devolvendo .m4s/.aac/.vtt como text/css ou
 * image/*): forçar video/MP2T em init segment fMP4, faixa AAC ou legenda
 * VTT quebra player nativo/Safari com nosniff. Sem extensão conhecida,
 * mantém o Content-Type plausível do upstream e só cai para MP2T no resto.
 */
export function resolveLiveSegmentContentType(url: string, upstreamContentType: string): string {
  let pathname = "";
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = String(url || "").toLowerCase().split(/[?#]/)[0];
  }
  if (/\.(m4s|mp4|m4v)$/.test(pathname)) return "video/mp4";
  if (/\.aac$/.test(pathname)) return "audio/aac";
  if (/\.mp3$/.test(pathname)) return "audio/mpeg";
  if (/\.vtt$/.test(pathname)) return "text/vtt; charset=utf-8";
  if (/\.(ts|m2ts)$/.test(pathname)) return "video/MP2T";
  // Chave AES/init binário mascarado não é TS: octet-stream é o tipo
  // honesto p/ EXT-X-KEY (mp2t fazia o player nativo tentar demuxar).
  if (/\.(key|bin)$/.test(pathname)) return "application/octet-stream";
  const ct = String(upstreamContentType || "").toLowerCase();
  if (
    ct.includes("mp4") || ct.includes("aac") || ct.includes("octet-stream") ||
    ct.startsWith("video/") || ct.startsWith("audio/") || ct.includes("text/vtt")
  ) {
    return upstreamContentType;
  }
  return "video/MP2T";
}

/**
 * Classifica o URI="..." de uma tag HLS do live-stream-proxy.
 *
 * "manifest" = o destino é outra playlist e precisa de rewrite interno
 * (is_manifest=true): EXT-X-MEDIA (áudio/legenda), EXT-X-I-FRAME-STREAM-INF
 * (playlist de I-frames) e EXT-X-RENDITION-REPORT (LL-HLS: devolve a
 * playlist da outra rendition).
 * "segment" = recurso binário/dado, passthrough sem validação de manifesto
 * (is_segment=true): EXT-X-KEY / EXT-X-SESSION-KEY (chave AES),
 * EXT-X-MAP (init segment fMP4), EXT-X-PRELOAD-HINT (partial segment),
 * EXT-X-SESSION-DATA e EXT-X-CONTENT-STEERING (JSON).
 * Antes TODA tag ia como is_manifest=true: a chave AES/init binária era
 * lida como texto, não tinha #EXTM3U e o proxy respondia 502
 * "Manifesto inválido" — canal criptografado/fMP4 nunca abria.
 * Tag desconhecida: só é manifesto se o caminho terminar em .m3u8/.m3u.
 */
export function classifyLiveHlsUriTag(tagLine: string, uri: string): "manifest" | "segment" {
  const match = String(tagLine || "").trim().match(/^#([A-Za-z0-9-]+)/);
  const tag = match ? match[1].toUpperCase() : "";
  if (tag === "EXT-X-MEDIA" || tag === "EXT-X-I-FRAME-STREAM-INF" || tag === "EXT-X-RENDITION-REPORT") {
    return "manifest";
  }
  if (
    tag === "EXT-X-KEY" || tag === "EXT-X-SESSION-KEY" || tag === "EXT-X-MAP" ||
    tag === "EXT-X-PRELOAD-HINT" || tag === "EXT-X-SESSION-DATA" || tag === "EXT-X-CONTENT-STEERING"
  ) {
    return "segment";
  }
  try {
    const pathname = new URL(uri, "https://placeholder.invalid/").pathname.toLowerCase();
    return pathname.endsWith(".m3u8") || pathname.endsWith(".m3u") ? "manifest" : "segment";
  } catch {
    return "segment";
  }
}

/**
 * Retry do cliente live pedindo renovação de token/fonte: o player
 * acrescenta `&_cb=<nonce>` ao recarregar (liveDashEngine no DASH,
 * liveStreamUrl nas rotas internas) e `refresh=1` é a forma explícita.
 * Sem honrar isto, o backend devolvia o objeto/cache antigo e o retry
 * repetia o token expirado até o TTL vencer sozinho.
 */
export function isLiveRetryRefreshQuery(query: Record<string, unknown> | null | undefined): boolean {
  if (!query) return false;
  const cb = query._cb;
  if ((typeof cb === "string" && cb.trim() !== "") || (typeof cb === "number" && Number.isFinite(cb))) {
    return true;
  }
  const refresh = query.refresh;
  return refresh === "1" || refresh === "true" || refresh === 1 || refresh === true;
}

/**
 * Cooldown por chave p/ refresh forçado por retry: `_cb` arbitrário não
 * pode virar vetor de martelar o upstream (cada valor novo bypassava o
 * cache). Retorna true (e registra) só se a última renovação da chave
 * foi há pelo menos `cooldownMs`; dentro da janela o chamador serve o
 * resultado da renovação recente, que já é o fresco. Map com teto:
 * enumeração de canais não cresce sem limite.
 */
export function claimLiveRefreshCooldown(
  lastRefreshAt: Map<string, number>,
  key: string,
  now: number,
  cooldownMs: number,
  maxEntries = 200,
): boolean {
  const last = lastRefreshAt.get(key);
  if (last !== undefined && now - last < cooldownMs) return false;
  lastRefreshAt.delete(key);
  while (lastRefreshAt.size >= Math.max(1, maxEntries)) {
    const oldest = lastRefreshAt.keys().next().value as string;
    lastRefreshAt.delete(oldest);
  }
  lastRefreshAt.set(key, now);
  return true;
}

/**
 * Range do cliente só vai pra segmento explícito (init fMP4/partial/
 * BYTERANGE): em manifesto truncaria a playlist (probe bytes=0-0) e em
 * TS contínuo sintético a fatia não tem offset estável. Só range único
 * bem-formado atravessa — multi-range/lixo não vira header upstream.
 */
export function liveUpstreamRangeHeader(
  range: string | undefined,
  isSegment: boolean,
  url: string,
): string | undefined {
  if (!range || !isSegment) return undefined;
  if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range.trim())) return undefined;
  let pathname = "";
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = String(url || "").toLowerCase().split(/[?#]/)[0];
  }
  if (/\.m3u8?$/.test(pathname)) return undefined;
  return range.trim();
}
