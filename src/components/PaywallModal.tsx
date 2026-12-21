import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Check, X, Crown, ShieldCheck, Zap, Lock, CreditCard, ArrowLeft, QrCode, Copy, Sparkles, Download, Users } from 'lucide-react';
import { auth, db } from '../services/firebase';
import { doc, getDoc } from 'firebase/firestore';
import { useSubscription, startTrial, TRIAL_DURATION_MS } from '../hooks/useSubscription';
import { deriveStatus } from '../utils/subscriptionStatus';
import { reconcileSubscription } from '../services/subscriptionReconcile';
import { reportAppError } from './GlobalErrorModal';
import { getFriendlyErrorMessage } from '../utils/errorTranslator';
import {
  requestMicrophonePermission,
  isMicrophonePermissionGranted
} from '../services/voicePermissionService';
import { isSmartTvRuntime } from '../utils/smartTvKeys';

const CREDIT_CARD_DISCOUNT = 1.00;

function formatBrl(value: number): string {
  return value.toFixed(2).replace('.', ',');
}

interface PaywallModalProps {
  isOpen: boolean;
  onClose: () => void;
  /**
   * 'standard' (padrão): assinatura Premium R$ 12,99 (legado R$ 9,90).
   * 'plus': upgrade p/ o Plano Plus R$ 17 — download offline. Reaproveita
   * o mesmo checkout Asaas; o servidor atualiza a recorrência existente
   * (sem segunda cobrança paralela) quando já há assinatura.
   */
  plan?: 'standard' | 'plus';
  /**
   * Reassinar após cancelar a renovação ainda dentro do período pago:
   * isPremium já é true, então o auto-fechar "pagamento reconhecido"
   * não pode disparar — só um vencimento ESTENDIDO prova o novo pagamento.
   */
  allowResubscribe?: boolean;
}

