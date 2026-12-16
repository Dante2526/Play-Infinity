import React, { useEffect, useRef, useState } from "react";

// Faíscas do pop de fogo ao trocar de aba: direção, atraso e tamanho
// (adaptado da barra do Flow Finance, na cor laranja do Play Infinity).
const EMBERS = [
  { x: -16, y: -24, delay: 0, size: 5 },
  { x: -7, y: -32, delay: 40, size: 4 },
  { x: 3, y: -36, delay: 0, size: 6 },
  { x: 12, y: -28, delay: 60, size: 4 },
  { x: 19, y: -18, delay: 20, size: 5 },
  { x: -20, y: -10, delay: 80, size: 4 },
  { x: 22, y: -6, delay: 90, size: 4 },
  { x: 0, y: -22, delay: 110, size: 3 },
] as const;

// Pop de fogo uma vez por troca: só quando esta aba SE TORNA ativa
// (clicar na já ativa ou montar não dispara). Compartilhado entre a
// barra inferior mobile e o header desktop — mesma animação do
// Flow Finance, sem duplicar lógica.
export function useNavFirePop(isActive: boolean): number {
  const wasActiveRef = useRef(isActive);
  const [burstId, setBurstId] = useState(0);
  useEffect(() => {
    if (isActive && !wasActiveRef.current) {
      setBurstId((n) => n + 1);
    }
    if (!isActive) {
      // Troca rápida de aba: o burst da aba anterior não continua
      // estourando ao lado do da nova (um pop por ação).
      setBurstId(0);
    }
    wasActiveRef.current = isActive;
  }, [isActive]);
  useEffect(() => {
    if (!burstId) return;
    // Última faísca: delay 110ms + 650ms de animação = 760ms.
    const timer = setTimeout(() => setBurstId(0), 800);
    return () => clearTimeout(timer);
  }, [burstId]);
  return burstId;
}

// Anéis de chama + faíscas, decorativos (aria-hidden, sem capturar
// toque): navegação/foco/teclado/TV não esperam a animação.
export function NavFireBurst({ burstId }: { burstId: number }) {
  if (!burstId) return null;
  return (
    <span key={`burst-${burstId}`} className="pointer-events-none" aria-hidden="true">
      <span className="pi-nav-flame-ring" />
      <span className="pi-nav-flame-ring pi-nav-flame-ring-delayed" />
      {EMBERS.map((ember, i) => (
        <span
          key={i}
          className="pi-nav-ember"
          style={{
            width: ember.size,
            height: ember.size,
            animationDelay: `${ember.delay}ms`,
            '--ember-x': `${ember.x}px`,
            '--ember-y': `${ember.y}px`,
          } as React.CSSProperties}
        />
      ))}
    </span>
  );
}

// Botão de aba do header desktop com o mesmo pop de fogo da barra
// inferior: burst centrado no rótulo quando a aba se torna ativa.
export function DesktopNavButton({
  onClick,
  isActive,
  className,
  contentClassName = '',
  children,
}: {
  onClick: () => void;
  isActive: boolean;
  className: string;
  contentClassName?: string;
  children: React.ReactNode;
}) {
  const burstId = useNavFirePop(isActive);
  return (
    <button
      onClick={onClick}
      data-active-nav={isActive ? 'true' : undefined}
      aria-current={isActive ? 'page' : undefined}
      className={`relative ${className}`}
    >
      <span className={`relative inline-flex items-center ${contentClassName} ${burstId > 0 ? 'pi-nav-icon-pop' : ''}`}>
        <NavFireBurst burstId={burstId} />
        {children}
      </span>
    </button>
  );
}

export function NavItem({
  onClick,
  icon,
  label,
  isActive
}: {
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  isActive: boolean;
}) {
  const burstId = useNavFirePop(isActive);

  return (
    <button
      onClick={onClick}
      data-active-nav={isActive ? 'true' : undefined}
      aria-current={isActive ? 'page' : undefined}
      data-tv-focusable="true"
      className={`relative flex flex-col items-center justify-center flex-1 py-1 px-1 rounded-full transition-[color,transform] duration-200 motion-reduce:transition-none cursor-pointer select-none motion-safe:active:scale-95 ${
        isActive
          ? 'text-orange-500 font-bold'
          : 'text-white/60 hover:text-white'
      }`}
    >
      <div className={`relative p-1.5 rounded-full transition-[background-color,color,box-shadow,transform] duration-200 motion-reduce:transition-none ${
        isActive
          ? 'bg-orange-500/20 text-orange-500 shadow-[0_0_12px_rgba(234,88,12,0.35)] scale-105'
          : 'text-white/70 hover:text-white'
      }`}>
        <NavFireBurst burstId={burstId} />
        {React.cloneElement(icon as React.ReactElement, {
          className: `w-4 h-4 sm:w-5 sm:h-5 ${isActive ? 'stroke-[2.5]' : 'stroke-[2]'} ${burstId > 0 ? 'pi-nav-icon-pop' : ''}`
        })}
      </div>
      <span className={`text-[10px] sm:text-[11px] mt-0.5 tracking-tight transition-colors ${
        isActive ? 'font-bold text-orange-500' : 'font-medium text-white/60'
      }`}>
        {label}
      </span>
    </button>
  );
}
