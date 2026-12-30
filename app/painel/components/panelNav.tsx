"use client";

import type { ReactNode } from "react";
import type { BusinessProfile } from "@/lib/businessProfile";
import { permissionForPanelPage } from "@/lib/permissions";
import { WAITER_HOME_PATH } from "@/lib/waiterMode";

/**
 * Configuração **data-driven** do menu lateral do painel.
 *
 * Toda a navegação (itens simples e grupos colapsáveis) vive aqui como dados —
 * o <PanelShell> só percorre a lista, sem JSX repetido. Para incluir um item
 * novo basta adicioná-lo em `STORE_NAV` (ou `SAAS_NAV` / `WAITER_NAV`); para
 * um grupo novo, um nó `kind: "group"` com `children`.
 *
 * Rotas e `PanelPage` existentes foram preservados; o rótulo visível de
 * "Pedidos" virou "Pedidos recebidos" (mesmo `href` `/painel`), sem quebrar
 * URLs, favoritos ou deep links já divulgados.
 *
 * Módulo sem dependências de servidor: é importado por Client Components
 * (`PanelShell`, `SidebarGroup`).
 */

/** Página atual do painel (usada para destacar o item ativo). */
export type PanelPage =
  | "pedidos"
  | "mesas"
  | "pdv"
  | "garcom"
  | "dashboard"
  | "clientes"
  | "cupons"
  | "fidelidade"
  | "whatsapp-ia"
  | "produtos"
  | "integracoes"
  | "config-loja"
  | "config-horario"
  | "config-entrega"
  | "config-pagamentos"
  | "config-impressao"
  | "config-equipe"
  | "perfil"
  | "assinatura"
  | "admin"
  | "admin-assinantes"
  | "admin-cupons"
  | "admin-ia"
  | "admin-configuracoes";

/** Ícones desenhados em linha (sem dependência externa). */
export type NavIconName =
  | "orders"
  | "tables"
  | "cash"
  | "waiter"
  | "dashboard"
  | "customers"
  | "coupons"
  | "loyalty"
  | "whatsapp"
  | "products"
  | "integrations"
  | "settings"
  | "subscription"
  | "operation"
  | "marketing"
  | "store"
  | "clock"
  | "truck"
  | "card"
  | "printer"
  | "team"
  | "user";

/**
 * Flags do perfil de nicho (`lib/businessProfile.ts`) que liberam itens do
 * menu. Um item com `requiredProfileFlag` só aparece quando a flag está ativa
 * no perfil da loja (ex.: "Mesas" exige `showTables`).
 */
export type NavProfileFlag = "showTables";

/**
 * Rótulos do perfil de nicho que substituem o `label` fixo do item
 * (ex.: "Cardápio" × "Catálogo" para a rota `/painel/produtos`).
 */
export type NavProfileLabelKey = "catalogLabel";

/** Item de menu que aponta direto para uma rota. */
export interface NavItem {
  kind: "item";
  page: PanelPage;
  href: string;
  label: string;
  icon: NavIconName;
  /**
   * Flag do perfil de nicho: o item só aparece quando a flag está ativa
   * (`applyBusinessProfileToNav`). Ausente = aparece em todos os nichos.
   */
  requiredProfileFlag?: NavProfileFlag;
  /**
   * Rótulo do perfil de nicho que substitui `label` na renderização
   * (`applyBusinessProfileToNav`). Ausente = rótulo fixo.
   */
  profileLabelKey?: NavProfileLabelKey;
}

/**
 * Grupo colapsável: um botão que abre/fecha a lista de `children`.
 *
 * O `id` é estável e usado como chave do `localStorage` (quais grupos estão
 * abertos) e para o `aria-controls` do painel — nunca derive de `label`.
 */
export interface NavGroup {
  kind: "group";
  id: string;
  label: string;
  icon: NavIconName;
  children: NavItem[];
}

/** Nó do menu: item simples ou grupo. */
export type NavNode = NavItem | NavGroup;

