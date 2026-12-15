import { memo, useState } from "react";
import {
  normalizeCoverImageCandidates,
  pickCoverImage,
  type CoverImageCandidate,
} from "./coverBackdropHelpers";

// Fundo compartilhado das coberturas (ModalLoadingOverlay, SkinResumeCover
// e tela de erro final): imagem do conteúdo por cima de gradiente, com
// cadeia de fallback still → backdrop → poster → imagem do card. Se
// todas falharem (ou não houver imagem), sobra o gradiente colorido —
// nunca preto nu enquanto o vídeo não confirma reprodução.

interface CoverBackdropProps {
  imageUrls?: readonly CoverImageCandidate[];
  /** Compat: candidata única (entra no fim da cadeia). */
  imageUrl?: string;
}

export const CoverBackdrop = memo(function CoverBackdrop({
  imageUrls,
  imageUrl,
}: CoverBackdropProps) {
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(() => new Set());
  const candidates = normalizeCoverImageCandidates([...(imageUrls ?? []), imageUrl]);
  const current = pickCoverImage(candidates, failedUrls);

  return (
    <>
      {/* Base sempre presente: mesmo sem imagem, é gradiente — não preto. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-[radial-gradient(120%_90%_at_50%_0%,rgba(249,115,22,0.28),transparent_55%),radial-gradient(100%_80%_at_85%_100%,rgba(229,9,20,0.22),transparent_55%),linear-gradient(160deg,#262626_0%,#171717_55%,#0a0a0a_100%)]"
      />
      {current ? (
        <img
          key={current}
          src={current}
          alt=""
          aria-hidden="true"
          draggable={false}
          onError={() =>
            setFailedUrls((prev) => {
              if (prev.has(current)) return prev;
              const next = new Set(prev);
              next.add(current);
              return next;
            })
          }
          className="absolute inset-0 w-full h-full object-cover opacity-70"
        />
      ) : null}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/35 to-black/55"
      />
    </>
  );
});
