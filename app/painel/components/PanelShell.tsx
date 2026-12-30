"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { AuthUser } from "@/context/AuthContext";
import { LogoutButton } from "@/app/components/LogoutButton";
import {
  DEFAULT_BUSINESS_PROFILE,
  getBusinessProfile,
  type BusinessProfile,
  type BusinessSegment,
} from "@/lib/businessProfile";
import { firstAllowedRoute } from "@/lib/permissions";
import { WAITER_HOME_PATH } from "@/lib/waiterMode";
import { SidebarGroup } from "./SidebarGroup";
import {
  NavIcon,
  PROFILE_NAV_ITEM,
  SAAS_NAV,
  STORE_FOOTER_NAV,
  STORE_NAV,
  WAITER_NAV,
  applyBusinessProfileToNav,
  isNavNodeActive,
  isStoreNavItemVisible,
  resolvePanelPage,
  resolveVisibleNav,
  type NavGroup,
  type NavItem,
  type NavNode,
  type PanelPage,
} from "./panelNav";

/**
 * Reexportado para quem já importava de `PanelShell` (ex.: <AdminHeader>).
 * A implementação (e toda a configuração do menu) vive em `panelNav.tsx`.
 */
export { resolvePanelPage };
export type { PanelPage };

/** Lista vazia estável para o membro sem módulos (mantém o `useMemo` do menu). */
const EMPTY_MEMBER_PERMISSIONS: readonly string[] = [];

/**
 * Casca visual do painel: menu lateral esquerdo escuro (#0d0f12) + área de
 * conteúdo clara.
 *
 * A sidebar é fixa no desktop (`lg:`), sticky e com altura de viewport, e vira
 * um drawer no mobile — aberto pelo botão hambúrguer do <AdminHeader>, que
 * consome o contexto abaixo. Assim o layout é renderizado uma única vez pelo
 * guard e permanece montado durante a navegação entre as telas do painel.
 *
 * No desktop a sidebar tem dois modos: expandida (`w-64`, ícones + rótulos) e
 * recolhida (`w-20`, somente ícones com tooltip). A preferência fica no
 * `localStorage` e sobrevive à navegação/recarregamento; no mobile o drawer é
 * sempre expandido.
 *
 * Layout interno (topo → rodapé): cabeçalho com a marca e o botão de recolher,
 * menu com ritmo vertical compacto (`space-y-1` + `py-2` por item) e rodapé
 * fixo com os itens de `STORE_FOOTER_NAV` (Assinatura), o cartão do usuário +
 * "Sair". Apenas o menu rola (`min-h-0 flex-1 overflow-y-auto`), com a barra de
 * rolagem nativa oculta — assim topo e rodapé ficam sempre visíveis, mesmo em
 * janelas baixas.
 *
 * No cartão do usuário, a área do avatar + nome + loja é um `<Link>` para
 * `/painel/perfil` (`PROFILE_NAV_ITEM`), com destaque quando a rota está ativa;
 * o botão "Sair" fica fora do link (é uma ação independente e não navega para o
 * perfil). No modo recolhido (`w-20`) o avatar vira o link, com `title` e
 * `aria-label`. No **modo garçom** o avatar não é clicável: a rota de perfil é
 * bloqueada pelo middleware/guard nesse modo.
 *
 * **Navegação data-driven**: a árvore do menu (itens simples e grupos
 * colapsáveis) vive em `panelNav.tsx` (`STORE_NAV`, `SAAS_NAV`, `WAITER_NAV`).
 * Este arquivo só percorre `NavNode[]` e delega os grupos ao <SidebarGroup>,
 * então incluir/remover telas é editar apenas a configuração:
 *  - admin de loja → Dashboard, Cardápio/Catálogo, grupos "Operação" (Pedidos
 *    recebidos, Mesas, PDV), "Clientes e Marketing" e "Configurações" (seções
 *    de `/painel/configuracoes/*` + Integrações) e, fixa no rodapé, Assinatura;
 *  - super_admin → Dashboard SaaS, Assinantes, Cupons de Assinatura,
 *    Atendente IA (configuração global) e Preço do Plano (o super admin não
 *    opera loja);
 *  - modo garçom → Mesas e "Sair do modo garçom".
 *
 * **Nicho da loja** (`businessSegment` → `getBusinessProfile`): o menu da loja
 * passa por `applyBusinessProfileToNav` antes das permissões — o item "Mesas"
 * só aparece quando `showTables` está ativo (ou seja, some em "Outros ramos") e
 * o item de `/painel/produtos` usa `catalogLabel` ("Cardápio" × "Catálogo").
 * A rota `/painel/mesas` continua existindo (com aviso discreto na tela) e
 * nenhuma URL, favorito ou deep link muda.
 */

