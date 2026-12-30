/**
 * Equipe e Permissões — módulos do painel liberados por membro da equipe.
 *
 * Fonte única das **chaves de permissão** (`PermissionKey`), usada por:
 *  - banco (`establishment_members.permissions`, CHECK da migração
 *    20261218000001_create_establishment_members.sql);
 *  - API de equipe (`/api/team*`) para validar e sanitizar o que o dono envia;
 *  - menu lateral (`app/painel/components/panelNav.tsx`), que filtra os itens
 *    conforme as permissões do usuário logado;
 *  - guard do painel (`PainelGuard`) e middleware (`lib/supabase/middleware.ts`),
 *    que redirecionam/negam rotas fora do escopo do membro;
 *  - tela de equipe (`/painel/configuracoes/equipe`), que agrupa os módulos em
 *    checkboxes por seção.
 *
 * Regra de ouro: **admin** do estabelecimento (dono da loja) e **super_admin**
 * sempre têm acesso total — as permissões só restringem o papel `member`
 * (membro da equipe). Por isso as funções aceitam `permissions` nulo como
 * "acesso total".
 *
 * Módulo **puro** (sem imports de Node/React/Supabase): é lido no Edge Runtime
 * pelo middleware e por Client Components.
 */

/** Chaves de permissão aceitas (espelham o CHECK de `establishment_members`). */
export const PERMISSION_KEYS = [
  "dashboard",
  "pedidos",
  "mesas",
  "pdv",
  "cardapio",
  "clientes",
  "cupons",
  "fidelidade",
  "whatsapp",
  "config_loja",
  "config_horario",
  "config_entrega",
  "config_pagamentos",
  "config_impressao",
  "integracoes",
  "assinatura",
  "equipe",
] as const;

/** Chave de um módulo do painel (valor gravado em `permissions`). */
export type PermissionKey = (typeof PERMISSION_KEYS)[number];

/** Seções usadas para agrupar os checkboxes da tela de equipe. */
export type PermissionGroupId =
  | "operacao"
  | "cardapio"
  | "clientes"
  | "configuracoes";

/** Grupo de módulos (título + descrição curta da seção). */
export interface PermissionGroup {
  id: PermissionGroupId;
  label: string;
  description: string;
}

/** Grupos exibidos no formulário de membro (ordem = ordem na tela). */
export const PERMISSION_GROUPS: readonly PermissionGroup[] = [
  {
    id: "operacao",
    label: "Operação",
    description: "Dia a dia da loja: pedidos, salão e caixa.",
  },
  {
    id: "cardapio",
    label: "Cardápio",
    description: "Produtos, categorias, adicionais e grupos de opcionais.",
  },
  {
    id: "clientes",
    label: "Clientes e Marketing",
    description: "Clientes, cupons, fidelidade e WhatsApp/IA.",
  },
  {
    id: "configuracoes",
    label: "Configurações",
    description: "Dados da loja, integrações, impressão, equipe e assinatura.",
  },
];

/** Módulo do painel: chave, rótulo visível, descrição e rota principal. */
export interface PermissionModule {
  key: PermissionKey;
  label: string;
  description: string;
  group: PermissionGroupId;
  /** Rota aberta ao toque no item do menu (também usada em `firstAllowedRoute`). */
  href: string;
}

/**
 * Módulos disponíveis na ordem do menu lateral (a mesma ordem do `STORE_NAV`).
 * `firstAllowedRoute` percorre esta lista para achar a primeira tela liberada.
 */
