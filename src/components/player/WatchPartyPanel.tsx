import { memo, useState } from "react";
import { useBackInterceptor } from "../../hooks/useBackInterceptor";
import { Check, Copy, Link2, LogOut, Users, X } from "lucide-react";
import type { WatchPartyUi } from "../../hooks/useWatchParty";

// UI mínima da watch party dentro do palco do player: pílula discreta
// + cartão pequeno (criar/entrar/copiar código e link/sair). Sem
// overlay de tela cheia, sem spinner e sem tela preta — o vídeo segue
// tocando atrás/ao redor enquanto a sala é criada ou acessada.

interface WatchPartyPanelProps {
  party: WatchPartyUi;
}

export const WatchPartyPanel = memo(function WatchPartyPanel({ party }: WatchPartyPanelProps) {
  const [open, setOpen] = useState(false);
  // Voltar fecha só o painel da sala, não o player.
  useBackInterceptor(open, () => setOpen(false));
  const [joinCode, setJoinCode] = useState("");
  const [copied, setCopied] = useState<"code" | "link" | null>(null);
  const inRoom = party.status === "host" || party.status === "guest";
  const busy = party.status === "busy";
  const participants = party.room?.participants ?? [];

  const copy = async (kind: "code" | "link", text: string | null) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      // Clipboard negado: o código continua visível/selecionável.
    }
  };

  return (
    <div
      className="absolute right-3 top-[max(0.75rem,env(safe-area-inset-top))] z-[75] flex flex-col items-end gap-2"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={inRoom ? "Watch party ativa" : "Assistir junto"}
        className="flex min-h-[36px] items-center gap-1.5 rounded-full border border-white/15 bg-black/70 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 cursor-pointer"
      >
        <Users className="h-4 w-4" aria-hidden="true" />
        {inRoom ? (
          <>
            <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
            <span>{participants.length || 1}</span>
          </>
        ) : (
          <span className="hidden sm:inline">Assistir junto</span>
        )}
      </button>

      {open && (
        <div
          role="region"
          aria-label="Assistir junto"
          className="w-72 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-white/15 bg-neutral-950 p-3.5 text-white shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-sm font-bold">Assistir junto</p>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Fechar painel da sala"
              className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-full text-neutral-400 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {!inRoom && (
            <>
              <p className="mb-3 text-xs leading-relaxed text-neutral-300">
                Crie uma sala e compartilhe o código: quem entrar assiste ao mesmo
                título, no seu ritmo — você controla play, pausa e episódio.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void party.create()}
                className="mb-3 w-full rounded-xl bg-orange-600 px-3 py-2.5 text-sm font-bold text-white transition-colors hover:bg-orange-500 disabled:cursor-wait disabled:opacity-60 cursor-pointer"
              >
                {busy ? "Criando sala…" : "Criar sala"}
              </button>
              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-neutral-400" htmlFor="watch-party-code">
                Entrar com código
              </label>
              <div className="flex gap-2">
                <input
                  id="watch-party-code"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter" && !busy) void party.join(joinCode);
                  }}
                  placeholder="XXXX-XXXX-XXXX"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/5 px-3 py-2.5 font-mono text-sm tracking-widest text-white placeholder:text-neutral-500 focus:border-orange-400 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={busy || !joinCode.trim()}
                  onClick={() => void party.join(joinCode)}
                  className="rounded-xl bg-white/10 px-3.5 py-2.5 text-sm font-bold text-white transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                >
                  {busy ? "Entrando…" : "Entrar"}
                </button>
              </div>
            </>
          )}

          {inRoom && party.code && (
            <>
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-neutral-400">
                {party.role === "host" ? "Sua sala — você controla" : "Sincronizado com o anfitrião"}
              </p>
              <p className="mb-2 select-all font-mono text-xl font-black tracking-[0.18em] text-white">
                {party.code}
              </p>
              <div className="mb-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => void copy("code", party.code)}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 py-2 text-xs font-bold text-white transition-colors hover:bg-white/20 cursor-pointer"
                >
                  {copied === "code" ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                  {copied === "code" ? "Copiado" : "Copiar código"}
                </button>
                {party.link && (
                  <button
                    type="button"
                    onClick={() => void copy("link", party.link)}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 py-2 text-xs font-bold text-white transition-colors hover:bg-white/20 cursor-pointer"
                  >
                    {copied === "link" ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Link2 className="h-3.5 w-3.5" aria-hidden="true" />}
                    {copied === "link" ? "Copiado" : "Copiar link"}
                  </button>
                )}
              </div>
              {participants.length > 0 && (
                <ul className="mb-3 space-y-1" aria-label="Participantes da sala">
                  {participants.map((participant) => (
                    <li key={participant.uid} className="flex items-center gap-2 text-xs text-neutral-200">
                      <span className={`h-1.5 w-1.5 rounded-full ${participant.role === "host" ? "bg-orange-400" : "bg-emerald-400"}`} aria-hidden="true" />
                      <span className="truncate">{participant.name}</span>
                      {participant.role === "host" && (
                        <span className="rounded bg-orange-600/20 px-1 py-px text-[9px] font-bold uppercase tracking-wider text-orange-300">
                          Anfitrião
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                onClick={() => void party.leave()}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-white/5 px-3 py-2 text-xs font-semibold text-neutral-200 transition-colors hover:bg-white/10 cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                {party.role === "host" ? "Encerrar sala" : "Sair da sala"}
              </button>
            </>
          )}

          {party.notice && (
            <p className="mt-2 text-xs leading-relaxed text-amber-200" role="status">
              {party.notice}
            </p>
          )}
          {party.error && (
            <p className="mt-2 text-xs leading-relaxed text-red-300" role="alert">
              {party.error}
            </p>
          )}
        </div>
      )}
    </div>
  );
});
