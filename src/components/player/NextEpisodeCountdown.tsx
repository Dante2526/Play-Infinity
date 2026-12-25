import React, { useEffect, useRef, useState } from "react";
import { Play, X } from "lucide-react";
import { PLAYER_FOCUS_RING, PLAYER_REDUCED_MOTION } from "./playerUi";

// Countdown cancelável de autoplay do próximo episódio/filme.
// Reutilizável: quem monta decide quando mostrar; ao zerar chama
// onComplete uma única vez. "Cancelar" para a contagem (e some) sem
// fechar o card pai — onCancel avisa a integração. Pausar via prop
// `paused` congela o relógio (ex.: usuário abriu um modal por cima).

interface NextEpisodeCountdownProps {
  /** Segundos até o autoplay. Padrão 10. <=0 completa na montagem. */
  durationSeconds?: number;
  onComplete: () => void;
  onCancel?: () => void;
  /** Se presente, mostra "Assistir agora" (completa já, uma vez). */
  onPlayNow?: () => void;
  paused?: boolean;
  /** Ex.: "Próximo episódio em" — o número entra depois. */
  label?: string;
  className?: string;
}

export const NextEpisodeCountdown = React.memo(function NextEpisodeCountdown({
  durationSeconds = 10,
  onComplete,
  onCancel,
  onPlayNow,
  paused = false,
  label = "Reproduzindo automaticamente em",
  className = "",
}: NextEpisodeCountdownProps) {
  const total = Math.max(0, durationSeconds);
  const [remainingMs, setRemainingMs] = useState(total * 1000);
  const [cancelled, setCancelled] = useState(false);
  const doneRef = useRef(false);
  // Total novo não herda restante/cancelado da conta velha. Ajuste de
  // estado durante o render comparando com o ESTADO anterior (padrão
  // React), nunca mutando ref no render: no StrictMode o render é
  // duplo/descartável e a mutação do ref sobrevivia sem o reset de
  // estado. Identidade nova com o MESMO total (outro episódio, mesmos
  // 10s) quem separa é a `key` de quem monta (NextEpisodePrompt).
  const [prevTotal, setPrevTotal] = useState(total);
  if (prevTotal !== total) {
    setPrevTotal(total);
    setRemainingMs(total * 1000);
    setCancelled(false);
  }
  // doneRef zera no efeito (pós-commit), só quando o total de fato
  // mudou desde o último efeito — o remount de efeitos do StrictMode
  // não rearma uma conta já completada.
  const effectTotalRef = useRef(total);
  useEffect(() => {
    if (effectTotalRef.current !== total) {
      effectTotalRef.current = total;
      doneRef.current = false;
    }
  }, [total]);
  const callbacksRef = useRef({ onComplete, onPlayNow });
  useEffect(() => {
    callbacksRef.current = { onComplete, onPlayNow };
  }, [onComplete, onPlayNow]);

  const finish = (playNow: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    if (playNow && callbacksRef.current.onPlayNow) callbacksRef.current.onPlayNow();
    else callbacksRef.current.onComplete();
  };

  useEffect(() => {
    if (cancelled || paused || doneRef.current) return;
    if (total <= 0) {
      finish(false);
      return;
    }
    const deadline = Date.now() + remainingMs;
    const tick = () => {
      const left = Math.max(0, deadline - Date.now());
      setRemainingMs(left);
      if (left <= 0) finish(false);
    };
    const id = setInterval(tick, 200);
    return () => clearInterval(id);
    // remainingMs fora das deps de propósito: o deadline é recalculado
    // só ao montar/despausar, a partir do restante congelado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cancelled, paused, total]);

  if (cancelled) return null;

  const secondsLeft = Math.ceil(remainingMs / 1000);
  const percent = total > 0 ? Math.min(100, Math.max(0, (remainingMs / (total * 1000)) * 100)) : 0;

  return (
    <div className={`space-y-2 ${className}`}>
      <div className="flex items-center justify-between gap-2">
        <p aria-live="polite" className="text-xs font-semibold text-neutral-200">
          {label}{" "}
          <span className="tabular-nums font-black text-white">
            {secondsLeft}s
          </span>
        </p>
        <div className="flex items-center gap-1.5 shrink-0">
          {onPlayNow && (
            <button
              type="button"
              onClick={() => finish(true)}
              aria-label="Assistir agora, sem esperar a contagem"
              className={`min-h-[44px] px-3 rounded-xl bg-white text-black text-xs font-extrabold flex items-center gap-1.5 cursor-pointer hover:bg-neutral-200 active:scale-95 transition-all ${PLAYER_REDUCED_MOTION} ${PLAYER_FOCUS_RING}`}
            >
              <Play className="w-3.5 h-3.5 fill-black" aria-hidden="true" />
              Agora
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setCancelled(true);
              onCancel?.();
            }}
            aria-label="Cancelar reprodução automática"
            className={`min-h-[44px] min-w-[44px] px-3 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-all ${PLAYER_REDUCED_MOTION} ${PLAYER_FOCUS_RING}`}
          >
            <X className="w-4 h-4" aria-hidden="true" />
            Cancelar
          </button>
        </div>
      </div>
      <div
        role="progressbar"
        aria-label="Tempo restante para o próximo episódio"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={secondsLeft}
        className="h-1 w-full rounded-full bg-white/15 overflow-hidden"
      >
        <div
          className={`h-full bg-orange-500 rounded-full transition-[width] duration-200 ease-linear ${PLAYER_REDUCED_MOTION}`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
});