/** Menus operacionais de loja (ordem = ordem exibida na sidebar). */
export const STORE_NAV: NavNode[] = [
  {
    kind: "item",
    page: "dashboard",
    href: "/painel/dashboard",
    label: "Dashboard",
    icon: "dashboard",
  },
  {
    kind: "group",
    id: "operacao",
    label: "Operação",
    icon: "operation",
    children: [
      {
        kind: "item",
        page: "pedidos",
        href: "/painel",
        label: "Pedidos recebidos",
        icon: "orders",
      },
      {
        /**
         * Salão/mesas: só existe em ramos com `showTables` (Alimentação). Nos
         * demais o item some do menu; a rota `/painel/mesas` continua válida e
         * mostra um aviso discreto quando aberta direto (ver `PainelMesas`).
         */
        kind: "item",
        page: "mesas",
        href: "/painel/mesas",
        label: "Mesas",
        icon: "tables",
        requiredProfileFlag: "showTables",
      },
      {
        /**
         * PDV de balcão: o caixa/cupom NÃO fiscal da loja. Fica junto de
         * Mesas porque é a mesma operação de salão (venda presencial).
         */
        kind: "item",
        page: "pdv",
        href: "/painel/pdv",
        label: "PDV (Caixa)",
        icon: "cash",
      },
    ],
  },
  {
    /**
     * Catálogo de produtos: o rótulo vem do nicho da loja ("Cardápio" em
     * Alimentação, "Catálogo" em Outros ramos). Rota e `PanelPage` continuam
     * `produtos` — nada de URL/favorito muda.
     */
    kind: "item",
    page: "produtos",
    href: "/painel/produtos",
    label: "Cardápio",
    icon: "products",
    profileLabelKey: "catalogLabel",
  },
  {
    kind: "group",
    id: "clientes-marketing",
    label: "Clientes e Marketing",
    icon: "marketing",
    children: [
      {
        kind: "item",
        page: "clientes",
        href: "/painel/clientes",
        label: "Clientes",
        icon: "customers",
      },
      {
        kind: "item",
        page: "cupons",
        href: "/painel/cupons",
        label: "Cupons",
        icon: "coupons",
      },
      {
        kind: "item",
        page: "fidelidade",
        href: "/painel/fidelidade",
        label: "Fidelidade",
        icon: "loyalty",
      },
      {
        kind: "item",
        page: "whatsapp-ia",
        href: "/painel/whatsapp-ia",
        label: "WhatsApp",
        icon: "whatsapp",
      },
    ],
  },
  {
    kind: "group",
    id: "configuracoes",
    label: "Configurações",
    icon: "settings",
    children: [
      {
        kind: "item",
        page: "config-loja",
        href: "/painel/configuracoes/loja",
        label: "Loja",
        icon: "store",
      },
      {
        kind: "item",
        page: "config-horario",
        href: "/painel/configuracoes/horario",
        label: "Horário de funcionamento",
        icon: "clock",
      },
      {
        kind: "item",
        page: "config-entrega",
        href: "/painel/configuracoes/entrega",
        label: "Entrega e Frete",
        icon: "truck",
      },
      {
        kind: "item",
        page: "config-pagamentos",
        href: "/painel/configuracoes/pagamentos",
        label: "Pagamentos",
        icon: "card",
      },
      {
        kind: "item",
        page: "config-impressao",
        href: "/painel/configuracoes/impressao",
        label: "Impressão",
        icon: "printer",
      },
      {
        /**
         * Equipe e Permissões: cadastro dos membros da loja e dos módulos que
         * cada um pode abrir (`establishment_members`). Fica no grupo
         * Configurações, logo antes de Integrações, seguindo o padrão das
         * demais seções `/painel/configuracoes/*`.
         */
        kind: "item",
        page: "config-equipe",
        href: "/painel/configuracoes/equipe",
        label: "Equipe",
        icon: "team",
      },
      {
        kind: "item",
        page: "integracoes",
        href: "/painel/integracoes",
        label: "Integrações",
        icon: "integrations",
      },
    ],
  },
];

/**
 * Itens fixos no rodapé da sidebar (fora dos grupos, sempre visíveis).
 * "Assinatura" fica aqui para não competir com a operação do dia a dia.
 */
export const STORE_FOOTER_NAV: NavItem[] = [
  {
    kind: "item",
    page: "assinatura",
    href: "/painel/assinatura",
    label: "Assinatura",
    icon: "subscription",
  },
];

/**
 * Página **Meu perfil** (`/painel/perfil`).
 *
 * Não entra em `STORE_NAV`/`SAAS_NAV`: o acesso vive no card do usuário no
 * rodapé da sidebar (avatar + nome), logo acima de "Sair" — assim a conta
 * aparece uma única vez, no mesmo bloco onde o usuário já se identifica.
 * O item existe aqui para centralizar `href`/`label`/`page` (mesmo contrato
 * dos `NavItem`), e o <PanelShell> consome estes campos para montar o link.
 * Vale para admin de loja, super admin e qualquer outro papel com painel.
 */
export const PROFILE_NAV_ITEM: NavItem = {
  kind: "item",
  page: "perfil",
  href: "/painel/perfil",
  label: "Meu perfil",
  icon: "user",
};