export const PERMISSION_MODULES: readonly PermissionModule[] = [
  {
    key: "dashboard",
    label: "Dashboard",
    description: "Indicadores de vendas e resumo da loja.",
    group: "operacao",
    href: "/painel/dashboard",
  },
  {
    key: "pedidos",
    label: "Pedidos recebidos",
    description: "Acompanhar, aceitar e atualizar os pedidos da loja.",
    group: "operacao",
    href: "/painel",
  },
  {
    key: "mesas",
    label: "Mesas",
    description: "Salão, comandas, QR Codes e fechamento de mesa.",
    group: "operacao",
    href: "/painel/mesas",
  },
  {
    key: "pdv",
    label: "PDV (Caixa)",
    description: "Venda de balcão, cupom e movimentação do caixa.",
    group: "operacao",
    href: "/painel/pdv",
  },
  {
    key: "cardapio",
    label: "Cardápio",
    description: "Produtos, categorias, adicionais e grupos de opcionais.",
    group: "cardapio",
    href: "/painel/produtos",
  },
  {
    key: "clientes",
    label: "Clientes",
    description: "Base de clientes e histórico de pedidos.",
    group: "clientes",
    href: "/painel/clientes",
  },
  {
    key: "cupons",
    label: "Cupons",
    description: "Cupons de desconto do cardápio e da loja.",
    group: "clientes",
    href: "/painel/cupons",
  },
  {
    key: "fidelidade",
    label: "Fidelidade",
    description: "Programa de pontos, recompensas e ajustes.",
    group: "clientes",
    href: "/painel/fidelidade",
  },
  {
    key: "whatsapp",
    label: "WhatsApp e Atendente IA",
    description: "Conexão do número e configuração do atendente virtual.",
    group: "clientes",
    href: "/painel/whatsapp-ia",
  },
  {
    key: "config_loja",
    label: "Loja",
    description: "Identidade visual, dados cadastrais e endereço.",
    group: "configuracoes",
    href: "/painel/configuracoes/loja",
  },
  {
    key: "config_horario",
    label: "Horário de funcionamento",
    description: "Dias e faixas de atendimento da loja.",
    group: "configuracoes",
    href: "/painel/configuracoes/horario",
  },
  {
    key: "config_entrega",
    label: "Entrega e Frete",
    description: "Zonas de entrega, taxas e tempo estimado.",
    group: "configuracoes",
    href: "/painel/configuracoes/entrega",
  },
  {
    key: "config_pagamentos",
    label: "Pagamentos",
    description: "Formas de pagamento, Pix e carteiras aceitas.",
    group: "configuracoes",
    href: "/painel/configuracoes/pagamentos",
  },
  {
    key: "config_impressao",
    label: "Impressão",
    description: "Impressoras térmicas, estações e agente local.",
    group: "configuracoes",
    href: "/painel/configuracoes/impressao",
  },
  {
    key: "integracoes",
    label: "Integrações",
    description: "Webhooks, Open Delivery e demais integrações.",
    group: "configuracoes",
    href: "/painel/integracoes",
  },
  {
    key: "equipe",
    label: "Equipe",
    description: "Membros da equipe, cargos e permissões de acesso.",
    group: "configuracoes",
    href: "/painel/configuracoes/equipe",
  },
  {
    key: "assinatura",
    label: "Assinatura",
    description: "Plano, forma de pagamento e histórico de cobranças.",
    group: "configuracoes",
    href: "/painel/assinatura",
  },
];

/** Índice por chave (acesso O(1) nas telas e APIs). */
export const PERMISSION_MODULES_BY_KEY: Readonly<
  Record<PermissionKey, PermissionModule>
> = PERMISSION_MODULES.reduce(
  (acc, module) => {
    acc[module.key] = module;
    return acc;
  },
  {} as Record<PermissionKey, PermissionModule>
);

/**
 * Chaves de permissão por **página** do menu (`PanelPage` de `panelNav.tsx`).
 *
 * `null` = página sem restrição (perfil do usuário, sempre acessível) ou fora do
 * escopo de loja (páginas do super admin, que ele já enxerga por papel).
 */
export const PANEL_PAGE_PERMISSIONS: Readonly<
  Record<string, PermissionKey | null>
> = {
  dashboard: "dashboard",
  pedidos: "pedidos",
  mesas: "mesas",
  pdv: "pdv",
  garcom: "mesas",
  produtos: "cardapio",
  clientes: "clientes",
  cupons: "cupons",
  fidelidade: "fidelidade",
  "whatsapp-ia": "whatsapp",
  "config-loja": "config_loja",
  "config-horario": "config_horario",
  "config-entrega": "config_entrega",
  "config-pagamentos": "config_pagamentos",
  "config-impressao": "config_impressao",
  "config-equipe": "equipe",
  integracoes: "integracoes",
  assinatura: "assinatura",
  perfil: null,
};

/** Permissão exigida por uma página do menu (`null` = sem exigência). */
export function permissionForPanelPage(page: string): PermissionKey | null {
  if (!(page in PANEL_PAGE_PERMISSIONS)) return null;
  return PANEL_PAGE_PERMISSIONS[page];
}

/** Rota padrão de quem não tem nenhum módulo liberado (sempre acessível). */
export const MEMBER_FALLBACK_ROUTE = "/painel/perfil";

