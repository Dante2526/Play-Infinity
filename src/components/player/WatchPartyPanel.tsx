import { memo, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useBackInterceptor } from "../../hooks/useBackInterceptor";
import { Check, Copy, Link2, LogOut, MessageCircle, Send, Users, X } from "lucide-react";
import { WATCH_PARTY_CHAT_MAX_CHARS } from "../../services/watchPartyLogic";
import type { WatchPartyUi } from "../../hooks/useWatchParty";

// UI mínima da watch party dentro do palco do player: botão integrado
// à fileira superior da skin (mesma linha/tamanho de AJUSTAR/PiP/voz/
// fullscreen/X) + cartão pequeno abaixo da barra (criar/entrar/copiar
// código e link/chat/sair). Sem overlay de tela cheia, sem spinner e
// sem tela preta — o vídeo segue tocando atrás/ao redor enquanto a
// sala é criada ou acessada. O estado visual (aberto/aba/não lidas/
// toast) vive num hook compartilhado: o botão mora na SkinTopBar e o
// painel/toast continuam overlay do modal, sem sobrepor o X.

export interface WatchPartyPanelUiState {
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  tab: "room" | "chat";
  setTab: Dispatch<SetStateAction<"room" | "chat">>;
  unread: number;
  toast: { id: string; name: string; text: string } | null;
  chatVisible: boolean;
}

export function useWatchPartyPanelUi(party: WatchPartyUi): WatchPartyPanelUiState {
  const [open, setOpen] = useState(false);
  // Voltar fecha só o painel da sala, não o player.
  useBackInterceptor(open, () => setOpen(false));
  const [tab, setTab] = useState<"room" | "chat">("room");
  const [unread, setUnread] = useState(0);
  const [toast, setToast] = useState<{ id: string; name: string; text: string } | null>(null);
  const seenMessageIdsRef = useRef<Set<string> | null>(null);
  const chatVisible = open && tab === "chat";

  // Mensagem nova de outra pessoa: badge na pílula + toast curto sobre
  // o vídeo (canto superior, longe de legenda/controles) quando o chat
  // não está visível. Histórico inicial não vira toast/badge.
  // Baseline do histórico: só vale depois de estar numa sala E saber
  // quem sou eu — antes disso (montagem com messages=[], snapshot
  // antes do selfUid), tudo que existe é histórico, nunca "não lida".
  const inRoom = party.status === "host" || party.status === "guest";
  const baselineReadyRef = useRef(false);
  const baselineCodeRef = useRef<string | null>(null);
  const awaitingFirstSnapshotRef = useRef(true);
  useEffect(() => {
    if (!inRoom || !party.selfUid || !party.chatLoaded) {
      baselineReadyRef.current = false;
      awaitingFirstSnapshotRef.current = true;
      seenMessageIdsRef.current = new Set(party.messages.map((m) => m.id));
      return;
    }
    if (baselineCodeRef.current !== party.code) {
      baselineCodeRef.current = party.code;
      awaitingFirstSnapshotRef.current = true;
    }
    if (!baselineReadyRef.current || awaitingFirstSnapshotRef.current) {
      // Primeiro snapshot desta sala (histórico) é baseline, mesmo que
      // chegue depois do selfUid; o efeito seguinte já é mensagem nova.
      baselineReadyRef.current = true;
      awaitingFirstSnapshotRef.current = false;
      seenMessageIdsRef.current = new Set(party.messages.map((m) => m.id));
      return;
    }
    const messages = party.messages;
    const fresh = messages.filter((m) => !seenMessageIdsRef.current!.has(m.id));
    for (const m of messages) seenMessageIdsRef.current.add(m.id);
    const fromOthers = fresh.filter((m) => m.uid !== party.selfUid);
    if (!fromOthers.length || chatVisible) return;
    setUnread((n) => n + fromOthers.length);
    const last = fromOthers[fromOthers.length - 1];
    setToast({ id: last.id, name: last.name, text: last.text });
  }, [party.messages, party.selfUid, party.chatLoaded, chatVisible, inRoom]);

  // Timer do toast separado, chaveado pelo id: mudança em messages/
  // selfUid (pending confirmando, resposta própria) não cancela sem
  // recriar — toast nunca fica preso sobre o vídeo.
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast?.id]);

  useEffect(() => {
    if (chatVisible) {
      setUnread(0);
      setToast(null);
    }
  }, [chatVisible, party.messages]);

  // Trocar/sair de sala: badge, toast e baseline da sala anterior não
  // vazam para a próxima.
  const uiCodeRef = useRef<string | null>(null);
  useEffect(() => {
    if (uiCodeRef.current === party.code) return;
    uiCodeRef.current = party.code;
    setUnread(0);
    setToast(null);
    setTab("room");
    seenMessageIdsRef.current = null;
    baselineReadyRef.current = false;
    baselineCodeRef.current = null;
    awaitingFirstSnapshotRef.current = true;
  }, [party.code]);

  return { open, setOpen, tab, setTab, unread, toast, chatVisible };
}

