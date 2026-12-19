import React from "react";
import { createPortal } from "react-dom";
import { Clapperboard, X } from "lucide-react";
import {
  camNoticeSessionKey,
  hasSeenCamNotice,
  markCamNoticeSeen,
} from "../utils/camQuality";

/**
 * Aviso de qualidade cinema (CAM): explica em linguagem simples que o
 * filme ainda está no cinema, não lançou em streaming e imagem/som
 * podem não ser bons. Não bloqueia: "Assistir mesmo assim" fecha e a
 * reprodução segue. Uma vez por título por sessão (detalhes e play
 * direto compartilham a mesma chave).
 */
export function CamQualityNotice({
  title,
  mediaType,
  tmdbId,
  variant = "modal",
  onDismiss,
}: {
  title?: string;
  mediaType?: string | null;
  tmdbId?: number | null;
  /** modal = sobre o player/detalhes; inline = card na página. */
  variant?: "modal" | "inline";
  onDismiss?: () => void;
}) {
  const key = camNoticeSessionKey(mediaType, tmdbId, title);
  const [visible, setVisible] = React.useState(() => !hasSeenCamNotice(key));

  React.useEffect(() => {
    setVisible(!hasSeenCamNotice(key));
  }, [key]);

  if (!visible) return null;

  const dismiss = () => {
    markCamNoticeSeen(key);
    setVisible(false);
    onDismiss?.();
  };

  const card = (
    <div
      role="dialog"
      aria-modal={variant === "modal" ? true : undefined}
      aria-label="Aviso de qualidade de cinema"
      className="relative w-full max-w-md rounded-3xl border border-amber-500/40 bg-neutral-950/95 p-5 sm:p-6 shadow-2xl backdrop-blur-xl pi-site-card-in"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={dismiss}
        aria-label="Fechar aviso"
        className="absolute top-3 right-3 w-9 h-9 flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer"
      >
        <X className="w-4 h-4" />
      </button>
      <div className="flex items-start gap-3 pr-8">
        <span className="shrink-0 w-11 h-11 rounded-2xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center">
          <Clapperboard className="w-5 h-5 text-amber-400" />
        </span>
        <div>
          <p className="text-[10px] font-black uppercase tracking-widest text-amber-400">
            CAM • Imagem de cinema
          </p>
          <h2 className="text-lg font-black text-white leading-tight mt-0.5">
            Este filme ainda está no cinema
          </h2>
        </div>
      </div>
      <p className="mt-3 text-sm leading-relaxed text-neutral-300">
        Ele ainda não foi lançado em nenhuma plataforma de streaming — nem aqui,
        nem nas outras. Por isso, a qualidade da imagem e do som pode não ser
        tão boa quanto a de um filme já lançado. Quando sair em streaming, a
        qualidade melhora automaticamente.
      </p>
      <button
        type="button"
        onClick={dismiss}
        autoFocus={variant === "modal"}
        className="mt-4 w-full py-3 rounded-full bg-amber-500 hover:bg-amber-400 text-black font-black text-sm transition-colors cursor-pointer active:scale-[0.98]"
      >
        Entendi, assistir mesmo assim
      </button>
    </div>
  );

  if (variant === "inline") return card;

  return createPortal(
    <div
      className="fixed inset-0 z-[100001] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
      onClick={dismiss}
    >
      {card}
    </div>,
    document.body,
  );
}
