import type { AcquisitionSource } from "../services/referralService";
import type { DeviceSession } from "../services/deviceSessionService";
import type {
  ClientHistorySummary,
  PaymentOrigin,
  SubscriptionHistoryEntry,
} from "../utils/subscriptionHistory";

export interface PlaybackNowDevice {
  deviceId: string;
  label: string;
  deviceType: string;
  profileName: string;
  kind: "vod" | "live" | "cast";
  startedAt: number;
  lastSeenAt: number;
}

export interface ClientUser {
  id: string;
  name?: string;
  email: string;
  subscription: string;
  accessType?: "mensal" | "anual" | "teste" | "vitalicio" | "4horas" | "1dia" | "30min" | "7dias";
  monthlyFee?: string;
  plano?: string;
  expirationDate?: string;
  initialPassword?: string;
  /** Erro ao descriptografar a senha no cofre (chave errada/indisponível). */
  passwordError?: string;
  createdAt?: string;
  lastActive?: string;
  notes?: string;
  fixedDiscount?: number;
  oneTimeDiscount?: number;
  // Canal de aquisição do cliente (saimon / embedtv / null = outro/desconhecido)
  acquisitionSource?: AcquisitionSource | null;
  // Campos de Rastreamento de Indicação em Cadeia
  referralCode?: string;
  referredBy?: string;
  referredByName?: string;
  rootReferrer?: string;
  rootReferrerName?: string;
  referralLevel?: number;
  referralChain?: string[];
  referralStatus?: string;
  trialUntil?: string;
  devices?: Record<string, any>;
  devicesCount?: number;
  devicesList?: DeviceSession[];
  isDevicesEstimated?: boolean;
  /** Aparelhos com player aberto agora (lease vivo); vazio = sem prova. */
  playbackNowDevices?: PlaybackNowDevice[];
  // Controle de Histórico de Assinatura e Renovação
  paymentDate?: string;
  asaasPaymentId?: string;
  asaasPaymentDate?: string;
  subscriptionId?: string;
  createdByAdmin?: boolean;
  firstSubscribedAt?: string;
  lastRenewalAt?: string;
  lastPaymentOrigin?: PaymentOrigin | null;
  lastPaymentMethod?: string;
  subscriptionHistory?: SubscriptionHistoryEntry[];
  historySummary?: ClientHistorySummary;
}
