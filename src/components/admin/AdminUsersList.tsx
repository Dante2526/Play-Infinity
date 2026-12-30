import React from "react";
import { Users, CreditCard, Tv, Clock, ChevronDown, Check, Copy, Search, Trash2, Key, User, Loader2, Pencil, X, Timer, Calendar, Plus, RotateCcw, AlertCircle, CheckCircle2, AlertTriangle, Eye, EyeOff, GitFork, Link as LinkIcon, Smartphone, Laptop, History } from "lucide-react";
import {
  formatDatePtBr,
  type PaymentOrigin,
  type SubscriptionEventType,
} from "../../utils/subscriptionHistory";
import {
  getClientExpirationStatus,
  type countExpirationFilters,
  type buildReferralCounts,
  type buildReferralNetworks,
  type ExpirationFilterType,
} from "../../utils/adminUsers";
import type { ClientUser } from "../../types/admin";
import { useAdminExitGhosts } from "./useAdminExitGhosts";
import { adminStaggerDelayMs } from "../../utils/adminAnimations";

interface AdminUsersListProps {
  usersList: ClientUser[];
  filteredUsers: ClientUser[];
  loadingUsers: boolean;
  searchTerm: string;
  onSearchTermChange: (value: string) => void;
  copiedKey: string | null;
  onCopyToClipboard: (text: string, key: string) => void;
  selectedNetworkRoot: string;
  onSelectedNetworkRootChange: (value: string) => void;
  expirationFilter: ExpirationFilterType;
  onExpirationFilterChange: (value: ExpirationFilterType) => void;
  expirationFilterCounts: ReturnType<typeof countExpirationFilters>;
  referralCounts: ReturnType<typeof buildReferralCounts>;
  referralNetworks: ReturnType<typeof buildReferralNetworks>;
  onCopyClientReferralLink: (client: ClientUser) => void;
  selectedDevicesUser: ClientUser | null;
  onSelectedDevicesUserChange: (user: ClientUser | null) => void;
  selectedHistoryUserId: string | null;
  onSelectedHistoryUserIdChange: (id: string | null) => void;
  manualHistType: SubscriptionEventType;
  onManualHistTypeChange: (value: SubscriptionEventType) => void;
  manualHistOrigin: PaymentOrigin;
  onManualHistOriginChange: (value: PaymentOrigin) => void;
  manualHistDate: string;
  onManualHistDateChange: (value: string) => void;
  manualHistNote: string;
  onManualHistNoteChange: (value: string) => void;
  manualHistSavingId: string | null;
  onAddManualHistoryEntry: (client: ClientUser) => Promise<void>;
  onDeleteHistoryEntry: (client: ClientUser, entryId: string) => Promise<void>;
  onOpenEdit: (user: ClientUser) => void;
  onRevokeDirect: (user: ClientUser) => void;
  onQuickExtend: (
    client: ClientUser,
    hoursToAdd: number,
    newType: "teste" | "4horas" | "1dia" | "mensal" | "anual" | "30min" | "7dias"
  ) => Promise<void>;
  quickExtendLoadingId: string | null;
  expandedNotesId: string | null;
  onExpandedNotesIdChange: (id: string | null) => void;
  recentlyExtended?: { id: string; label: string; at: number } | null;
}

