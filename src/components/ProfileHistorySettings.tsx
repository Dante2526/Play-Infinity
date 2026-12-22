import React, { useEffect, useState } from "react";
import { Captions, Gauge, Mic, Play, SkipForward, Trash2, X, ArrowDownToLine, MonitorPlay } from "lucide-react";
import { getPlaybackHistory, removePlaybackItem, type PlaybackHistoryItem } from "../services/playbackHistory";
import { loadPlayerPrefs, updatePlayerPrefs, PLAYBACK_RATES, type PlayerPrefs } from "../utils/playerPrefs";
import { getOfflinePrefs, setOfflinePrefs, type OfflinePrefs } from "../services/smartDownloads";
import { isContinuousVoiceEnabledByDefault, setContinuousVoiceEnabled } from "../services/voicePermissionService";
import { loadLiveQualityPreference, saveLiveQualityPreference } from "../services/liveQuality";
import { subtitleSettingsPatch } from "../utils/subtitleSync";
import { isKidsSafe, type CatalogItem } from "../utils/mediaUtils";
import { getAllCatalogItems } from "../services/favorites";
import { isAllowedForKids } from "../services/profileScope";
import type { OnPlayHandler } from "../types";

/**
 * Painéis de "Histórico de Visualização" e "Configurações do
 * Aplicativo" do perfil. Antes os dois itens do menu eram becos sem
 * saída (sem onClick). Aqui tudo é real: histórico vem de
 * getPlaybackHistory (mesma fonte do Continue Assistindo) e cada
 * configuração grava na MESMA preferência que o player/motor já lê —
 * nada decorativo.
 */

function SettingToggle({ label, description, icon, checked, onChange }: {
  label: string;
  description: string;
  icon: React.ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="bg-black/30 border border-white/5 rounded-2xl p-4 flex items-center justify-between gap-4">
      <div className="flex items-center gap-3 min-w-0">
        <div className="p-2 rounded-xl bg-black/40 border border-white/5 shrink-0">{icon}</div>
        <div className="min-w-0">
          <span className="font-semibold text-neutral-200 block text-sm">{label}</span>
          <span className="text-xs text-neutral-400 block mt-0.5">{description}</span>
        </div>
      </div>
      <button
        type="button"
        onClick={() => onChange(!checked)}
        aria-label={`${checked ? "Desativar" : "Ativar"} ${label}`}
        aria-pressed={checked}
        className={`relative w-12 h-7 rounded-full transition-colors shrink-0 cursor-pointer ${checked ? "bg-orange-600" : "bg-neutral-700"}`}
      >
        <span className={`absolute top-0.5 left-0.5 w-6 h-6 bg-white rounded-full shadow transition-transform ${checked ? "translate-x-5" : "translate-x-0"}`} />
      </button>
    </div>
  );
}

