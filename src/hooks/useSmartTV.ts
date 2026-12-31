import { useState, useEffect, useRef, useCallback } from 'react';
import {
  findActiveTrapContainer,
  getFocusableElements as queryFocusableElements,
  isFocusableVisible,
  resolveTrapIndex,
} from '../utils/focusTrap';
import { decideRemoteKey, isSmartTvDevice, shouldDedupeBack } from '../utils/smartTvKeys';
import { isEditableTarget } from '../utils/playerKeyboardShortcuts';
import { getPlayerShellState } from '../utils/playerShellState';
import { scrollWithinContainer } from '../utils/scrollWithinContainer';

/**
 * Hook global de navegação para Smart TV e controles remotos físicos.
 * Compatível com Samsung Tizen, LG webOS, Android TV, Fire TV Stick, Roku e navegadores TV.
 *
 * Contrato de teclas (dono único, sem ação dupla — ver utils/smartTvKeys):
 * - Setas/Enter só são da navegação espacial quando ela está ativa (TV
 *   detectada, foco TV estabelecido ou foco num controle). Nesse caso o
 *   evento é consumido com preventDefault + stopPropagation em capture,
 *   então a skin NÃO executa seek/play junto. Fora disso o evento segue
 *   intacto para a skin (seek ±10s, volume ↑/↓, Enter = play/pause).
 * - Voltar dispara UMA vez o evento cancelável `playinfinity:tv_back`
 *   (detail: { handled: false } — o ouvinte pode marcar handled=true ou
 *   chamar preventDefault()). history.back() NÃO é chamado junto (era a
 *   duplicação: App fechava o modal E o popstate mexia na view embaixo);
 *   só entra como fallback se `fallbackHistoryBack: true` e ninguém tratou.
 * - Controles ocultos (opacity-0 no container, visibility, aria-hidden,
 *   inert, data-tv-hidden/data-no-tv-focus) nunca recebem foco espacial.
 * - Com modal aberto (role=dialog aria-modal ou data-focus-trap), as setas
 *   ficam restritas ao modal; Tab circula dentro dele (se o modal já usa
 *   useFocusTrap, ele é o dono de Tab/Escape e este hook não disputa).
 */
export interface UseSmartTVOptions {
  /** history.back() quando o tv_back não foi tratado por ninguém. */
  fallbackHistoryBack?: boolean;
  /**
   * Player aberto (ex.: playerModal.isOpen no App): suspende a navegação
   * espacial para as setas/Enter irem para a skin (seek/volume/play),
   * salvo foco em controle ou modal aberto. Alternativa sem prop: marcar
   * a raiz do player com data-player-open="true".
   */
  spatialNavSuspended?: boolean;
}