/** Menus de gestão do SaaS (super admin) — lista plana, sem grupos. */
export const SAAS_NAV: NavItem[] = [
  {
    kind: "item",
    page: "admin",
    href: "/painel/admin",
    label: "Dashboard SaaS",
    icon: "dashboard",
  },
  {
    kind: "item",
    page: "admin-assinantes",
    href: "/painel/admin/assinantes",
    label: "Assinantes",
    icon: "customers",
  },
  {
    kind: "item",
    page: "admin-cupons",
    href: "/painel/admin/cupons",
    label: "Cupons de Assinatura",
    icon: "coupons",
  },
  {
    kind: "item",
    page: "admin-ia",
    href: "/painel/admin/ia",
    label: "Atendente IA",
    icon: "whatsapp",
  },
  {
    kind: "item",
    page: "admin-configuracoes",
    href: "/painel/admin/configuracoes",
    label: "Preço do Plano",
    icon: "subscription",
  },
];

/**
 * Menus do **modo garçom** (`lib/waiterMode.ts`).
 *
 * O aparelho no salão não vê nada de gestão: só as mesas e a saída do modo
 * (que devolve o painel completo a quem tem o PIN). O middleware repete a
 * trava no servidor, então esconder o item aqui é só usabilidade.
 */
export const WAITER_NAV: NavItem[] = [
  {
    kind: "item",
    page: "mesas",
    href: WAITER_HOME_PATH,
    label: "Mesas",
    icon: "tables",
  },
  {
    kind: "item",
    page: "garcom",
    href: "/painel/garcom",
    label: "Sair do modo garçom",
    icon: "waiter",
  },
];

/**
 * Ajusta o menu da loja ao perfil de nicho (`getBusinessProfile`):
 *
 *  - esconde os itens cuja `requiredProfileFlag` está desligada no perfil
 *    (ex.: "Mesas" em `retail`, onde `showTables = false`) e descarta o grupo
 *    que ficar sem nenhum filho (o grupo "Operação" continua com Pedidos e
 *    PDV, então permanece);
 *  - troca o `label` fixo pelo rótulo do perfil quando o item define
 *    `profileLabelKey` ("Cardápio" × "Catálogo").
 *
 * O array original não é mutado: itens/grupos afetados são copiados. Rótulos
 * fixos de itens sem `profileLabelKey` e as rotas (`href`) nunca mudam.
 *
 * Roda ANTES de `resolveVisibleNav` (permissões do membro da equipe): nicho e
 * permissão são filtros independentes e ambos precisam passar.
 */
export function applyBusinessProfileToNav(
  nodes: NavNode[],
  profile: BusinessProfile
): NavNode[] {
  const applyToItem = (item: NavItem): NavItem | null => {
    if (item.requiredProfileFlag && !profile[item.requiredProfileFlag]) {
      return null;
    }
    if (!item.profileLabelKey) return item;
    const label = profile[item.profileLabelKey]?.trim();
    return label && label !== item.label ? { ...item, label } : item;
  };

  const visible: NavNode[] = [];
  for (const node of nodes) {
    if (node.kind === "item") {
      const next = applyToItem(node);
      if (next) visible.push(next);
      continue;
    }
    const children = node.children
      .map(applyToItem)
      .filter((child): child is NavItem => child !== null);
    if (children.length > 0) visible.push({ ...node, children });
  }
  return visible;
}

/**
 * Regras de visibilidade/permissão dos itens do menu de loja.
 *
 * `permissions` é a lista de módulos do membro da equipe
 * (`establishment_members.permissions`, ver `lib/permissions.ts`). `null` /
 * `undefined` representa **acesso total** (admin dono da loja e super admin) —
 * todos os itens aparecem.
 *
 * O vínculo `page` do menu → chave de permissão vive em
 * `PANEL_PAGE_PERMISSIONS` (lib/permissions.ts), então incluir um módulo novo
 * não exige mexer aqui. `resolveVisibleNav` propaga o filtro e **descarta o
 * grupo que ficar sem nenhum filho visível** (ex.: um membro só com `mesas` não
 * vê o grupo "Configurações").
 */
export function isStoreNavItemVisible(
  item: Pick<NavItem, "page">,
  permissions?: readonly string[] | null
): boolean {
  if (!permissions) return true;
  const required = permissionForPanelPage(item.page);
  return required === null || permissions.includes(required);
}

/**
 * Filtra os nós do menu por `isVisible` e remove grupos vazios.
 *
 * Um grupo sem nenhum filho visível deixa de aparecer (evita um botão que
 * abre uma lista vazia).
 */
