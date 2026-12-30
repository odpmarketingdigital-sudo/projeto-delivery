/**
 * Perfil do negócio (nicho) — módulos e rótulos por ramo de atuação.
 *
 * Fonte única do `establishments.business_segment` (migração
 * 20261230000001_add_business_segment_and_product_codes.sql), usada por:
 *  - API da loja (`GET/PUT /api/establishment`) para validar o nicho enviado;
 *  - painel (`/painel/configuracoes/*`, menu lateral e `/painel/mesas`) para
 *    decidir o que aparece (mesas, taxa de garçom, meio a meio);
 *  - vitrine pública (`/[slug]`), sacola e modal do produto, nos rótulos
 *    ("Cardápio" × "Catálogo") e no texto de ajuda das observações.
 *
 * Nichos suportados (`BusinessSegment`):
 *  - `food_service` → **Alimentação** (PADRÃO): restaurantes, lanchonetes,
 *    hamburguerias, pizzarias, açaiterias, cafeterias e similares;
 *  - `retail` → **Outros ramos**: petshop, distribuidora de bebidas,
 *    semijoias, lojas de roupas, lojas em geral.
 *
 * O que muda entre nichos são APENAS os módulos/rótulos acima. Pedidos, PDV,
 * caixa, cupom, impressão, WhatsApp, IA, fidelidade e assinatura continuam
 * iguais nos dois — o perfil é uma camada de apresentação, não uma trava de
 * dados (a validação real continua em cada rota de API).
 *
 * Compatibilidade: valor ausente, nulo ou desconhecido cai em `food_service`,
 * que é exatamente o comportamento anterior à migração. Lojas antigas e bases
 * onde a coluna ainda não existe seguem idênticas (o fallback é silencioso).
 *
 * Módulo **puro** (sem imports de Node/React/Supabase): é lido por Client
 * Components, por Route Handlers e pelo middleware (Edge Runtime).
 */

// ---------------------------------------------------------------------------
// Nichos
// ---------------------------------------------------------------------------

/** Valores aceitos em `establishments.business_segment` (espelha o CHECK). */
export const BUSINESS_SEGMENTS = ["food_service", "retail"] as const;

/** Chave de um nicho (`business_segment`). */
export type BusinessSegment = (typeof BUSINESS_SEGMENTS)[number];

/** Nicho padrão (default da coluna e fallback de tudo que não reconhecemos). */
export const DEFAULT_BUSINESS_SEGMENT: BusinessSegment = "food_service";

/**
 * Ícone da aba do catálogo na barra inferior da vitrine:
 *  - `utensils` → garfo e faca (Alimentação);
 *  - `shopping-bag` → sacola de compras (Outros ramos).
 *
 * O módulo é puro (sem React), então o perfil guarda só o NOME do ícone — o
 * SVG correspondente vive em `app/components/StorefrontBottomNav.tsx`.
 */
export type CatalogIconName = "utensils" | "shopping-bag";

/**
 * Perfil de um nicho: módulos visíveis + rótulos da interface.
 *
 * As flags são lidas diretamente no perfil (ex.: `profile.showTables`) para o
 * Passo 2 só trocar `true` fixo no JSX por `profile.xxx`.
 */
export interface BusinessProfile {
  /** Valor gravado em `establishments.business_segment`. */
  segment: BusinessSegment;
  /** Nome do nicho exibido no painel ("Alimentação", "Outros ramos"). */
  label: string;
  /** Descrição curta usada nos seletores de nicho. */
  description: string;
  /** Exemplos de negócios do nicho (ajuda no seletor/cadastro). */
  examples: readonly string[];
  /**
   * Salão/mesas do estabelecimento: item "Mesas" no menu, tela `/painel/mesas`
   * com cadastro de mesas/QR Code/comanda e o modo mesa da vitrine
   * (`?mesa=CODIGO`).
   */
  showTables: boolean;
  /**
   * Taxa de garçom no recebimento de mesa (`establishments.service_fee_percent`,
   * card em `/painel/configuracoes/pagamentos` e o switch "Cobrar taxa de
   * garçom" no recebimento do salão).
   */
  showServiceFee: boolean;
  /**
   * Item "meio a meio" (pizzas com dois sabores): flag `allow_half_half` no
   * cadastro de produto e o fluxo de escolha do 2º sabor na vitrine/sacola
   * (`lib/halfHalf.ts`).
   */
  showHalfAndHalf: boolean;
  /** Nome do catálogo: "Cardápio" (alimentação) × "Catálogo" (outros ramos). */
  catalogLabel: string;
  /**
   * Ícone da aba do catálogo na barra inferior do cliente: talheres em
   * Alimentação × sacola de compras em Outros ramos.
   */
  catalogIcon: CatalogIconName;
  /** Rótulo do botão de abertura do catálogo na vitrine pública. */
  storefrontCtaLabel: string;
  /**
   * Etapa `preparando` na linha do tempo do pedido (`/pedido/[id]`):
   * "Em preparo" (alimentação) × "Em separação" (outros ramos, onde o pedido
   * não é cozido, e sim separado/conferido antes de sair).
   */
  preparingLabel: string;
  /** Placeholder do campo de observação do item (modal do produto). */
  observationPlaceholder: string;
}