/** `true` quando o caminho é a rota exata ou uma subrota dela. */
function matchesPath(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Remove a barra final (`/painel/` → `/painel`), preservando a raiz. */
function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

/**
 * Regras rota → permissão, geradas a partir dos `href` dos módulos (mais
 * específicas primeiro). `/painel` (Pedidos) é tratada à parte: como prefixo,
 * casaria com todas as rotas do painel.
 */
type RoutePermissionRule = {
  prefix: string;
  permission: PermissionKey;
};

const ROUTE_PERMISSION_RULES_UNSORTED: readonly RoutePermissionRule[] = [
  ...PERMISSION_MODULES.filter((module) => module.href !== "/painel").map(
    (module): RoutePermissionRule => ({
      prefix: module.href,
      permission: module.key,
    })
  ),
  // Tela de entrada/saída do modo garçom (legado) é parte do salão.
  { prefix: "/painel/garcom", permission: "mesas" },
  // `/painel/configuracoes/salao` não tem regra própria: a tela foi removida e
  // a rota só redireciona para `/painel/configuracoes/pagamentos` (fail-open),
  // então o redirect acontece antes de qualquer checagem de módulo.
];

const ROUTE_PERMISSION_RULES: readonly RoutePermissionRule[] = [
  ...ROUTE_PERMISSION_RULES_UNSORTED,
].sort((a, b) => b.prefix.length - a.prefix.length);

/**
 * Permissão necessária para abrir uma rota do painel.
 *
 * - `null` → rota liberada para qualquer membro: `/painel/perfil` (conta do
 *   usuário), `/painel/admin*` (exclusiva do super admin — barrada pelo guard)
 *   e rotas não mapeadas (fail-open para telas novas);
 * - `/painel` e `/painel/configuracoes` (raízes) herdam Pedidos e Loja;
 * - demais rotas seguem o `href` do módulo correspondente.
 */
export function permissionForPanelPath(pathname: string): PermissionKey | null {
  const path = normalizePath(pathname);
  if (!path) return null;
  if (matchesPath(path, MEMBER_FALLBACK_ROUTE)) return null;
  if (matchesPath(path, "/painel/admin")) return null;
  if (path === "/painel") return "pedidos";
  if (path === "/painel/configuracoes") return "config_loja";

  const rule = ROUTE_PERMISSION_RULES.find((item) =>
    matchesPath(path, item.prefix)
  );
  return rule?.permission ?? null;
}

/**
 * Um membro com `permissions` pode abrir a rota do painel?
 *
 * Admin e super admin não passam por aqui (têm acesso total). Para membros,
 * `permissions` é a lista gravada em `establishment_members.permissions`.
 */
export function canAccessPanelPath(
  pathname: string,
  permissions: readonly string[]
): boolean {
  const required = permissionForPanelPath(pathname);
  if (required === null) return true;
  return permissions.includes(required);
}

/**
 * Permissão exigida por uma chamada de API.
 *
 * Pode ser uma chave única (`"pdv"`) ou uma **lista alternativa** — qualquer
 * uma das chaves libera a chamada. A lista é usada nas rotas compartilhadas por
 * mais de um módulo:
 *  - leitura do cardápio (`GET /api/products|categories|addons|addon-groups`),
 *    consumida pelo Cardápio, pelo lançamento de pedido em Mesas
 *    (`InStoreOrderModal`) e pela venda do PDV (`PainelPdv`);
 *  - `/api/tables*`, usada por Mesas e pelo PDV (mesas abertas, comanda e
 *    fechamento de conta em `PdvOpenTables` / `TablePaymentModal`);
 *  - `POST /api/print/jobs`, que enfileira o cupom térmico acionado por
 *    Pedidos, PDV e pelo fechamento de mesa (`lib/printClient.ts`).
 *
 * Escritas de cardápio (`POST`/`PUT`/`PATCH`/`DELETE`) continuam restritas ao
 * módulo `cardapio`.
 */
export type PermissionRequirement = PermissionKey | PermissionKey[];

/** Verbos HTTP que apenas leem dados (regras de leitura compartilhada). */
const READ_METHODS: readonly string[] = ["GET", "HEAD"];

/** Regra de API: prefixo de rota → permissão (ou lista) + verbos opcionais. */
type ApiPermissionRule = {
  prefix: string;
  permission: PermissionRequirement;
  /** Verbos abrangidos (maiúsculos); ausente = todos os verbos. */
  methods?: readonly string[];
};

/**
 * Regras API → permissão. A ordenação (prefixo mais longo primeiro e, no mesmo
 * prefixo, a regra restrita a verbos antes da regra geral) é feita em
 * `API_PERMISSION_RULES`, então as regras de leitura e escrita do mesmo prefixo
 * ficam lado a lado aqui.
 */
const API_PERMISSION_RULES_UNSORTED: readonly ApiPermissionRule[] = [
  // Taxa de garçom: o card vive em `/painel/configuracoes/pagamentos`
  // (`config_pagamentos`), então quem administra Pagamentos também passa pelo
  // middleware; o handler continua exigindo o dono da loja.
  {
    prefix: "/api/establishment/service-fee",
    permission: ["config_pagamentos", "config_loja"],
  },
  // PIN do modo garçom (legado): sem tela na UI desde a remoção de
  // `/painel/configuracoes/salao`; cai na regra geral de `/api/establishment`
  // (`config_loja`), e o handler segue exigindo o dono da loja.
  { prefix: "/api/establishment/ai", permission: "whatsapp" },
  { prefix: "/api/establishment", permission: "config_loja" },
  { prefix: "/api/team", permission: "equipe" },
  { prefix: "/api/dashboard", permission: "dashboard" },
  { prefix: "/api/order-status", permission: "pedidos" },
  { prefix: "/api/orders", permission: "pedidos" },
  // Salão: Mesas e PDV compartilham mesas, comanda e fechamento de conta.
  { prefix: "/api/tables", permission: ["mesas", "pdv"] },
  { prefix: "/api/pdv", permission: "pdv" },
  { prefix: "/api/cash-register", permission: "pdv" },
  // Cardápio: leitura liberada para quem opera Cardápio, Mesas ou PDV.
  {
    prefix: "/api/products",
    methods: READ_METHODS,
    permission: ["cardapio", "mesas", "pdv"],
  },
  { prefix: "/api/products", permission: "cardapio" },
  {
    prefix: "/api/categories",
    methods: READ_METHODS,
    permission: ["cardapio", "mesas", "pdv"],
  },
  { prefix: "/api/categories", permission: "cardapio" },
  {
    prefix: "/api/addons",
    methods: READ_METHODS,
    permission: ["cardapio", "mesas", "pdv"],
  },
  { prefix: "/api/addons", permission: "cardapio" },
  {
    prefix: "/api/addon-groups",
    methods: READ_METHODS,
    permission: ["cardapio", "mesas", "pdv"],
  },
  { prefix: "/api/addon-groups", permission: "cardapio" },
  { prefix: "/api/ai/import-menu", permission: "cardapio" },
  { prefix: "/api/customers", permission: "clientes" },
  { prefix: "/api/coupons", permission: "cupons" },
  { prefix: "/api/loyalty", permission: "fidelidade" },
  { prefix: "/api/whatsapp-ia", permission: "whatsapp" },
  { prefix: "/api/integrations", permission: "integracoes" },
  { prefix: "/api/open-delivery", permission: "integracoes" },
  // Impressão: enfileirar cupom de venda/pedido é de quem opera; configurar
  // impressoras e o agente local (demais rotas) é do módulo Impressão.
  {
    prefix: "/api/print/jobs",
    methods: ["POST"],
    permission: ["config_impressao", "pedidos", "mesas", "pdv"],
  },
  { prefix: "/api/print", permission: "config_impressao" },
  { prefix: "/api/billing", permission: "assinatura" },
];

const API_PERMISSION_RULES: readonly ApiPermissionRule[] = [
  ...API_PERMISSION_RULES_UNSORTED,
].sort((a, b) => {
  if (b.prefix.length !== a.prefix.length) {
    return b.prefix.length - a.prefix.length;
  }
  // Mesmo prefixo: a regra restrita a verbos (ex.: leitura) vem antes da geral.
  if (a.prefix === b.prefix) {
    return Number(!a.methods) - Number(!b.methods);
  }
  return 0;
});

/** Converte a exigência em lista de chaves (qualquer uma delas libera). */
export function requirementKeys(
  requirement: PermissionRequirement
): readonly PermissionKey[] {
  return Array.isArray(requirement) ? requirement : [requirement];
}

/**
 * O membro satisfaz a exigência de permissão?
 *
 * `null` → não há exigência (`true`). Lista de chaves → basta ter **uma**.
 */
export function satisfiesRequirement(
  permissions: readonly string[] | null | undefined,
  requirement: PermissionRequirement | null | undefined
): boolean {
  if (!requirement) return true;
  const keys = requirementKeys(requirement);
  if (keys.length === 0) return true;
  const owned = Array.isArray(permissions) ? permissions : [];
  return keys.some((key) => owned.includes(key));
}

/**
 * Permissão exigida para uma chamada de API de painel (usada pelo middleware).
 *
 * Retorna uma chave, uma **lista alternativa** de chaves (qualquer uma libera)
 * ou `null` para rota pública/fora do mapa de permissões (não bloqueia
 * membros):
 *  - APIs de sessão/conta: `/api/auth`, `/api/profile`, `/api/signup`;
 *  - webhooks e integrações de entrada (Asaas, WhatsApp, agente de impressão);
 *  - cardápio público e ações do cliente (`GET /api/menu`, `POST /api/orders`,
 *    `/api/orders/customer|cancel|received`, `/api/tables/public`,
 *    `/api/coupons/validate`, `/api/loyalty/status`, `/api/delivery-quote`,
 *    `/api/geocode`);
 *  - modo garçom (`/api/waiter`) e e-mail transacional (`/api/email`).
 */
export function permissionForApiRequest(
  pathname: string,
  method: string
): PermissionRequirement | null {
  const path = normalizePath(pathname);
  const verb = method.toUpperCase();

  // Rotas públicas/estruturais: nunca restringem por permissão de módulo.
  const publicPrefixes = [
    "/api/auth",
    "/api/profile",
    "/api/signup",
    "/api/asaas",
    "/api/webhooks",
    "/api/print/agent",
    "/api/email",
    "/api/menu",
    "/api/delivery-quote",
    "/api/geocode",
    "/api/waiter",
    "/api/tables/public",
    "/api/loyalty/status",
    "/api/coupons/validate",
  ];
  if (publicPrefixes.some((prefix) => matchesPath(path, prefix))) return null;

  // Pedido do cliente no cardápio público (checkout): POST /api/orders.
  if (path === "/api/orders" && verb === "POST") return null;
  if (path === "/api/orders/customer") return null;
  if (
    verb === "POST" &&
    (path === "/api/orders/cancel" || path === "/api/orders/received")
  ) {
    return null;
  }

  const rule = API_PERMISSION_RULES.find(
    (item) =>
      matchesPath(path, item.prefix) &&
      (!item.methods || item.methods.includes(verb))
  );
  return rule?.permission ?? null;
}

/**
 * Um membro com `permissions` pode chamar esta API?
 *
 * Atalho do middleware: cobre exigência única, lista alternativa e rotas sem
 * exigência (`permissionForApiRequest` → `null`).
 */
export function canAccessApiRequest(
  pathname: string,
  method: string,
  permissions: readonly string[] | null | undefined
): boolean {
  return satisfiesRequirement(
    permissions,
    permissionForApiRequest(pathname, method)
  );
}

/** Sujeito mínimo para `hasPermission` (AuthUser, ator de API, sessão). */
export interface PermissionSubject {
  role?: string | null;
  permissions?: readonly string[] | null;
}

/**
 * O usuário tem acesso ao módulo?
 *
 * - `admin` (dono da loja) e `super_admin` → sempre `true` (acesso total);
 * - `member` → apenas se a chave estiver em `permissions` (registro ativo);
 * - qualquer outro papel (ex.: `cliente`) → `false`.
 */
export function hasPermission(
  user: PermissionSubject | null | undefined,
  key: PermissionKey
): boolean {
  if (!user) return false;
  if (user.role === "super_admin" || user.role === "admin") return true;
  if (user.role !== "member") return false;
  return Array.isArray(user.permissions) && user.permissions.includes(key);
}

/**
 * Primeira tela que o membro pode abrir (ordem do menu lateral).
 *
 * Usada no pós-login (`/auth/continuar`), no `PainelGuard` e no middleware para
 * que o membro caia direto em um módulo liberado em vez de tomar 403/redirect
 * no Dashboard/Pedidos. Sem nenhum módulo liberado, cai em `/painel/perfil`
 * (tela que explica o estado de acesso restrito e permite sair).
 */
export function firstAllowedRoute(
  permissions: readonly string[] | null | undefined
): string {
  const list = Array.isArray(permissions) ? permissions : [];
  const allowed = PERMISSION_MODULES.find((item) => list.includes(item.key));
  return allowed?.href ?? MEMBER_FALLBACK_ROUTE;
}

/** `true` quando o valor é uma chave de permissão conhecida. */
export function isPermissionKey(value: unknown): value is PermissionKey {
  return (
    typeof value === "string" &&
    (PERMISSION_KEYS as readonly string[]).includes(value)
  );
}

/**
 * Normaliza a lista vinda do cliente/banco: descarta valores desconhecidos,
 * duplicados e respeita a ordem de `PERMISSION_KEYS`.
 */
export function sanitizePermissions(input: unknown): PermissionKey[] {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(",")
      : [];

  const chosen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && isPermissionKey(item.trim())) {
      chosen.add(item.trim());
    }
  }

  return PERMISSION_KEYS.filter((key) => chosen.has(key));
}

/** Rótulos das permissões informadas (badges da lista de equipe). */
export function permissionsLabels(permissions: readonly string[]): string[] {
  return sanitizePermissions(permissions).map(
    (key) => PERMISSION_MODULES_BY_KEY[key].label
  );
}



