"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
} from "react";
import Link from "next/link";
import { NavIcon, type NavGroup, type PanelPage } from "./panelNav";

/**
 * Grupo colapsável da sidebar do painel (`panelNav.tsx` → `NavGroup`).
 *
 * Dois comportamentos conforme o modo da sidebar:
 *
 *  - **expandida**: um botão com `aria-expanded` que abre/fecha a lista de
 *    submenus inline, com animação suave de altura (truque
 *    `grid-template-rows: 0fr → 1fr`) e seta (chevron) que gira ao abrir.
 *    Mais de um grupo pode ficar aberto ao mesmo tempo — o estado é do
 *    <PanelShell> (persistido no `localStorage`).
 *  - **recolhida** (somente ícones): passar o mouse, focar ou clicar no ícone
 *    abre um **flyout** (`fixed`, à direita da sidebar) com os submenus, em vez
 *    de expandir inline. O flyout fecha ao sair com o mouse, ao clicar fora,
 *    ao pressionar Esc ou ao navegar.
 *
 * Acessibilidade: o botão do grupo expõe `aria-expanded`/`aria-controls`, o
 * painel inline fechado fica `inert` (some da ordem de tabulação e da árvore
 * de acessibilidade) e todos os alvos têm foco visível. O flyout usa `fixed`
 * para não ser cortado pelo `overflow-y-auto` do menu.
 */

interface SidebarGroupProps {
  /** Grupo com os filhos já filtrados por permissão de plano. */
  group: NavGroup;
  /** Página destacada atualmente (rota atual). */
  currentPage: PanelPage | null;
  /** Sidebar em modo compacto (somente ícones). */
  isCollapsed: boolean;
  /** Grupo aberto inline (modo expandido). */
  isOpen: boolean;
  /** Abre/fecha o grupo inline (persistido pelo <PanelShell>). */
  onToggle: () => void;
  /** Chamado depois de clicar em um submenu (fecha o drawer no mobile). */
  onNavigate?: () => void;
}

/** Posição (px, viewport) do flyout aberto no modo recolhido. */
interface FlyoutPosition {
  top: number;
  left: number;
}

/** Tempo de espera antes de fechar o flyout (permite mover o mouse até ele). */
const FLYOUT_CLOSE_DELAY_MS = 140;

