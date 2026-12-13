import fs from "fs";
import path from "path";
import { getAdminMessaging, getAdminDb } from "../firebaseAdmin";
import { buildPushPayload } from "./pushPayload";
import { selectNewEpisodeRecipients } from "./newEpisodeAudience";
import { readCatalogOverlay, atomicWriteJsonSync, type OverlayEpisode } from "./catalogueSync";

const DATA_DIR = path.join(process.cwd(), "data");
const CATALOG_PATH = path.join(DATA_DIR, "encontrei-catalog.json");
const PUBLIC_CATALOG_PATH = path.join(process.cwd(), "public", "data", "encontrei-catalog.json");
const STATE_PATH = path.join(DATA_DIR, "catalog-state.json");

interface CatalogEpisode {
  episode_id?: number;
  serie_id?: number;
  season?: number;
  episode?: number;
  tmdb_id?: number;
  audio?: string;
  [key: string]: any;
}

interface CatalogSeries {
  serie_id?: number;
  slug?: string;
  [key: string]: any;
}

interface CatalogData {
  movies?: any[];
  series?: CatalogSeries[];
  episodes?: CatalogEpisode[];
}

/**
 * Deriva um nome legível da série a partir do slug do catálogo.
 * Ex: "presidente-curtis-dublado" -> "Presidente Curtis"
 */
