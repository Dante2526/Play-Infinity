import { registerPlugin } from '@capacitor/core';
import {
  createPlayingAggregator,
  decidePipOwner,
  getPlayerShellState,
  type PlayerSource,
} from './playerShellState';

export const PiP = registerPlugin<any>('PiP');
export type { PlayerSource };

// "Tocando" agregado por fonte: VOD e Live podem coexistir (um no mini
// enquanto o outro abre). Antes cada um escrevia o isVideoPlaying
// nativo direto e fechar/pausar um desligava o auto-PiP do outro.
// Só chama o nativo quando o agregado muda.
const playingAggregator = createPlayingAggregator();
const playingBySource: Record<PlayerSource, boolean> = { vod: false, live: false };
let lastReportedAggregate: boolean | null = null;

export function reportPlaying(source: PlayerSource, isPlaying: boolean): void {
  playingBySource[source] = Boolean(isPlaying);
  const aggregate = playingAggregator.set(source, isPlaying);
  if (aggregate === lastReportedAggregate) return;
  lastReportedAggregate = aggregate;
  PiP.setPlayingStatus({ isPlaying: aggregate }).catch(() => {});
}

/** Fonte desmontou/fechou: sai do agregado sem derrubar a outra. */
export function clearPlayingSource(source: PlayerSource): void {
  playingBySource[source] = false;
  const aggregate = playingAggregator.clear(source);
  if (aggregate === lastReportedAggregate) return;
  lastReportedAggregate = aggregate;
  PiP.setPlayingStatus({ isPlaying: aggregate }).catch(() => {});
}

// --- Dono do PiP nativo ---
// pipModeChanged/pipControlAction são broadcast: sem dono, o PiP de um
// player pausava/expandia o outro que estava no mini. Quem aperta o
// botão PiP reivindica (enterPiP); no auto-PiP (Home) o dono é
// inferido na entrada (decidePipOwner). A reivindicação limpa DEPOIS
// do dispatch do evento de saída (setTimeout 0): limpar síncrono no
// handler do dono faria o outro handler enxergar "sem dono" e reagir.
let claimedPipOwner: PlayerSource | null = null;
let pipLifecycleWired = false;

function wirePipLifecycle(): void {
  if (pipLifecycleWired || typeof window === 'undefined') return;
  pipLifecycleWired = true;
  window.addEventListener('pipModeChanged', (e: any) => {
    const isPiP = Boolean(e?.detail?.isPiP ?? e?.isPiP);
    if (isPiP) {
      if (!claimedPipOwner) claimedPipOwner = getPipOwner();
    } else {
      const ownerAtExit = claimedPipOwner;
      setTimeout(() => {
        if (claimedPipOwner === ownerAtExit) claimedPipOwner = null;
      }, 0);
    }
  });
}
wirePipLifecycle();

/** Dono atual do PiP (reivindicado ou inferido); null = ambíguo. */
export function getPipOwner(): PlayerSource | null {
  const shell = getPlayerShellState();
  return decidePipOwner({
    claimed: claimedPipOwner,
    vodPlaying: playingBySource.vod,
    livePlaying: playingBySource.live,
    vodMini: shell.playerMini,
    liveMini: shell.liveMini,
  });
}

/** Entra no PiP nativo reivindicando a posse p/ esta fonte. */
export function enterPiP(source: PlayerSource, isPlaying: boolean): Promise<void> {
  claimedPipOwner = source;
  return PiP.enter({ isPlaying }).catch((err: unknown) => {
    if (claimedPipOwner === source) claimedPipOwner = null;
    throw err;
  });
}

// --- Dono da MediaSession (global única) ---
// VOD e Live escrevem handlers/metadata na mesma navigator.mediaSession:
// desmontar um apagava os handlers do outro que seguia tocando. Só o
// dono atual limpa; quem escreve por último (mudança de play/pause ou
// título) vira o dono.
let mediaSessionOwner: PlayerSource | null = null;

export function claimMediaSession(source: PlayerSource): void {
  mediaSessionOwner = source;
}

/** true se esta fonte é a dona atual (pode limpar a MediaSession). */
export function isMediaSessionOwner(source: PlayerSource): boolean {
  return mediaSessionOwner === source;
}

export function releaseMediaSession(source: PlayerSource): void {
  if (mediaSessionOwner === source) mediaSessionOwner = null;
}
