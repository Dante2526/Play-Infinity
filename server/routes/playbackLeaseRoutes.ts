import { Router } from "express";
import { handlePlaybackLeaseRequest } from "../services/playbackLeases";

/**
 * Rotas do limite de telas simultâneas (ver services/playbackLeases):
 * acquire antes de reproduzir (VOD streaming/Live/cast Detalhes),
 * heartbeat 25s enquanto o player está aberto, release ao fechar e
 * takeover explícito ("Assistir aqui" encerra o outro aparelho).
 * Todas exigem Bearer Firebase; erro nosso é fail-open no serviço.
 */
export const playbackLeaseRouter = Router();

playbackLeaseRouter.post("/api/playback-lease/acquire", (req, res) => {
  void handlePlaybackLeaseRequest("acquire", req, res);
});
playbackLeaseRouter.post("/api/playback-lease/heartbeat", (req, res) => {
  void handlePlaybackLeaseRequest("heartbeat", req, res);
});
playbackLeaseRouter.post("/api/playback-lease/release", (req, res) => {
  void handlePlaybackLeaseRequest("release", req, res);
});
playbackLeaseRouter.post("/api/playback-lease/takeover", (req, res) => {
  void handlePlaybackLeaseRequest("takeover", req, res);
});