/* -------------------------------------------------------------------------- */
/* Preferência de largura da sidebar (localStorage)                            */
/* -------------------------------------------------------------------------- */

/** Chave do `localStorage` com a preferência de sidebar recolhida. */
const SIDEBAR_COLLAPSED_KEY = "ipepper_painel_sidebar_collapsed";

/**
 * Cache em memória da preferência.
 *
 * `useSyncExternalStore` exige que `getSnapshot` devolva sempre o mesmo valor
 * enquanto nada muda, por isso o `localStorage` é lido uma única vez e o
 * resultado fica guardado aqui (ele só muda pelo toggle do próprio painel).
 */
let sidebarCollapsedCache: boolean | null = null;

const sidebarCollapsedListeners = new Set<() => void>();

/** Lê a preferência salva (no SSR ou sem acesso, assume expandida). */
function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true";
  } catch {
    /* localStorage indisponível (modo privado/bloqueado). */
    return false;
  }
}

/** Snapshot do cliente (cacheado entre renderizações). */
function getSidebarCollapsedSnapshot(): boolean {
  if (sidebarCollapsedCache === null) {
    sidebarCollapsedCache = readSidebarCollapsed();
  }
  return sidebarCollapsedCache;
}

/**
 * Snapshot usado na hidratação: o HTML do servidor é sempre o da sidebar
 * expandida, então o primeiro render do cliente precisa dizer o mesmo antes de
 * assumir a preferência salva.
 */
function getSidebarCollapsedServerSnapshot(): boolean {
  return false;
}

function subscribeSidebarCollapsed(listener: () => void): () => void {
  sidebarCollapsedListeners.add(listener);
  return () => {
    sidebarCollapsedListeners.delete(listener);
  };
}

/** Recolhe/expande a sidebar e propaga para as instâncias montadas. */
function setSidebarCollapsed(collapsed: boolean): void {
  sidebarCollapsedCache = collapsed;
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
  } catch {
    /* localStorage indisponível (modo privado/bloqueado). */
  }
  sidebarCollapsedListeners.forEach((listener) => listener());
}

/** Inverte o modo atual — ação do botão de toggle. */
function toggleSidebarCollapsed(): void {
  setSidebarCollapsed(!getSidebarCollapsedSnapshot());
}

/* -------------------------------------------------------------------------- */
/* Grupos abertos da sidebar (localStorage)                                    */
/* -------------------------------------------------------------------------- */

/** Chave do `localStorage` com os grupos abertos/fechados pelo usuário. */
const SIDEBAR_GROUPS_KEY = "ipepper_painel_sidebar_groups";

/**
 * Mapa `id do grupo → aberto?` guardado só para os grupos que o usuário
 * abriu/fechou manualmente. Grupo ausente do mapa usa a regra automática
 * ("abre quando contém a rota atual") — ver `resolveGroupOpen` no
 * <SidebarBody>.
 */
type SidebarGroupsState = Record<string, boolean>;

/** Estado vazio: usado no SSR e antes de qualquer preferência salva. */
const EMPTY_SIDEBAR_GROUPS: SidebarGroupsState = {};

/** Cache em memória (ver comentário de `sidebarCollapsedCache`). */
let sidebarGroupsCache: SidebarGroupsState | null = null;

const sidebarGroupsListeners = new Set<() => void>();

/** Lê o mapa salvo, descartando qualquer valor que não seja booleano. */
function readSidebarGroups(): SidebarGroupsState {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_GROUPS_KEY);
    if (!raw) return EMPTY_SIDEBAR_GROUPS;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return EMPTY_SIDEBAR_GROUPS;
    }
    const state: SidebarGroupsState = {};
    for (const [groupId, value] of Object.entries(
      parsed as Record<string, unknown>
    )) {
      if (typeof value === "boolean") state[groupId] = value;
    }
    return state;
  } catch {
    /* localStorage indisponível ou JSON inválido: cai no estado vazio. */
    return EMPTY_SIDEBAR_GROUPS;
  }
}