export function useSmartTV(options: UseSmartTVOptions = {}) {
  const fallbackHistoryBackRef = useRef(options.fallbackHistoryBack ?? false);
  fallbackHistoryBackRef.current = options.fallbackHistoryBack ?? false;
  const spatialNavSuspendedRef = useRef(options.spatialNavSuspended ?? false);
  spatialNavSuspendedRef.current = options.spatialNavSuspended ?? false;

  const [isSmartTV] = useState(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
    // Desktop grande sem touch NÃO é TV (mouse = pointer fine + hover):
    // a heurística antiga desligava o gate de push e sequestrava as
    // setas de rolagem em praticamente todo PC. Ver isSmartTvDevice.
    const mm = (q: string) => {
      try { return window.matchMedia(q).matches; } catch { return false; }
    };
    return isSmartTvDevice({
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      screenWidth: typeof screen !== 'undefined' ? screen.width : 0,
      screenHeight: typeof screen !== 'undefined' ? screen.height : 0,
      hasTouch: 'ontouchstart' in window,
      pointerFine: mm('(pointer: fine)'),
      hoverHover: mm('(hover: hover)'),
    });
  });

  const currentFocusedRef = useRef<HTMLElement | null>(null);
  const lastBackAtRef = useRef(0);

  /**
   * Raiz do player EXPANDIDO (VOD ou Live), ou null no mini/sem player.
   * Sem isto a navegação espacial varria o documento inteiro: com foco
   * num controle do player, a seta pousava num card da home atrás do
   * modal e o Enter ativava o card com o player aberto. E o Live nem
   * contava como "player aberto" (só a skin VOD tem data-player-open),
   * então ←/→ trocavam o foco em vez de trocar de canal e ↑/↓ não
   * mexiam no volume. No mini, quem manda é a página (navegar a home).
   */
  const findExpandedPlayerScope = useCallback((): HTMLElement | null => {
    if (typeof document === 'undefined') return null;
    const shell = getPlayerShellState();
    if (!shell.liveMini) {
      const live = document.querySelector<HTMLElement>('[data-live-player="true"]');
      if (live) return live;
    }
    if (!shell.playerMini) {
      const skin = document.querySelector<HTMLElement>('[data-player-open="true"]');
      if (skin) {
        // Sobe até a raiz fixa que cobre a viewport (modal do player:
        // inclui header/picker fora da skin no modo card; no expandido
        // é o palco). Sem ancestral assim, a própria skin é o escopo.
        let node: HTMLElement | null = skin;
        while (node && node !== document.body) {
          const rect = node.getBoundingClientRect();
          if (rect.width >= window.innerWidth * 0.9 && rect.height >= window.innerHeight * 0.9) {
            return node;
          }
          node = node.parentElement;
        }
        return skin;
      }
    }
    return null;
  }, []);

  const getFocusableElements = useCallback((): HTMLElement[] => {
    if (typeof document === 'undefined') return [];
    // Modal aberto restringe a navegação a ele (focus-trap espacial);
    // player expandido restringe ao player (nunca à página atrás).
    const scope = findActiveTrapContainer() ?? findExpandedPlayerScope() ?? document;
    return queryFocusableElements(scope, { minSize: 16 });
  }, [findExpandedPlayerScope]);

  const setElementFocused = useCallback((el: HTMLElement | null) => {
    if (!el || !isFocusableVisible(el)) return;

    document.querySelectorAll('[data-tv-focused="true"], .tv-focused').forEach(prev => {
      prev.removeAttribute('data-tv-focused');
      prev.classList.remove('tv-focused');
    });

    currentFocusedRef.current = el;
    el.setAttribute('data-tv-focused', 'true');
    el.classList.add('tv-focused');

    try {
      el.focus({ preventScroll: true });
    } catch (e) {
      el.focus();
    }

    // Dentro de diálogo/player, focar nunca rola a janela: rolar o
    // documento em fullscreen deslocava o palco e sobrava faixa preta
    // embaixo (drawer de episódios, Near 2026-12-26). Só a lista
    // rolável do overlay se move.
    if (el.closest('[role="dialog"], [data-player-open="true"], [data-live-player="true"]')) {
      scrollWithinContainer(el, { block: 'nearest', inline: 'center', behavior: document.body.classList.contains('is-smart-tv') ? 'auto' : 'smooth' });
      return;
    }

    const rect = el.getBoundingClientRect();
    const topOffset = 100;
    const bottomOffset = 110;

    const scrollContainer = el.closest('.overflow-x-auto, [data-horizontal-scroll="true"], .group\\/row');
    if (scrollContainer && scrollContainer !== el) {
      const cardRect = el.getBoundingClientRect();
      const contRect = scrollContainer.getBoundingClientRect();
      if (cardRect.left < contRect.left + 20 || cardRect.right > contRect.right - 20) {
        el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: document.body.classList.contains('is-smart-tv') ? 'auto' : 'smooth' });
      }
    }

    if (rect.top < topOffset) {
      const targetScrollY = Math.max(0, window.scrollY + rect.top - topOffset);
      window.scrollTo({ top: targetScrollY, behavior: document.body.classList.contains('is-smart-tv') ? 'auto' : 'smooth' });
    } else if (rect.bottom > window.innerHeight - bottomOffset) {
      const targetScrollY = window.scrollY + (rect.bottom - window.innerHeight) + bottomOffset;
      window.scrollTo({ top: targetScrollY, behavior: document.body.classList.contains('is-smart-tv') ? 'auto' : 'smooth' });
    }
  }, []);

  const focusInitialElement = useCallback(() => {
    document.body.classList.add('using-keyboard');
    if (isSmartTV) { document.body.classList.add('is-smart-tv'); document.documentElement.classList.add('is-smart-tv'); }

    const trap = findActiveTrapContainer();
    const playerScope = trap ? null : findExpandedPlayerScope();
    const scope: ParentNode = trap ?? playerScope ?? document;

    const primary = scope.querySelector<HTMLElement>('[data-tv-primary="true"]');
    if (primary && isFocusableVisible(primary)) {
      const r = primary.getBoundingClientRect();
      if (trap || playerScope || (r.top >= 0 && r.bottom <= window.innerHeight)) {
        setElementFocused(primary);
        return;
      }
    }

    if (!trap && !playerScope) {
      const heroBtn = document.querySelector<HTMLElement>('button.bg-orange-600');
      if (heroBtn && isFocusableVisible(heroBtn)) {
        const r = heroBtn.getBoundingClientRect();
        if (r.top >= 0 && r.bottom <= window.innerHeight) {
          setElementFocused(heroBtn);
          return;
        }
      }
      const activeNav = document.querySelector<HTMLElement>(
        '[data-active-nav="true"], header nav button.bg-orange-600\\/20'
      );
      if (activeNav && isFocusableVisible(activeNav)) {
        setElementFocused(activeNav);
        return;
      }
    }

    const focusables = getFocusableElements();
    if (focusables.length > 0) {
      const firstInView = focusables.find(el => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight;
      }) || focusables[0];
      setElementFocused(firstInView);
    }
  }, [findExpandedPlayerScope, getFocusableElements, isSmartTV, setElementFocused]);

  const handleBack = useCallback((): boolean => {
    const now = performance.now();
    if (shouldDedupeBack(lastBackAtRef.current, now)) return true; // já tratado
    lastBackAtRef.current = now;

    const detail = { handled: false };
    const event = new CustomEvent('playinfinity:tv_back', { cancelable: true, detail });
    window.dispatchEvent(event);
    const handled = event.defaultPrevented || detail.handled;
    if (!handled && fallbackHistoryBackRef.current && window.history.length > 1) {
      window.history.back();
    }
    return true;
  }, []);

  const triggerDirectionalNav = useCallback((direction: 'up' | 'down' | 'left' | 'right' | 'enter' | 'back'): boolean => {
    document.body.classList.add('using-keyboard');
    if (isSmartTV) { document.body.classList.add('is-smart-tv'); document.documentElement.classList.add('is-smart-tv'); }

    if (direction === 'back') return handleBack();

    if (direction === 'enter') {
      // O foco REAL manda: navegar com o controle até A, clicar/tabular
      // até B e apertar Enter clicava A de novo (ref velha vencia).
      const focused = document.activeElement as HTMLElement | null;
      const active =
        focused && focused !== document.body && isFocusableVisible(focused)
          ? focused
          : currentFocusedRef.current;
      if (active && active !== document.body && !active.closest('.virtual-remote-container') && isFocusableVisible(active)) {
        active.click();
        return true;
      }
      focusInitialElement();
      return true;
    }

    const focusable = getFocusableElements();
    if (focusable.length === 0) return false;

    // Foco real (clique/Tab) é a origem; a ref TV só vale se o foco
    // real não estiver num focável do escopo (ex.: body).
    const activeEl = document.activeElement as HTMLElement | null;
    let current: HTMLElement | null =
      activeEl && focusable.includes(activeEl) ? activeEl : currentFocusedRef.current;
    if (!current || !focusable.includes(current)) {
      focusInitialElement();
      return true;
    }

    const currentRect = current.getBoundingClientRect();
    const currentCenterX = currentRect.left + currentRect.width / 2;
    const currentCenterY = currentRect.top + currentRect.height / 2;

    let bestCandidate: HTMLElement | null = null;

    if (direction === 'down' || direction === 'up') {
      const down = direction === 'down';
      const candidates = focusable
        .filter(el => el !== current)
        .map(el => {
          const rect = el.getBoundingClientRect();
          const centerY = rect.top + rect.height / 2;
          return { el, rect, edge: down ? rect.top : rect.bottom, centerDy: down ? centerY - currentCenterY : currentCenterY - centerY };
        })
        .filter(item => item.centerDy > 15 || (down ? item.edge > currentRect.bottom - 5 : item.edge < currentRect.top + 5))
        .sort((a, b) => (down ? a.edge - b.edge : b.edge - a.edge));

      if (candidates.length > 0) {
        const firstEdge = candidates[0].edge;
        const nextRow = candidates
          .filter(c => Math.abs(c.edge - firstEdge) <= 45)
          .sort((a, b) => a.rect.left - b.rect.left);
        const primary = nextRow.find(c => c.el.getAttribute('data-tv-primary') === 'true');
        bestCandidate = primary ? primary.el : nextRow[0].el;
      }
    } else {
      const right = direction === 'right';
      const currentContainer = current.closest('.overflow-x-auto, .group\\/row, [role="region"]');
      if (currentContainer && currentContainer !== current) {
        const siblings = Array.from(
          currentContainer.querySelectorAll<HTMLElement>('button, a[href], [tabindex="0"], [role="button"]')
        ).filter(el => focusable.includes(el));
        const idx = siblings.indexOf(current);
        if (right && idx !== -1 && idx < siblings.length - 1) bestCandidate = siblings[idx + 1];
        if (!right && idx > 0) bestCandidate = siblings[idx - 1];
      }

      if (!bestCandidate) {
        const candidates = focusable
          .filter(el => el !== current)
          .map(el => {
            const rect = el.getBoundingClientRect();
            const centerX = rect.left + rect.width / 2;
            const centerY = rect.top + rect.height / 2;
            return {
              el,
              rect,
              dx: right ? centerX - currentCenterX : currentCenterX - centerX,
              dy: Math.abs(centerY - currentCenterY),
            };
          })
          .filter(item => item.dx > 5);

        const sameRow = candidates.filter(c => c.dy <= Math.max(currentRect.height, c.rect.height) * 1.5 + 35);
        const pool = sameRow.length > 0 ? sameRow : candidates;

        let minScore = Infinity;
        pool.forEach(c => {
          const score = c.dx + c.dy * 3.5;
          if (score < minScore) {
            minScore = score;
            bestCandidate = c.el;
          }
        });
      }
    }

    if (bestCandidate) {
      setElementFocused(bestCandidate);
    } else if (direction === 'up' && !findActiveTrapContainer() && !findExpandedPlayerScope()) {
      // Sem candidato acima: rola pro topo — nunca atrás do player.
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    return true;
  }, [findExpandedPlayerScope, focusInitialElement, getFocusableElements, handleBack, isSmartTV, setElementFocused]);

  useEffect(() => {
    if (isSmartTV) { document.body.classList.add('is-smart-tv'); document.documentElement.classList.add('is-smart-tv'); }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;

      // Tab dentro de modal sem trap gerenciado ou do player expandido:
      // circula no escopo (sem isso o Tab caía na página atrás do modal).
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const trap = findActiveTrapContainer();
        const scope =
          trap && trap.getAttribute('data-focus-trap-managed') !== 'true'
            ? trap
            : !trap
              ? findExpandedPlayerScope()
              : null;
        if (scope) {
          const focusables = queryFocusableElements(scope);
          if (focusables.length > 0) {
            const idx = focusables.indexOf(document.activeElement as HTMLElement);
            e.preventDefault();
            e.stopPropagation();
            setElementFocused(focusables[resolveTrapIndex(idx, focusables.length, e.shiftKey)]);
          }
        }
        return;
      }

      // Enter/Voltar SEGURADO (repeat): consome sem agir. Antes o repeat
      // era "ignore" e vazava pra skin/Live: segurar OK alternava
      // play/pause sem parar e segurar Escape saía do fullscreen E
      // fechava o player no mesmo aperto.
      if (
        e.repeat &&
        (e.key === 'Enter' || e.key === 'Escape' || e.key === 'GoBack' ||
          e.key === 'BrowserBack' || [13, 23, 10009, 461].includes(e.keyCode || e.which))
      ) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }

      const activeEl = document.activeElement as HTMLElement | null;
      const trap = findActiveTrapContainer();
      const decision = decideRemoteKey(
        { key: e.key, keyCode: e.keyCode || e.which, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, repeat: e.repeat },
        {
          isSmartTV,
          hasTvFocus: !!document.querySelector('[data-tv-focused="true"]'),
          focusOnControl:
            !!activeEl &&
            activeEl !== document.body &&
            !activeEl.closest('.virtual-remote-container') &&
            isFocusableVisible(activeEl),
          isEditableTarget: isEditableTarget(activeEl) || isEditableTarget(e.target),
          isRangeTarget:
            activeEl?.tagName === 'INPUT' && (activeEl as HTMLInputElement).type === 'range',
          trapActive: trap?.getAttribute('data-focus-trap-managed') === 'true',
          trapPresent: !!trap,
          // Player expandido (VOD ou Live; mini não conta): setas/Enter
          // são do player (seek/volume/canal), não da navegação.
          playerOpen: spatialNavSuspendedRef.current || !!findExpandedPlayerScope(),
          focusInVirtualRemoteSide:
            !!activeEl?.closest('.virtual-remote-side'),
        },
      );

      if (decision.handle === 'ignore') return; // dono é skin/campo/trap

      // Consumir de verdade: sem stopPropagation a skin (bubble) executava
      // seek/play junto com a navegação espacial (ação dupla).
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      if (decision.handle === 'back') {
        handleBack();
      } else {
        triggerDirectionalNav(decision.action);
      }
    };

    const handleMouseDown = () => {
      document.body.classList.remove('using-keyboard');
      // Mouse assumiu: o foco TV velho não pode continuar sequestrando
      // as setas (hasTvFocus) nem o Enter. Com o controle virtual
      // aberto, quem sincroniza o foco é ele (pointerdown próprio).
      if (!document.querySelector('.virtual-remote-container')) {
        currentFocusedRef.current = null;
        document.querySelectorAll('[data-tv-focused="true"], .tv-focused').forEach(prev => {
          prev.removeAttribute('data-tv-focused');
          prev.classList.remove('tv-focused');
        });
      }
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('mousedown', handleMouseDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('mousedown', handleMouseDown);
    };
  }, [findExpandedPlayerScope, handleBack, isSmartTV, setElementFocused, triggerDirectionalNav]);

  return {
    isSmartTV,
    triggerDirectionalNav,
    setElementFocused,
    focusInitialElement,
    getFocusableElements,
  };
}