export function resolveVisibleNav(
  nodes: NavNode[],
  isVisible: (item: NavItem) => boolean
): NavNode[] {
  const visible: NavNode[] = [];
  for (const node of nodes) {
    if (node.kind === "item") {
      if (isVisible(node)) visible.push(node);
      continue;
    }
    const children = node.children.filter(isVisible);
    if (children.length > 0) visible.push({ ...node, children });
  }
  return visible;
}

/** `true` quando o nó (item ou grupo) contém a página atual. */
export function isNavNodeActive(
  node: NavNode,
  page: PanelPage | null
): boolean {
  if (!page) return false;
  return node.kind === "item"
    ? node.page === page
    : node.children.some((child) => child.page === page);
}

/**
 * Sub-rotas de `/painel/configuracoes` → página destacada.
 *
 * Cada seção virou uma página própria (Fase 2); a raiz `/painel/configuracoes`
 * redireciona para `/painel/configuracoes/loja`, então cai no destaque de
 * "Loja" mesmo antes do redirecionamento concluir.
 */
function resolveSettingsPage(pathname: string): PanelPage {
  if (pathname.startsWith("/painel/configuracoes/horario"))
    return "config-horario";
  if (pathname.startsWith("/painel/configuracoes/entrega"))
    return "config-entrega";
  if (pathname.startsWith("/painel/configuracoes/pagamentos"))
    return "config-pagamentos";
  if (pathname.startsWith("/painel/configuracoes/impressao"))
    return "config-impressao";
  if (pathname.startsWith("/painel/configuracoes/equipe"))
    return "config-equipe";
  return "config-loja";
}

/** Rota atual → página destacada na sidebar. */
export function resolvePanelPage(pathname: string): PanelPage | null {
  if (pathname.startsWith("/painel/dashboard")) return "dashboard";
  if (pathname.startsWith("/painel/mesas")) return "mesas";
  if (pathname.startsWith("/painel/pdv")) return "pdv";
  if (pathname.startsWith("/painel/garcom")) return "garcom";
  if (pathname.startsWith("/painel/clientes")) return "clientes";
  if (pathname.startsWith("/painel/cupons")) return "cupons";
  if (pathname.startsWith("/painel/fidelidade")) return "fidelidade";
  if (pathname.startsWith("/painel/integracoes")) return "integracoes";
  if (pathname.startsWith("/painel/configuracoes"))
    return resolveSettingsPage(pathname);
  if (pathname.startsWith("/painel/perfil")) return "perfil";
  if (pathname.startsWith("/painel/assinatura")) return "assinatura";
  if (pathname.startsWith("/painel/produtos")) return "produtos";
  if (pathname.startsWith("/painel/admin/assinantes")) return "admin-assinantes";
  if (pathname.startsWith("/painel/admin/cupons")) return "admin-cupons";
  if (pathname.startsWith("/painel/admin/ia")) return "admin-ia";
  if (pathname.startsWith("/painel/admin/configuracoes"))
    return "admin-configuracoes";
  if (pathname.startsWith("/painel/admin")) return "admin";
  if (pathname.startsWith("/painel/whatsapp-ia")) return "whatsapp-ia";
  if (pathname.startsWith("/painel")) return "pedidos";
  return null;
}