export function SidebarGroup({
  group,
  currentPage,
  isCollapsed,
  isOpen,
  onToggle,
  onNavigate,
}: SidebarGroupProps) {
  // `useId` evita colisão de ids quando o mesmo grupo está montado duas vezes
  // (sidebar fixa + drawer mobile) em telas grandes.
  const baseId = useId();
  const panelId = `painel-sidebar-group-${group.id}-${baseId}`;
  const flyoutId = `${panelId}-flyout`;
  const flyoutTitleId = `${panelId}-title`;

  const containerRef = useRef<HTMLLIElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [flyout, setFlyout] = useState<FlyoutPosition | null>(null);

  const hasActiveChild = group.children.some(
    (child) => child.page === currentPage
  );
  const isFlyoutOpen = isCollapsed && flyout !== null;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  /** Mede o botão e abre o flyout à direita da sidebar. */
  const openFlyout = useCallback(() => {
    clearCloseTimer();
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setFlyout({ top: rect.top, left: rect.right + 12 });
  }, [clearCloseTimer]);

  /** Fecha com um pequeno atraso (o mouse pode estar indo até o flyout). */
  const scheduleFlyoutClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setFlyout(null);
    }, FLYOUT_CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  const closeFlyout = useCallback(() => {
    clearCloseTimer();
    setFlyout(null);
  }, [clearCloseTimer]);

  // Timer pendente não pode sobreviver ao desmonte do grupo.
  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  // Flyout aberto: clique fora fecha; Esc fecha e devolve o foco ao botão.
  useEffect(() => {
    if (!flyout) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current?.contains(event.target as Node)) return;
      setFlyout(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setFlyout(null);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [flyout]);

  const handleSubItemClick = useCallback(() => {
    closeFlyout();
    onNavigate?.();
  }, [closeFlyout, onNavigate]);

  /** Foco saiu do grupo inteiro (botão + flyout) → agenda o fechamento. */
  const handleBlur = useCallback(
    (event: FocusEvent<HTMLLIElement>) => {
      if (isCollapsed && !event.currentTarget.contains(event.relatedTarget)) {
        scheduleFlyoutClose();
      }
    },
    [isCollapsed, scheduleFlyoutClose]
  );

  return (
    <li ref={containerRef} onBlur={handleBlur} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={isCollapsed ? isFlyoutOpen : isOpen}
        aria-controls={
          isCollapsed ? (isFlyoutOpen ? flyoutId : undefined) : panelId
        }
        onClick={
          isCollapsed ? (isFlyoutOpen ? closeFlyout : openFlyout) : onToggle
        }
        onMouseEnter={isCollapsed ? openFlyout : undefined}
        onMouseLeave={isCollapsed ? scheduleFlyoutClose : undefined}
        className={`relative flex w-full items-center rounded-lg text-[13px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
          isCollapsed ? "justify-center py-2" : "gap-2.5 px-3 py-2"
        } ${
          hasActiveChild
            ? "bg-white/[0.05] text-white"
            : "text-slate-300 hover:bg-white/5 hover:text-slate-100"
        }`}
      >
        {/* Destaque sutil do pai quando um filho está ativo (barra esmaecida). */}
        <span
          aria-hidden="true"
          className={`absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-amber-400 transition-opacity ${
            hasActiveChild ? "opacity-60" : "opacity-0"
          }`}
        />
        <NavIcon name={group.icon} />
        {/* O rótulo permanece no DOM (sr-only) no modo recolhido para manter
            o nome acessível do botão. */}
        <span
          className={
            isCollapsed ? "sr-only" : "flex-1 truncate text-left leading-tight"
          }
        >
          {group.label}
        </span>
        {!isCollapsed && (
          <svg
            aria-hidden="true"
            className={`h-4 w-4 shrink-0 text-slate-500 transition-transform duration-200 ease-out ${
              isOpen ? "rotate-180" : ""
            }`}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            viewBox="0 0 24 24"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>

      {!isCollapsed && (
        /*
         * Painel inline: `grid-rows: 0fr → 1fr` anima a altura sem medir o
         * conteúdo em JS. Fechado fica `inert` (não recebe foco/clique) e os
         * links saem da ordem de tabulação.
         */
        <div
          id={panelId}
          inert={!isOpen}
          aria-hidden={!isOpen}
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
            isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="min-h-0 overflow-hidden">
            <ul className="ml-3 mt-1 space-y-1 border-l border-white/10 pl-2">
              {group.children.map((child) => {
                const isActive = currentPage === child.page;
                return (
                  <li key={child.page}>
                    <Link
                      href={child.href}
                      onClick={handleSubItemClick}
                      aria-current={isActive ? "page" : undefined}
                      tabIndex={isOpen ? undefined : -1}
                      className={`relative flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
                        isActive
                          ? "bg-white/[0.08] text-white"
                          : "text-slate-400 hover:bg-white/5 hover:text-slate-100"
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`absolute -left-2 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-amber-400 transition-opacity ${
                          isActive ? "opacity-100" : "opacity-0"
                        }`}
                      />
                      <NavIcon name={child.icon} className="h-4 w-4 shrink-0" />
                      <span className="truncate leading-tight">
                        {child.label}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}

      {isFlyoutOpen && (
        /*
         * Flyout do modo recolhido: `fixed` para escapar do `overflow-y-auto`
         * do menu (mesma técnica do tooltip dos itens simples), posicionado a
         * partir do rect do botão no momento da abertura.
         */
        <div
          id={flyoutId}
          role="group"
          aria-labelledby={flyoutTitleId}
          style={{ top: flyout.top, left: flyout.left }}
          onMouseEnter={clearCloseTimer}
          onMouseLeave={scheduleFlyoutClose}
          className="fixed z-[60] max-h-[70vh] w-60 overflow-y-auto rounded-xl border border-white/10 bg-[#0d0f12] p-2 shadow-2xl"
        >
          <p
            id={flyoutTitleId}
            className="px-2 pb-1.5 pt-1 text-[11px] font-bold uppercase tracking-wide text-slate-500"
          >
            {group.label}
          </p>
          <ul className="space-y-1">
            {group.children.map((child) => {
              const isActive = currentPage === child.page;
              return (
                <li key={child.page}>
                  <Link
                    href={child.href}
                    onClick={handleSubItemClick}
                    aria-current={isActive ? "page" : undefined}
                    className={`relative flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
                      isActive
                        ? "bg-white/[0.08] text-white"
                        : "text-slate-400 hover:bg-white/5 hover:text-slate-100"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-amber-400 transition-opacity ${
                        isActive ? "opacity-100" : "opacity-0"
                      }`}
                    />
                    <NavIcon name={child.icon} className="h-4 w-4 shrink-0" />
                    <span className="truncate leading-tight">{child.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </li>
  );
}