function ChoiceRow<T extends string | number>({ label, description, icon, value, options, onChange }: {
  label: string;
  description: string;
  icon: React.ReactNode;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
}) {
  return (
    <div className="bg-black/30 border border-white/5 rounded-2xl p-4">
      <div className="flex items-center gap-3 mb-3">
        <div className="p-2 rounded-xl bg-black/40 border border-white/5 shrink-0">{icon}</div>
        <div>
          <span className="font-semibold text-neutral-200 block text-sm">{label}</span>
          <span className="text-xs text-neutral-400 block mt-0.5">{description}</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label={label}>
        {options.map((opt) => (
          <button
            key={String(opt.value)}
            type="button"
            aria-pressed={value === opt.value}
            onClick={() => onChange(opt.value)}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors cursor-pointer ${value === opt.value ? "bg-orange-600 text-white" : "bg-white/10 text-neutral-300 hover:bg-white/20"}`}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function AppSettingsPanel() {
  const [voice, setVoice] = useState<boolean>(() => isContinuousVoiceEnabledByDefault());
  const [player, setPlayer] = useState<PlayerPrefs>(() => loadPlayerPrefs());
  const [offline, setOffline] = useState<OfflinePrefs>(() => getOfflinePrefs());
  const [liveQuality, setLiveQuality] = useState<number | null>(() => loadLiveQualityPreference());

  useEffect(() => {
    const sync = () => setOffline(getOfflinePrefs());
    window.addEventListener("playinfinity:offline_prefs_updated", sync);
    return () => window.removeEventListener("playinfinity:offline_prefs_updated", sync);
  }, []);

  const patchPlayer = (patch: Partial<PlayerPrefs>) => setPlayer(updatePlayerPrefs(patch));
  const patchOffline = (patch: Partial<OfflinePrefs>) => setOffline(setOfflinePrefs(patch));

  return (
    <div className="space-y-3" aria-label="Configurações do Aplicativo">
      <SettingToggle
        label="Comando de voz no player"
        description={voice
          ? "Ativado — diga \"Infinity\" ou toque no microfone dentro do player (precisa da permissão do microfone)"
          : "Desativado — o player não escuta comandos de voz"}
        icon={<Mic className={`w-5 h-5 ${voice ? "text-orange-500" : "text-neutral-500"}`} />}
        checked={voice}
        onChange={(next) => { setContinuousVoiceEnabled(next); setVoice(next); }}
      />
      <SettingToggle
        label="Reproduzir próximo episódio automaticamente"
        description="Ao terminar um episódio, o próximo começa sozinho"
        icon={<Play className="w-5 h-5 text-orange-500" />}
        checked={player.autoplayNext}
        onChange={(next) => patchPlayer({ autoplayNext: next })}
      />
      <SettingToggle
        label="Pular abertura automaticamente"
        description="Pula abertura e recapitulação sozinho quando há marcador"
        icon={<SkipForward className="w-5 h-5 text-orange-500" />}
        checked={player.autoSkipIntro}
        onChange={(next) => patchPlayer({ autoSkipIntro: next })}
      />
      <SettingToggle
        label="Legendas ativadas"
        description={player.subtitleEnabled
          ? "Ativado — o player mostra legenda quando o título tem (tamanho e fundo ficam em Acessibilidade, acima)"
          : "Desativado — o player não liga legenda sozinho, nem em anime (dá pra ligar dentro do player)"}
        icon={<Captions className="w-5 h-5 text-orange-500" />}
        checked={player.subtitleEnabled}
        // Item 28: gravar só subtitleEnabled era inerte — sem
        // subtitleLanguage o player trata como default, não como
        // escolha. O patch carimba os dois (preservando a versão
        // preferida já escolhida no player).
        onChange={(next) => patchPlayer(subtitleSettingsPatch(next, player.subtitleLanguage))}
      />
      <ChoiceRow
        label="Velocidade padrão de reprodução"
        description="Vale ao abrir filmes e séries neste aparelho"
        icon={<Gauge className="w-5 h-5 text-orange-500" />}
        value={player.playbackRate}
        options={PLAYBACK_RATES.map((rate) => ({ value: rate as number, label: `${String(rate).replace(".", ",")}x` }))}
        onChange={(next) => patchPlayer({ playbackRate: next })}
      />
      <ChoiceRow
        label="Qualidade preferida da TV ao vivo"
        description="Teto de qualidade dos canais ao vivo; Automática se adapta à conexão"
        icon={<MonitorPlay className="w-5 h-5 text-orange-500" />}
        value={liveQuality ?? 0}
        options={[
          { value: 0, label: "Automática" },
          { value: 480, label: "480p" },
          { value: 720, label: "720p" },
          { value: 1080, label: "1080p" },
        ]}
        onChange={(next) => setLiveQuality(saveLiveQualityPreference(next === 0 ? null : next))}
      />
      <SettingToggle
        label="Download inteligente"
        description="Baixa o próximo episódio das séries que você já baixa, só no Wi-Fi (recurso do plano Plus)"
        icon={<ArrowDownToLine className="w-5 h-5 text-blue-400" />}
        checked={offline.smartNextEpisode}
        onChange={(next) => patchOffline({ smartNextEpisode: next })}
      />
      <SettingToggle
        label="Apagar download depois de assistir"
        description="Libera espaço removendo o arquivo de episódios já assistidos"
        icon={<Trash2 className="w-5 h-5 text-neutral-400" />}
        checked={offline.deleteWatchedDownloads}
        onChange={(next) => patchOffline({ deleteWatchedDownloads: next })}
      />
    </div>
  );
}

function historyToCatalogItem(item: PlaybackHistoryItem): CatalogItem {
  const type = item.type === "series" || item.mediaType === "series" ? "series" : "movie";
  return {
    id: Number(item.tmdbId || item.id) || 0,
    tmdbId: item.tmdbId || (Number(item.id) > 0 ? Number(item.id) : undefined),
    imdbId: item.imdbId,
    title: item.title,
    imageUrl: item.posterUrl || item.imageUrl || item.backdropUrl || "",
    posterUrl: item.posterUrl,
    backdropUrl: item.backdropUrl,
    type,
    genres: [],
    playerUrl: item.playerUrl,
    isAnime: item.isAnime,
  };
}

export function ViewingHistoryPanel({ kidsProfile, onItemClick, onPlay }: {
  kidsProfile: boolean;
  onItemClick?: (id: number, item?: CatalogItem) => void;
  onPlay?: OnPlayHandler;
}) {
  const [items, setItems] = useState<PlaybackHistoryItem[]>(() => getPlaybackHistory());

  useEffect(() => {
    const sync = () => setItems(getPlaybackHistory());
    window.addEventListener("playinfinity:history_updated", sync);
    return () => window.removeEventListener("playinfinity:history_updated", sync);
  }, []);

  const remove = (item: PlaybackHistoryItem) => {
    // Mesmo mecanismo do Continue Assistindo: tombstone do título,
    // sincroniza pra nuvem e não ressuscita em outro aparelho.
    removePlaybackItem(item.id, item.type === "series" || item.mediaType === "series" ? "series" : "movie", undefined, undefined, {
      tmdbId: item.tmdbId || (Number(item.id) > 0 ? Number(item.id) : undefined),
      imdbId: item.imdbId,
      title: item.title,
    });
    setItems(getPlaybackHistory());
  };

  // Perfil criança: histórico só mostra título com classificação
  // conhecida até 12 (decisão do dono 2026-12-16); o registro não é
  // apagado — volta a aparecer no perfil adulto.
  const kidsCatalogItems = kidsProfile ? getAllCatalogItems() : [];
  const visibleItems = kidsProfile
    ? items.filter((item) => {
        const type = item.type === "series" || item.mediaType === "series" ? "series" : "movie";
        const targetId = Number(item.tmdbId || item.id);
        const catalog = Number.isInteger(targetId) && targetId > 0
          ? kidsCatalogItems.find(
              (entry) => entry.type === type &&
                (entry.tmdbId === targetId || entry.id === targetId),
            )
          : undefined;
        return Boolean(catalog) && isAllowedForKids(catalog as any) && isKidsSafe(catalog as any);
      })
    : items;

  if (visibleItems.length === 0) {
    return (
      <div className="bg-black/30 border border-white/5 rounded-2xl p-6 text-center text-neutral-500">
        <p className="text-sm">Nada por aqui ainda — os títulos que você assistir aparecem nesta lista.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2" aria-label="Histórico de Visualização">
      {visibleItems.map((item) => {
        const catalog = historyToCatalogItem(item);
        const when = new Date(item.updatedAt).toLocaleDateString("pt-BR", { day: "2-digit", month: "short" });
        const epLabel = catalog.type === "series" && item.season && item.episode
          ? `T${item.season}:E${item.episode}${item.episodeTitle ? ` • ${item.episodeTitle}` : ""}`
          : catalog.type === "series" ? "Série" : "Filme";
        const progress = Math.max(0, Math.min(100, Math.round(item.progressPercent || 0)));
        return (
          <div key={`${catalog.type}:${item.id}`} className="bg-black/30 border border-white/5 rounded-2xl p-3 flex items-center gap-3">
            <button
              type="button"
              onClick={() => onItemClick?.(catalog.id, catalog)}
              className="flex items-center gap-3 flex-1 min-w-0 text-left cursor-pointer"
              aria-label={`Abrir ${item.title}`}
            >
              {catalog.imageUrl ? (
                <img src={catalog.imageUrl} alt="" loading="lazy" className="w-11 h-16 object-cover rounded-lg shrink-0 bg-neutral-800" />
              ) : (
                <span className="w-11 h-16 rounded-lg shrink-0 bg-neutral-800" />
              )}
              <span className="min-w-0 flex-1">
                <span className="font-semibold text-neutral-100 block text-sm truncate">{item.title}</span>
                <span className="text-xs text-neutral-400 block truncate">
                  {epLabel} • {when}{item.completed ? " • concluído" : progress > 0 ? ` • ${progress}% assistido` : ""}
                </span>
                {!item.completed && progress > 0 && (
                  <span className="block h-1 rounded-full bg-white/10 mt-2 overflow-hidden">
                    <span className="block h-full bg-orange-500" style={{ width: `${progress}%` }} />
                  </span>
                )}
              </span>
            </button>
            <button
              type="button"
              aria-label={`Continuar ${item.title}`}
              onClick={() => {
                // Perfil criança passa pela tela de detalhes (gate de
                // classificação), igual aos favoritos.
                if (kidsProfile) { onItemClick?.(catalog.id, catalog); return; }
                onPlay?.(
                  item.title,
                  item.playerUrl,
                  catalog.type,
                  item.tmdbId || Number(item.id),
                  item.imdbId,
                  item.season || 1,
                  item.episode || 1,
                  item.quality,
                  item.isCam,
                  undefined,
                  false,
                  item.imageUrl,
                  item.backdropUrl,
                  item.posterUrl,
                );
              }}
              className="w-10 h-10 rounded-full bg-orange-600 hover:bg-orange-500 text-white flex items-center justify-center shrink-0 cursor-pointer"
            >
              <Play className="w-4 h-4 fill-white ml-0.5" />
            </button>
            <button
              type="button"
              aria-label={`Remover ${item.title} do histórico`}
              onClick={() => remove(item)}
              className="w-10 h-10 rounded-full bg-white/5 hover:bg-white/10 text-neutral-400 hover:text-white flex items-center justify-center shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
