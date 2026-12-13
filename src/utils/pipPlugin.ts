import { registerPlugin } from '@capacitor/core';
import { createPlayingAggregator } from './playerShellState';

export const PiP = registerPlugin<any>('PiP');

// "Tocando" agregado por fonte: VOD e Live podem coexistir (um no mini
// enquanto o outro abre). Antes cada um escrevia o isVideoPlaying
// nativo direto e fechar/pausar um desligava o auto-PiP do outro.
// Só chama o nativo quando o agregado muda.
const playingAggregator = createPlayingAggregator();
let lastReportedAggregate: boolean | null = null;

export function reportPlaying(source: 'vod' | 'live', isPlaying: boolean): void {
  const aggregate = playingAggregator.set(source, isPlaying);
  if (aggregate === lastReportedAggregate) return;
  lastReportedAggregate = aggregate;
  PiP.setPlayingStatus({ isPlaying: aggregate }).catch(() => {});
}

/** Fonte desmontou/fechou: sai do agregado sem derrubar a outra. */
export function clearPlayingSource(source: 'vod' | 'live'): void {
  const aggregate = playingAggregator.clear(source);
  if (aggregate === lastReportedAggregate) return;
  lastReportedAggregate = aggregate;
  PiP.setPlayingStatus({ isPlaying: aggregate }).catch(() => {});
}
