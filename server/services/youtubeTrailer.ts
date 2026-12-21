import { readTextWithCap } from "../utils/httpSecurity";

/**
 * Reserva de trailer em português fora do TMDB.
 *
 * O TMDB é a fonte primária, mas ele frequentemente só cadastra o
 * trailer em inglês mesmo quando o canal oficial brasileiro já publicou
 * a versão PT-BR no YouTube (caso "Em Nome de Outro": TMDB só tinha
 * "PROXIES | Official Trailer", enquanto a Netflix Brasil tinha
 * "Em Nome de Outro | Trailer oficial", dublado, sem a palavra
 * "dublado" no título).
 *
 * Esta reserva NÃO aceita resultado genérico de busca. Um candidato só
 * entra se passar por todas as travas:
 *  1. título do vídeo casa exatamente com o título localizado,
 *     original ou alternativo conhecido da obra (sequência/franquia
 *     vizinha não casa);
 *  2. é trailer/teaser de verdade (sem reaction/review/clip/shorts);
 *  3. o canal é oficial: handle conhecido de distribuidora/plataforma
 *     ou canal verificado cujo nome casa com provedor/empresa/rede que
 *     o TMDB atribui à obra;
 *  4. há evidência de português e do locale (canal Brasil/Portugal,
 *     "dublado" = PT-BR, "dobrado" = PT-PT, título localizado +
 *     "trailer oficial" = português sem região provada).
 *
 * Sem candidato que passe, o chamador mantém o trailer do TMDB
 * (inglês é o último recurso, nunca um vídeo qualquer em português).
 */

export type TrailerLocale = "pt-BR" | "pt-PT" | "pt";

export interface YoutubeTrailerIdentity {
  type: "movie" | "tv";
  localizedTitle: string;
  originalTitle?: string;
  alternativeTitles?: string[];
  year?: number;
  originalLanguage?: string;
  originCountries?: string[];
  /** Provedores (BR/PT), empresas de produção e redes segundo o TMDB. */
  officialNames?: string[];
}

export interface YoutubeSearchCandidate {
  key: string;
  title: string;
  channelName: string;
  channelHandle: string;
  channelId?: string;
  verified: boolean;
  durationSec?: number;
}

export interface OfficialPortugueseTrailer {
  key: string;
  name: string;
  type: "Trailer" | "Teaser";
  locale: TrailerLocale;
  isDubbed: boolean;
  isSubtitled: boolean;
  official: true;
  channelName: string;
  channelHandle: string;
}

export function normalizeTrailerText(value: unknown): string {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " e ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compact(value: unknown): string {
  return normalizeTrailerText(value).replace(/\s+/g, "");
}

function textOf(node: any): string {
  if (!node) return "";
  if (typeof node.simpleText === "string") return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r: any) => r?.text || "").join("");
  return "";
}

