import React from "react";
import { Users, CreditCard, Clock, Activity, Eye, Smartphone } from "lucide-react";

export interface AdminUsersStats {
  total: number;
  active: number;
  inactive: number;
  watchingNow: number;
  totalDevices: number;
}

interface AdminUsersDashboardProps {
  stats: AdminUsersStats;
  loadingUsers: boolean;
  onWatchingNowClick: () => void;
}

export function AdminUsersDashboard({ stats, loadingUsers, onWatchingNowClick }: AdminUsersDashboardProps) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-4 sm:gap-5 xl:gap-6">
  
      {/* Card 1: Total Users */}
      <div className="pi-admin-row-in bg-[#1c1c1e]/60 border border-white/5 backdrop-blur-xl rounded-[28px] p-6 shadow-xl flex flex-col hover:bg-[#1c1c1e]/80 transition-colors">
        <div className="flex items-center gap-4 mb-4 text-white/70">
          <div className="p-3 bg-blue-500/20 text-blue-400 rounded-[18px]">
            <Users className="w-6 h-6" />
          </div>
          <span className="font-semibold">Contas Criadas</span>
        </div>
        {loadingUsers ? (
          <div className="h-10 min-w-[48px] w-12 bg-white/10 rounded-xl pi-admin-skeleton my-0.5" />
        ) : (
          <div className="min-w-[48px] w-fit text-center text-4xl font-black text-white whitespace-nowrap"><span key={stats.total} className="pi-admin-count-pop">{stats.total}</span></div>
        )}
        <p className="text-white/40 text-sm mt-2 font-medium">Total de registros no banco</p>
      </div>

      {/* Card 2: Active Paid */}
      <div className="pi-admin-row-in bg-[#1c1c1e]/60 border border-white/5 backdrop-blur-xl rounded-[28px] p-6 shadow-xl flex flex-col hover:bg-[#1c1c1e]/80 transition-colors">
        <div className="flex items-center gap-4 mb-4 text-white/70">
          <div className="p-3 bg-green-500/20 text-green-400 rounded-[18px]">
            <CreditCard className="w-6 h-6" />
          </div>
          <span className="font-semibold">Assinaturas Ativas</span>
        </div>
        {loadingUsers ? (
          <div className="h-10 min-w-[48px] w-12 bg-green-500/20 rounded-xl pi-admin-skeleton my-0.5" />
        ) : (
          <div className="min-w-[48px] w-fit text-center text-4xl font-black text-green-400 whitespace-nowrap"><span key={stats.active} className="pi-admin-count-pop">{stats.active}</span></div>
        )}
        <p className="text-white/40 text-sm mt-2 font-medium">Pagamentos em dia</p>
      </div>

      {/* Card 3: Inactive/Overdue */}
      <div className="pi-admin-row-in bg-[#1c1c1e]/60 border border-white/5 backdrop-blur-xl rounded-[28px] p-6 shadow-xl flex flex-col hover:bg-[#1c1c1e]/80 transition-colors">
        <div className="flex items-center gap-4 mb-4 text-white/70">
          <div className="p-3 bg-red-500/20 text-red-400 rounded-[18px]">
            <Clock className="w-6 h-6" />
          </div>
          <span className="font-semibold">Inativas / Atrasadas</span>
        </div>
        {loadingUsers ? (
          <div className="h-10 min-w-[48px] w-12 bg-red-500/20 rounded-xl pi-admin-skeleton my-0.5" />
        ) : (
          <div className="min-w-[48px] w-fit text-center text-4xl font-black text-red-400 whitespace-nowrap"><span key={stats.inactive} className="pi-admin-count-pop">{stats.inactive}</span></div>
        )}
        <p className="text-white/40 text-sm mt-2 font-medium">Requer atenção ou cobrança</p>
      </div>

      {/* Card 4: Watching Now */}
      <div 
        onClick={onWatchingNowClick}
        role="button"
        tabIndex={0}
        title="Clique para ver os usuários assistindo agora"
        className="pi-admin-row-in group bg-gradient-to-br from-orange-600/20 to-orange-900/20 hover:from-orange-600/30 hover:to-orange-900/30 border border-orange-500/20 hover:border-orange-500/40 backdrop-blur-xl rounded-[28px] p-6 shadow-[0_0_30px_rgba(234,88,12,0.15)] flex flex-col relative overflow-hidden cursor-pointer transition-all hover:scale-[1.02] active:scale-[0.98]"
      >
        <div className="absolute top-0 right-0 w-32 h-32 bg-orange-500/10 rounded-full blur-3xl -mr-10 -mt-10 pointer-events-none"></div>
        <div className="flex items-center justify-between mb-4 text-white/90">
          <div className="flex items-center gap-3">
            <div className="p-3 bg-orange-500 text-white rounded-[18px] shadow-lg motion-safe:animate-pulse">
              <Activity className="w-6 h-6" />
            </div>
            <span className="font-bold text-lg">Assistindo Agora</span>
          </div>
          <div className="w-8 h-8 rounded-full bg-orange-500/10 border border-orange-500/20 flex items-center justify-center shrink-0 transition-colors group-hover:bg-orange-500/20">
            <Eye className="w-4 h-4 text-orange-400" />
          </div>
        </div>
        {loadingUsers ? (
          <div className="h-12 min-w-[48px] w-12 bg-orange-500/20 rounded-xl pi-admin-skeleton my-0.5" />
        ) : (
          <div className="min-w-[48px] w-fit text-center text-5xl font-black text-white drop-shadow-md whitespace-nowrap"><span key={stats.watchingNow} className="pi-admin-count-pop">{stats.watchingNow}</span></div>
        )}
        <p className="text-orange-200/60 text-sm mt-2 font-medium flex items-center gap-2">
          <span className="relative flex h-2 w-2 ml-1">
            <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
          </span>
          Ativos nos últimos 5 minutos
        </p>
      </div>

      {/* Card 5: Dispositivos Conectados */}
      <div className="pi-admin-row-in bg-[#1c1c1e]/60 border border-white/5 backdrop-blur-xl rounded-[28px] p-6 shadow-xl flex flex-col hover:bg-[#1c1c1e]/80 transition-colors">
        <div className="flex items-center gap-4 mb-4 text-white/70">
          <div className="p-3 bg-cyan-500/20 text-cyan-400 rounded-[18px]">
            <Smartphone className="w-6 h-6" />
          </div>
          <span className="font-semibold">Aparelhos Conectados</span>
        </div>
        {loadingUsers ? (
          <div className="h-10 min-w-[48px] w-12 bg-cyan-500/20 rounded-xl pi-admin-skeleton my-0.5" />
        ) : (
          <div className="min-w-[48px] w-fit text-center text-4xl font-black text-cyan-400 whitespace-nowrap"><span key={stats.totalDevices} className="pi-admin-count-pop">{stats.totalDevices}</span></div>
        )}
        <p className="text-white/40 text-sm mt-2 font-medium">Dispositivos ativos em contas</p>
      </div>

    </div>
  );
}