interface WatchPartyPanelProps {
  party: WatchPartyUi;
  ui: WatchPartyPanelUiState;
}

/** Botão da sala na fileira superior: mesma geometria dos vizinhos
 * (44px, ícone 20/24px, sem pílula/borda) — em sala, ponto verde +
 * contagem + badge de não lidas inline, expandindo a fileira. */
export const WatchPartyTopButton = memo(function WatchPartyTopButton({ party, ui }: WatchPartyPanelProps) {
  const inRoom = party.status === "host" || party.status === "guest";
  const participants = party.room?.participants ?? [];
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        ui.setOpen((v) => !v);
      }}
      aria-expanded={ui.open}
      aria-label={inRoom ? "Watch party ativa" : "Assistir junto"}
      title={inRoom ? "Watch party ativa" : "Assistir junto"}
      className="min-h-[44px] min-w-[44px] flex items-center justify-center gap-1.5 p-1.5 sm:p-2 text-white/90 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black rounded-full hover:bg-white/10"
    >
      <Users className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8] shrink-0" aria-hidden="true" />
      {inRoom ? (
        <>
          <span className="h-2 w-2 rounded-full bg-emerald-400 shrink-0" aria-hidden="true" />
          <span className="text-xs font-semibold">{participants.length || 1}</span>
          {ui.unread > 0 && (
            <span className="flex min-w-[18px] items-center justify-center rounded-full bg-orange-600 px-1 text-[10px] font-black" aria-label={`${ui.unread} mensagens não lidas`}>
              {ui.unread > 9 ? "9+" : ui.unread}
            </span>
          )}
        </>
      ) : null}
    </button>
  );
});