// Lista de clientes cadastrados + drawers de histórico/dispositivos
// (Fase 3 da refatoração): JSX movido verbatim do AdminPage, só com
// props/callbacks explícitos do pai — sem estado próprio nem contexto
// global. DOM, classes e handlers idênticos.
export function AdminUsersList({
  usersList,
  filteredUsers,
  loadingUsers,
  searchTerm,
  onSearchTermChange,
  copiedKey,
  onCopyToClipboard,
  selectedNetworkRoot,
  onSelectedNetworkRootChange,
  expirationFilter,
  onExpirationFilterChange,
  expirationFilterCounts,
  referralCounts,
  referralNetworks,
  onCopyClientReferralLink,
  selectedDevicesUser,
  onSelectedDevicesUserChange,
  selectedHistoryUserId,
  onSelectedHistoryUserIdChange,
  manualHistType,
  onManualHistTypeChange,
  manualHistOrigin,
  onManualHistOriginChange,
  manualHistDate,
  onManualHistDateChange,
  manualHistNote,
  onManualHistNoteChange,
  manualHistSavingId,
  onAddManualHistoryEntry,
  onDeleteHistoryEntry,
  onOpenEdit,
  onRevokeDirect,
  onQuickExtend,
  quickExtendLoadingId,
  expandedNotesId,
  onExpandedNotesIdChange,
  recentlyExtended,
}: AdminUsersListProps) {
  // Fantasma de saída: revogar já apagou nos dados; o card só encena a
  // despedida (deslize vermelho + colapso) na posição em que estava.
  const { ghosts, ghostIds } = useAdminExitGhosts(filteredUsers);
  const displayedUsers = React.useMemo(() => {
    if (ghosts.length === 0) return filteredUsers;
    const merged = [...filteredUsers];
    [...ghosts].sort((a, b) => a.index - b.index).forEach(({ item, index }) => {
      if (!merged.some((u) => u.id === item.id)) {
        merged.splice(Math.min(index, merged.length), 0, item);
      }
    });
    return merged;
  }, [filteredUsers, ghosts]);
  const [deletingHistoryIds, setDeletingHistoryIds] = React.useState<Set<string>>(new Set());
  return (
    <>
        {/* Lista de Clientes Cadastrados */}
        <div className="mt-12 bg-[#1c1c1e]/60 border border-white/10 backdrop-blur-xl rounded-[28px] p-6 sm:p-8 shadow-xl">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
            <div>
              <div className="flex items-start sm:items-center gap-3">
                <div className="p-2 bg-blue-500/20 text-blue-400 rounded-xl shrink-0 mt-0.5 sm:mt-0">
                  <Users className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <h3 className="text-xl sm:text-2xl font-bold text-white">Clientes Cadastrados</h3>
                    <span className="px-2.5 py-0.5 bg-white/10 text-white/80 rounded-full text-xs font-semibold whitespace-nowrap shrink-0">
                      {usersList.length} {usersList.length === 1 ? 'cliente' : 'clientes'}
                    </span>
                  </div>
                  <p className="text-white/50 text-xs sm:text-sm mt-1">
                    Visualize todos os acessos criados, credenciais, planos e gerencie assinaturas.
                  </p>
                </div>
              </div>
            </div>

            {/* Barra de Pesquisa */}
            <div className="relative w-full sm:w-72">
              <Search className="w-4 h-4 text-white/40 absolute left-4 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => onSearchTermChange(e.target.value)}
                placeholder="Buscar por nome ou e-mail..."
                className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-2.5 pl-11 pr-4 text-white placeholder-white/30 text-sm rounded-full focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium"
              />
            </div>
          </div>

          {/* Filtros por Vencimento: Todos, Em Dia, Vencendo em até 2 dias, Vencidos */}
          <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 mb-6 max-w-full">
            <button
              type="button"
              onClick={() => onExpirationFilterChange("all")}
              className={`px-2 sm:px-3.5 py-2.5 sm:py-2 rounded-xl text-xs font-bold ${expirationFilter === "all" ? "pi-admin-chip-pop" : ""} w-full sm:w-auto sm:shrink-0 transition-all flex items-center justify-center gap-1.5 sm:gap-2 cursor-pointer ${
                expirationFilter === "all"
                  ? "bg-white text-black shadow-lg shadow-white/10"
                  : "bg-white/5 hover:bg-white/10 text-white/70 border border-white/5"
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>Todos</span>
              <span className={`px-1.5 py-0.2 rounded-md text-[10px] font-black ${
                expirationFilter === "all" ? "bg-black/15 text-black" : "bg-white/10 text-white/80"
              }`}>
                {expirationFilterCounts.all}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onExpirationFilterChange("active")}
              className={`px-2 sm:px-3.5 py-2.5 sm:py-2 rounded-xl text-xs font-bold ${expirationFilter === "active" ? "pi-admin-chip-pop" : ""} w-full sm:w-auto sm:shrink-0 transition-all flex items-center justify-center gap-1.5 sm:gap-2 cursor-pointer ${
                expirationFilter === "active"
                  ? "bg-emerald-500 text-white shadow-lg shadow-emerald-500/30"
                  : "bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/20"
              }`}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Em Dia</span>
              <span className={`px-1.5 py-0.2 rounded-md text-[10px] font-black ${
                expirationFilter === "active" ? "bg-black/25 text-white" : "bg-emerald-500/20 text-emerald-300"
              }`}>
                {expirationFilterCounts.active}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onExpirationFilterChange("expiring_soon")}
              className={`px-2 sm:px-3.5 py-2.5 sm:py-2 rounded-xl text-xs font-bold ${expirationFilter === "expiring_soon" ? "pi-admin-chip-pop" : ""} w-full sm:w-auto sm:shrink-0 transition-all flex items-center justify-center gap-1.5 sm:gap-2 cursor-pointer ${
                expirationFilter === "expiring_soon"
                  ? "bg-amber-500 text-white shadow-lg shadow-amber-500/30"
                  : "bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/20"
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              <span className="sm:hidden">Vencendo</span><span className="hidden sm:inline">Vencendo em 2 dias</span>
              <span className={`px-1.5 py-0.2 rounded-md text-[10px] font-black ${
                expirationFilter === "expiring_soon" ? "bg-black/25 text-white" : "bg-amber-500/20 text-amber-200"
              }`}>
                {expirationFilterCounts.expiringSoon}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onExpirationFilterChange("expired")}
              className={`px-2 sm:px-3.5 py-2.5 sm:py-2 rounded-xl text-xs font-bold ${expirationFilter === "expired" ? "pi-admin-chip-pop" : ""} w-full sm:w-auto sm:shrink-0 transition-all flex items-center justify-center gap-1.5 sm:gap-2 cursor-pointer ${
                expirationFilter === "expired"
                  ? "bg-red-500 text-white shadow-lg shadow-red-500/30"
                  : "bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/20"
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span>Vencidos</span>
              <span className={`px-1.5 py-0.2 rounded-md text-[10px] font-black ${
                expirationFilter === "expired" ? "bg-black/25 text-white" : "bg-red-500/20 text-red-300"
              }`}>
                {expirationFilterCounts.expired}
              </span>
            </button>
          </div>

          {/* Filtro por Redes de Amigos / Indicações */}
          {referralNetworks.length > 0 && (
            <div className="mb-6 p-4 bg-orange-950/20 border border-orange-500/20 rounded-2xl flex flex-col gap-2.5">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="text-xs font-bold text-orange-400 uppercase tracking-wider flex items-center gap-1.5">
                  <GitFork className="w-3.5 h-3.5 rotate-180" />
                  Redes de Amigos & Indicações ({referralNetworks.length} redes)
                </span>
                {selectedNetworkRoot !== "all" && (
                  <button
                    type="button"
                    onClick={() => onSelectedNetworkRootChange("all")}
                    className="text-[11px] text-white/50 hover:text-white underline cursor-pointer"
                  >
                    Limpar filtro de rede
                  </button>
                )}
              </div>
              <div className="grid grid-cols-2 sm:flex sm:items-center sm:flex-wrap gap-2 max-w-full">
                <button
                  type="button"
                  onClick={() => onSelectedNetworkRootChange("all")}
                  className={`px-3 py-2 sm:py-1.5 rounded-xl text-xs font-bold w-full sm:w-auto sm:shrink-0 transition-all cursor-pointer ${
                    selectedNetworkRoot === "all"
                      ? "bg-orange-500 text-white shadow-md shadow-orange-500/30"
                      : "bg-white/5 hover:bg-white/10 text-white/70"
                  }`}
                >
                  Todos ({usersList.length})
                </button>
                {referralNetworks.map((net) => (
                  <button
                    key={net.rootId}
                    type="button"
                    onClick={() => onSelectedNetworkRootChange(selectedNetworkRoot === net.rootId ? "all" : net.rootId)}
                    className={`px-3 py-2 sm:py-1.5 rounded-xl text-xs font-bold w-full sm:w-auto sm:shrink-0 min-w-0 transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                      selectedNetworkRoot === net.rootId
                        ? "bg-orange-500 text-white shadow-md shadow-orange-500/30"
                        : "bg-white/5 hover:bg-white/10 text-white/80 border border-white/5"
                    }`}
                  >
                    <span className="truncate">Rede de {net.rootName}</span>
                    <span className="px-1.5 py-0.2 bg-black/40 rounded-md text-[10px] font-black">
                      {net.total}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {loadingUsers ? (
            <div className="grid grid-cols-1 gap-3">
              {[1, 2, 3, 4].map((i) => (
                <div
                  key={i}
                  className="bg-black/50 border border-white/10 rounded-[22px] p-4 sm:p-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4 pi-admin-skeleton"
                >
                  <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                    <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-white/10 shrink-0" />
                    <div className="space-y-2">
                      <div className="h-4 w-36 sm:w-48 bg-white/10 rounded-md" />
                      <div className="h-3 w-48 sm:w-64 bg-white/5 rounded-md" />
                    </div>
                  </div>
                  <div className="flex items-center gap-3 self-end xl:self-auto">
                    <div className="h-7 w-20 bg-white/10 rounded-full" />
                    <div className="h-7 w-24 bg-white/10 rounded-lg" />
                  </div>
                </div>
              ))}
            </div>
          ) : filteredUsers.length === 0 ? (
            <div className="text-center py-12 border border-dashed border-white/10 rounded-[22px] bg-white/[0.02] pi-admin-empty-in">
              <Users className="w-10 h-10 text-white/20 mx-auto mb-3" />
              <p className="text-white/50 text-sm font-medium">
                {searchTerm
                  ? "Nenhum cliente encontrado com esse termo."
                  : expirationFilter === "expiring_soon"
                  ? "Nenhum cliente vencendo nos próximos 2 dias."
                  : expirationFilter === "expired"
                  ? "Nenhum cliente vencido encontrado."
                  : expirationFilter === "active"
                  ? "Nenhum cliente em dia encontrado."
                  : "Nenhum cliente cadastrado no banco de dados."}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3">
              {displayedUsers.map((client, clientIndex) => {
                  const initial = (client.name || client.email || 'U').charAt(0).toUpperCase();
                  let expireLabel = "Não definida";
                  if (client.expirationDate) {
                    const d = new Date(client.expirationDate);
                    if (d.getFullYear() >= 2099) {
                      expireLabel = "Vitalício";
                    } else {
                      expireLabel = d.toLocaleDateString('pt-BR') + (client.accessType === 'teste' || client.accessType === '4horas' || client.accessType === '1dia' || client.accessType === '30min' || client.accessType === '7dias' ? ` às ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : '');
                    }
                  }

                  const isActive = client.subscription === "ACTIVE";
                  const expirationStatus = getClientExpirationStatus(client);
                  const isExpiredClient = expirationStatus === "expired";
                  const isExpiringSoonClient = expirationStatus === "expiring_soon";

                  // Verifica se o usuário está ativo/assistindo nos últimos 5 minutos (ignora administradores)
                  const adminEmails = ["naylanmoreira350@gmail.com", "cbeth761@gmail.com"];
                  const isUserAdmin = adminEmails.includes((client.email || "").toLowerCase());
                  const isOnlineNow = Boolean(
                    !isUserAdmin &&
                    client.lastActive &&
                    (Date.now() - new Date(client.lastActive).getTime()) <= 5 * 60 * 1000
                  );
                  // Player aberto agora (lease vivo) nomeia o aparelho;
                  // presença sem lease é só atividade recente, não prova.
                  const playbackNow = !isUserAdmin ? (client.playbackNowDevices || []) : [];
                  const playbackLabel = playbackNow.map((d) => d.label).join(" + ");

                  return (
                    <div
                      key={client.id}
                      className={`flex flex-col gap-2 ${ghostIds.has(client.id) ? "pi-admin-revoke-exit" : "pi-admin-row-in"}`}
                      style={ghostIds.has(client.id) ? undefined : { animationDelay: `${adminStaggerDelayMs(clientIndex)}ms` }}
                      aria-hidden={ghostIds.has(client.id) || undefined}
                    >
                      <div className={`bg-black/50 hover:bg-black/70 border border-white/10 hover:border-white/20 rounded-[22px] p-4 sm:p-5 transition-all flex flex-col xl:flex-row xl:items-center xl:justify-start gap-4 xl:gap-6 max-w-full overflow-hidden shadow-lg relative ${recentlyExtended?.id === client.id ? "pi-admin-time-added" : ""}`}>
                      {recentlyExtended?.id === client.id && (
                        <span key={recentlyExtended.at} className="pi-admin-time-float absolute top-3 right-4 z-10 px-2.5 py-1 rounded-full bg-amber-500 text-black text-[11px] font-black shadow-lg shadow-amber-500/40 pointer-events-none">
                          +{recentlyExtended.label}
                        </span>
                      )}
                      {/* Coluna 1: Perfil & Identificação (Largura fixa uniforme em desktop para alinhamento vertical estrito) */}
                      <div className="flex items-start sm:items-center gap-3 sm:gap-4 min-w-0 w-full xl:w-auto xl:flex-1 xl:min-w-[300px] 2xl:max-w-[460px]">
                        <div className="relative shrink-0 mt-0.5 sm:mt-0">
                          <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-gradient-to-tr from-orange-600 to-orange-400 flex items-center justify-center font-black text-base sm:text-lg text-white shadow-[0_0_15px_rgba(234,88,12,0.4)]">
                            {initial}
                          </div>
                          {isOnlineNow && (
                            <span 
                              title={playbackNow.length ? `Assistindo agora: ${playbackLabel}` : "Ativo agora"}
                              className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4"
                            >
                              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                              <span className="relative inline-flex rounded-full h-4 w-4 bg-emerald-500 border-2 border-[#1c1c1e]"></span>
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                            <span className="font-bold text-white text-[15px] sm:text-[16px] truncate max-w-[180px] sm:max-w-none">
                              {client.name || "Sem nome informado"}
                            </span>

                            {/* Bolinha Verde + Tag de Assistindo Agora */}
                            {(isOnlineNow || playbackNow.length > 0) && (
                              <span
                                title={playbackNow.length ? `Player aberto agora: ${playbackNow.map((d) => `${d.label}${d.profileName ? ` (${d.profileName})` : ""}`).join(", ")}` : "Usuário com atividade recente nos últimos 5 minutos"}
                                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 shrink-0 shadow-[0_0_12px_rgba(16,185,129,0.25)]"
                              >
                                <span className="relative flex h-2 w-2">
                                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                                  <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                                </span>
                                <span>{playbackNow.length ? `Assistindo agora · ${playbackLabel}` : "Ativo agora"}</span>
                              </span>
                            )}
                            
                            {/* Badge Tipo de Acesso */}
                            <span key={`${client.accessType}-${client.monthlyFee || ''}`} className={`pi-admin-plan-flip px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold uppercase tracking-wider shrink-0 ${
                              client.accessType === 'vitalicio'
                                ? 'bg-purple-500/20 text-purple-300 border border-purple-500/30'
                                : client.accessType === '30min'
                                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                                : client.accessType === 'teste'
                                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                                : client.accessType === '4horas'
                                ? 'bg-orange-500/20 text-orange-300 border border-orange-500/30'
                                : client.accessType === '1dia'
                                ? 'bg-teal-500/20 text-teal-300 border border-teal-500/30'
                                : client.accessType === '7dias'
                                ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30'
                                : 'bg-blue-500/20 text-blue-300 border border-blue-500/30'
                            }`}>
                              {client.accessType === 'vitalicio' ? 'Vitalício' : client.accessType === '30min' ? '30 Min' : client.accessType === 'teste' ? 'Teste 1h' : client.accessType === '4horas' ? '4 Horas' : client.accessType === '1dia' ? '1 Dia' : client.accessType === '7dias' ? '7 Dias' : 'Mensal'}
                            </span>

                            {/* Badge Valor Mensalidade */}
                            {client.monthlyFee && (
                              <span className="px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 shrink-0">
                                R$ {client.monthlyFee}
                              </span>
                            )}

                            {/* Badges de Descontos Configurados */}
                            {Boolean(client.fixedDiscount && client.fixedDiscount > 0) && (
                              <span className="px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30 shrink-0" title="Desconto fixo mensal aplicado">
                                Desc. Fixo: R$ {client.fixedDiscount.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </span>
                            )}
                            {Boolean(client.oneTimeDiscount && client.oneTimeDiscount > 0) && (
                              <span className="px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30 shrink-0" title="Desconto único aplicado">
                                Desc. Único: R$ {client.oneTimeDiscount.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </span>
                            )}

                            {/* Badge Status */}
                            <span className={`px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold shrink-0 ${
                              isActive
                                ? 'bg-green-500/15 text-green-400 border border-green-500/30'
                                : isExpiredClient
                                ? 'bg-red-500/20 text-red-400 border border-red-500/40 animate-pulse shadow-[0_0_10px_rgba(239,68,68,0.3)]'
                                : 'bg-red-500/15 text-red-400 border border-red-500/30'
                            }`}>
                              {isActive ? 'Ativo' : isExpiredClient ? 'Expirado' : 'Inativo'}
                            </span>

                            {/* Badge de Alerta: Vencendo em até 2 dias */}
                            {isExpiringSoonClient && (
                              <span 
                                title="Assinatura expira em menos de 48 horas"
                                className="px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 animate-pulse shrink-0 flex items-center gap-1 shadow-[0_0_10px_rgba(245,158,11,0.2)]"
                              >
                                <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0" />
                                <span>Vence em breve</span>
                              </span>
                            )}

                            {/* Badge de Dispositivos Conectados */}
                            <button
                              type="button"
                              onClick={() => onSelectedDevicesUserChange(selectedDevicesUser?.id === client.id ? null : client)}
                              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold shrink-0 transition-all cursor-pointer ${
                                selectedDevicesUser?.id === client.id
                                  ? 'bg-cyan-500/25 text-cyan-100 border border-cyan-400/70 ring-2 ring-cyan-400/20 shadow-[0_0_16px_rgba(6,182,212,0.3)]'
                                  : 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 hover:bg-cyan-500/25 hover:border-cyan-400/50 shadow-[0_0_10px_rgba(6,182,212,0.15)]'
                              }`}
                              title={client.isDevicesEstimated ? "Estimativa baseada em tokens/atividade recente. Clique para ver detalhes." : "Clique para ver os aparelhos deste usuário"}
                            >
                              <Smartphone className={`w-3 h-3 shrink-0 transition-colors ${selectedDevicesUser?.id === client.id ? 'text-cyan-200' : 'text-cyan-400'}`} />
                              <span>
                                {client.devicesCount || 0} {client.devicesCount === 1 ? 'dispositivo' : 'dispositivos'}
                              </span>
                              <ChevronDown className={`w-3 h-3 shrink-0 transition-transform duration-200 ${selectedDevicesUser?.id === client.id ? 'rotate-180 text-cyan-200' : 'text-cyan-400/70'}`} />
                            </button>

                            {/* Badge de Origem do Último Pagamento / Renovação (Pelo App vs Manual Admin) */}
                            {client.historySummary?.lastPaymentOrigin === 'app' && (
                              <span
                                title={`Pagamento realizado pelo cliente dentro do App (${client.historySummary.lastPaymentMethodLabel})`}
                                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shrink-0"
                              >
                                <CreditCard className="w-3 h-3 text-emerald-400 shrink-0" />
                                <span>Pago pelo App</span>
                              </span>
                            )}
                            {client.historySummary?.lastPaymentOrigin === 'manual_admin' && (
                              <span
                                title="Acesso ou última renovação feita manualmente pelo Administrador no painel"
                                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-violet-500/20 text-violet-300 border border-violet-500/40 shrink-0"
                              >
                                <User className="w-3 h-3 text-violet-400 shrink-0" />
                                <span>Renovação Manual</span>
                              </span>
                            )}
                          </div>

                          {/* E-mail com cópia */}
                          <div className="flex items-center gap-1.5 mt-1 min-w-0">
                            <span className="text-white/60 text-xs font-mono truncate">{client.email}</span>
                            <button
                              type="button"
                              onClick={() => onCopyToClipboard(client.email, `email-${client.id}`)}
                              title="Copiar e-mail"
                              className="text-white/40 hover:text-white p-1 hover:bg-white/10 rounded-lg transition-colors shrink-0 cursor-pointer"
                            >
                              {copiedKey === `email-${client.id}` ? (
                                <Check className="w-3.5 h-3.5 text-green-400 pi-admin-copy-check" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>

                          {/* Resumo Rápido de Histórico do Cliente (Mês de entrada, Quando assinou, Mês sem renovar, Quando renovou novamente) */}
                          {client.historySummary && (
                            <div className="flex items-center gap-1.5 flex-wrap text-[10px] sm:text-[11px] mt-1.5">
                              <span
                                title={`Data de entrada no app: ${client.historySummary.joinedDateLabel}`}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/[0.04] border border-white/10 text-white/75"
                              >
                                <Calendar className="w-3 h-3 text-orange-400 shrink-0" />
                                <span>No app desde:</span>
                                <strong className="text-white font-semibold">{client.historySummary.joinedMonthLabel}</strong>
                              </span>

                              {client.historySummary.firstSubscribedAt && (
                                <span
                                  title="Data da 1ª assinatura do cliente"
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/[0.04] border border-white/10 text-white/75"
                                >
                                  <span>Assinou:</span>
                                  <strong className="text-emerald-300 font-semibold">{client.historySummary.firstSubscribedLabel}</strong>
                                </span>
                              )}

                              {client.historySummary.monthsWithoutRenewal.length > 0 && (
                                <span
                                  title={`Meses sem renovação: ${client.historySummary.monthsWithoutRenewal.join(', ')}`}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-red-500/15 border border-red-500/30 text-red-300 font-semibold"
                                >
                                  <AlertCircle className="w-3 h-3 text-red-400 shrink-0" />
                                  <span>Não renovou: {client.historySummary.monthsWithoutRenewal.slice(-3).join(', ')}</span>
                                </span>
                              )}

                              {client.historySummary.lastRenewedAgainLabel && (
                                <span
                                  title="Cliente voltou e renovou novamente após período sem renovar"
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 font-semibold"
                                >
                                  <RotateCcw className="w-3 h-3 text-amber-400 shrink-0" />
                                  <span>Renovou novamente: {client.historySummary.lastRenewedAgainLabel}</span>
                                </span>
                              )}
                            </div>
                          )}

                          {/* Linhagem de Indicação / Rede */}
                          {client.referredBy && (
                            <div className="flex items-center gap-1.5 flex-wrap text-[11px] mt-2 bg-white/[0.04] border border-white/5 rounded-xl px-2.5 py-1 w-fit max-w-full">
                              <span className="text-orange-400 font-bold flex items-center gap-1 shrink-0">
                                <GitFork className="w-3 h-3 rotate-180" />
                                <span>Indicado por:</span>
                                <span className="text-white font-medium">{client.referredByName || "Amigo"}</span>
                              </span>
                              {client.rootReferrer && client.rootReferrer !== client.referredBy && (
                                <span className="text-white/40 flex items-center gap-1 shrink-0">
                                  <span>•</span>
                                  <span>Rede de:</span>
                                  <span className="text-orange-300 font-medium">{client.rootReferrerName || "Amigo Raiz"}</span>
                                  {typeof client.referralLevel === "number" && client.referralLevel > 1 && (
                                    <span className="px-1.5 py-0.2 bg-orange-500/20 text-orange-400 rounded-md text-[10px] font-bold">
                                      Nível {client.referralLevel}
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          )}

                          {/* Tag de Promotor / Indicador (se tiver amigos na rede) */}
                          {Boolean(referralCounts.get(client.id)?.network) && (
                            <div className="flex items-center gap-1.5 text-[11px] mt-1.5 bg-emerald-500/10 border border-emerald-500/20 rounded-xl px-2.5 py-1 text-emerald-400 font-bold w-fit">
                              <Users className="w-3 h-3" />
                              <span>{referralCounts.get(client.id)!.network} amigos na rede</span>
                              <span className="text-emerald-400/60 font-normal">
                                ({referralCounts.get(client.id)!.active} ativos{referralCounts.get(client.id)!.trial > 0 ? `, ${referralCounts.get(client.id)!.trial} teste` : ''})
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Coluna 2: Credenciais & Ações (Largura fixa uniforme em desktop para alinhamento vertical estrito) */}
                      <div className="flex flex-col gap-2 w-full xl:w-[340px] 2xl:w-[380px] shrink-0 text-xs text-white/70">
                        {/* Linha 1: Senha e Vencimento */}
                        <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] gap-2 w-full">
                          {/* Senha */}
                          <div className="bg-white/5 border border-white/10 rounded-xl px-3 py-2 flex items-center justify-between gap-2 min-w-0">
                            <div className="flex items-center gap-1.5 shrink-0">
                              <Key className="w-3.5 h-3.5 text-orange-400 shrink-0" />
                              <span className="text-white/40 text-[11px] sm:text-xs">Senha:</span>
                            </div>
                            {client.initialPassword ? (
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="font-mono font-bold text-orange-300 text-[12px] truncate">{client.initialPassword}</span>
                                <button
                                  type="button"
                                  onClick={() => onCopyToClipboard(client.initialPassword!, `pass-${client.id}`)}
                                  title="Copiar senha"
                                  className="text-white/40 hover:text-white p-1 hover:bg-white/10 rounded-lg transition-colors shrink-0 cursor-pointer"
                                >
                                  {copiedKey === `pass-${client.id}` ? (
                                    <Check className="w-3.5 h-3.5 text-green-400 pi-admin-copy-check" />
                                  ) : (
                                    <Copy className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              </div>
                            ) : client.passwordError ? (
                              <span className="text-amber-300/90 text-[10px] truncate" title={client.passwordError}>⚠ {client.passwordError}</span>
                            ) : (
                              <span className="text-white/30 italic text-[10px] truncate">(não registrada)</span>
                            )}
                          </div>

                          {/* Vencimento */}
                          <div className={`border rounded-xl px-3 py-2 flex items-center justify-between gap-2 min-w-0 transition-colors ${
                            isExpiringSoonClient
                              ? 'bg-amber-500/10 border-amber-500/40 text-amber-200'
                              : isExpiredClient
                              ? 'bg-red-500/10 border-red-500/30 text-red-200'
                              : 'bg-white/5 border-white/10 text-white/90'
                          }`}>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <Clock className={`w-3.5 h-3.5 shrink-0 ${
                                isExpiringSoonClient ? 'text-amber-400' : isExpiredClient ? 'text-red-400' : 'text-white/40'
                              }`} />
                              <span className="text-white/40 text-[11px] sm:text-xs">Vence:</span>
                            </div>
                            <span className="font-medium text-[11px] sm:text-xs whitespace-nowrap truncate" title={`Vence: ${expireLabel}`}>{expireLabel}</span>
                          </div>
                        </div>

                        {/* Linha 2: Botões de Ação */}
                        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-1.5 w-full">
                          {/* Botão de Controle de Histórico */}
                          <button
                            type="button"
                            onClick={() =>
                              onSelectedHistoryUserIdChange(
                                selectedHistoryUserId === client.id ? null : client.id
                              )
                            }
                            title="Ver histórico completo do cliente (mês de entrada, assinaturas, meses sem renovar e origem do pagamento)"
                            className={`px-3 py-2 rounded-xl transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1.5 font-bold cursor-pointer text-xs border flex-1 sm:flex-initial ${
                              selectedHistoryUserId === client.id
                                ? 'bg-violet-500/25 text-violet-200 border-violet-400/60 shadow-[0_0_14px_rgba(139,92,246,0.3)]'
                                : 'bg-violet-500/10 hover:bg-violet-500/20 text-violet-300 border-violet-500/25'
                            }`}
                          >
                            <History className="w-3.5 h-3.5" />
                            <span>Histórico</span>
                          </button>

                          {/* Botão de Copiar Link de Indicação */}
                          <button
                            type="button"
                            onClick={() => onCopyClientReferralLink(client)}
                            title="Copiar link de indicação deste cliente"
                            className="px-2.5 py-2 bg-orange-600/15 hover:bg-orange-600/25 text-orange-400 rounded-xl transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 font-bold cursor-pointer text-xs border border-orange-500/30 flex-1 sm:flex-initial"
                          >
                            {copiedKey === `ref-${client.id}` ? (
                              <>
                                <Check className="w-3.5 h-3.5 text-green-400 pi-admin-copy-check" />
                                <span className="text-green-400">Copiado!</span>
                              </>
                            ) : (
                              <>
                                <LinkIcon className="w-3.5 h-3.5" />
                                <span>Link</span>
                              </>
                            )}
                          </button>

                          {/* Botão de Editar Credenciais */}
                          <button
                            type="button"
                            onClick={() => onOpenEdit(client)}
                            title="Editar e-mail e senha do cliente"
                            className="px-3 py-2 bg-orange-500/10 hover:bg-orange-500/20 text-orange-400 rounded-xl transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 font-bold cursor-pointer text-xs border border-orange-500/20 flex-1 sm:flex-initial"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            <span>Editar</span>
                          </button>

                          {/* Botão de Notas */}
                          {client.notes && (
                            <button
                              type="button"
                              onClick={() => onExpandedNotesIdChange(expandedNotesId === client.id ? null : client.id)}
                              title="Ver anotações do cliente"
                              className={`px-3 py-2 rounded-xl transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 font-bold cursor-pointer text-xs border ${
                                expandedNotesId === client.id 
                                  ? 'bg-blue-500/20 text-blue-300 border-blue-500/40' 
                                  : 'bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border-blue-500/20'
                              } flex-1 sm:flex-initial`}
                            >
                              {expandedNotesId === client.id ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                              <span>Notas</span>
                            </button>
                          )}

                          {/* Botão de Revogar Acesso */}
                          <button
                            type="button"
                            onClick={() => onRevokeDirect(client)}
                            title="Revogar acesso do cliente"
                            className="px-3 py-2 bg-red-500/10 hover:bg-red-500/20 text-red-400 rounded-xl transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 font-bold cursor-pointer text-xs border border-red-500/20 flex-1 sm:flex-initial"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Revogar</span>
                          </button>
                        </div>
                      </div>

                      {/* Coluna 3: Ações Rápidas de Extensão de Tempo (Alinhada verticalmente em desktop) */}
                      <div className="w-full xl:w-auto shrink-0 flex items-center">
                        <div className="bg-white/5 border border-white/10 rounded-xl p-2.5 sm:px-2.5 sm:py-1.5 flex flex-col sm:flex-row xl:flex-col 2xl:flex-row sm:items-center xl:items-stretch 2xl:items-center gap-2 sm:gap-1.5 w-full sm:w-auto">
                          <span className="text-white/40 text-[10px] sm:text-[11px] font-bold uppercase tracking-wider flex items-center gap-1 mr-0.5 shrink-0">
                            <Timer className={`w-3.5 h-3.5 text-orange-400 shrink-0 ${recentlyExtended?.id === client.id ? "pi-admin-clock-spin" : ""}`} />
                            Tempo:
                          </span>
                          <div className="grid grid-cols-4 sm:flex sm:flex-wrap xl:grid xl:grid-cols-4 2xl:flex items-center gap-1.5 sm:gap-1 w-full sm:w-auto">
                            <button
                              type="button"
                              disabled={quickExtendLoadingId === client.id}
                              onClick={() => onQuickExtend(client, 0.5, "30min")}
                              title="Dar +30 minutos de acesso (reativa imediatamente)"
                              className="px-1.5 sm:px-2 py-1.5 sm:py-1 bg-emerald-500/15 hover:bg-emerald-500/30 text-emerald-300 rounded-lg text-[10px] sm:text-[11px] font-bold border border-emerald-500/30 transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer text-center"
                            >
                              {quickExtendLoadingId === client.id ? <Loader2 className="w-3 h-3 animate-spin" /> : "+30m"}
                            </button>
                            <button
                              type="button"
                              disabled={quickExtendLoadingId === client.id}
                              onClick={() => onQuickExtend(client, 1, "teste")}
                              title="Dar +1 hora de teste ao usuário (reativa imediatamente)"
                              className="px-1.5 sm:px-2 py-1.5 sm:py-1 bg-amber-500/15 hover:bg-amber-500/30 text-amber-300 rounded-lg text-[10px] sm:text-[11px] font-bold border border-amber-500/30 transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer text-center"
                            >
                              {quickExtendLoadingId === client.id ? <Loader2 className="w-3 h-3 animate-spin" /> : "+1h"}
                            </button>
                            <button
                              type="button"
                              disabled={quickExtendLoadingId === client.id}
                              onClick={() => onQuickExtend(client, 4, "4horas")}
                              title="Mudar/dar 4 horas de acesso (reativa imediatamente)"
                              className="px-1.5 sm:px-2 py-1.5 sm:py-1 bg-orange-500/15 hover:bg-orange-500/30 text-orange-300 rounded-lg text-[10px] sm:text-[11px] font-bold border border-orange-500/30 transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer text-center"
                            >
                              +4h
                            </button>
                            <button
                              type="button"
                              disabled={quickExtendLoadingId === client.id}
                              onClick={() => onQuickExtend(client, 24, "1dia")}
                              title="Mudar/dar 1 dia de acesso (reativa imediatamente)"
                              className="px-1.5 sm:px-2 py-1.5 sm:py-1 bg-teal-500/15 hover:bg-teal-500/30 text-teal-300 rounded-lg text-[10px] sm:text-[11px] font-bold border border-teal-500/30 transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer text-center"
                            >
                              +1d
                            </button>
                            <button
                              type="button"
                              disabled={quickExtendLoadingId === client.id}
                              onClick={() => onQuickExtend(client, 168, "7dias")}
                              title="Mudar/dar 7 dias de acesso (reativa imediatamente)"
                              className="px-1.5 sm:px-2 py-1.5 sm:py-1 bg-cyan-500/15 hover:bg-cyan-500/30 text-cyan-300 rounded-lg text-[10px] sm:text-[11px] font-bold border border-cyan-500/30 transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer text-center"
                            >
                              +7d
                            </button>
                            <button
                              type="button"
                              disabled={quickExtendLoadingId === client.id}
                              onClick={() => onQuickExtend(client, 720, "mensal")}
                              title="Renovar manualmente +1 Mês (registra renovação manual do Admin no histórico)"
                              className="px-1.5 sm:px-2 py-1.5 sm:py-1 bg-violet-500/20 hover:bg-violet-500/35 text-violet-200 rounded-lg text-[10px] sm:text-[11px] font-bold border border-violet-500/40 transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer text-center"
                            >
                              +1Mês
                            </button>
                            <button
                              type="button"
                              disabled={quickExtendLoadingId === client.id}
                              onClick={() => onQuickExtend(client, 8760, "anual")}
                              title="Renovar manualmente +1 Ano (registra renovação manual do Admin no histórico)"
                              className="px-1.5 sm:px-2 py-1.5 sm:py-1 bg-fuchsia-500/20 hover:bg-fuchsia-500/35 text-fuchsia-200 rounded-lg text-[10px] sm:text-[11px] font-bold border border-fuchsia-500/40 transition-all hover:scale-105 active:scale-95 flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer text-center"
                            >
                              +1Ano
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                    
                    {/* Expandable Notes */}
                    {expandedNotesId === client.id && client.notes && (
                       <div className="bg-[#1c1c1e]/80 border border-white/5 rounded-xl p-4 sm:p-5 text-white/80 text-sm whitespace-pre-wrap shadow-inner pi-admin-expand-in mx-2 sm:mx-4 -mt-1 mb-2">
                          <strong className="text-white/40 text-[10px] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                            <Eye className="w-3.5 h-3.5" />
                            Anotações do Cliente
                          </strong>
                          <p className="leading-relaxed">{client.notes}</p>
                       </div>
                    )}

                    {/* Drawer de Controle de Histórico do Cliente */}
                    {selectedHistoryUserId === client.id && client.historySummary && (
                      <div className="bg-gradient-to-b from-violet-950/35 via-[#15151a]/95 to-[#101014]/95 border border-violet-500/35 backdrop-blur-xl rounded-2xl p-4 sm:p-5 -mt-0.5 space-y-4 text-xs mx-1 sm:mx-2 shadow-[0_10px_32px_rgba(139,92,246,0.15)] pi-admin-expand-in">
                        <div className="flex items-center justify-between border-b border-white/10 pb-3 gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="p-2 bg-violet-500/20 border border-violet-500/30 rounded-xl text-violet-300 shrink-0">
                              <History className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <h4 className="font-bold text-white text-sm sm:text-base truncate">
                                Controle de Histórico — {client.name || client.email}
                              </h4>
                              <p className="text-[11px] text-white/50">
                                Linha do tempo desde a entrada no app, assinaturas, meses sem renovar e origem do pagamento
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => onSelectedHistoryUserIdChange(null)}
                            className="text-white/40 hover:text-white p-1.5 rounded-lg hover:bg-white/10 cursor-pointer shrink-0"
                            title="Fechar histórico"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>

                        {/* 4 Cards Principais do Histórico */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                          {/* 1. Desde que mês está no app */}
                          <div className="bg-white/[0.04] border border-white/10 rounded-xl p-3 space-y-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-white/40 flex items-center gap-1">
                              <Calendar className="w-3 h-3 text-orange-400" />
                              No App Desde
                            </span>
                            <p className="text-sm font-black text-white">
                              {client.historySummary.joinedMonthLabel}
                            </p>
                            <p className="text-[11px] text-white/60">
                              Entrada: {client.historySummary.joinedDateLabel} • {client.historySummary.tenureLabel}
                            </p>
                          </div>

                          {/* 2. Quando assinou pela 1ª vez */}
                          <div className="bg-white/[0.04] border border-white/10 rounded-xl p-3 space-y-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-white/40 flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                              Quando Assinou (1ª Vez)
                            </span>
                            <p className="text-sm font-black text-emerald-300">
                              {client.historySummary.firstSubscribedLabel}
                            </p>
                            <p className="text-[11px] text-white/60">
                              {client.historySummary.firstSubscribedOrigin === "app"
                                ? "Assinou pelo App (Asaas)"
                                : client.historySummary.firstSubscribedOrigin === "manual_admin"
                                  ? "Ativado manualmente pelo Admin"
                                  : "Sem assinatura mensal registrada"}
                            </p>
                          </div>

                          {/* 3. Meses que não renovou */}
                          <div className="bg-white/[0.04] border border-white/10 rounded-xl p-3 space-y-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-white/40 flex items-center gap-1">
                              <AlertCircle className="w-3 h-3 text-red-400" />
                              Meses que Não Renovou
                            </span>
                            {client.historySummary.monthsWithoutRenewal.length > 0 ? (
                              <>
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                  {client.historySummary.monthsWithoutRenewal.map((mLabel) => (
                                    <span
                                      key={mLabel}
                                      className="px-2 py-0.5 rounded-md bg-red-500/20 border border-red-500/40 text-red-300 font-bold text-[11px]"
                                    >
                                      {mLabel}
                                    </span>
                                  ))}
                                </div>
                                <p className="text-[11px] text-red-300/80">
                                  {client.historySummary.monthsWithoutRenewal.length}{" "}
                                  {client.historySummary.monthsWithoutRenewal.length === 1
                                    ? "mês sem renovar"
                                    : "meses sem renovar"}
                                </p>
                              </>
                            ) : (
                              <>
                                <p className="text-sm font-black text-emerald-400">
                                  Nenhum mês em aberto
                                </p>
                                <p className="text-[11px] text-white/60">
                                  Renovação em dia desde a assinatura
                                </p>
                              </>
                            )}
                          </div>

                          {/* 4. Quando renovou novamente & Origem do pagamento (App vs Manual) */}
                          <div className="bg-white/[0.04] border border-white/10 rounded-xl p-3 space-y-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-white/40 flex items-center gap-1">
                              <RotateCcw className="w-3 h-3 text-violet-400" />
                              Última Renovação & Origem
                            </span>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-sm font-black text-white">
                                {client.historySummary.lastRenewalLabel}
                              </span>
                              {client.historySummary.lastPaymentOrigin === "app" && (
                                <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold text-[10px]">
                                  Pelo App
                                </span>
                              )}
                              {client.historySummary.lastPaymentOrigin === "manual_admin" && (
                                <span className="px-2 py-0.5 rounded-md bg-violet-500/25 border border-violet-500/40 text-violet-200 font-bold text-[10px]">
                                  Manual (Admin)
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-white/60">
                              {client.historySummary.lastRenewedAgainLabel
                                ? `Voltou a renovar em ${client.historySummary.lastRenewedAgainLabel}`
                                : `${client.historySummary.totalAppRenewals} pelo App • ${client.historySummary.totalManualRenewals} manual`}
                            </p>
                          </div>
                        </div>

                        {/* Linha do Tempo Mês a Mês */}
                        <div className="space-y-2">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-white/60 block">
                            Histórico Mês a Mês (Desde a Entrada no App)
                          </span>
                          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
                            {client.historySummary.monthlyTimeline.map((m) => {
                              const cardStyle =
                                m.status === "first_subscription"
                                  ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                                  : m.status === "renewed"
                                    ? "bg-green-500/10 border-green-500/30 text-green-200"
                                    : m.status === "reactivated"
                                      ? "bg-amber-500/15 border-amber-500/40 text-amber-200"
                                      : m.status === "not_renewed"
                                        ? "bg-red-500/15 border-red-500/40 text-red-200"
                                        : m.status === "active_coverage"
                                          ? "bg-blue-500/10 border-blue-500/30 text-blue-200"
                                          : "bg-white/5 border-white/10 text-white/60";
                              return (
                                <div
                                  key={m.monthKey}
                                  className={`border rounded-xl p-2.5 flex flex-col justify-between gap-1 ${cardStyle}`}
                                >
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="font-black text-xs">{m.monthLabel}</span>
                                    {m.origin === "app" && (
                                      <span className="px-1.5 py-0.2 rounded bg-emerald-500/25 text-emerald-200 text-[9px] font-bold">
                                        App
                                      </span>
                                    )}
                                    {m.origin === "manual_admin" && (
                                      <span className="px-1.5 py-0.2 rounded bg-violet-500/25 text-violet-200 text-[9px] font-bold">
                                        Manual
                                      </span>
                                    )}
                                  </div>
                                  <span className="font-bold text-[11px] leading-tight">
                                    {m.statusLabel}
                                  </span>
                                  {m.eventDate && (
                                    <span className="text-[10px] opacity-75">
                                      {formatDatePtBr(m.eventDate)}
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        {/* Lista Cronológica de Eventos Registrados */}
                        <div className="space-y-2">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-white/60 block">
                            Registro Detalhado de Assinaturas e Renovações ({client.historySummary.events.length})
                          </span>
                          <div className="max-h-56 overflow-y-auto custom-scrollbar space-y-1.5 pr-1">
                            {client.historySummary.events.map((ev) => {
                              const isPersisted = Array.isArray(client.subscriptionHistory) &&
                                client.subscriptionHistory.some((h) => h && h.id === ev.id);
                              const typeBadge =
                                ev.type === "first_subscription"
                                  ? { label: "1ª Assinatura", cls: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40" }
                                  : ev.type === "renewal"
                                    ? { label: "Renovou", cls: "bg-green-500/20 text-green-300 border-green-500/40" }
                                    : ev.type === "reactivation"
                                      ? { label: "Renovou Novamente", cls: "bg-amber-500/20 text-amber-300 border-amber-500/40" }
                                      : ev.type === "not_renewed"
                                        ? { label: "Não Renovou", cls: "bg-red-500/20 text-red-300 border-red-500/40" }
                                        : ev.type === "revoked"
                                          ? { label: "Cancelado/Estornado", cls: "bg-red-500/20 text-red-300 border-red-500/40" }
                                          : ev.type === "trial"
                                            ? { label: "Teste", cls: "bg-cyan-500/20 text-cyan-300 border-cyan-500/40" }
                                            : { label: "Entrou no App", cls: "bg-white/10 text-white/80 border-white/20" };

                              return (
                                <div
                                  key={ev.id}
                                  className={`bg-black/40 border border-white/10 rounded-xl px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${deletingHistoryIds.has(ev.id) ? "pi-admin-delete-exit" : "pi-admin-row-in"}`}
                                >
                                  <div className="flex items-start sm:items-center gap-2 flex-wrap min-w-0">
                                    <span className={`px-2 py-0.5 rounded-md border text-[10px] font-bold shrink-0 ${typeBadge.cls}`}>
                                      {typeBadge.label}
                                    </span>
                                    <span className="font-mono text-[11px] text-white/80 shrink-0">
                                      {formatDatePtBr(ev.date, true)}
                                    </span>
                                    {ev.origin === "app" && (
                                      <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-bold shrink-0">
                                        📱 Pelo App (Asaas)
                                      </span>
                                    )}
                                    {ev.origin === "manual_admin" && (
                                      <span className="px-2 py-0.5 rounded-md bg-violet-500/15 border border-violet-500/30 text-violet-300 text-[10px] font-bold shrink-0">
                                        🛠️ Manual (Admin)
                                      </span>
                                    )}
                                    {ev.amount && (
                                      <span className="text-emerald-400 font-bold text-[11px] shrink-0">
                                        R$ {ev.amount}
                                      </span>
                                    )}
                                    <span className="text-white/70 text-xs truncate">
                                      {ev.note || ev.paymentMethod}
                                    </span>
                                  </div>
                                  {isPersisted && (
                                    <button
                                      type="button"
                                      disabled={manualHistSavingId === client.id}
                                      onClick={() => { setDeletingHistoryIds((prev) => new Set(prev).add(ev.id)); void onDeleteHistoryEntry(client, ev.id); }}
                                      title="Remover este registro do histórico"
                                      className="text-white/30 hover:text-red-400 p-1 rounded-lg hover:bg-red-500/10 transition-colors self-end sm:self-auto shrink-0 cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        {/* Formulário Rápido para Registrar Evento Manual/Retroativo no Histórico */}
                        <div className="bg-black/40 border border-white/10 rounded-xl p-3 space-y-2.5">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-violet-300 flex items-center gap-1.5">
                            <Plus className="w-3.5 h-3.5" />
                            Adicionar Registro ao Histórico do Cliente
                          </span>
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
                            <select
                              value={manualHistType}
                              onChange={(e) => onManualHistTypeChange(e.target.value as SubscriptionEventType)}
                              className="bg-white/5 border border-white/10 rounded-lg px-2.5 py-2 text-white text-xs focus:outline-none focus:ring-1 focus:ring-violet-500"
                            >
                              <option value="renewal" className="bg-[#1c1c1e]">Renovou Assinatura</option>
                              <option value="reactivation" className="bg-[#1c1c1e]">Renovou Novamente (Voltou)</option>
                              <option value="not_renewed" className="bg-[#1c1c1e]">Mês que Não Renovou</option>
                              <option value="first_subscription" className="bg-[#1c1c1e]">1ª Assinatura</option>
                              <option value="joined" className="bg-[#1c1c1e]">Data que Entrou no App</option>
                            </select>

                            <select
                              value={manualHistOrigin}
                              onChange={(e) => onManualHistOriginChange(e.target.value as PaymentOrigin)}
                              disabled={manualHistType === "not_renewed"}
                              className="bg-white/5 border border-white/10 rounded-lg px-2.5 py-2 text-white text-xs focus:outline-none focus:ring-1 focus:ring-violet-500 disabled:opacity-40"
                            >
                              <option value="manual_admin" className="bg-[#1c1c1e]">🛠️ Renovação Manual (Admin)</option>
                              <option value="app" className="bg-[#1c1c1e]">📱 Pago pelo App (Asaas)</option>
                            </select>

                            <input
                              type="date"
                              value={manualHistDate}
                              onChange={(e) => onManualHistDateChange(e.target.value)}
                              className="bg-white/5 border border-white/10 rounded-lg px-2.5 py-2 text-white text-xs focus:outline-none focus:ring-1 focus:ring-violet-500"
                            />

                            <input
                              type="text"
                              value={manualHistNote}
                              onChange={(e) => onManualHistNoteChange(e.target.value)}
                              placeholder="Observação (opcional)"
                              className="bg-white/5 border border-white/10 rounded-lg px-2.5 py-2 text-white placeholder-white/30 text-xs focus:outline-none focus:ring-1 focus:ring-violet-500"
                            />

                            <button
                              type="button"
                              disabled={manualHistSavingId === client.id}
                              onClick={() => onAddManualHistoryEntry(client)}
                              className="bg-violet-600 hover:bg-violet-500 active:scale-95 text-white font-bold text-xs rounded-lg px-3 py-2 transition-all flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
                            >
                              {manualHistSavingId === client.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Plus className="w-3.5 h-3.5" />
                              )}
                              <span>Registrar</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Drawer de Dispositivos Conectados do Cliente */}
                    {selectedDevicesUser?.id === client.id && (
                      <div className="bg-gradient-to-b from-cyan-950/30 to-[#141416]/95 border border-cyan-500/35 backdrop-blur-xl rounded-2xl p-3.5 sm:p-4 -mt-0.5 space-y-2.5 text-xs mx-1 sm:mx-2 shadow-[0_8px_28px_rgba(6,182,212,0.12)] animate-fade-in">
                        <div className="flex items-center justify-between border-b border-white/10 pb-2">
                          <span className="font-bold text-cyan-300 flex items-center gap-1.5 text-xs sm:text-sm">
                            <Smartphone className="w-4 h-4 text-cyan-400" />
                            Aparelhos Conectados — {client.name || client.email}
                          </span>
                          <button
                            type="button"
                            onClick={() => onSelectedDevicesUserChange(null)}
                            className="text-white/40 hover:text-white p-1 rounded-lg hover:bg-white/10 cursor-pointer"
                            title="Fechar"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                        {(client.devicesList && client.devicesList.length > 0) || playbackNow.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                            {[
                              ...(client.devicesList || []),
                              ...playbackNow
                                .filter((d) => !(client.devicesList || []).some((dev) => dev.id === d.deviceId))
                                .map((d) => ({ id: d.deviceId, name: d.label, type: d.deviceType as any, lastActive: new Date(d.lastSeenAt).toISOString() })),
                            ].map((dev) => { const playingHere = playbackNow.some((d) => d.deviceId === dev.id); return (
                              <div key={dev.id} className={`${playingHere ? "bg-emerald-500/10 border-emerald-400/50" : "bg-white/5 border-white/10"} border rounded-xl p-2.5 flex items-center justify-between gap-3`}>
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <div className="p-2 bg-cyan-500/20 text-cyan-300 rounded-lg shrink-0">
                                    {dev.type === 'tv' ? <Tv className="w-4 h-4" /> : dev.type === 'desktop' ? <Laptop className="w-4 h-4" /> : <Smartphone className="w-4 h-4" />}
                                  </div>
                                  <div className="min-w-0">
                                    <p className="font-semibold text-white truncate text-xs">{dev.name}</p>
                                    <p className="text-[10px] text-white/50 truncate">
                                      Visto {new Date(dev.lastActive).toLocaleDateString('pt-BR')} às {new Date(dev.lastActive).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                                    </p>
                                  </div>
                                </div>
                                {playingHere ? (
                                  <span className="text-[10px] font-bold text-emerald-300 uppercase px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/40 shrink-0">Reproduzindo agora</span>
                                ) : (
                                  <span className="text-[10px] font-mono text-cyan-400/80 uppercase px-2 py-0.5 rounded bg-cyan-500/10 shrink-0">{dev.type}</span>
                                )}
                              </div>
                            ); })}
                          </div>
                        ) : (
                          <p className="text-white/60 py-2">
                            {client.isDevicesEstimated 
                              ? `Nenhum aparelho registrou dados detalhados ainda, mas constam ${client.devicesCount} dispositivo(s) associado(s) por push/atividade recente.`
                              : "Nenhum aparelho ativo registrado recentemente para esta conta."}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })}
            </div>
          )}
        </div>
    </>
  );
}