export function PaywallModal({ isOpen, onClose, plan = 'standard', allowResubscribe = false }: PaywallModalProps) {
  const isPlusPlan = plan === 'plus';
  const [step, setStep] = useState<'intro' | 'checkout'>('intro');
  const [activeTab, setActiveTab] = useState<'CREDIT_CARD' | 'PIX'>('CREDIT_CARD');
  const [loading, setLoading] = useState(false);
  // Guarda apenas o UID explicitamente vinculado ao pacote legado de R$ 9,90 no Firestore.
  // Visitantes e novos usuários SEMPRE ficam em R$ 12,99 e nunca veem menção a R$ 9,90.
  const [legacyFeeUid, setLegacyFeeUid] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [pixData, setPixData] = useState<{ encodedImage: string, payload: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [trialLoading, setTrialLoading] = useState(false);
  // Upgrade Plus no meio do ciclo: período base vigente → paga só a
  // diferença (R$ 4,01 base novo / R$ 4,00 base antigo / R$ 7,10 legado, igual no Pix e no cartão),
  // vencimento mantido; Plus só ativa após o pagamento confirmar.
  const [midCycleUpgrade, setMidCycleUpgrade] = useState<{
    difference: number;
    accessUntil: string | null;
    renewalCancelled: boolean;
    currentMethod: 'PIX' | 'CREDIT_CARD' | null;
  } | null>(null);
  // Vencimento ao abrir (modo reassinar): novo pagamento empilha +1 mês.
  const initialExpiryRef = useRef<number | null>(null);
  const reconciledOnOpenRef = useRef(false);
  const [trialError, setTrialError] = useState('');
  
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    cpfCnpj: '',
    postalCode: '',
    addressNumber: '',
    mobilePhone: '',
    holderName: '',
    cardNumber: '',
    expiryMonth: '',
    expiryYear: '',
    ccv: ''
  });

  const { isPremium, isPlus, isVitalicio, trial, loading: subscriptionLoading } = useSubscription();
  const currentUid = auth.currentUser?.uid ?? null;
  // Trial não libera download: no modo Plus a oferta é só o upgrade.
  const canUseTrial = !isPlusPlan && !allowResubscribe && trial.canUseTrial && !!currentUid;
  const baseFee = isPlusPlan ? 17.00 : (currentUid && legacyFeeUid === currentUid ? 9.90 : 12.99);
  const monthlyFeeText = formatBrl(baseFee);
  const cardFee = Number(Math.max(1, baseFee - CREDIT_CARD_DISCOUNT).toFixed(2));
  const cardFeeText = formatBrl(cardFee);
  const upgradeDifferenceText = midCycleUpgrade ? formatBrl(midCycleUpgrade.difference) : null;
  const upgradeAccessUntilText = midCycleUpgrade?.accessUntil
    ? new Date(midCycleUpgrade.accessUntil).toLocaleDateString('pt-BR')
    : null;

  // Anti "cobrança fantasma": só confirma/re-carrega quando o status saiu do
  // loading (Firestore já respondeu). Se o modal estava apenas na tela inicial
  // ('intro', sem checkout/PIX iniciado) e a sessão confirmou Premium/Vitalício,
  // fecha silenciosamente sem alert() nem reload brusco da página.
  useEffect(() => {
    // No modo Plus quem abre já pode ser Premium (base/legado): só fecha
    // sozinho quando o Plus/vitalício confirmar — senão o upgrade nunca
    // apareceria (e o checkout dispararia alerta de pagamento fantasma).
    // Plus EXPIRADO mantém isPlus=true (plano no doc) sem isPremium:
    // confirmar só com isPlus fecharia o upgrade sozinho e o cliente
    // nunca conseguiria renovar o Plus.
    const confirmed = !allowResubscribe && (isPlusPlan ? ((isPlus && isPremium) || isVitalicio) : isPremium);
    if (isOpen && !subscriptionLoading && confirmed) {
      if (step === 'checkout' || pixData) {
        alert("Pagamento reconhecido automaticamente pelo sistema! Seu Premium foi liberado.");
        window.location.reload();
      } else {
        onClose();
      }
    }
  }, [isOpen, isPremium, isPlus, isVitalicio, isPlusPlan, allowResubscribe, subscriptionLoading, step, pixData, onClose]);

  useEffect(() => {
    let cancelled = false;

    if (isOpen && auth.currentUser) {
      const user = auth.currentUser;
      setFormData((prev) => ({
        ...prev,
        name: prev.name || user.displayName || user.email?.split('@')[0] || '',
        email: prev.email || user.email || ''
      }));

      // Verifica no Firestore se o cliente autenticado pertence ao pacote legado (9,90).
      // Novos usuários (12,99 ou sem registro legado) permanecem estritamente em R$ 12,99.
      getDoc(doc(db, "usuarios", user.uid)).then((docSnap) => {
        if (!docSnap.exists()) {
          return getDoc(doc(db, "users", user.uid));
        }
        return docSnap;
      }).then((docSnap) => {
        if (cancelled) return;
        if (docSnap && docSnap.exists()) {
          const data = docSnap.data();
          const rawVal = data.valorMensalidade ?? data.valor ?? data.monthlyFee;
          const isLegacyFee = rawVal === 9.90 || rawVal === "9,90" || rawVal === "9.90";
          setLegacyFeeUid(isLegacyFee ? user.uid : null);
          const expMs = new Date(data.dataExpiracao || data.expirationDate || 0).getTime();
          initialExpiryRef.current = Number.isFinite(expMs) && expMs > 0 ? expMs : null;
          const tipoAcesso = String(data.tipoAcesso || data.accessType || "").toLowerCase();
          const isVitalicioDoc = tipoAcesso === "vitalicio" || tipoAcesso === "vitalício"
            || (Number.isFinite(expMs) && new Date(expMs).getFullYear() >= 2099);
          if (isPlusPlan && !isVitalicioDoc && data.plano !== "plus"
            && (data.assinatura === "ATIVA" || data.subscription === "ACTIVE")
            && Number.isFinite(expMs) && expMs > Date.now()) {
            const lastMethod = String(data.lastPaymentMethod || "");
            const currentMethod = lastMethod.includes("PIX")
              ? 'PIX' as const
              : lastMethod.includes("Cartão") ? 'CREDIT_CARD' as const : null;
            const parsedFee = typeof rawVal === "number" ? rawVal
              : typeof rawVal === "string" ? Number(rawVal.replace(".", "").replace(",", ".")) : NaN;
            const currentListFee = isLegacyFee ? 9.90
              : Number.isFinite(parsedFee) && parsedFee > 0 && parsedFee < 17 ? parsedFee : 12.99;
            setMidCycleUpgrade({
              difference: Number((17.00 - currentListFee).toFixed(2)),
              accessUntil: data.dataExpiracao || data.expirationDate || null,
              renewalCancelled: !!data.subscriptionCancelledAt,
              currentMethod,
            });
            // A diferença é cobrada no método atual da assinatura.
            if (currentMethod) setActiveTab(currentMethod);
          } else {
            setMidCycleUpgrade(null);
          }
        } else {
          setLegacyFeeUid(null);
          setMidCycleUpgrade(null);
        }
      }).catch((err) => {
        if (!cancelled) setLegacyFeeUid(null);
        console.warn("[Paywall] Erro ao buscar valor do cliente:", err);
      });
    } else if (!currentUid) {
      setLegacyFeeUid(null);
      setMidCycleUpgrade(null);
    }

    return () => {
      cancelled = true;
    };
  }, [isOpen, currentUid, isPlusPlan]);

  // Paywall aberto = hora de conferir webhook perdido: se o cliente pagou
  // e o aviso do Asaas se perdeu, o servidor credita e o snapshot fecha
  // este modal sozinho (efeito acima). Uma vez por abertura.
  useEffect(() => {
    if (!isOpen) {
      reconciledOnOpenRef.current = false;
      return;
    }
    if (!currentUid || reconciledOnOpenRef.current) return;
    reconciledOnOpenRef.current = true;
    void reconcileSubscription();
  }, [isOpen, currentUid]);

  // Solicita proativamente a permissão do microfone no primeiro toque no Paywall
  // para deixar o comando de voz "Infinity" pronto para quando o usuário ativar a conta.
  // Em Smart TV nunca (só o botão de voz pede; prompt nativo trava o controle).
  useEffect(() => {
    if (isOpen && !isSmartTvRuntime() && !isMicrophonePermissionGranted()) {
      const askMicOnFirstInteraction = () => {
        requestMicrophonePermission().catch(() => {});
      };
      window.addEventListener('pointerdown', askMicOnFirstInteraction, { once: true });
      return () => {
        window.removeEventListener('pointerdown', askMicOnFirstInteraction);
      };
    }
  }, [isOpen]);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current); }, []);
  // Sem return antecipado: quem fecha é o AnimatePresence abaixo,
  // senão o exit nunca roda e o modal some seco.

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
  };

  const handleSubscribe = async (method: 'CREDIT_CARD' | 'PIX') => {
    const user = auth.currentUser;
    if (!user) {
      setError('Você precisa estar logado para assinar.');
      return;
    }

    if (method === 'CREDIT_CARD') {
      // Basic validation
      if (!formData.cpfCnpj || !formData.postalCode || !formData.addressNumber || !formData.holderName || !formData.cardNumber || !formData.expiryMonth || !formData.expiryYear || !formData.ccv || !formData.mobilePhone) {
        setError('Preencha todos os campos do cartão e endereço.');
        return;
      }
    } else if (method === 'PIX') {
      // Validações estritas do PIX: Nome completo, E-mail e CPF
      const trimmedName = (formData.name || '').trim();
      if (!trimmedName) {
        setError('Preencha o nome completo.');
        return;
      }

      const rawEmail = formData.email || '';
      const trimmedEmail = rawEmail.trim();
      const hasSpacesOrSlashes = /[\s/\\]/.test(rawEmail);
      const isValidEmailFormat = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(trimmedEmail);

      if (!trimmedEmail || hasSpacesOrSlashes || !isValidEmailFormat) {
        setError('Informe um e-mail válido (com @ e domínio, sem barras nem espaços).');
        return;
      }

      const cpfDigits = (formData.cpfCnpj || '').replace(/\D/g, '');
      if (cpfDigits.length !== 11) {
        setError('O CPF deve conter exatamente 11 números.');
        return;
      }
    }

    setLoading(true);
    setError('');

    try {
      const idToken = await user.getIdToken();
      const payload: any = {
        plan: isPlusPlan ? 'plus' : 'standard',
        billingType: method,
        idToken,
      };

      if (method === 'CREDIT_CARD') {
        if (!formData.cpfCnpj) {
           setError('Preencha o CPF/CNPJ.');
           setLoading(false);
           return;
        }
        payload.email = formData.email?.trim() || user.email;
        payload.name = formData.name?.trim() || user.displayName || user.email?.split('@')[0];
        payload.cpfCnpj = formData.cpfCnpj.replace(/\D/g, '');
        payload.creditCard = {
          holderName: formData.holderName,
          number: formData.cardNumber.replace(/\D/g, ''),
          expiryMonth: formData.expiryMonth,
          expiryYear: formData.expiryYear,
          ccv: formData.ccv
        };
        payload.creditCardHolderInfo = {
          name: payload.name,
          email: payload.email,
          cpfCnpj: payload.cpfCnpj,
          postalCode: formData.postalCode.replace(/\D/g, ''),
          addressNumber: formData.addressNumber,
          mobilePhone: formData.mobilePhone.replace(/\D/g, '')
        };
      } else if (method === 'PIX') {
        const trimmedName = formData.name.trim();
        const trimmedEmail = formData.email.trim();
        const cpfDigits = formData.cpfCnpj.replace(/\D/g, '');

        payload.name = trimmedName;
        payload.email = trimmedEmail;
        payload.cpfCnpj = cpfDigits;
      }

      const res = await fetch('/api/create-subscription', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`
        },
        body: JSON.stringify(payload),
      });

      const textData = await res.text();
      let data: any = null;
      try {
        data = JSON.parse(textData);
      } catch (err) {
        // Ignora erro de JSON se for texto puro
      }

      if (!data) {
        throw new Error(`Resposta do servidor não é um JSON válido. Status: ${res.status}`);
      }

      if (!data.success) {
        // Diferença do upgrade é no método atual da assinatura: o
        // servidor diz qual é e a aba troca p/ o cliente só confirmar.
        if (data.upgradeBillingType === 'PIX' || data.upgradeBillingType === 'CREDIT_CARD') {
          setActiveTab(data.upgradeBillingType);
          setError(data.error || 'A diferença do upgrade é cobrada no método atual da sua assinatura.');
          return;
        }
        throw new Error(data.error || 'Erro ao processar assinatura.');
      }

      if (data.paymentConfirmed) {
        // Só com a cobrança CONFIRMED/RECEIVED no Asaas (creditada
        // pelo servidor) o sucesso é anunciado — criar a assinatura
        // ou validar o cartão não é pagamento.
        alert(typeof data.upgradeDifference === 'number'
          ? `Pagamento confirmado! Plano Plus ativado — você pagou só a diferença de R$ ${formatBrl(data.upgradeDifference)} e seu vencimento não mudou. Downloads liberados.`
          : isPlusPlan
            ? "Pagamento confirmado! Plano Plus ativado — downloads liberados."
            : "Assinatura confirmada com sucesso! Bem-vindo(a) ao Premium.");
        window.location.reload();
      } else if (data.cardUpdated) {
        // Troca de cartão com período pago vigente: nada foi cobrado
        // agora; a próxima cobrança usa o cartão novo no vencimento.
        alert("Cartão atualizado com sucesso! A próxima cobrança será feita no vencimento, sem interromper seu acesso.");
        window.location.reload();
      } else if (data.alreadyActive || data.upgraded || data.accessActive) {
        // Servidor reusou/atualizou a assinatura existente (sem cobrança
        // dupla): ciclo já pago ou Plus concedido no upgrade.
        alert(isPlusPlan
          ? "Plano Plus ativado com sucesso! Downloads liberados."
          : "Sua assinatura já está ativa. Bem-vindo(a) de volta ao Premium.");
        window.location.reload();
      } else if (method === 'CREDIT_CARD') {
        // Recusa já volta como erro do servidor; aqui é pendente
        // (análise de risco/processamento): mensagem honesta, sem
        // sucesso falso e sem fechar o paywall como se tivesse pago.
        // Quando confirmar, o snapshot do Firestore fecha sozinho.
        setError(data.paymentStatus === 'AWAITING_RISK_ANALYSIS'
          ? 'Pagamento em análise pelo banco. Assim que for confirmado, seu acesso é liberado automaticamente — não é necessário pagar de novo.'
          : 'A cobrança ainda está em processamento e o acesso ainda não foi liberado. Aguarde um instante; assim que confirmar, o acesso libera automaticamente.');
      } else if (method === 'PIX') {
        // QR gerado = cobrança pendente, nunca sucesso: só o
        // pagamento confirmado (webhook/reconciliação) libera.
        if (data.pixQrCode && data.pixQrCode.encodedImage) {
          setPixData({
            encodedImage: data.pixQrCode.encodedImage,
            payload: data.pixQrCode.payload
          });
        } else if (data.pending) {
          setError('A cobrança ainda não foi gerada e nenhum pagamento foi confirmado. Aguarde um instante e tente novamente.');
        } else {
          throw new Error("O servidor respondeu com sucesso, mas 'pixQrCode' veio ausente ou sem imagem.");
        }
      }
    } catch (err: any) {
      setError(getFriendlyErrorMessage(err, "Não foi possível processar o pagamento. Tente novamente."));
      reportAppError(err, 'Processamento de Pagamento / Assinatura');
    } finally {
      setLoading(false);
    }
  };

  const handleCheckPayment = async () => {
    if (!auth.currentUser) return;
    setLoading(true);
    setError('');

    try {
      // Webhook pode ter se perdido: pede ao servidor p/ consultar o
      // Asaas e creditar o confirmado antes de reler o Firestore.
      await reconcileSubscription({ force: true });
      const docRef = doc(db, "usuarios", auth.currentUser.uid);
      const docSnap = await getDoc(docRef);
      
      let isPaid = false;
      if (docSnap.exists()) {
        const data = docSnap.data();
        // Alinhado com deriveStatus em useSubscription/subscriptionStatus:
        // webhook Asaas escreve assinatura="ATIVA"|"INATIVA", cliente escreve
        // "EXPIRADA"; subscription="ACTIVE"|"INACTIVE" vem de migrations/admin.
        // O check antigo (assinatura==='premium' || isPremium===true ||
        // assinaturaStatus==='ACTIVE') nunca batia — botão de verificar pagamento
        // não confirmava premium nem após PIX confirmado pelo webhook.
        const status = deriveStatus(data);
        // No upgrade, Premium já era true antes de pagar: só o Plus
        // confirmado no doc prova o pagamento do novo plano.
        // Reassinando após cancelar, Premium também já era true: só o
        // vencimento estendido além do inicial prova o novo pagamento.
        if (allowResubscribe) {
          const expMs = new Date(data.dataExpiracao || data.expirationDate || 0).getTime();
          if (initialExpiryRef.current !== null && Number.isFinite(expMs)
            && expMs > initialExpiryRef.current + 12 * 3600 * 1000) {
            isPaid = true;
          }
        } else if (isPlusPlan ? ((status.isPlus && status.isPremium) || status.isVitalicio) : status.isPremium) {
          isPaid = true;
        }
      }

      if (!isPaid && !allowResubscribe) {
        const docRef2 = doc(db, "users", auth.currentUser.uid);
        const docSnap2 = await getDoc(docRef2);
        if (docSnap2.exists()) {
           const data = docSnap2.data();
           const status = deriveStatus(data);
           if (isPlusPlan ? ((status.isPlus && status.isPremium) || status.isVitalicio) : status.isPremium) {
             isPaid = true;
           }
        }
      }
      
      if (isPaid) {
        window.location.reload();
      } else {
        setError('O pagamento via PIX ainda não foi confirmado.');
      }
    } catch (err) {
      setError('Erro ao verificar pagamento. Tente recarregar a página manualmente.');
    } finally {
      setLoading(false);
    }
  };

  const handleCopyPix = () => {
    if (pixData?.payload) {
      navigator.clipboard.writeText(pixData.payload);
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleStartTrial = async () => {
    setTrialLoading(true);
    setTrialError('');
    try {
      const ok = await startTrial();
      if (!ok) {
        setTrialError('Não foi possível ativar o teste. Tente novamente em instantes.');
        return;
      }
      // Recarrega para o app reler o acesso liberado (30 min) direto do Firebase
      window.location.reload();
    } catch (err: any) {
      setTrialError(getFriendlyErrorMessage(err, 'Não foi possível ativar o teste. Tente novamente.'));
    } finally {
      setTrialLoading(false);
    }
  };

  const benefits = [
    ...(isPlusPlan
      ? [
          { icon: <Download size={20} className="text-purple-400" />, text: "Baixe filmes e episódios para assistir offline, sem internet" },
          { icon: <Users size={20} className="text-purple-400" />, text: "2 perfis + 1 Kids e 2 telas ao mesmo tempo em perfis diferentes" },
        ]
      : []),
    { icon: <Zap size={20} className="text-yellow-400" />, text: "Sem popups, sem redirecionamentos chatos" },
    { icon: <ShieldCheck size={20} className="text-green-400" />, text: "Servidores ultrarrápidos e seguros" },
    { icon: <Crown size={20} className="text-purple-400" />, text: "Catálogo (Filmes, Séries, Animes e TV)" },
  ];

  return (
    <AnimatePresence>
      {isOpen && (
        <div key="paywall" className="fixed inset-0 z-[100] flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/80 backdrop-blur-md"
            onClick={onClose}
          />

          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 15 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 15 }}
            className="relative w-full max-w-lg my-auto rounded-2xl sm:rounded-3xl bg-zinc-900 border border-purple-500/30 shadow-[0_0_50px_rgba(168,85,247,0.15)] max-h-[92vh] flex flex-col overflow-y-auto overflow-x-hidden scrollbar-hide"
          >
            {/* Background Glows */}
            <div className="absolute -top-32 -left-32 w-64 h-64 bg-purple-600/30 rounded-full blur-[80px] pointer-events-none" />
            <div className="absolute -bottom-32 -right-32 w-64 h-64 bg-blue-600/30 rounded-full blur-[80px] pointer-events-none" />

            <button
              onClick={onClose}
              className="absolute top-3 right-3 sm:top-4 sm:right-4 z-20 p-2 rounded-full bg-black/40 text-zinc-400 hover:text-white hover:bg-black/60 transition-colors"
              aria-label="Fechar"
            >
              <X size={20} className="sm:w-5 sm:h-5" />
            </button>

            {step === 'intro' ? (
              <div className="pi-site-content-in relative p-5 sm:p-8 text-center flex flex-col items-center">
                <div className="w-12 h-12 sm:w-16 sm:h-16 rounded-xl sm:rounded-2xl bg-gradient-to-br from-purple-500 to-blue-600 p-[2px] mb-4 sm:mb-6 shadow-lg shadow-purple-500/20">
                  <div className="w-full h-full rounded-xl sm:rounded-2xl bg-zinc-900 flex items-center justify-center">
                    <Lock className="text-purple-400 w-6 h-6 sm:w-8 sm:h-8" />
                  </div>
                </div>

                <h2 className="text-2xl sm:text-3xl font-black text-white mb-2">
                  {isPlusPlan ? (
                    <>Plano <span className="text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-blue-400">Plus</span></>
                  ) : (
                    <>Acesso <span className="text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-blue-400">Premium</span></>
                  )}
                </h2>
                <p className="text-xs sm:text-sm text-zinc-400 mb-5 sm:mb-7 max-w-sm">
                  {allowResubscribe
                    ? "Sua renovação está cancelada. Assine de novo para voltar a renovar automaticamente — o novo mês soma ao tempo que você já tem."
                    : midCycleUpgrade
                      ? `Você já pagou este ciclo: pague só a diferença de R$ ${upgradeDifferenceText} e o Plus libera na hora que o pagamento confirmar${upgradeAccessUntilText ? `, com o mesmo vencimento (${upgradeAccessUntilText})` : ""}.`
                      : isPlusPlan
                        ? "Baixe seus filmes e episódios favoritos e assista offline, onde e quando quiser — sem depender de internet."
                        : "Este conteúdo é exclusivo para assinantes. Libere seu acesso e assista sem interrupções."}
                </p>

                <div className="w-full bg-black/40 border border-white/5 rounded-xl sm:rounded-2xl p-4 sm:p-6 mb-5 sm:mb-7 text-left space-y-3 sm:space-y-4">
                  {benefits.map((b, i) => (
                    <div key={i} style={{ ["--pi-delay" as any]: `${Math.min(i, 8) * 35}ms` }} className="pi-site-card-in flex items-center gap-3">
                      <div className="p-1.5 sm:p-2 rounded-lg bg-white/5 border border-white/10 shrink-0">
                        {b.icon}
                      </div>
                      <span className="text-zinc-300 text-xs sm:text-sm font-medium">{b.text}</span>
                    </div>
                  ))}
                </div>

                <button
                  onClick={() => setStep('checkout')}
                  className="group relative w-full py-3.5 sm:py-4 rounded-xl font-bold text-base sm:text-lg overflow-hidden transition-all shadow-lg shadow-purple-600/20"
                >
                  <div className="absolute inset-0 bg-gradient-to-r from-purple-600 to-blue-600 transition-all group-hover:scale-[1.02]" />
                  <span className="relative flex items-center justify-center gap-2 text-white">
                    {allowResubscribe ? `Assinar de novo por R$ ${monthlyFeeText}/mês` : midCycleUpgrade ? `Pagar só a diferença de R$ ${upgradeDifferenceText}` : isPlusPlan ? `Assinar o Plus por R$ ${monthlyFeeText}/mês` : `Assinar agora por R$ ${monthlyFeeText}`} <Crown size={18} className="sm:w-5 sm:h-5" />
                  </span>
                </button>

                <div className="mt-2.5 w-full rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3 py-2 flex items-center justify-center gap-2 text-[11px] sm:text-xs text-emerald-300 font-medium">
                  <Sparkles size={14} className="text-emerald-400 shrink-0" />
                  {midCycleUpgrade ? (
                    <span>
                      Depois do upgrade: <strong className="text-emerald-200">R$ 17,00/mês</strong> no Pix ou <strong className="text-emerald-200">R$ 16,00/mês</strong> no cartão, a partir do seu vencimento atual
                      {midCycleUpgrade.renewalCancelled ? " — sua renovação está cancelada, então o Plus vale até o vencimento e nada renova sozinho" : ""}
                    </span>
                  ) : (
                    <span>
                      No <strong>Cartão de Crédito</strong> sai por <strong className="text-emerald-200">R$ {cardFeeText}/mês</strong> (R$ 1,00 de desconto todo mês)
                    </span>
                  )}
                </div>

                {canUseTrial && (
                  <div className="w-full mt-4 sm:mt-5">
                    <div className="w-full h-px bg-white/10 mb-4 sm:mb-5" />
                    {trialError && (
                      <div className="mb-3 p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs sm:text-sm w-full leading-relaxed">
                        {trialError}
                      </div>
                    )}
                    <button
                      onClick={handleStartTrial}
                      disabled={trialLoading}
                      className="w-full py-3 sm:py-3.5 rounded-xl border border-dashed border-emerald-400/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 hover:text-emerald-200 font-semibold text-sm sm:text-base transition-all cursor-pointer disabled:opacity-70 flex items-center justify-center gap-2"
                    >
                      {trialLoading ? (
                        <div className="w-5 h-5 border-2 border-emerald-300/30 border-t-emerald-300 rounded-full motion-safe:animate-spin" />
                      ) : (
                        <Zap size={18} className="shrink-0" />
                      )}
                      {trialLoading ? "Ativando teste..." : `Testar grátis por ${Math.round(TRIAL_DURATION_MS / 60000)} minutos`}
                    </button>
                    <p className="text-zinc-500 text-[11px] sm:text-xs mt-2 text-center leading-relaxed">
                      Acesso liberado por {Math.round(TRIAL_DURATION_MS / 60000)} minutos. Ao fim do teste, será necessário assinar para continuar assistindo.
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div className="pi-site-content-in relative p-4 sm:p-8 flex flex-col">
                <button 
                  onClick={() => {
                    if (pixData) setPixData(null);
                    else setStep('intro');
                  }}
                  className="flex items-center gap-1.5 text-zinc-400 hover:text-white transition-colors mb-3 sm:mb-5 w-fit text-xs sm:text-sm"
                >
                  <ArrowLeft size={16} className="sm:w-4 sm:h-4" /> Voltar
                </button>
                
                <h2 className="text-lg sm:text-2xl font-black text-white mb-4 sm:mb-5 flex items-center gap-2">
                  <Lock className="text-purple-400 w-5 h-5 sm:w-6 sm:h-6" /> Pagamento Seguro
                </h2>

                {error && (
                  <div className="pi-site-content-in mb-4 sm:mb-5 p-3 sm:p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs sm:text-sm w-full leading-relaxed">
                    {error}
                  </div>
                )}

                {/* Se já gerou o PIX, mostra apenas a tela do QR Code */}
                {pixData ? (
                  <div className="pi-site-content-in flex flex-col items-center">
                    <div className="bg-white p-3 sm:p-4 rounded-2xl mb-4 sm:mb-6 shadow-md">
                      <img src={`data:image/jpeg;base64,${pixData.encodedImage}`} alt="QR Code Pix" className="w-36 h-36 sm:w-44 sm:h-44 object-contain" />
                    </div>
                    
                    <button 
                      onClick={handleCopyPix}
                      className="w-full py-2.5 sm:py-3 bg-zinc-800 hover:bg-zinc-700 rounded-xl text-white font-medium text-xs sm:text-sm flex items-center justify-center gap-2 transition-colors mb-3 sm:mb-4 border border-white/5"
                    >
                      {copied ? <Check size={18} className="pi-site-check-pop text-green-400" /> : <Copy size={18} />}
                      {copied ? "Código Copiado!" : "Copiar código Pix"}
                    </button>

                    <button 
                      onClick={handleCheckPayment}
                      disabled={loading}
                      className="w-full py-3 sm:py-3.5 bg-purple-600 hover:bg-purple-500 rounded-xl text-white font-bold text-sm sm:text-base transition-all shadow-md shadow-purple-600/30 flex items-center justify-center gap-2"
                    >
                      {loading ? (
                        <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full motion-safe:animate-spin" />
                      ) : (
                        "Já paguei / Atualizar"
                      )}
                    </button>
                    
                    <p className="text-zinc-400 text-[11px] sm:text-xs mt-3 sm:mt-4 text-center leading-relaxed">
                      {midCycleUpgrade
                        ? `Este Pix é só a diferença de R$ ${upgradeDifferenceText} do upgrade Plus. Assim que confirmar, o Plus libera e seu vencimento continua o mesmo${upgradeAccessUntilText ? ` (${upgradeAccessUntilText})` : ""}.`
                        : "Assim que pagar no app do seu banco, clique no botão acima para liberar seu acesso."}
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Card Explicativo de Desconto Fidelidade no Cartão de Crédito */}
                    <div className="mb-4 sm:mb-5 rounded-2xl bg-gradient-to-br from-emerald-500/15 via-emerald-950/30 to-zinc-900 border border-emerald-500/35 p-3.5 sm:p-4 shadow-lg shadow-emerald-950/30">
                      <div className="flex items-start gap-3">
                        <div className="p-2 rounded-xl bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 shrink-0 mt-0.5">
                          <Sparkles size={18} />
                        </div>
                        <div className="min-w-0 flex-1 text-left">
                          <div className="flex items-center gap-2 flex-wrap mb-1">
                            <span className="px-2 py-0.5 rounded-full bg-emerald-500/25 border border-emerald-400/40 text-emerald-200 text-[10px] font-black uppercase tracking-wider">
                              {midCycleUpgrade ? "Upgrade no meio do ciclo • só a diferença" : "Desconto Fidelidade • -R$ 1,00/mês"}
                            </span>
                          </div>
                          {midCycleUpgrade ? (
                            <>
                              <p className="text-white font-bold text-xs sm:text-sm leading-snug">
                                Pague só a diferença de{' '}
                                <span className="text-emerald-300 font-black">R$ {upgradeDifferenceText}</span>{' '}
                                agora
                              </p>
                              <p className="text-zinc-300 text-[11px] sm:text-xs mt-1 leading-relaxed">
                                Seu ciclo atual já está pago{upgradeAccessUntilText ? <> até <strong>{upgradeAccessUntilText}</strong></> : ""} e o vencimento <strong>não muda</strong>. O Plus libera assim que o pagamento confirmar
                                {midCycleUpgrade.renewalCancelled
                                  ? " e vale até o vencimento — sua renovação está cancelada e nada renova sozinho."
                                  : "; a partir do vencimento, o Plus custa R$ 17,00/mês no Pix ou R$ 16,00/mês no cartão."}
                                {midCycleUpgrade.currentMethod
                                  ? ` A diferença é cobrada no método atual da sua assinatura (${midCycleUpgrade.currentMethod === 'PIX' ? 'Pix' : 'cartão'}).`
                                  : ""}
                              </p>
                            </>
                          ) : (
                            <>
                              <p className="text-white font-bold text-xs sm:text-sm leading-snug">
                                Pague{' '}
                                <span className="text-zinc-400 line-through font-medium mr-1">
                                  R$ {monthlyFeeText}
                                </span>
                                <span className="text-emerald-300 font-black">
                                  R$ {cardFeeText}/mês
                                </span>{' '}
                                no Cartão de Crédito
                              </p>
                              <p className="text-zinc-300 text-[11px] sm:text-xs mt-1 leading-relaxed">
                                Assinando no cartão de crédito, você ganha <strong>R$ 1,00 de desconto todo mês</strong> e sua assinatura renova automaticamente sem precisar gerar código nem correr risco de perder o acesso. Cancele quando quiser.
                              </p>
                            </>
                          )}
                          {midCycleUpgrade ? null : activeTab === 'CREDIT_CARD' ? (
                            <div className="mt-2 inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-300">
                              <Check size={13} className="pi-site-check-pop text-emerald-400 shrink-0" />
                              <span>Desconto de R$ 1,00 aplicado automaticamente no cartão</span>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setActiveTab('CREDIT_CARD')}
                              className="mt-2.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 font-bold text-[11px] transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <CreditCard size={13} />
                              <span>Trocar para Cartão e pagar R$ {cardFeeText}/mês</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Tabs de Seleção de Método */}
                    <div className="flex bg-black/40 rounded-xl p-1 mb-4 sm:mb-6 border border-white/10">
                      <button
                        onClick={() => setActiveTab('CREDIT_CARD')}
                        disabled={!!midCycleUpgrade?.currentMethod && midCycleUpgrade.currentMethod !== 'CREDIT_CARD'}
                        className={`flex-1 py-2 sm:py-2.5 rounded-lg text-xs sm:text-sm font-medium flex items-center justify-center gap-1.5 sm:gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${activeTab === 'CREDIT_CARD' ? 'pi-site-chip-pop bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'}`}
                      >
                        <CreditCard size={16} className="sm:w-4 sm:h-4" />
                        <span>Cartão</span>
                        <span className="px-1.5 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-black">
                          -R$ 1
                        </span>
                      </button>
                      <button
                        onClick={() => setActiveTab('PIX')}
                        disabled={!!midCycleUpgrade?.currentMethod && midCycleUpgrade.currentMethod !== 'PIX'}
                        className={`flex-1 py-2 sm:py-2.5 rounded-lg text-xs sm:text-sm font-medium flex items-center justify-center gap-1.5 sm:gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${activeTab === 'PIX' ? 'pi-site-chip-pop bg-zinc-800 text-white shadow-sm' : 'text-zinc-400 hover:text-white'}`}
                      >
                        <QrCode size={16} className="sm:w-4 sm:h-4" />
                        <span>Pix Nativo</span>
                      </button>
                    </div>

                    {activeTab === 'CREDIT_CARD' && (
                      <div className="space-y-3 sm:space-y-4">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                          <div>
                            <label className="text-xs text-zinc-400 mb-1 block">CPF/CNPJ *</label>
                            <input 
                              type="text" name="cpfCnpj" value={formData.cpfCnpj} onChange={handleChange}
                              className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors"
                              placeholder="000.000.000-00"
                            />
                          </div>
                          <div>
                            <label className="text-xs text-zinc-400 mb-1 block">Celular (com DDD) *</label>
                            <input 
                              type="text" name="mobilePhone" value={formData.mobilePhone} onChange={handleChange}
                              className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors"
                              placeholder="(11) 99999-9999"
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-3 gap-2.5 sm:gap-4">
                          <div className="col-span-2">
                            <label className="text-xs text-zinc-400 mb-1 block">CEP *</label>
                            <input 
                              type="text" name="postalCode" value={formData.postalCode} onChange={handleChange}
                              className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors"
                              placeholder="00000-000"
                            />
                          </div>
                          <div>
                            <label className="text-xs text-zinc-400 mb-1 block">Número *</label>
                            <input 
                              type="text" name="addressNumber" value={formData.addressNumber} onChange={handleChange}
                              className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors"
                              placeholder="Ex: 123"
                            />
                          </div>
                        </div>

                        <div className="h-px w-full bg-white/10 my-1 sm:my-2" />

                        <div>
                          <label className="text-xs text-zinc-400 mb-1 block">Nome impresso no cartão *</label>
                          <input 
                            type="text" name="holderName" value={formData.holderName} onChange={handleChange}
                            className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors uppercase"
                            placeholder="NOME COMO ESTÁ NO CARTÃO"
                          />
                        </div>
                        <div>
                          <label className="text-xs text-zinc-400 mb-1 block">Número do Cartão *</label>
                          <input 
                            type="text" name="cardNumber" value={formData.cardNumber} onChange={handleChange}
                            className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors"
                            placeholder="0000 0000 0000 0000"
                          />
                        </div>
                        <div className="grid grid-cols-3 gap-2 sm:gap-4">
                          <div>
                            <label className="text-xs text-zinc-400 mb-1 block">Mês (MM) *</label>
                            <input 
                              type="text" name="expiryMonth" value={formData.expiryMonth} onChange={handleChange}
                              className="w-full bg-black/40 border border-white/10 rounded-xl px-2 sm:px-3 py-2.5 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors text-center"
                              placeholder="12" maxLength={2}
                            />
                          </div>
                          <div>
                            <label className="text-xs text-zinc-400 mb-1 block">Ano (AAAA) *</label>
                            <input 
                              type="text" name="expiryYear" value={formData.expiryYear} onChange={handleChange}
                              className="w-full bg-black/40 border border-white/10 rounded-xl px-2 sm:px-3 py-2.5 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors text-center"
                              placeholder="2030" maxLength={4}
                            />
                          </div>
                          <div>
                            <label className="text-xs text-zinc-400 mb-1 block">CVV *</label>
                            <input 
                              type="text" name="ccv" value={formData.ccv} onChange={handleChange}
                              className="w-full bg-black/40 border border-white/10 rounded-xl px-2 sm:px-3 py-2.5 sm:py-3 text-white text-xs sm:text-sm outline-none focus:border-purple-500 transition-colors text-center"
                              placeholder="123" maxLength={4}
                            />
                          </div>
                        </div>
                      </div>
                    )}

                    {activeTab === 'PIX' && (
                      <div className="space-y-3 sm:space-y-4 py-1">
                        <div className="flex items-center gap-2.5 sm:gap-3 bg-purple-500/10 border border-purple-500/20 p-2.5 sm:p-3 rounded-xl mb-2 sm:mb-4">
                          <QrCode size={20} className="text-purple-400 shrink-0 sm:w-6 sm:h-6" />
                          <div className="text-left">
                            <p className="text-white text-xs font-semibold">Pagamento Instantâneo via Pix</p>
                            <p className="text-zinc-400 text-[11px]">Preencha os dados abaixo para gerar o QR Code.</p>
                          </div>
                        </div>

                        <div>
                          <label htmlFor="pix-input-name" className="text-xs text-zinc-400 mb-1 block">Nome Completo *</label>
                          <input 
                            id="pix-input-name"
                            type="text" 
                            name="name" 
                            value={formData.name} 
                            onChange={handleChange}
                            className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white outline-none focus:border-purple-500 transition-colors text-xs sm:text-sm"
                            placeholder="Nome completo do titular"
                          />
                        </div>

                        <div>
                          <label htmlFor="pix-input-email" className="text-xs text-zinc-400 mb-1 block">E-mail *</label>
                          <input 
                            id="pix-input-email"
                            type="email" 
                            name="email" 
                            value={formData.email} 
                            onChange={handleChange}
                            className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white outline-none focus:border-purple-500 transition-colors text-xs sm:text-sm"
                            placeholder="seuemail@exemplo.com"
                          />
                        </div>

                        <div>
                          <label htmlFor="pix-input-cpf" className="text-xs text-zinc-400 mb-1 block">CPF (11 números) *</label>
                          <input 
                            id="pix-input-cpf"
                            type="text" 
                            name="cpfCnpj" 
                            value={formData.cpfCnpj} 
                            onChange={handleChange}
                            maxLength={14}
                            className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-white outline-none focus:border-purple-500 transition-colors text-xs sm:text-sm"
                            placeholder="000.000.000-00"
                          />
                        </div>
                      </div>
                    )}

                    <button
                      onClick={() => handleSubscribe(activeTab)}
                      disabled={loading}
                      className="mt-5 sm:mt-7 group relative w-full py-3.5 sm:py-4 rounded-xl font-bold text-base sm:text-lg overflow-hidden transition-all disabled:opacity-70 shadow-lg shadow-purple-600/20"
                    >
                      <div className="absolute inset-0 bg-gradient-to-r from-purple-600 to-blue-600 transition-all group-hover:scale-[1.02]" />
                      <span className="relative flex items-center justify-center gap-2 text-white">
                        {loading ? (
                          <div className="w-5 h-5 sm:w-6 sm:h-6 border-2 border-white/30 border-t-white rounded-full motion-safe:animate-spin" />
                        ) : midCycleUpgrade ? (
                          <>
                            {activeTab === 'PIX'
                              ? `Gerar PIX de R$ ${upgradeDifferenceText} (só a diferença)`
                              : `Pagar só a diferença de R$ ${upgradeDifferenceText}`}
                            <Check size={18} className="sm:w-5 sm:h-5" />
                          </>
                        ) : activeTab === 'PIX' ? (
                          <>
                            Gerar PIX de R$ {monthlyFeeText} <Check size={18} className="sm:w-5 sm:h-5" />
                          </>
                        ) : (
                          <>
                            <span className="text-white/60 line-through text-xs sm:text-sm font-medium">
                              R$ {monthlyFeeText}
                            </span>
                            <span>Pagar R$ {cardFeeText}/mês</span>
                            <Check size={18} className="sm:w-5 sm:h-5" />
                          </>
                        )}
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