function parseDurationSec(value: string): number | undefined {
  const parts = String(value || "").trim().split(":").map((p) => Number(p));
  if (!parts.length || parts.some((p) => !Number.isInteger(p) || p < 0)) return undefined;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/** Extrai o objeto ytInitialData do HTML de busca sem executar código. */
export function extractYtInitialData(html: string): any | null {
  const marker = html.indexOf("ytInitialData");
  if (marker < 0) return null;
  const start = html.indexOf("{", marker);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function parseYoutubeSearchHtml(html: string): YoutubeSearchCandidate[] {
  const data = extractYtInitialData(html);
  if (!data) return [];
  const out: YoutubeSearchCandidate[] = [];
  const seen = new Set<string>();

  const visit = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const renderer = node.videoRenderer;
    if (renderer && typeof renderer.videoId === "string") {
      const key = renderer.videoId.trim();
      if (/^[A-Za-z0-9_-]{11}$/.test(key) && !seen.has(key)) {
        seen.add(key);
        const ownerRuns = renderer.ownerText?.runs || renderer.longBylineText?.runs || [];
        const ownerRun = Array.isArray(ownerRuns) ? ownerRuns[0] : null;
        const browse = ownerRun?.navigationEndpoint?.browseEndpoint || {};
        const canonical = typeof browse.canonicalBaseUrl === "string" ? browse.canonicalBaseUrl : "";
        const handle = canonical.startsWith("/@") ? canonical.slice(2) : "";
        const badges = Array.isArray(renderer.ownerBadges) ? renderer.ownerBadges : [];
        const verified = badges.some((badge: any) => {
          const meta = badge?.metadataBadgeRenderer || {};
          return String(meta.style || "").includes("VERIFIED") ||
            String(meta.icon?.iconType || "").includes("CHECK_CIRCLE");
        });
        out.push({
          key,
          title: textOf(renderer.title),
          channelName: ownerRun?.text || textOf(renderer.ownerText || renderer.longBylineText),
          channelHandle: handle,
          channelId: typeof browse.browseId === "string" ? browse.browseId : undefined,
          verified,
          durationSec: parseDurationSec(textOf(renderer.lengthText)),
        });
      }
    }
    for (const value of Object.values(node)) visit(value);
  };

  visit(data);
  return out;
}

interface KnownChannel {
  handles: string[];
  /** Nomes de provedor/empresa (normalizados) que este canal representa. */
  owners: string[];
  locale?: TrailerLocale;
}

// Handles oficiais conhecidos de plataformas/distribuidoras. Handle
// exato é a evidência; nome parecido sem handle conhecido não basta.
const KNOWN_CHANNELS: KnownChannel[] = [
  { handles: ["netflixbrasil"], owners: ["netflix"], locale: "pt-BR" },
  { handles: ["netflixportugalofficial", "netflixportugal"], owners: ["netflix"], locale: "pt-PT" },
  { handles: ["netflix", "netflixanime"], owners: ["netflix"] },
  { handles: ["primevideobr", "primevideobrasil", "amazonprimevideobrasil"], owners: ["prime video", "amazon prime video", "amazon"], locale: "pt-BR" },
  { handles: ["primevideoportugal"], owners: ["prime video", "amazon prime video", "amazon"], locale: "pt-PT" },
  { handles: ["primevideo", "amazonmgmstudios"], owners: ["prime video", "amazon prime video", "amazon mgm studios", "amazon"] },
  { handles: ["maxbrasil", "hbomaxbrasil"], owners: ["max", "hbo max", "hbo"], locale: "pt-BR" },
  { handles: ["maxportugal", "hboportugal"], owners: ["max", "hbo max", "hbo"], locale: "pt-PT" },
  { handles: ["streamonmax", "max"], owners: ["max", "hbo max", "hbo"] },
  { handles: ["disneyplusbr", "disneyplusbrasil", "disneybrasil"], owners: ["disney plus", "disney+", "disney", "pixar", "marvel studios", "lucasfilm"], locale: "pt-BR" },
  { handles: ["disneyplusportugal", "disneyportugal"], owners: ["disney plus", "disney+", "disney", "pixar", "marvel studios", "lucasfilm"], locale: "pt-PT" },
  { handles: ["disneyplus", "disney", "pixar", "marvel", "starwars"], owners: ["disney plus", "disney+", "disney", "pixar", "marvel studios", "marvel", "lucasfilm"] },
  { handles: ["marvelbrasil", "starwarsbrasil"], owners: ["marvel studios", "marvel", "lucasfilm", "disney"], locale: "pt-BR" },
  { handles: ["appletv", "appletvplus"], owners: ["apple tv plus", "apple tv+", "apple tv", "apple"] },
  { handles: ["paramountplusbr", "paramountplusbrasil"], owners: ["paramount plus", "paramount+", "paramount"], locale: "pt-BR" },
  { handles: ["paramountplusportugal"], owners: ["paramount plus", "paramount+", "paramount"], locale: "pt-PT" },
  { handles: ["paramountpicturesbrasil"], owners: ["paramount pictures", "paramount"], locale: "pt-BR" },
  { handles: ["paramountpictures", "paramountplus"], owners: ["paramount pictures", "paramount plus", "paramount+", "paramount"] },
  { handles: ["globoplay", "globoplaybrasil"], owners: ["globoplay", "globo"], locale: "pt-BR" },
  { handles: ["crunchyrollbrasil", "crunchyrollbr"], owners: ["crunchyroll"], locale: "pt-BR" },
  { handles: ["crunchyrollportugal"], owners: ["crunchyroll"], locale: "pt-PT" },
  { handles: ["crunchyroll"], owners: ["crunchyroll"] },
  { handles: ["musebrasil", "anioneBrasil", "anione"], owners: ["muse", "ani one", "ani-one"], locale: "pt-BR" },
  { handles: ["warnerbrosbrasil", "warnerbrospicturesbrasil", "warnerplaybrasil"], owners: ["warner bros pictures", "warner bros", "warner"], locale: "pt-BR" },
  { handles: ["warnerbrosportugal"], owners: ["warner bros pictures", "warner bros", "warner"], locale: "pt-PT" },
  { handles: ["warnerbros", "warnerbrospictures"], owners: ["warner bros pictures", "warner bros", "warner"] },
  { handles: ["sonypicturesbrasil"], owners: ["sony pictures", "sony"], locale: "pt-BR" },
  { handles: ["sonypicturesportugal"], owners: ["sony pictures", "sony"], locale: "pt-PT" },
  { handles: ["sonypictures"], owners: ["sony pictures", "sony"] },
  { handles: ["universalpicturesbrasil"], owners: ["universal pictures", "universal"], locale: "pt-BR" },
  { handles: ["universalpicturesportugal"], owners: ["universal pictures", "universal"], locale: "pt-PT" },
  { handles: ["universalpictures"], owners: ["universal pictures", "universal"] },
  { handles: ["lionsgatebrasil"], owners: ["lionsgate"], locale: "pt-BR" },
  { handles: ["lionsgate", "a24"], owners: ["lionsgate", "a24"] },
  { handles: ["diamondfilmsbrasil", "diamondfilmsbr"], owners: ["diamond films"], locale: "pt-BR" },
  { handles: ["parisfilmes", "downtownfilmes", "imagemfilmes", "playarte", "californiafilmes", "vitrinefilmes", "o2play"], owners: ["paris filmes", "downtown filmes", "imagem filmes", "playarte", "california filmes", "vitrine filmes", "o2 play"], locale: "pt-BR" },
  { handles: ["mubibrasil"], owners: ["mubi"], locale: "pt-BR" },
  { handles: ["mubiportugal"], owners: ["mubi"], locale: "pt-PT" },
  { handles: ["mubi", "telecine"], owners: ["mubi", "telecine"] },
];

const REJECT_TITLE_WORDS = [
  "reaction", "react", "review", "analise", "teoria", "fanmade", "fan made",
  "concept trailer", "fake trailer", "shorts", "bastidores", "making of",
  "entrevista", "clipe", "clip", "cena do filme", "trailer explicado",
  "final explicado", "resumo", "gameplay", "breakdown", "trailer dublado por ia",
];

const TITLE_NOISE_PHRASES = [
  "trailer oficial dublado", "trailer oficial legendado", "trailer oficial dobrado",
  "teaser oficial dublado", "teaser oficial legendado", "teaser oficial dobrado",
  "official trailer", "official teaser", "trailer oficial", "teaser oficial",
  "trailer dublado", "trailer legendado", "trailer dobrado",
  "teaser dublado", "teaser legendado", "teaser dobrado",
  "trailer", "teaser", "oficial", "dublado", "dublada", "legendado", "legendada",
  "dobrado", "dobrada", "portugues", "pt br", "pt pt",
  "netflix", "prime video", "disney plus", "hbo max", "max", "apple tv",
  "paramount plus", "globoplay", "crunchyroll",
];

function stripTitleNoise(normalizedTitle: string, year?: number): string {
  let core = ` ${normalizedTitle} `;
  for (const phrase of TITLE_NOISE_PHRASES) {
    core = core.split(` ${phrase} `).join(" ");
  }
  if (year) core = core.split(` ${year} `).join(" ");
  return core.replace(/\s+/g, " ").trim();
}

function expectedTitles(identity: YoutubeTrailerIdentity): string[] {
  const raw = [identity.localizedTitle, identity.originalTitle, ...(identity.alternativeTitles || [])];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const title of raw) {
    const normalized = normalizeTrailerText(title);
    if (normalized.length >= 2 && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Casa o título do vídeo com a obra sem aceitar sequência vizinha:
 * removido o ruído (trailer/oficial/dublado/plataforma/ano), o núcleo
 * tem que ser exatamente um título conhecido — ou o título + temporada.
 */
export function youtubeTitleMatchesWork(
  videoTitle: string,
  identity: YoutubeTrailerIdentity
): { matchedTitle: string; seasonSpecific: boolean } | null {
  const normalized = normalizeTrailerText(videoTitle);
  if (!normalized) return null;
  const core = stripTitleNoise(normalized, identity.year);
  for (const expected of expectedTitles(identity)) {
    if (core === expected) return { matchedTitle: expected, seasonSpecific: false };
    const seasonMatch = core.match(new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (?:temporada|season|parte|part) \\d+$`));
    if (seasonMatch) return { matchedTitle: expected, seasonSpecific: true };
    // Segmento exato entre separadores ("Title | Trailer oficial | Netflix"
    // já cai no núcleo; isto cobre "Trailer oficial: Title" e afins).
    const segments = String(videoTitle || "").split(/[|•·\-–—:]/).map((s) => normalizeTrailerText(s));
    if (segments.includes(expected)) return { matchedTitle: expected, seasonSpecific: false };
  }
  return null;
}

function knownChannelFor(candidate: YoutubeSearchCandidate): KnownChannel | null {
  const handle = compact(candidate.channelHandle);
  if (!handle) return null;
  return KNOWN_CHANNELS.find((known) => known.handles.some((h) => compact(h) === handle)) || null;
}

function officialNameMatchesChannel(
  candidate: YoutubeSearchCandidate,
  identity: YoutubeTrailerIdentity
): boolean {
  if (!candidate.verified) return false;
  const channelCompact = compact(candidate.channelHandle || candidate.channelName);
  const channelName = normalizeTrailerText(candidate.channelName);
  if (!channelCompact) return false;
  for (const rawName of identity.officialNames || []) {
    const owner = normalizeTrailerText(rawName);
    const ownerCompact = compact(rawName);
    if (ownerCompact.length < 4) continue;
    if (channelCompact === ownerCompact) return true;
    const suffixes = ["brasil", "brazil", "portugal", "oficial", "official", "br", "pt"];
    if (suffixes.some((s) => channelCompact === `${ownerCompact}${s}` || channelCompact === `${s}${ownerCompact}`)) return true;
    // Empresa longa no início do handle verificado com sufixo oficial/
    // regional ("parisfilmesoficial"). Contenção solta aceitaria
    // impostor tipo "netflixbrasilfa" só por conter "netflix".
    if (ownerCompact.length >= 10 && channelCompact.startsWith(ownerCompact) &&
        suffixes.some((s) => channelCompact === `${ownerCompact}${s}`)) return true;
    const ownerTokens = owner.split(" ").filter((t) => t.length > 2);
    if (ownerTokens.length >= 2 && ownerTokens.every((t) => channelName.split(" ").includes(t))) return true;
  }
  return false;
}

function localeEvidence(
  candidate: YoutubeSearchCandidate,
  identity: YoutubeTrailerIdentity,
  known: KnownChannel | null,
  matchedTitle: string
): { locale: TrailerLocale; isDubbed: boolean; isSubtitled: boolean } | null {
  const title = normalizeTrailerText(candidate.title);
  const channel = `${normalizeTrailerText(candidate.channelName)} ${normalizeTrailerText(candidate.channelHandle)}`;
  const isDubbedBr = /\b(dublado|dublada)\b/.test(title);
  const isDubbedPt = /\b(dobrado|dobrada)\b/.test(title);
  const isSubtitled = /\b(legendado|legendada)\b/.test(title);

  let locale: TrailerLocale | null = known?.locale || null;
  if (!locale && /\b(brasil|brazil)\b/.test(channel)) locale = "pt-BR";
  if (!locale && /\bportugal\b/.test(channel)) locale = "pt-PT";
  if (isDubbedBr || /\bpt br\b/.test(title) || title.includes("portugues brasil")) locale = "pt-BR";
  if (isDubbedPt || /\bpt pt\b/.test(title) || title.includes("portugues portugal")) locale = "pt-PT";

  if (!locale) {
    const localized = normalizeTrailerText(identity.localizedTitle);
    const original = normalizeTrailerText(identity.originalTitle);
    const portuguesePhrase = /\b(trailer|teaser) oficial\b/.test(title) || isSubtitled || title.includes("portugues");
    // Título localizado distinto do original + frase em português:
    // é português, mas a região não está provada (pode ser PT-PT).
    if (portuguesePhrase && localized && localized !== original && matchedTitle === localized) {
      locale = "pt";
    } else if (portuguesePhrase && identity.originalLanguage === "pt") {
      const countries = (identity.originCountries || []).map((c) => String(c).toUpperCase());
      locale = countries.includes("BR") ? "pt-BR" : countries.includes("PT") ? "pt-PT" : "pt";
    } else if (isSubtitled) {
      locale = "pt";
    }
  }

  if (!locale) return null;
  return { locale, isDubbed: isDubbedBr || isDubbedPt, isSubtitled: !isDubbedBr && !isDubbedPt && isSubtitled };
}

export function selectOfficialPortugueseTrailers(
  candidates: YoutubeSearchCandidate[],
  identity: YoutubeTrailerIdentity
): OfficialPortugueseTrailer[] {
  const scored: Array<{ trailer: OfficialPortugueseTrailer; score: number[] }> = [];
  const seen = new Set<string>();

  for (const candidate of candidates || []) {
    if (!candidate || seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    const title = normalizeTrailerText(candidate.title);
    if (!/\b(trailer|teaser)\b/.test(title)) continue;
    if (REJECT_TITLE_WORDS.some((word) => title.includes(word))) continue;
    if (typeof candidate.durationSec === "number" &&
        (candidate.durationSec < 10 || candidate.durationSec > 420)) continue;

    const match = youtubeTitleMatchesWork(candidate.title, identity);
    if (!match) continue;

    const known = knownChannelFor(candidate);
    const ownerMatch = officialNameMatchesChannel(candidate, identity);
    // Canal oficial: handle conhecido OU verificado casando com
    // provedor/empresa/rede da obra. Verificado sozinho não basta.
    if (!known && !ownerMatch) continue;

    const evidence = localeEvidence(candidate, identity, known, match.matchedTitle);
    if (!evidence) continue;

    const type: "Trailer" | "Teaser" = /\btrailer\b/.test(title) ? "Trailer" : "Teaser";
    const localeTier = evidence.locale === "pt-BR" ? 4 : evidence.locale === "pt" ? 3.5 : 3;
    const knownOwnerMatch = known
      ? known.owners.some((owner) =>
          (identity.officialNames || []).some((name) => normalizeTrailerText(name) === normalizeTrailerText(owner)))
      : false;
    scored.push({
      trailer: {
        key: candidate.key,
        name: candidate.title,
        type,
        locale: evidence.locale,
        isDubbed: evidence.isDubbed,
        isSubtitled: evidence.isSubtitled,
        official: true,
        channelName: candidate.channelName,
        channelHandle: candidate.channelHandle,
      },
      score: [
        localeTier,
        evidence.isDubbed ? 2 : evidence.isSubtitled ? 1 : 0,
        type === "Trailer" ? 1 : 0,
        ownerMatch || knownOwnerMatch ? 1 : 0,
        candidate.verified ? 1 : 0,
        match.seasonSpecific ? 0 : 1,
      ],
    });
  }

  scored.sort((a, b) => {
    for (let i = 0; i < a.score.length; i++) {
      if (a.score[i] !== b.score[i]) return b.score[i] - a.score[i];
    }
    return 0;
  });
  return scored.map((entry) => entry.trailer);
}

export function buildYoutubeTrailerQueries(identity: YoutubeTrailerIdentity): string[] {
  const queries: string[] = [];
  const push = (query: string) => {
    const clean = query.replace(/\s+/g, " ").trim();
    if (clean && !queries.includes(clean)) queries.push(clean);
  };
  const localized = String(identity.localizedTitle || "").trim();
  const original = String(identity.originalTitle || "").trim();
  if (localized) push(`"${localized}" trailer oficial`);
  if (original && normalizeTrailerText(original) !== normalizeTrailerText(localized)) {
    push(`"${original}" trailer dublado`);
  }
  const alternative = (identity.alternativeTitles || [])
    .map((t) => String(t || "").trim())
    .find((t) => t && normalizeTrailerText(t) !== normalizeTrailerText(localized) &&
      normalizeTrailerText(t) !== normalizeTrailerText(original));
  if (alternative) push(`"${alternative}" trailer dublado`);
  if (localized) push(`"${localized}" teaser oficial`);
  return queries.slice(0, 3);
}

// --- Embed permitido? -------------------------------------------------
// A busca HTML não diz se o dono desativou a reprodução incorporada
// (playableInEmbed=false): o trailer entrava em 1º e o iframe mostrava
// "Vídeo indisponível". O oEmbed responde 401 nesse caso (404 p/
// removido/privado) e 200 quando o embed é permitido. Só 401/404
// descartam: rede/timeout/403/5xx é "não confirmado" e o candidato
// fica (transitório não é ausência) — o cliente ainda tem o fallback
// onError do player p/ pular se estiver bloqueado de verdade.
export type YoutubeEmbeddability = "embeddable" | "blocked" | "unknown";

const EMBEDDABLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BLOCKED_TTL_MS = 24 * 60 * 60 * 1000;
const EMBED_CACHE_MAX = 1000;
const embeddabilityCache = new Map<string, { value: YoutubeEmbeddability; expiresAt: number }>();

export async function checkYoutubeEmbeddable(
  key: string,
  fetchImpl: typeof fetch = fetch
): Promise<YoutubeEmbeddability> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(key)) return "blocked";
  const cached = embeddabilityCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (cached) embeddabilityCache.delete(key);

  let value: YoutubeEmbeddability = "unknown";
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${key}`)}&format=json`;
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(4000),
      headers: { accept: "application/json" },
    });
    if (response.ok) value = "embeddable";
    else if (response.status === 401 || response.status === 404) value = "blocked";
    // 403/429/5xx: pode ser bloqueio transitório do YouTube — unknown.
    try { await response.body?.cancel(); } catch { /* corpo já consumido */ }
  } catch {
    value = "unknown";
  }

  if (value !== "unknown") {
    if (embeddabilityCache.size >= EMBED_CACHE_MAX && !embeddabilityCache.has(key)) {
      embeddabilityCache.delete(embeddabilityCache.keys().next().value!);
    }
    embeddabilityCache.set(key, {
      value,
      expiresAt: Date.now() + (value === "embeddable" ? EMBEDDABLE_TTL_MS : BLOCKED_TTL_MS),
    });
  }
  return value;
}

const EMBED_CHECK_LIMIT = 10;

/**
 * Remove só os comprovadamente bloqueados entre os primeiros
 * candidatos (paralelo, com cache). Além do teto, o candidato segue
 * sem validação — o fallback onError do cliente cobre.
 */
export async function filterEmbeddableTrailers(
  trailers: OfficialPortugueseTrailer[],
  fetchImpl: typeof fetch = fetch
): Promise<OfficialPortugueseTrailer[]> {
  const checked = trailers.slice(0, EMBED_CHECK_LIMIT);
  const verdicts = await Promise.all(checked.map((t) => checkYoutubeEmbeddable(t.key, fetchImpl)));
  const blocked = new Set(checked.filter((_, i) => verdicts[i] === "blocked").map((t) => t.key));
  return trailers.filter((t) => !blocked.has(t.key));
}

export async function fetchOfficialPortugueseTrailers(
  identity: YoutubeTrailerIdentity,
  fetchImpl: typeof fetch = fetch
): Promise<{ results: OfficialPortugueseTrailer[]; transientFailure: boolean }> {
  const collected: YoutubeSearchCandidate[] = [];
  let transientFailure = false;

  for (const query of buildYoutubeTrailerQueries(identity)) {
    try {
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=pt-BR&gl=BR`;
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(8000),
        headers: {
          "Accept-Language": "pt-BR,pt;q=0.9",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      });
      if (!response.ok) {
        transientFailure = true;
        continue;
      }
      const { text, exceeded } = await readTextWithCap(response, 3 * 1024 * 1024, {
        timeoutMs: 8000,
        idleTimeoutMs: 5000,
      });
      if (exceeded || !text || !text.includes("ytInitialData")) {
        transientFailure = true;
        continue;
      }
      collected.push(...parseYoutubeSearchHtml(text));
    } catch {
      transientFailure = true;
      continue;
    }

    const selected = selectOfficialPortugueseTrailers(collected, identity);
    // PT-BR trailer achado encerra; PT-PT/teaser continua buscando
    // nas outras consultas por um PT-BR melhor. A validação de embed
    // entra ANTES de encerrar: PT-BR bloqueado não encerra a busca se
    // outra consulta pode trazer um PT-BR incorporável (o bloqueado
    // sai da lista; cache de embeddability evita revalidar).
    if (selected.some((t) => t.locale === "pt-BR" && t.type === "Trailer")) {
      const embeddable = await filterEmbeddableTrailers(selected, fetchImpl);
      if (embeddable.some((t) => t.locale === "pt-BR" && t.type === "Trailer")) {
        return { results: embeddable, transientFailure: false };
      }
    }
  }

  const results = await filterEmbeddableTrailers(
    selectOfficialPortugueseTrailers(collected, identity),
    fetchImpl
  );
  // Vazio só porque todos estavam bloqueados = ausência confirmada
  // (não transitório); vazio com falha de busca segue transitório.
  return { results, transientFailure: results.length === 0 && transientFailure };
}