function prettySeriesNameFromSlug(slug: string): string {
  const cleaned = String(slug || "")
    .replace(/-(dublado|legendado|nacional)$/i, "")
    .replace(/-/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Contagem de episódios por tmdb_id do catálogo base + overlay runtime do
 * sync (episódios descobertos/verificados fora do snapshot). Overlay só
 * soma episódio que o base ainda não tem — sem dupla contagem quando o
 * snapshot oficial alcança a descoberta. Pura/testável.
 */
export function countEpisodesWithOverlay(
  episodes: CatalogEpisode[],
  overlayEpisodes: OverlayEpisode[],
): { counts: Record<string, number>; tmdbToSerieId: Map<number, number> } {
  const counts: Record<string, number> = {};
  const tmdbToSerieId = new Map<number, number>();
  const seen = new Set<string>();
  for (const ep of episodes) {
    if (typeof ep.tmdb_id === "number" && ep.tmdb_id > 0) {
      counts[ep.tmdb_id] = (counts[ep.tmdb_id] || 0) + 1;
      seen.add(`${ep.tmdb_id}:${ep.season}:${ep.episode}`);
      if (!tmdbToSerieId.has(ep.tmdb_id) && typeof ep.serie_id === "number") {
        tmdbToSerieId.set(ep.tmdb_id, ep.serie_id);
      }
    }
  }
  for (const ep of overlayEpisodes || []) {
    const key = `${ep.tmdb_id}:${ep.season}:${ep.episode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts[ep.tmdb_id] = (counts[ep.tmdb_id] || 0) + 1;
    if (!tmdbToSerieId.has(ep.tmdb_id) && typeof ep.serie_id === "number") {
      tmdbToSerieId.set(ep.tmdb_id, ep.serie_id);
    }
  }
  return { counts, tmdbToSerieId };
}

export function startCatalogWatcher() {
  console.log("[CatalogWatcher] Iniciando serviço de monitoramento automático de novos episódios...");
  
  // Roda a cada 60 minutos
  setInterval(() => {
    checkCatalogUpdates();
  }, 60 * 60 * 1000);

  // Roda também na inicialização
  setTimeout(() => checkCatalogUpdates(), 10000); // 10s após boot
}

async function checkCatalogUpdates() {
  try {
    const activeCatalogPath = fs.existsSync(CATALOG_PATH) ? CATALOG_PATH : PUBLIC_CATALOG_PATH;
    const overlay = readCatalogOverlay();

    if (!fs.existsSync(activeCatalogPath) && overlay.episodes.length === 0) {
      console.warn("[CatalogWatcher] Arquivo encontrei-catalog.json não encontrado.");
      return;
    }

    const catalogData: CatalogData = fs.existsSync(activeCatalogPath)
      ? JSON.parse(fs.readFileSync(activeCatalogPath, "utf-8"))
      : { episodes: [], series: [] };

    // IMPORTANTE: contagem por tmdb_id — mesmo espaço de IDs usado no array "favoritos"
    // dos usuários no Firestore. (A versão anterior lia um campo `seriesId` inexistente,
    // o que fazia o watcher nunca detectar nenhuma atualização.)
    // Base + overlay runtime do sync: episódio novo descoberto/verificado
    // pelo sync conta como novidade real, sem esperar snapshot novo.
    const { counts: currentCounts, tmdbToSerieId } = countEpisodesWithOverlay(
      catalogData.episodes || [],
      overlay.episodes,
    );

    // Ler estado antigo
    let previousCounts: Record<string, number> = {};
    if (fs.existsSync(STATE_PATH)) {
      try {
        previousCounts = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
      } catch {
        previousCounts = {}; // estado corrompido: recomeça baseline sem disparar push
      }
    }

    // Guarda anti-catástrofe: catálogo que encolhe >50% de uma vez é
    // arquivo quebrado/trocado, não remoção real — mantém baseline e não
    // anuncia nada (senão o próximo arquivo bom viraria flood de push).
    const totalOf = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
    const previousTotal = totalOf(previousCounts);
    if (previousTotal > 1000 && totalOf(currentCounts) < previousTotal * 0.5) {
      console.warn(`[CatalogWatcher] Catálogo encolheu demais (${previousTotal} -> ${totalOf(currentCounts)} eps) — mantendo baseline, sem push.`);
      return;
    }

    // Comparar e descobrir séries atualizadas
    const updatedTmdbIds: number[] = [];

    for (const tmdbIdStr of Object.keys(currentCounts)) {
      const current = currentCounts[tmdbIdStr];
      const previous = previousCounts[tmdbIdStr] || 0;

      // previous > 0 evita floodar push na primeira vez que a série é adicionada
      if (current > previous && previous > 0) {
        updatedTmdbIds.push(parseInt(tmdbIdStr, 10));
      }
    }

    if (updatedTmdbIds.length > 0) {
      console.log(`[CatalogWatcher] Detectados novos episódios para ${updatedTmdbIds.length} séries (TMDB: ${updatedTmdbIds.join(", ")}). Disparando Push...`);
      await sendNotificationsForUpdatedSeries(updatedTmdbIds, catalogData, tmdbToSerieId);
    }

    // Salvar o novo estado (atômico: outro worker nunca lê parcial)
    atomicWriteJsonSync(STATE_PATH, currentCounts);

  } catch (error) {
    console.error("[CatalogWatcher] Erro ao checar catálogo:", error);
  }
}

async function sendNotificationsForUpdatedSeries(
  updatedTmdbIds: number[],
  catalogData: CatalogData,
  tmdbToSerieId: Map<number, number>
) {
  const db = getAdminDb();
  const messaging = getAdminMessaging();

  if (!db || !messaging) {
    console.warn("[CatalogWatcher] Firebase Admin indisponível: push de novos episódios pulado.");
    return;
  }

  // Mapa serie_id -> nome legível da série (via slug do catálogo)
  const seriesNameBySerieId = new Map<number, string>();
  for (const s of catalogData.series || []) {
    if (typeof s.serie_id === "number" && s.slug) {
      seriesNameBySerieId.set(s.serie_id, prettySeriesNameFromSlug(s.slug));
    }
  }

  for (const tmdbId of updatedTmdbIds) {
    try {
      // 1. Resolver o nome da série para o texto da notificação
      const serieId = tmdbToSerieId.get(tmdbId);
      const seriesName = serieId ? (seriesNameBySerieId.get(serieId) || "") : "";
      const seriesLabel = seriesName || "sua série favorita";

      // 2. Audiência DIRECIONADA (item 8), nunca broadcast: quem
      // favorita (array legado "favoritos") OU assiste a série
      // (array "seriesAssistindo", gravado pelo cliente a partir do
      // histórico/assistidos; ausente em cliente antigo = só
      // favoritos, como antes). Duas consultas indexadas, sem
      // varrer a coleção.
      const [favSnapshot, watchingSnapshot] = await Promise.all([
        db.collection("usuarios").where("favoritos", "array-contains", tmdbId).get(),
        db.collection("usuarios").where("seriesAssistindo", "array-contains", tmdbId).get(),
      ]);

      const candidateDocs: Array<{ id: string; data: any }> = [];
      favSnapshot.forEach((docSnap: any) => candidateDocs.push({ id: docSnap.id, data: docSnap.data() }));
      watchingSnapshot.forEach((docSnap: any) => candidateDocs.push({ id: docSnap.id, data: docSnap.data() }));
      if (candidateDocs.length === 0) continue;

      // 3. Seleção final confere cada doc (assiste/favorita de fato +
      // preferência ligada), deduplica usuário/token. Contadores
      // agregados para log — nenhum dado pessoal.
      const recipients = selectNewEpisodeRecipients(candidateDocs, tmdbId);
      const uniqueTokens = recipients.tokens;
      if (uniqueTokens.length === 0) {
        console.log(`[CatalogWatcher] Sem destinatários p/ TMDB ${tmdbId} (pref desligada: ${recipients.skippedByPref}, não assiste: ${recipients.skippedNotWatching}).`);
        continue;
      }

      const title = `Novo Episódio! 🍿`;
      const body = seriesName
        ? `Novo episódio de "${seriesName}" acaba de ficar disponível. Vem assistir no Play Infinity!`
        : `Acabou de sair um episódio inédito de uma série que você acompanha. Vem assistir!`;

      // 4. Enviar PUSH em lotes de 500 (limite do sendEachForMulticast),
      // reaproveitando o payload/canal existentes (sem custo novo).
      for (let i = 0; i < uniqueTokens.length; i += 500) {
        const chunk = uniqueTokens.slice(i, i + 500);
        await messaging.sendEachForMulticast(
          buildPushPayload(title, body, chunk, {
            type: "new_episode",
            tmdbId: String(tmdbId),
          }) as any
        );
      }
      console.log(`[CatalogWatcher] Push direcionado: ${recipients.eligibleUsers} usuários/${uniqueTokens.length} dispositivos (TMDB ID: ${tmdbId}, Série: ${seriesLabel}; pref desligada: ${recipients.skippedByPref}).`);

    } catch (err) {
      console.error(`[CatalogWatcher] Erro ao notificar série TMDB ${tmdbId}:`, err);
    }
  }
}