/** Perfis completos de cada nicho (ordem = ordem dos seletores). */
export const BUSINESS_PROFILES: Record<BusinessSegment, BusinessProfile> = {
  food_service: {
    segment: "food_service",
    label: "Alimentação",
    description:
      "Restaurantes, lanchonetes, açaiterias e similares: salão com mesas, taxa de garçom e cardápio.",
    examples: [
      "Restaurante",
      "Lanchonete",
      "Hamburgueria",
      "Pizzaria",
      "Açaiteria",
      "Cafeteria",
    ],
    showTables: true,
    showServiceFee: true,
    showHalfAndHalf: true,
    catalogLabel: "Cardápio",
    catalogIcon: "utensils",
    storefrontCtaLabel: "Ver cardápio",
    preparingLabel: "Em preparo",
    observationPlaceholder: "Ex: Sem cebola, molho à parte...",
  },
  retail: {
    segment: "retail",
    label: "Outros ramos",
    description:
      "Petshop, distribuidora de bebidas, semijoias e lojas em geral: catálogo com SKU/código de barras.",
    examples: [
      "Petshop",
      "Distribuidora de bebidas",
      "Semijoias",
      "Loja de roupas",
      "Loja em geral",
    ],
    showTables: false,
    showServiceFee: false,
    showHalfAndHalf: false,
    catalogLabel: "Catálogo",
    catalogIcon: "shopping-bag",
    storefrontCtaLabel: "Ver catálogo",
    preparingLabel: "Em separação",
    observationPlaceholder: "Ex: Tamanho, cor ou modelo...",
  },
};

/** Perfil usado em qualquer fallback (nicho padrão, 100% retrocompatível). */
export const DEFAULT_BUSINESS_PROFILE: BusinessProfile =
  BUSINESS_PROFILES[DEFAULT_BUSINESS_SEGMENT];

/** Lista ordenada dos nichos para os seletores do painel. */
export const BUSINESS_SEGMENT_OPTIONS: readonly BusinessProfile[] =
  BUSINESS_SEGMENTS.map((segment) => BUSINESS_PROFILES[segment]);

/** Rótulo curto de cada nicho (badges, filtros do Super Admin). */
export const BUSINESS_SEGMENT_LABELS: Record<BusinessSegment, string> = {
  food_service: BUSINESS_PROFILES.food_service.label,
  retail: BUSINESS_PROFILES.retail.label,
};

// ---------------------------------------------------------------------------
// Normalização / validação (isomórfica: cliente e servidor)
// ---------------------------------------------------------------------------

/** Type guard para valores vindos do banco/API (`"retail"`, `"food_service"`). */
export function isBusinessSegment(value: unknown): value is BusinessSegment {
  return (
    typeof value === "string" &&
    (BUSINESS_SEGMENTS as readonly string[]).includes(value)
  );
}

/**
 * Normaliza o valor vindo do banco/API (`" Retail "`, `null`, `undefined`) para
 * um nicho válido. Qualquer valor desconhecido cai em `food_service`.
 *
 * É o fallback seguro padrão: usar sempre que o dado pode não existir (bases
 * sem a migração, registros antigos, snapshot desatualizado no localStorage).
 */
export function normalizeBusinessSegment(value: unknown): BusinessSegment {
  if (typeof value !== "string") return DEFAULT_BUSINESS_SEGMENT;
  const normalized = value.trim().toLowerCase();
  return isBusinessSegment(normalized) ? normalized : DEFAULT_BUSINESS_SEGMENT;
}

/**
 * Lê `business_segment` de um payload de API.
 *
 * - ausente/vazio → `food_service` (compatibilidade com payloads antigos);
 * - valor desconhecido → `null` (a rota responde 400, como em `lib/units.ts`).
 */
export function readBusinessSegment(value: unknown): BusinessSegment | null {
  if (value === undefined || value === null) return DEFAULT_BUSINESS_SEGMENT;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return DEFAULT_BUSINESS_SEGMENT;
  return isBusinessSegment(normalized) ? normalized : null;
}

// ---------------------------------------------------------------------------
// Leitura do perfil
// ---------------------------------------------------------------------------

/**
 * Aceita o próprio valor do nicho ou a linha de `establishments` (objeto com
 * `business_segment`) — os dois formatos que os chamadores têm em mãos.
 */
export type BusinessProfileSource =
  | BusinessSegment
  | { business_segment?: unknown }
  | null
  | undefined;

/**
 * Extrai o nicho de `source` com fallback seguro: string normalizada, objeto
 * lido em `business_segment`, ou `food_service` quando não há nada utilizável.
 */
export function resolveBusinessSegment(source: unknown): BusinessSegment {
  if (typeof source === "string") return normalizeBusinessSegment(source);
  if (typeof source === "object" && source !== null) {
    return normalizeBusinessSegment(
      (source as { business_segment?: unknown }).business_segment
    );
  }
  return DEFAULT_BUSINESS_SEGMENT;
}

/**
 * Perfil (flags + rótulos) do nicho informado.
 *
 * Aceita o segmento (`"retail"`), a linha da loja (`{ business_segment }`) ou
 * `null`/`undefined` — sempre devolve um perfil válido, nunca lança.
 *
 * ```ts
 * const profile = getBusinessProfile(establishment);
 * profile.showTables;    // false em `retail`
 * profile.catalogLabel;  // "Catálogo"
 * ```
 */
export function getBusinessProfile(
  source?: BusinessProfileSource
): BusinessProfile {
  return BUSINESS_PROFILES[resolveBusinessSegment(source)];
}
