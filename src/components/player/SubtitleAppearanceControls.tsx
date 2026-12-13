import React, { useState } from "react";
import {
  loadSubtitleAppearance,
  saveSubtitleAppearance,
  subtitleAppearanceStyle,
  type SubtitleAppearance,
  type SubtitleBackground,
  type SubtitleFontSize,
} from "../../utils/subtitleAppearance";
import { PLAYER_FOCUS_RING, PLAYER_REDUCED_MOTION } from "./playerUi";

// Personalização da legenda: tamanho + fundo, persistente.
// Sem props, é autônomo (lê/salva localStorage e avisa via evento — a
// skin escuta com useSubtitleAppearance). Com value/onChange vira
// controlado e quem chama persiste (saveSubtitleAppearance).

interface SubtitleAppearanceControlsProps {
  value?: SubtitleAppearance;
  onChange?: (prefs: SubtitleAppearance) => void;
}

const SIZE_OPTIONS: Array<{ value: SubtitleFontSize; label: string; aria: string }> = [
  { value: "small", label: "P", aria: "Legenda pequena" },
  { value: "medium", label: "M", aria: "Legenda média" },
  { value: "large", label: "G", aria: "Legenda grande" },
  { value: "xlarge", label: "GG", aria: "Legenda extra grande" },
  { value: "xxlarge", label: "GGG", aria: "Legenda bem grande" },
];

const BACKGROUND_OPTIONS: Array<{ value: SubtitleBackground; label: string }> = [
  { value: "none", label: "Sem fundo" },
  { value: "translucent", label: "Translúcido" },
  { value: "solid", label: "Sólido" },
];

const optionClass = (selected: boolean) =>
  `flex-1 min-h-[44px] px-2 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${PLAYER_REDUCED_MOTION} ${PLAYER_FOCUS_RING} ${
    selected
      ? "bg-emerald-500/15 border-emerald-500/50 text-emerald-300"
      : "bg-white/5 hover:bg-white/10 border-white/10 text-neutral-300"
  }`;

export const SubtitleAppearanceControls = React.memo(function SubtitleAppearanceControls({
  value,
  onChange,
}: SubtitleAppearanceControlsProps) {
  const [internal, setInternal] = useState<SubtitleAppearance>(() => loadSubtitleAppearance());
  const prefs = value ?? internal;

  const update = (patch: Partial<SubtitleAppearance>) => {
    const next = { ...prefs, ...patch };
    if (onChange) onChange(next);
    else setInternal(saveSubtitleAppearance(next));
  };

  return (
    <div className="space-y-2.5">
      <p className="text-[10px] text-neutral-400 font-medium uppercase tracking-wide">
        Aparência da legenda
      </p>

      <div role="group" aria-label="Tamanho da legenda" className="flex gap-1.5">
        {SIZE_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            aria-label={opt.aria}
            aria-pressed={prefs.fontSize === opt.value}
            onClick={() => update({ fontSize: opt.value })}
            className={optionClass(prefs.fontSize === opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      <div role="group" aria-label="Fundo da legenda" className="flex gap-1.5">
        {BACKGROUND_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            aria-pressed={prefs.background === opt.value}
            onClick={() => update({ background: opt.value })}
            className={optionClass(prefs.background === opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Amostra ao vivo do resultado sobre fundo de vídeo simulado */}
      <div
        aria-hidden="true"
        className="rounded-lg bg-gradient-to-br from-neutral-700 via-neutral-900 to-black px-3 py-2.5 text-center overflow-hidden"
      >
        <span
          style={{
            ...subtitleAppearanceStyle(prefs),
            fontSize: { small: 12, medium: 14, large: 17, xlarge: 20, xxlarge: 24 }[prefs.fontSize],
          }}
        >
          Exemplo de legenda
        </span>
      </div>
    </div>
  );
});