/** Ícones do menu (traço de 1.8px, grade 24×24). */
const ICON_PATHS: Record<NavIconName, ReactNode> = {
  orders: (
    <>
      <path d="M8 3h8a2 2 0 0 1 2 2v16l-3-2-3 2-3-2-3 2V5a2 2 0 0 1 2-2Z" />
      <path d="M9 8h6M9 12h6" />
    </>
  ),
  tables: (
    <>
      <path d="M3 7h18" />
      <path d="M4.5 10h15v3h-15z" />
      <path d="M7 13v7M17 13v7" />
    </>
  ),
  cash: (
    <>
      <path d="M3 9h18v10.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19.5V9Z" />
      <path d="M6.5 9V6.5A1.5 1.5 0 0 1 8 5h8a1.5 1.5 0 0 1 1.5 1.5V9" />
      <path d="M10 5V3h4v2" />
      <path d="M3 14h18" />
    </>
  ),
  waiter: (
    <>
      <circle cx="12" cy="6.5" r="2.5" />
      <path d="M5 17.5a7 7 0 0 1 14 0" />
      <path d="M3 20.5h18" />
    </>
  ),
  dashboard: (
    <>
      <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
    </>
  ),
  customers: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 20a5.5 5.5 0 0 1 11 0" />
      <path d="M16 5.5a3 3 0 0 1 0 6M17.5 14.5A5 5 0 0 1 21 20" />
    </>
  ),
  coupons: (
    <>
      <path d="M3 9V6a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v3a3 3 0 0 0 0 6v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a3 3 0 0 0 0-6Z" />
      <path d="M13 5v14" />
    </>
  ),
  loyalty: (
    <>
      <path d="m12 3 2.6 5.3 5.9.9-4.3 4.1 1 5.9L12 16.4 6.8 19.2l1-5.9-4.3-4.1 5.9-.9L12 3Z" />
    </>
  ),
  whatsapp: (
    <>
      <path d="M20.5 11.6a8.4 8.4 0 0 1-12.3 7.5L3.5 20.5l1.4-4.6a8.4 8.4 0 1 1 15.6-4.3Z" />
      <path d="M8.8 9.2c0 3.1 2.9 5.9 6 6 .8 0 1.3-.6 1.3-1.3l-2-1-1 .9a6.5 6.5 0 0 1-2.9-2.9l.9-1-1-2c-.7 0-1.3.5-1.3 1.3Z" />
    </>
  ),
  products: (
    <>
      <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </>
  ),
  integrations: (
    <>
      <path d="M9 3v4M15 3v4" />
      <path d="M6 7h12v3.5a6 6 0 0 1-12 0V7Z" />
      <path d="M12 16.5V21" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.3a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09A1.7 1.7 0 0 0 20.96 10H21a2 2 0 1 1 0 4h-.09A1.7 1.7 0 0 0 19.4 15Z" />
    </>
  ),
  subscription: (
    <>
      <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
      <path d="M2.5 10h19" />
      <path d="M7 15h4" />
    </>
  ),
  /* Grupo "Operação": colunas de um quadro de pedidos. */
  operation: (
    <>
      <rect x="3" y="4" width="5" height="11" rx="1.2" />
      <rect x="9.5" y="4" width="5" height="16" rx="1.2" />
      <rect x="16" y="4" width="5" height="8" rx="1.2" />
    </>
  ),
  /* Grupo "Clientes e Marketing": megafone. */
  marketing: (
    <>
      <path d="m3 11 18-5v12L3 14v-3Z" />
      <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
    </>
  ),
  /* Configurações › Loja: fachada com toldo. */
  store: (
    <>
      <path d="M4 9.5V19a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9.5" />
      <path d="M3 9.5 4.8 5.4a1.5 1.5 0 0 1 1.4-.9h11.6a1.5 1.5 0 0 1 1.4.9L21 9.5a2.3 2.3 0 0 1-4.5.8 2.3 2.3 0 0 1-4.5 0 2.3 2.3 0 0 1-4.5 0A2.3 2.3 0 0 1 3 9.5Z" />
      <path d="M9.5 20v-5h5v5" />
    </>
  ),
  /* Configurações › Horário de funcionamento: relógio. */
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  /* Configurações › Entrega e Frete: caminhão. */
  truck: (
    <>
      <path d="M3 7h10v9H3z" />
      <path d="M13 10h4l3 3v3h-7z" />
      <circle cx="7" cy="18" r="1.8" />
      <circle cx="17" cy="18" r="1.8" />
    </>
  ),
  /* Configurações › Pagamentos: cartão com chip. */
  card: (
    <>
      <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
      <path d="M2.5 9.5h19" />
      <rect x="6" y="13" width="4" height="2.5" rx="0.8" />
    </>
  ),
  /* Configurações › Impressão: impressora térmica. */
  printer: (
    <>
      <path d="M7 8V4.5h10V8" />
      <rect x="3.5" y="8" width="17" height="7.5" rx="1.8" />
      <path d="M7 15.5h10v4H7z" />
    </>
  ),
  /* Configurações › Equipe: duas pessoas (time). */
  team: (
    <>
      <circle cx="9" cy="8" r="3" />
      <path d="M3.5 19.5a5.5 5.5 0 0 1 11 0" />
      <path d="M15.5 5.4a3 3 0 0 1 0 5.2M16.5 14.6a5 5 0 0 1 4 4.9" />
    </>
  ),
  /* Perfil do usuário: cabeça e ombros (mesmo traço do ícone "waiter"). */
  user: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" />
    </>
  ),
};

/** Ícone do menu (ou de um grupo), decorativo para leitores de tela. */
export function NavIcon({
  name,
  className = "h-[18px] w-[18px] shrink-0",
}: {
  name: NavIconName;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}