/** Snapshot do cliente (cacheado entre renderizações). */
function getSidebarGroupsSnapshot(): SidebarGroupsState {
  if (sidebarGroupsCache === null) {
    sidebarGroupsCache = readSidebarGroups();
  }
  return sidebarGroupsCache;
}

/**
 * Snapshot da hidratação: o HTML do servidor não conhece o `localStorage`,
 * então o primeiro render do cliente assume "nenhuma preferência salva" (os
 * grupos da rota atual abrem pela regra automática) antes de aplicar o que
 * está gravado.
 */
function getSidebarGroupsServerSnapshot(): SidebarGroupsState {
  return EMPTY_SIDEBAR_GROUPS;
}

function subscribeSidebarGroups(listener: () => void): () => void {
  sidebarGroupsListeners.add(listener);
  return () => {
    sidebarGroupsListeners.delete(listener);
  };
}

/** Abre/fecha um grupo e propaga para as instâncias montadas (desktop/drawer). */
function setSidebarGroupOpen(groupId: string, open: boolean): void {
  sidebarGroupsCache = { ...getSidebarGroupsSnapshot(), [groupId]: open };
  try {
    window.localStorage.setItem(
      SIDEBAR_GROUPS_KEY,
      JSON.stringify(sidebarGroupsCache)
    );
  } catch {
    /* localStorage indisponível (modo privado/bloqueado). */
  }
  sidebarGroupsListeners.forEach((listener) => listener());
}



/* -------------------------------------------------------------------------- */
/* Contexto: o header de cada página abre o drawer no mobile                   */
/* -------------------------------------------------------------------------- */

interface PanelShellContextValue {
  isSidebarOpen: boolean;
  openSidebar: () => void;
  closeSidebar: () => void;
  /**
   * Perfil do nicho da loja ativa (`getBusinessProfile(businessSegment)`):
   * rótulos e módulos visíveis. O `<AdminHeader>` consome para trocar o CTA
   * "Ver Meu Cardápio" × "Ver catálogo" sem repetir a consulta.
   */
  businessProfile: BusinessProfile;
}

const PanelShellContext = createContext<PanelShellContextValue | null>(null);

/**
 * Acesso ao drawer da sidebar e ao perfil do nicho (usado pelo <AdminHeader>).
 * Fora do `<PanelShell>` devolve o perfil padrão (`food_service`).
 */
export function usePanelShell(): PanelShellContextValue {
  return (
    useContext(PanelShellContext) ?? {
      isSidebarOpen: false,
      openSidebar: () => {},
      closeSidebar: () => {},
      businessProfile: DEFAULT_BUSINESS_PROFILE,
    }
  );
}


/** Chevron do botão que recolhe/expande a sidebar (aponta para o lado livre). */
function CollapseChevron({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
    >
      {collapsed ? <path d="m9 6 6 6-6 6" /> : <path d="m15 6-6 6 6 6" />}
    </svg>
  );
}

/** Tooltip do modo recolhido: item apontado e posição (px) na viewport. */
interface SidebarTooltipState {
  page: PanelPage;
  label: string;
  top: number;
  left: number;
}

/**
 * Link de um item simples do menu (sem filhos). Usado tanto no corpo do menu
 * quanto no rodapé (Assinatura) e no modo garçom.
 */
function SidebarItemLink({
  item,
  isActive,
  isCollapsed,
  isTooltipTarget,
  onShowTooltip,
  onHideTooltip,
  onNavigate,
}: {
  item: NavItem;
  isActive: boolean;
  isCollapsed: boolean;
  /** Este item é o dono do tooltip aberto (define o `aria-describedby`). */
  isTooltipTarget: boolean;
  onShowTooltip: (item: NavItem, element: HTMLElement) => void;
  onHideTooltip: () => void;
  onNavigate: () => void;
}) {
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      aria-current={isActive ? "page" : undefined}
      aria-describedby={
        isTooltipTarget ? "painel-sidebar-tooltip" : undefined
      }
      onMouseEnter={
        isCollapsed
          ? (event) => onShowTooltip(item, event.currentTarget)
          : undefined
      }
      onMouseLeave={isCollapsed ? onHideTooltip : undefined}
      onFocus={
        isCollapsed
          ? (event) => onShowTooltip(item, event.currentTarget)
          : undefined
      }
      onBlur={isCollapsed ? onHideTooltip : undefined}
      className={`relative flex items-center rounded-lg text-[13px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
        isCollapsed ? "justify-center py-2" : "gap-2.5 px-3 py-2"
      } ${
        isActive
          ? "bg-white/[0.08] text-white"
          : "text-slate-400 hover:bg-white/5 hover:text-slate-100"
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-amber-400 transition-opacity ${
          isActive ? "opacity-100" : "opacity-0"
        }`}
      />
      <NavIcon name={item.icon} />
      {/*
        O rótulo continua no DOM (inclusive recolhido) para manter o nome
        acessível do link; no modo compacto ele sai de cena via `sr-only` e o
        texto visível vira o tooltip.
      */}
      <span className={isCollapsed ? "sr-only" : "truncate leading-tight"}>
        {item.label}
      </span>
    </Link>
  );
}