export const WatchPartyPanel = memo(function WatchPartyPanel({ party, ui }: WatchPartyPanelProps) {
  const { open, setOpen, tab, setTab, unread, toast, chatVisible } = ui;
  const [joinCode, setJoinCode] = useState("");
  const [copied, setCopied] = useState<"code" | "link" | null>(null);
  const [draft, setDraft] = useState("");
  const sendingDraftRef = useRef(false);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  // Chat só puxa p/ o fim se já estava perto dele ou a mensagem é
  // própria; lendo histórico, mensagem nova vira indicador.
  const chatNearBottomRef = useRef(true);
  const chatSeenCountRef = useRef(0);
  const [chatNewBelow, setChatNewBelow] = useState(0);

  // Draft/código digitado são da sala atual: trocar de sala limpa.
  const draftCodeRef = useRef<string | null>(null);
  useEffect(() => {
    if (draftCodeRef.current === party.code) return;
    draftCodeRef.current = party.code;
    setDraft("");
    setJoinCode("");
    setCopied(null);
    setChatNewBelow(0);
    chatNearBottomRef.current = true;
    chatSeenCountRef.current = 0;
  }, [party.code]);

  const scrollChatToBottom = () => {
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    chatNearBottomRef.current = true;
    setChatNewBelow(0);
  };

  // Auto-scroll do chat: abrir vai ao fim; mensagem nova só puxa se
  // já estava perto do fim ou é própria — senão, indicador de novas.
  useEffect(() => {
    if (!chatVisible) {
      chatSeenCountRef.current = party.messages.length;
      return;
    }
    const previousCount = chatSeenCountRef.current;
    chatSeenCountRef.current = party.messages.length;
    const fresh = party.messages.slice(previousCount);
    if (previousCount === 0 || fresh.length === 0) {
      scrollChatToBottom();
      return;
    }
    const last = fresh[fresh.length - 1];
    if (chatNearBottomRef.current || last.uid === party.selfUid) {
      scrollChatToBottom();
    } else {
      setChatNewBelow((count) => count + fresh.filter((m) => m.uid !== party.selfUid).length);
    }
    // scrollChatToBottom é estável o bastante p/ este efeito visual.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatVisible, party.messages, party.selfUid]);

  const sendDraft = async () => {
    const text = draft.trim();
    if (!text || sendingDraftRef.current) return;
    sendingDraftRef.current = true;
    const sentFromCode = party.code;
    // Limpeza otimista: Enter/clique repetido durante o envio não tem
    // mais texto para duplicar; falha devolve o draft (se nada novo
    // foi digitado e a sala é a mesma).
    setDraft("");
    try {
      const ok = await party.sendChat(text);
      if (!ok && draftCodeRef.current === sentFromCode) {
        setDraft((current) => current || text);
      }
    } finally {
      sendingDraftRef.current = false;
    }
  };
  const inRoom = party.status === "host" || party.status === "guest";
  const busy = party.status === "busy";
  const participants = party.room?.participants ?? [];

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current); }, []);
  const copy = async (kind: "code" | "link", text: string | null) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      // Re-copiar reinicia o prazo: o timer antigo nao apaga o feedback novo.
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(null), 2000);
    } catch {
      // Clipboard negado: o código continua visível/selecionável.
    }
  };

  if (!open && !toast) return null;

  return (
    <div
      className="absolute z-[75] flex flex-col items-end gap-2 top-[calc(max(0.625rem,var(--pi-safe-top))+var(--pi-overscan,0px)+3.25rem)] sm:top-[calc(max(1rem,var(--pi-safe-top))+var(--pi-overscan,0px)+3.25rem)] [right:calc(max(0.75rem,var(--pi-safe-right))+var(--pi-overscan,0px))]"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {!open && toast && (
        <button
          type="button"
          onClick={() => { setOpen(true); setTab("chat"); }}
          className="max-w-[260px] rounded-2xl border border-white/15 bg-black/80 px-3 py-2 text-left text-xs text-white shadow-2xl animate-in fade-in duration-200 cursor-pointer"
          aria-label={`Mensagem de ${toast.name}: ${toast.text}. Abrir chat`}
        >
          <span className="font-bold text-orange-300">{toast.name}: </span>
          <span className="line-clamp-2">{toast.text}</span>
        </button>
      )}

      {open && (
        <div
          role="region"
          aria-label="Assistir junto"
          className="max-h-[calc(100dvh-5rem)] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-2xl border border-white/15 bg-neutral-950 p-3.5 text-white shadow-2xl animate-in fade-in zoom-in-95 duration-200 motion-reduce:animate-none"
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
                    // Enter confirmando composição IME não envia.
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && !busy) void party.join(joinCode);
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
              <div className="mb-3 flex rounded-xl bg-white/5 p-1" role="tablist" aria-label="Sala e chat">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "room"}
                  onClick={() => setTab("room")}
                  className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-bold cursor-pointer ${tab === "room" ? "bg-white/15 text-white" : "text-neutral-400 hover:text-white"}`}
                >
                  Sala
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "chat"}
                  onClick={() => setTab("chat")}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold cursor-pointer ${tab === "chat" ? "bg-white/15 text-white" : "text-neutral-400 hover:text-white"}`}
                >
                  <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  Chat{unread > 0 ? ` (${unread > 9 ? "9+" : unread})` : ""}
                </button>
              </div>

              {tab === "chat" && (
                <div className="mb-3">
                  <div
                    ref={chatScrollRef}
                    onScroll={(e) => {
                      const el = e.currentTarget;
                      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                      chatNearBottomRef.current = nearBottom;
                      if (nearBottom) setChatNewBelow(0);
                    }}
                    className="mb-2 max-h-56 space-y-2 overflow-y-auto pr-1"
                    aria-live="polite"
                    aria-label="Mensagens da sala"
                  >
                    {party.messages.length === 0 && (
                      <p className="py-3 text-center text-xs text-neutral-400">
                        Nenhuma mensagem ainda. Manda um oi pra sala!
                      </p>
                    )}
                    {party.messages.map((message) => {
                      const mine = message.uid === party.selfUid;
                      const time = message.createdAtMs > 0
                        ? new Date(message.createdAtMs).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
                        : "";
                      return (
                        <div key={message.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                          <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-xs leading-relaxed ${mine ? "bg-orange-600 text-white" : "bg-white/10 text-neutral-100"}`}>
                            {!mine && <p className="mb-0.5 font-bold text-orange-300">{message.name}</p>}
                            <p className="whitespace-pre-wrap break-words">{message.text}</p>
                            {(time || message.pending) && (
                              <p className={`mt-0.5 text-right text-[9px] ${mine ? "text-orange-100" : "text-neutral-400"}`}>
                                {message.pending ? "enviando…" : time}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {chatNewBelow > 0 && (
                    <button
                      type="button"
                      onClick={scrollChatToBottom}
                      className="mb-2 w-full rounded-full bg-orange-600/20 px-3 py-1.5 text-xs font-bold text-orange-300 border border-orange-500/30 cursor-pointer"
                    >
                      {chatNewBelow} {chatNewBelow === 1 ? "nova mensagem" : "novas mensagens"} ↓
                    </button>
                  )}
                  {party.chatError && (
                    <p className="mb-2 text-xs leading-relaxed text-red-300" role="alert">{party.chatError}</p>
                  )}
                  <div className="flex items-end gap-2">
                    <label className="sr-only" htmlFor="watch-party-chat-input">Mensagem para a sala</label>
                    <input
                      id="watch-party-chat-input"
                      value={draft}
                      maxLength={WATCH_PARTY_CHAT_MAX_CHARS}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) void sendDraft();
                      }}
                      placeholder="Mensagem…"
                      autoComplete="off"
                      className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/5 px-3 py-2.5 text-base text-white placeholder:text-neutral-500 focus:border-orange-400 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={!draft.trim()}
                      onClick={() => void sendDraft()}
                      aria-label="Enviar mensagem"
                      className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl bg-orange-600 text-white transition-colors hover:bg-orange-500 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                    >
                      <Send className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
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