/**
 * Avatar + nome + loja/papel do cartão do usuário no rodapé da sidebar.
 *
 * Compartilhado entre o link de `/painel/perfil` e o cartão sem link (modo
 * garçom, onde a rota de perfil é bloqueada). `showChevron` exibe a seta que
 * indica que o bloco navega.
 */
function UserIdentity({
  name,
  roleLabel,
  initials,
  showChevron = false,
}: {
  name: string;
  roleLabel: string;
  initials: string;
  showChevron?: boolean;
}) {
  return (
    <>
      <span
        aria-hidden="true"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-400/15 text-xs font-bold text-amber-300"
      >
        {initials}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold leading-tight text-white">
          {name}
        </p>
        <p className="mt-0.5 truncate text-[11px] font-medium leading-tight text-slate-400">
          {roleLabel}
        </p>
      </div>
      {showChevron && (
        <svg
          aria-hidden="true"
          className="h-4 w-4 shrink-0 text-slate-500 transition group-hover:text-slate-300"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          viewBox="0 0 24 24"
        >
          <path d="m9 6 6 6-6 6" />
        </svg>
      )}
    </>
  );
}

function SidebarBody({
  currentUser,
  isSuperAdmin,
  isWaiterMode = false,
  businessProfile = DEFAULT_BUSINESS_PROFILE,
  onNavigate,
  onClose,
  isCollapsed = false,
  onToggleCollapsed,
}: {
  currentUser: AuthUser;
  isSuperAdmin: boolean;
  /** Aparelho em modo garçom: menu reduzido ao salão + saída do modo. */
  isWaiterMode?: boolean;
  /**
   * Perfil do nicho da loja ativa: define o rótulo de "Cardápio" × "Catálogo"
   * e esconde módulos desligados (`showTables` → item "Mesas").
   */
  businessProfile?: BusinessProfile;
  onNavigate?: () => void;
  onClose?: () => void;
  /** Modo compacto do desktop: somente ícones, com tooltip em cada item. */
  isCollapsed?: boolean;
  /** Alterna expandido/recolhido (ausente no drawer mobile). */
  onToggleCollapsed?: () => void;
}) {
  const pathname = usePathname();
  const currentPage = resolvePanelPage(pathname);
  /** Rota atual é o perfil do usuário? (destaca o cartão do rodapé) */
  const isProfilePage = currentPage === PROFILE_NAV_ITEM.page;
  /**
   * Modo garçom: o aparelho só opera o salão — `/painel/perfil` é bloqueado
   * pelo middleware/guard, então o avatar não vira link.
   */
  const canOpenProfile = !isWaiterMode;

  /**
   * Membro da equipe (`establishment_members`): o menu é filtrado pelos
   * módulos liberados. `null` = acesso total (admin dono da loja e super
   * admin), quando `isStoreNavItemVisible` libera todos os itens.
   */
  const memberPermissions =
    currentUser.role === "member"
      ? (currentUser.permissions ?? EMPTY_MEMBER_PERMISSIONS)
      : null;

  /**
   * Menu do modo atual: garçom e super admin são listas planas (`WAITER_NAV`,
   * `SAAS_NAV`); a loja usa `STORE_NAV` (com grupos colapsáveis) mais
   * `STORE_FOOTER_NAV` (Assinatura, fixa no rodapé). Primeiro o menu é
   * ajustado ao perfil do nicho (`applyBusinessProfileToNav`: esconde "Mesas"
   * fora de Alimentação e troca "Cardápio" × "Catálogo"); depois
   * `resolveVisibleNav` aplica `isStoreNavItemVisible` (permissões do membro)
   * e descarta os grupos que ficariam vazios.
   */
  const { navNodes, footerItems } = useMemo<{
    navNodes: NavNode[];
    footerItems: NavItem[];
  }>(() => {
    if (isWaiterMode) return { navNodes: WAITER_NAV, footerItems: [] };
    if (isSuperAdmin) return { navNodes: SAAS_NAV, footerItems: [] };
    const isVisible = (item: NavItem) =>
      isStoreNavItemVisible(item, memberPermissions);
    const storeNav = applyBusinessProfileToNav(STORE_NAV, businessProfile);
    return {
      navNodes: resolveVisibleNav(storeNav, isVisible),
      footerItems: STORE_FOOTER_NAV.filter(isVisible),
    };
  }, [isWaiterMode, isSuperAdmin, memberPermissions, businessProfile]);

  /** Grupos abertos/fechados manualmente pelo usuário (localStorage). */
  const sidebarGroups = useSyncExternalStore(
    subscribeSidebarGroups,
    getSidebarGroupsSnapshot,
    getSidebarGroupsServerSnapshot
  );

  /**
   * Grupo aberto? A escolha do usuário manda; sem escolha salva, o grupo abre
   * automaticamente quando contém a rota atual — assim a tela aberta nunca
   * fica escondida atrás de um grupo fechado.
   */
  const isGroupOpen = (group: NavGroup): boolean => {
    const saved = sidebarGroups[group.id];
    return saved ?? isNavNodeActive(group, currentPage);
  };

  /**
   * Abre/fecha um grupo. Função simples (sem `useCallback`): o React Compiler
   * memoiza sozinho e, com estado vindo de store externo, o memo manual não
   * pode ser preservado (regra `react-hooks/preserve-manual-memoization`).
   */
  const handleToggleGroup = (group: NavGroup) => {
    const saved = sidebarGroups[group.id];
    const isOpen = saved ?? isNavNodeActive(group, currentPage);
    setSidebarGroupOpen(group.id, !isOpen);
  };

  /**
   * Ao chegar numa rota cujo grupo está fechado (deep-link, F5 ou navegação
   * programática), o grupo é reaberto automaticamente: a tela atual nunca fica
   * escondida atrás de um grupo fechado — vale para "Configurações" e demais
   * grupos. Roda apenas quando a página destacada muda (`autoOpenedPageRef`),
   * então fechar o grupo manualmente continua funcionando.
   */
  const autoOpenedPageRef = useRef<PanelPage | null>(null);
  useEffect(() => {
    if (autoOpenedPageRef.current === currentPage) return;
    autoOpenedPageRef.current = currentPage;
    if (!currentPage) return;

    const activeGroup = navNodes.find(
      (node): node is NavGroup =>
        node.kind === "group" && isNavNodeActive(node, currentPage)
    );
    if (activeGroup && sidebarGroups[activeGroup.id] === false) {
      setSidebarGroupOpen(activeGroup.id, true);
    }
  }, [currentPage, navNodes, sidebarGroups]);

  /**
   * Rótulo do rodapé: no salão o que importa é o modo; para o membro da
   * equipe, o cargo cadastrado pelo dono (ex.: "Garçom"); para o admin, o
   * nome da loja.
   */
  const roleLabel = isWaiterMode
    ? "Modo garçom"
    : isSuperAdmin
      ? "Super Admin"
      : currentUser.role === "member"
        ? currentUser.roleLabel || "Equipe"
        : currentUser.establishment || "Administrador";

  /**
   * Início do painel para o papel atual. O membro da equipe cai no primeiro
   * módulo liberado (pode não ter Pedidos/Dashboard) — o mesmo destino do
   * pós-login (`/auth/continuar`).
   */
  const homeHref = isWaiterMode
    ? WAITER_HOME_PATH
    : isSuperAdmin
      ? "/painel/admin"
      : currentUser.role === "member"
        ? firstAllowedRoute(currentUser.permissions ?? EMPTY_MEMBER_PERMISSIONS)
        : "/painel";

  const initials = (currentUser.name ?? "")
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || "IP";

  /**
   * Tooltip do modo recolhido: guarda o item apontado e a posição medida no
   * hover/focus. Sem ele o rótulo desaparece junto com a largura da sidebar e
   * o ícone fica sem nome visível.
   */
  const [tooltip, setTooltip] = useState<SidebarTooltipState | null>(null);

  const showTooltip = useCallback((item: NavItem, element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    setTooltip({
      page: item.page,
      label: item.label,
      top: rect.top + rect.height / 2,
      left: rect.right + 12,
    });
  }, []);

  const hideTooltip = useCallback(() => setTooltip(null), []);

  /** Navegar fecha o tooltip (o clique pode não disparar `mouseleave`). */
  const handleNavigate = useCallback(() => {
    setTooltip(null);
    onNavigate?.();
  }, [onNavigate]);

  /**
   * Destino do item — sempre a rota "limpa", sem `?establishment_id=`.
   *
   * A loja ativa é resolvida pelo contexto da sessão (o `SubscriptionProvider`
   * lê `establishments` pela RLS `establishments_select_own`) e, no servidor,
   * pela própria rota (`/painel/assinatura`). Carregar o id na URL em cada
   * clique só inflava a query string e, com os cookies fatiados da sessão,
   * empurrava a requisição para o limite de headers (HTTP 431).
   *
   * O parâmetro continua aceito como deep-link pontual do super admin em telas
   * que precisam escolher a loja — nunca gerado por este menu.
   */

  return (
    <>
      {/*
        Topo: marca + botão de recolher no mesmo eixo vertical (ambos com 32px
        de altura), com padding enxuto e divisor sutil para separar do menu.
      */}
      <div
        className={`flex shrink-0 items-center border-b border-white/5 ${
          isCollapsed
            ? "flex-col gap-2 px-2 py-3"
            : "justify-between gap-2 px-3 py-3"
        }`}
      >
        <Link
          href={homeHref}
          onClick={handleNavigate}
          aria-label={
            isWaiterMode
              ? "Ipepper — ir para as mesas"
              : isSuperAdmin
                ? "Ipepper — ir para a Dashboard SaaS"
                : currentUser.role === "member"
                  ? "Ipepper — ir para o início"
                  : "Ipepper — ir para Pedidos"
          }
          className="flex min-w-0 items-center justify-center rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
        >
          {isCollapsed ? (
            /* Recolhida: só a pimentinha do favicon, sem o wordmark. */
            <Image
              src="/favicon.png"
              alt="Ipepper"
              width={512}
              height={512}
              preload
              unoptimized
              className="h-8 w-8"
            />
          ) : (
            <Image
              src="/logotipo.svg"
              alt="Ipepper"
              width={323}
              height={150}
              preload
              unoptimized
              className="h-8 w-auto"
            />
          )}
        </Link>

        {onToggleCollapsed && (
          <button
            type="button"
            onClick={() => {
              setTooltip(null);
              onToggleCollapsed();
            }}
            aria-label={
              isCollapsed ? "Expandir menu lateral" : "Recolher menu lateral"
            }
            aria-expanded={!isCollapsed}
            aria-controls="painel-sidebar"
            title={isCollapsed ? "Expandir menu" : "Recolher menu"}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-white/10 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
          >
            <CollapseChevron collapsed={isCollapsed} />
          </button>
        )}

        {onClose && (
          <button
            type="button"
            onClick={onClose}
            autoFocus
            aria-label="Fechar menu"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
          >
            <svg
              aria-hidden="true"
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              viewBox="0 0 24 24"
            >
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        )}
      </div>

      {/*
        Rolagem do menu: a barra nativa fica oculta (o `overflow-y-auto`
        continua funcionando em janelas baixas) — sem a faixa grossa de
        scrollbar sobre o fundo escuro. `min-h-0` garante que só esta área
        encolha, mantendo topo e rodapé sempre visíveis.
      */}
      <nav
        aria-label="Navegação do painel"
        onScroll={isCollapsed ? hideTooltip : undefined}
        className={`min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-2 pb-3 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
          isCollapsed ? "px-2" : "px-2.5"
        }`}
      >
        {isWaiterMode && !isCollapsed && (
          <p className="mb-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-2.5 py-1.5 text-[11px] font-bold uppercase tracking-wide text-amber-300">
            Modo garçom · salão
          </p>
        )}
        <ul className="space-y-1">
          {navNodes.map((node) =>
            node.kind === "item" ? (
              <li key={node.page}>
                <SidebarItemLink
                  item={node}
                  isActive={currentPage === node.page}
                  isCollapsed={isCollapsed}
                  isTooltipTarget={tooltip?.page === node.page}
                  onShowTooltip={showTooltip}
                  onHideTooltip={hideTooltip}
                  onNavigate={handleNavigate}
                />
              </li>
            ) : (
              /*
               * Grupo colapsável (Operação, Clientes e Marketing, Configurações):
               * abre/fecha inline e vira flyout no modo recolhido. O estado de
               * aberto é persistido no localStorage pelo <PanelShell>.
               */
              <SidebarGroup
                key={node.id}
                group={node}
                currentPage={currentPage}
                isCollapsed={isCollapsed}
                isOpen={isGroupOpen(node)}
                onToggle={() => handleToggleGroup(node)}
                onNavigate={handleNavigate}
              />
            )
          )}
        </ul>
      </nav>

      {/*
        Rodapé fixo da sidebar: divisor sutil no topo, padding equilibrado e
        folga extra embaixo (`pb-5`) para o bloco do usuário não encostar na
        borda da tela.
      */}
      <div
        className={`shrink-0 border-t border-white/10 ${
          isCollapsed ? "px-2 pt-3 pb-4" : "px-2.5 pt-3 pb-5"
        }`}
      >
        {/*
          Itens fixos do rodapé (Assinatura, na loja). Ficam fora dos grupos e
          da rolagem do menu, logo acima do bloco do usuário — nunca somem nem
          mudam de lugar.
        */}
        {footerItems.length > 0 && (
          <ul
            aria-label="Assinatura e conta"
            className="mb-2.5 space-y-1 border-b border-white/10 pb-2.5"
          >
            {footerItems.map((item) => (
              <li key={item.page}>
                <SidebarItemLink
                  item={item}
                  isActive={currentPage === item.page}
                  isCollapsed={isCollapsed}
                  isTooltipTarget={tooltip?.page === item.page}
                  onShowTooltip={showTooltip}
                  onHideTooltip={hideTooltip}
                  onNavigate={handleNavigate}
                />
              </li>
            ))}
          </ul>
        )}

        {isCollapsed ? (
          /*
            Recolhida: avatar centralizado (link para o perfil, com tooltip
            nativo via `title`/`aria-label`) + sair apenas com o ícone.
          */
          <div className="flex flex-col items-center gap-2.5">
            {canOpenProfile ? (
              <Link
                href={PROFILE_NAV_ITEM.href}
                onClick={handleNavigate}
                title={PROFILE_NAV_ITEM.label}
                aria-label={PROFILE_NAV_ITEM.label}
                aria-current={isProfilePage ? "page" : undefined}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-400/15 text-xs font-bold text-amber-300 transition hover:bg-amber-400/25 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 ${
                  isProfilePage ? "ring-2 ring-amber-400/70" : ""
                }`}
              >
                {initials}
              </Link>
            ) : (
              <span
                aria-hidden="true"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-400/15 text-xs font-bold text-amber-300"
              >
                {initials}
              </span>
            )}
            <span className="sr-only">
              {`${currentUser.name || "Usuário"} — ${roleLabel}`}
            </span>
            <LogoutButton variant="dark" compact />
          </div>
        ) : (
          <div
            className={`rounded-xl border p-2.5 transition-colors ${
              isProfilePage && canOpenProfile
                ? "border-amber-400/40 bg-white/[0.07]"
                : "border-white/5 bg-white/[0.04]"
            }`}
          >
            {canOpenProfile ? (
              /*
                Avatar + nome + loja abrem `/painel/perfil`. O botão "Sair"
                fica FORA do link (ação independente, não navega para o perfil).
              */
              <Link
                href={PROFILE_NAV_ITEM.href}
                onClick={handleNavigate}
                title={PROFILE_NAV_ITEM.label}
                aria-label={`${PROFILE_NAV_ITEM.label} — ${currentUser.name || "Usuário"}`}
                aria-current={isProfilePage ? "page" : undefined}
                className="group -m-1 flex items-center gap-2.5 rounded-lg p-1 transition hover:bg-white/[0.06] focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
              >
                <UserIdentity
                  name={currentUser.name || "Usuário"}
                  roleLabel={roleLabel}
                  initials={initials}
                  showChevron
                />
              </Link>
            ) : (
              <div className="flex items-center gap-2.5">
                <UserIdentity
                  name={currentUser.name || "Usuário"}
                  roleLabel={roleLabel}
                  initials={initials}
                />
              </div>
            )}
            <div className="mt-2.5">
              <LogoutButton variant="dark" />
            </div>
          </div>
        )}
      </div>

      {/*
        Tooltip do modo recolhido: `fixed` para não ser cortado pelo
        `overflow-y-auto` do menu (posicionado a partir do rect do link).
      */}
      {isCollapsed && tooltip && (
        <span
          id="painel-sidebar-tooltip"
          role="tooltip"
          style={{ top: tooltip.top, left: tooltip.left }}
          className="pointer-events-none fixed z-[60] -translate-y-1/2 whitespace-nowrap rounded-lg border border-white/10 bg-[#0d0f12] px-2.5 py-1.5 text-xs font-semibold text-white shadow-xl"
        >
          {tooltip.label}
        </span>
      )}
    </>
  );
}

/**
 * Casca do painel autenticado: sidebar fixa (desktop) / drawer (mobile) e a
 * área de conteúdo clara à direita.
 */
export function PanelShell({
  currentUser,
  isSuperAdmin,
  isWaiterMode = false,
  businessSegment,
  children,
}: {
  currentUser: AuthUser;
  isSuperAdmin: boolean;
  /** Aparelho em modo garçom: menu lateral reduzido ao salão. */
  isWaiterMode?: boolean;
  /**
   * Ramo de atuação da loja ativa (`establishments.business_segment`, vindo do
   * `<SubscriptionProvider>`). Ausente = `food_service` (padrão e
   * retrocompatível).
   */
  businessSegment?: BusinessSegment;
  children: ReactNode;
}) {
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const openSidebar = useCallback(() => setIsSidebarOpen(true), []);
  const closeSidebar = useCallback(() => setIsSidebarOpen(false), []);

  /** Perfil do nicho: rótulos do menu/cabeçalho e módulos visíveis. */
  const businessProfile = useMemo(
    () => getBusinessProfile(businessSegment),
    [businessSegment]
  );

  // Desktop: largura da sidebar (expandida/recolhida), persistida no navegador.
  const isSidebarCollapsed = useSyncExternalStore(
    subscribeSidebarCollapsed,
    getSidebarCollapsedSnapshot,
    getSidebarCollapsedServerSnapshot
  );

  // Drawer aberto: fecha com Esc e trava a rolagem do documento atrás dele.
  useEffect(() => {
    if (!isSidebarOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsSidebarOpen(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isSidebarOpen]);

  const contextValue = useMemo(
    () => ({ isSidebarOpen, openSidebar, closeSidebar, businessProfile }),
    [isSidebarOpen, openSidebar, closeSidebar, businessProfile]
  );

  return (
    <PanelShellContext.Provider value={contextValue}>
      <div className="flex min-h-screen bg-slate-50 text-slate-900">
        <aside
          id="painel-sidebar"
          aria-label="Menu do painel"
          className={`sticky top-0 hidden h-screen shrink-0 flex-col overflow-x-hidden bg-[#0d0f12] transition-all duration-300 ease-in-out lg:flex ${
            isSidebarCollapsed ? "w-20" : "w-64"
          }`}
        >
          <SidebarBody
            currentUser={currentUser}
            isSuperAdmin={isSuperAdmin}
            isWaiterMode={isWaiterMode}
            businessProfile={businessProfile}
            isCollapsed={isSidebarCollapsed}
            onToggleCollapsed={toggleSidebarCollapsed}
          />
        </aside>

        {isSidebarOpen && (
          <div className="fixed inset-0 z-50 lg:hidden">
            <button
              type="button"
              aria-label="Fechar menu ao clicar fora"
              onClick={closeSidebar}
              className="absolute inset-0 h-full w-full cursor-default bg-slate-950/60 backdrop-blur-sm"
            />
            <aside
              role="dialog"
              aria-modal="true"
              aria-label="Menu do painel"
              className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-[#0d0f12] shadow-2xl"
            >
              <SidebarBody
                currentUser={currentUser}
                isSuperAdmin={isSuperAdmin}
                isWaiterMode={isWaiterMode}
                businessProfile={businessProfile}
                onNavigate={closeSidebar}
                onClose={closeSidebar}
              />
            </aside>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      </div>
    </PanelShellContext.Provider>
  );
}

/**
 * Botão hambúrguer exibido no <AdminHeader> (somente mobile), que abre o
 * drawer da sidebar.
 */
export function SidebarMenuButton() {
  const { openSidebar } = usePanelShell();
  return (
    <button
      type="button"
      onClick={openSidebar}
      aria-label="Abrir menu do painel"
      className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 lg:hidden"
    >
      <svg
        aria-hidden="true"
        className="h-5 w-5"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        viewBox="0 0 24 24"
      >
        <path d="M4 7h16M4 12h16M4 17h16" />
      </svg>
    </button>
  );
}
