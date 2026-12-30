import type { BusinessSegment } from "./businessProfile";
import type { PixKeyType } from "./pix/brcode";
import type { DeliveryType } from "./delivery";
import type { PrintSettings } from "./printSettings";
import type { SubscriptionStatus } from "./subscriptions";
import type { ProductUnit } from "./units";

export interface ProductOption {
  id: string;
  name: string;
  price: number;
}

export interface ProductOptionGroup {
  id: string;
  title: string;
  /** Instrução exibida ao cliente (ex.: "Escolha entre 1 e 3 opções"). */
  description?: string;
  required: boolean;
  minSelect?: number;
  maxSelect?: number;
  options: ProductOption[];
}

/** Regra de preço aplicada a um item "meio a meio". */
export type HalfHalfPriceRule = "highest";

/**
 * Sabor escolhido em um item "meio a meio" (ex.: pizza meio calabresa / meio
 * frango). O snapshot (`name`/`price`) é gravado no carrinho para que a
 * sacola e o checkout continuem corretos mesmo sem recarregar o cardápio.
 */
export interface HalfHalfFlavor {
  id: string;
  name: string;
  price: number;
}

/** Estrutura gravada em `orders.items[].half_half` (jsonb). */
export interface HalfHalfSelection {
  flavors: HalfHalfFlavor[];
  price_rule: HalfHalfPriceRule;
}

export interface Product {
  id: string;
  nome: string;
  descricao: string;
  preco: number;
  categoria: string;
  /** Alias em inglês para `categoria` (ex: "Lanches", "Pizzas"). */
  category?: string;
  image_url: string;
  option_groups?: ProductOptionGroup[];
  /** Loja dona do produto (snapshot usado pelo checkout). */
  establishmentId?: string;
  /**
   * true = o produto controla estoque limitado (`stock_quantity`).
   * false/ausente = estoque ilimitado (sempre disponível).
   */
  track_stock?: boolean;
  /**
   * Quantidade disponível quando `track_stock` está ativo.
   * Quando `track_stock = true` e este valor é 0, o item aparece "Esgotado".
   */
  stock_quantity?: number;
  /**
   * true = o produto é um sabor que pode ser vendido inteiro (1 sabor) ou
   * meio a meio (2 sabores). No meio a meio, o próprio produto é o 1º sabor e
   * o cliente escolhe mais 1 entre produtos ativos da mesma categoria que
   * também tenham esta opção habilitada. O preço é o do sabor mais caro.
   */
  allow_half_half?: boolean;
  /**
   * Unidade de medida do produto (`un` | `kg` | `g` | `l` | `ml`, migração
   * 20261227000001). Ausente = `un` (quantidade inteira, preço por unidade).
   * Em peso/volume a `quantidade` é decimal e o preço é por unidade de medida.
   */
  unit_type?: ProductUnit;
  /**
   * Código interno/SKU do produto (coluna `sku`, migração 20261230000001).
   * Opcional: `null`/ausente = não informado.
   */
  sku?: string | null;
  /**
   * Código de barras EAN/GTIN do produto (coluna `barcode`, migração
   * 20261230000001). Opcional: `null`/ausente = não informado.
   */
  barcode?: string | null;
}

export interface CartItem {
  id: string;
  productId: string;
  /** Quantidade: inteira para `un`; decimal (até 3 casas) para peso/volume. */
  quantidade: number;
  selectedOptions: ProductOption[];
  notes?: string;
  /** Preço unitário (base + adicionais) */
  unitPrice: number;
  /** (preço base + adicionais) * quantidade */
  itemTotalPrice: number;
  /**
   * Snapshot da unidade de medida do produto (`un` | `kg` | `g` | `l` | `ml`).
   * Ausente em itens antigos persistidos no navegador = `un`.
   */
  unitType?: ProductUnit;
  /**
   * Snapshot do produto no momento da adição ao carrinho (nome, preço base,
   * imagem, loja e categoria). Permite que a vitrine/checkout exibam o item
   * mesmo sem recarregar o cardápio — e sem depender de `lib/mockData`.
   * Itens antigos persistidos sem snapshot continuam válidos (campos opcionais).
   */
  productName?: string;
  basePrice?: number;
  imageUrl?: string;
  establishmentId?: string;
  categoryName?: string;
  /**
   * Sabores do item "meio a meio" (exatamente 2, sendo o 1º o próprio produto
   * deste item). Quando presente, `basePrice` já é o preço combinado (sabor
   * mais caro) + adicionais são somados por fora.
   */
  halfHalfFlavors?: HalfHalfFlavor[];
}

export type OrderStatus =
  | "pendente"
  | "preparando"
  | "entrega"
  | "finalizado"
  | "cancelado";

/**
 * Canal de atendimento do pedido (`orders.service_channel`, migração
 * 20261202000001):
 *
 * - `delivery` → pedido do checkout público para entrega em domicílio;
 * - `pickup`   → pedido do checkout público para retirada no balcão;
 * - `table`    → pedido lançado pelo painel em uma mesa do salão;
 * - `counter`  → pedido lançado pelo painel direto no balcão (para levar ou
 *                consumir no local), sem mesa.
 *
 * Pedidos antigos não têm a coluna e o canal é derivado de `delivery_type`
 * (`lib/orderStatus.ts` → `orderServiceChannel`).
 */
export type OrderServiceChannel = "delivery" | "pickup" | "table" | "counter";

/**
 * Situação da sessão de uma mesa (`restaurant_tables.status`):
 *
 * - `livre`    → disponível para receber clientes;
 * - `ocupada`  → em uso (há pedidos abertos na mesa);
 * - `fechando` → conta pedida, aguardando o pagamento para liberar a mesa.
 */
export type RestaurantTableStatus = "livre" | "ocupada" | "fechando";

/**
 * Mesa do salão do estabelecimento (linha de `public.restaurant_tables`,
 * migração 20261202000001). Gerida em `/painel/mesas`.
 */
export interface RestaurantTable {
  id: string;
  establishment_id: string;
  /** Nome exibido (ex.: "Mesa 01"). Único por estabelecimento. */
  label: string;
  /** Ordem de exibição no salão. */
  sort_order: number;
  /**
   * Código público da mesa usado no QR Code impresso no salão
   * (`/<slug>?mesa=CODIGO`, migração 20261203000001). `null`/ausente em bases
   * que ainda não rodaram a migração — nesse caso o painel usa o `id`.
   */
  public_code?: string | null;
  status: RestaurantTableStatus;
  /** Início da ocupação atual (null quando a mesa está livre). */
  session_started_at: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Resumo da comanda da sessão, calculado pelo `GET /api/tables`: quantidade e
   * total em R$ dos pedidos em produção (`pendente`, `preparando`, `entrega`) e
   * dos já entregues (`finalizado`) lançados nesta sessão — ver
   * `lib/tableSession.ts`. Ausente quando o objeto vem de outro endpoint (ex.:
   * resposta do POST).
   */
  open_orders?: number;
  open_total?: number;
  /**
   * Pedidos da sessão aberta já marcados como **pagos** no painel
   * (`PATCH /api/tables/orders { action: "mark_paid" }`). Ausente quando o
   * objeto vem de outro endpoint (ex.: resposta do POST).
   */
  paid_orders?: number;
  /** Total em R$ dos pedidos da sessão já marcados como pagos. */
  paid_total?: number;
}

/**
 * Pedido de uma sessão de mesa devolvido por `GET /api/tables/session`.
 *
 * É um subconjunto da linha de `public.orders` (a rota usa `select("*")`), com
 * os campos consumidos pela comanda do salão: itens, status, forma de pagamento
 * e a marcação manual de pagamento (`payment_status`).
 *
 * Pedidos já entregues (`finalizado`) continuam aqui enquanto a conta não é
 * fechada — ver `lib/tableSession.ts`.
 */
export interface TableSessionOrder {
  id: string;
  status?: string | null;
  /** `pendente` | `pago` | `expirado` | `cancelado` (pagamento no salão). */
  payment_status?: string | null;
  total?: number | string | null;
  payment_method?: string | null;
  notes?: string | null;
  created_at?: string | null;
  customer_name?: string | null;
  items?: PanelOrderItem[];
}

/** Comanda aberta de uma mesa (`GET /api/tables/session`). */
export interface TableSession {
  /**
   * Quantidade de pedidos na comanda: em produção (pendente/preparando/entrega)
   * + os já entregues (`finalizado`) desta sessão.
   */
  open_orders: number;
  /** Consumo total da sessão em R$ (inclui pedidos já pagos). */
  open_total: number;
  /** Parte do consumo já marcada como paga. */
  paid_total: number;
  /** `open_total - paid_total` — o que falta receber para liberar a mesa. */
  unpaid_total: number;
  orders: TableSessionOrder[];
  /** Pagamentos parciais por item/valor (`table_session_payments`). */
  item_payments?: Array<{
    order_id: string;
    item_index: number | null;
    /**
     * Quantidade recebida do item: inteira para `un`, decimal (até 3 casas)
     * para peso/volume — coluna `numeric(12,3)` desde a migração 20261227000002.
     */
    quantity: number;
    amount: number;
  }>;
  /**
   * Percentual da taxa de garçom configurado na loja
   * (`establishments.service_fee_percent`, migração 20261219000001) no momento
   * da consulta. `0` desativa a sugestão de taxa; ausente em respostas antigas.
   */
  service_fee_percent?: number;
  /**
   * Taxa de garçom já recebida nos pagamentos parciais desta sessão
   * (soma de `table_session_payments.service_fee_amount`). Fica FORA de
   * `open_total`/`paid_total`, que continuam medindo só o consumo.
   */
  service_fee_total?: number;
}

/**
 * Item de um pedido da comanda PÚBLICA da mesa
 * (`GET /api/tables/public/orders`).
 *
 * É o subconjunto de `orders.items` que o cliente pode ver no celular: nome do
 * item (já com o rótulo do meio a meio), quantidade, total da linha e os nomes
 * dos adicionais escolhidos. Preços unitários e ids internos ficam de fora.
 */
export interface PublicTableOrderItem {
  name: string;
  quantity: number;
  /**
   * Unidade de medida do item (`un` | `kg` | `g` | `l` | `ml`). Ausente em
   * pedidos anteriores à migração 20261227000001 = `un`.
   */
  unit_type?: ProductUnit;
  line_total: number;
  /** Nomes dos adicionais escolhidos (vazio quando o item não tem adicionais). */
  addons: string[];
  /** Observação do item (ex.: "sem cebola"), quando houver. */
  notes: string | null;
}

/**
 * Pedido lançado na mesa no resumo PÚBLICO da comanda.
 *
 * Somente leitura: o cliente acompanha o que já pediu e em que etapa está. Nada
 * de nome/telefone/endereço de outros clientes, pagamento ou ids de produto.
 */
export interface PublicTableOrder {
  id: string;
  status: OrderStatus;
  created_at: string;
  total: number;
  items: PublicTableOrderItem[];
}

/**
 * Resumo público do consumo da mesa (`GET /api/tables/public/orders`).
 *
 * Segue a mesma regra da comanda do salão (`lib/tableSession.ts`): pedidos em
 * produção + os já entregues desta sessão, nunca os cancelados.
 */
export interface PublicTableOrdersSummary {
  orders: PublicTableOrder[];
  /** Consumo acumulado da sessão em R$ (soma dos pedidos listados). */
  total: number;
  /** Quantidade de pedidos na comanda (atalho para o cabeçalho do resumo). */
  orders_count: number;
}

/** Normaliza o status da mesa (retorna `null` para valores desconhecidos). */
export function normalizeRestaurantTableStatus(
  value: unknown
): RestaurantTableStatus | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "livre") return "livre";
  if (normalized === "ocupada") return "ocupada";
  if (normalized === "fechando") return "fechando";
  return null;
}


/** Item de pedido no formato jsonb gravado em `public.orders.items`. */
export interface PanelOrderItem {
  product_id?: string;
  name: string;
  /** Inteira para `un`; decimal (até 3 casas) para peso/volume. */
  quantity: number;
  unit_price: number;
  line_total: number;
  /**
   * Snapshot da unidade de medida no momento do pedido (`un` | `kg` | `g` |
   * `l` | `ml`). Ausente em pedidos antigos = `un`.
   */
  unit_type?: ProductUnit;
  addons?: Array<{ id: string; name: string; price: number }>;
  notes?: string;
  /** Detalhes do item "meio a meio" (quando aplicável). */
  half_half?: HalfHalfSelection;
}

/** Endereço de entrega (jsonb `customer_address`). */
export interface PanelOrderAddress {
  street: string;
  number: string;
  neighborhood: string;
  /** Cidade informada/selecionada no checkout. */
  city?: string | null;
  complement?: string;
  reference?: string;
  /** CEP do endereço (somente dígitos). */
  cep?: string | null;
  /** Coordenadas do endereço usadas no cálculo da rota (Places/CEP). */
  latitude?: number | null;
  longitude?: number | null;
  /** `place_id` do Google para reabrir o local no mapa. */
  place_id?: string | null;
}

/**
 * Pedido real do painel (linha de `public.orders` via GET /api/orders).
 * Mantém `Order` (mock legado) intacto para não quebrar outros usos.
 */
export interface PanelOrder {
  id: string;
  establishment_id: string;
  customer_name: string;
  customer_phone: string | null;
  customer_address: PanelOrderAddress | null;
  items: PanelOrderItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  payment_method: string;
  /**
   * Bandeira do vale-refeição/alimentação escolhida para pagamento na entrega
   * (coluna `orders.meal_voucher`, migração 20261111000004). `null`/ausente em
   * todas as demais formas de pagamento.
   */
  meal_voucher?: string | null;
  /**
   * Tipo do cartão escolhido para pagamento na entrega (coluna
   * `orders.card_type`, migração 20261116000001): `credito` | `debito`.
   * `null`/ausente nas demais formas de pagamento.
   */
  card_type?: string | null;
  /**
   * Bandeira do cartão escolhida para pagamento na entrega (coluna
   * `orders.card_brand`). `null`/ausente nas demais formas de pagamento e
   * quando a loja não cadastrou bandeiras.
   */
  card_brand?: string | null;
  /**
   * Taxa de retorno no pagamento na entrega (coluna `orders.return_fee_amount`,
   * migração 20261226000001). `0`/ausente em pedidos sem a taxa e em pedidos
   * antigos (anteriores à migração).
   */
  return_fee_amount?: number | null;
  /**
   * `true` quando o entregador precisa levar e devolver a maquininha
   * (cartão/vale na entrega) — `orders.requires_pos_terminal`.
   */
  requires_pos_terminal?: boolean | null;
  /**
   * `true` quando o entregador recebe dinheiro e precisa devolvê-lo à loja
   * (pagamento em dinheiro na entrega) — `orders.requires_cash_return`.
   */
  requires_cash_return?: boolean | null;
  /**
   * Motivo do retorno em dinheiro (`return_fee` | `payment_on_delivery`),
   * coluna `orders.cash_return_reason`. `null` nas demais formas.
   */
  cash_return_reason?: string | null;
  change_for: number | null;
  notes: string | null;
  /**
   * Situação do pagamento online (migração 20261110000028):
   * `pendente` | `pago` | `expirado` | `cancelado`. Pedidos pagos na entrega
   * permanecem `pendente`.
   */
  payment_status?: string | null;
  /** Id da cobrança PIX no Asaas (`orders.asaas_payment_id`). */
  asaas_payment_id?: string | null;
  /** Momento da confirmação do pagamento online (`payment_confirmed_at`). */
  payment_confirmed_at?: string | null;
  /** Tipo informado pela loja, quando disponível (`entrega`/`retirada`). */
  delivery_type?: string | null;
  /**
   * Canal de atendimento gravado em `orders.service_channel` (migração
   * 20261202000001). Nulo em pedidos antigos — use `orderServiceChannel()`
   * (`lib/orderStatus.ts`) para obter o canal efetivo.
   */
  service_channel?: string | null;
  /** Mesa do pedido (coluna `orders.table_id`, apenas canal `table`). */
  table_id?: string | null;
  /** Snapshot do nome da mesa no momento do pedido (`orders.table_label`). */
  table_label?: string | null;
  status: OrderStatus;
  /** Motivo informado pelo atendente ao cancelar (coluna `cancellation_reason`). */
  cancellation_reason?: string | null;
  /** Código do cupom aplicado no checkout (null quando não houve cupom). */
  coupon_code?: string | null;
  /** Desconto concedido pelo cupom (coluna `coupon_discount`). */
  coupon_discount?: number | null;
  /** Desconto total do pedido (coluna `discount_amount`, migração 20261111000002). */
  discount_amount?: number | null;
  /** Previsão normalizada exibida ao cliente (ex.: "30-45 min"). */
  estimated_delivery_time?: string | null;
  /** Instante previsto da entrega (coluna `estimated_delivery_at`). */
  estimated_delivery_at?: string | null;
  /**
   * Distância usada no cálculo da entrega (km) — coluna
   * `delivery_distance_km`, migração 20261110000024.
   */
  delivery_distance_km?: number | null;
  /** Tempo de percurso estimado (minutos) — `delivery_duration_minutes`. */
  delivery_duration_minutes?: number | null;
  /**
   * Origem da distância: `google_routes` (rota real) ou `haversine`
   * (linha reta) — coluna `delivery_distance_source`.
   */
  delivery_distance_source?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Aliases de status aceitos na borda (UI/params) e normalizados para o
 * status canônico do banco: `em_preparo`/`confirmado` → `preparando`,
 * `saiu_para_entrega` → `entrega`, `concluido`/`entregue` → `finalizado`.
 */
export const ORDER_STATUS_ALIASES: Record<string, OrderStatus> = {
  em_preparo: "preparando",
  confirmado: "preparando",
  saiu_para_entrega: "entrega",
  concluido: "finalizado",
  entregue: "finalizado",
};

/** Normaliza qualquer string de status para o valor canônico (ou null). */
export function normalizeOrderStatus(value: unknown): OrderStatus | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  const canonical: OrderStatus[] = [
    "pendente",
    "preparando",
    "entrega",
    "finalizado",
    "cancelado",
  ];
  if ((canonical as string[]).includes(v)) return v as OrderStatus;
  return ORDER_STATUS_ALIASES[v] ?? null;
}

export interface OrderItem {
  produto: string;
  quantidade: number;
  preco: number;
}

export interface Order {
  id: string;
  numero: number;
  cliente: string;
  itens: OrderItem[];
  total: number;
  status: OrderStatus;
  data: string;
  hora: string;
  /** Previsão de entrega normalizada (ex.: "30-45 min"). */
  estimated_delivery_time?: string | null;
  /** Instante previsto da entrega. */
  estimated_delivery_at?: string | null;
}

/** Papéis de acesso (RBAC) disponíveis no sistema. */
export type UserRole = "super_admin" | "admin" | "cliente";

/** Usuário administrativo gerenciado pelo Super Admin no painel. */
export interface AdminUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: "ativo" | "inativo";
  created_at: string;
  /** Nome do estabelecimento (contas do tipo admin/estabelecimento). */
  establishment?: string;
  /** Senha gerada no cadastro (mock) — usada pelo botão "Copiar Acesso". */
  password?: string;
}

/**
 * Horário de funcionamento de um dia da semana.
 * Os horários usam o formato "HH:mm" (ex.: "18:00").
 * `close_time` menor que `open_time` indica virada de noite (18:00 → 02:00).
 */
export interface OpeningHoursDay {
  enabled: boolean;
  open_time: string;
  close_time: string;
}

/**
 * Horários de funcionamento por dia da semana.
 * Chaves "0".."6" (0 = domingo, 6 = sábado) — formato persistido em
 * `establishments.opening_hours` (jsonb).
 */
export type OpeningHours = Record<string, OpeningHoursDay>;

/**
 * Estabelecimento (loja) gerenciado pelo Super Admin no painel.
 * Cada registro tem uma conta de acesso em `auth.users` (`user_id`).
 */
export interface Establishment {
  id: string;
  /** Referência ao usuário dono do acesso (auth.users). Cascade na exclusão. */
  user_id: string;
  /** Nome da loja (estabelecimento). */
  name: string;
  /** Nome do responsável (dono). */
  owner_name: string;
  /** E-mail de contato (também é o e-mail de login da conta de acesso). */
  email: string;
  /** Telefone de contato (opcional; null quando não informado). */
  phone: string | null;
  /**
   * CPF/CNPJ do estabelecimento (coluna `document_number`, migração
   * 20261110000020 — só dígitos). Usado no cadastro/faturamento da loja.
   */
  document_number?: string | null;
  /** WhatsApp oficial da loja (coluna `whatsapp`, migração 20261110000006). */
  whatsapp?: string | null;
  /**
   * Liga/desliga o envio do resumo do pedido para o WhatsApp da loja no
   * checkout (coluna `whatsapp_checkout_enabled`, migração 20261110000016).
   * Ausente em bases legadas — tratado como ativo (`!== false`).
   */
  whatsapp_checkout_enabled?: boolean | null;
  /**
   * Modo catálogo: quando true, a sacola envia o pedido/orçamento direto para o
   * WhatsApp da loja e o checkout tradicional é ignorado (coluna
   * `direct_whatsapp_checkout`, migração 20261110000017).
   * Ausente em bases legadas — tratado como desligado (`=== true`).
   */
  direct_whatsapp_checkout?: boolean | null;
  /**
   * Liberação do Modo catálogo pelo Super Admin (coluna
   * `catalog_mode_allowed`, migração 20261110000025). Enquanto for `false`, o
   * cardápio público ignora `direct_whatsapp_checkout` e `PUT /api/establishment`
   * recusa ligá-lo. A chave não é exibida no painel da loja — a liberação é
   * gerenciada em `/painel/admin`. Ausente em bases legadas → `false`.
   */
  catalog_mode_allowed?: boolean | null;
  /**
   * Ramo de atuação da loja (coluna `business_segment`, migração
   * 20261230000001): `food_service` (alimentação, padrão) ou `retail` (outros
   * ramos: petshop, distribuidora de bebidas, semijoias, lojas em geral).
   * Ausente em bases legadas — trate como `food_service` usando
   * `getBusinessProfile(establishment)` / `normalizeBusinessSegment` de
   * `lib/businessProfile.ts`.
   */
  business_segment?: BusinessSegment | null;
  /**
   * Percentual sugerido da taxa de garçom no recebimento de mesa do salão
   * (coluna `service_fee_percent`, migração 20261219000001). `0` desativa a
   * sugestão; ausente em bases legadas — o sistema usa
   * `DEFAULT_SERVICE_FEE_PERCENT` (10%, ver `lib/tableBillSplit.ts`). A cobrança
   * em si é decidida no switch "Cobrar taxa de garçom" do modal de recebimento.
   */
  service_fee_percent?: number | string | null;
  status: "ativo" | "inativo";
  /**
   * Slug público usado na URL exclusiva do cardápio (rota `/[slug]`).
   * Derivado do nome; pode ser null em bases legadas (tratado com fallback).
   */
  slug?: string | null;
  /** URL da logo do estabelecimento (coluna `logo_url`). */
  logo_url?: string | null;
  /** URL do banner/cover do estabelecimento (coluna `banner_url`). */
  banner_url?: string | null;
  /**
   * Texto exibido abaixo do nome no cardápio público (coluna `description`).
   * Quando vazio/null, a vitrine exibe o selo "PEDIDOS ONLINE" como fallback.
   */
  description?: string | null;
  /**
   * Horários de funcionamento por dia da semana (coluna `opening_hours`).
   * Ausente/vazio em bases legadas — nesse caso a loja é considerada aberta.
   */
  opening_hours?: OpeningHours | null;
  /** Modelo de frete (migração 20261110000014). Ausente = taxa fixa. */
  delivery_type?: DeliveryType | null;
  /** Taxa fixa de entrega (também fallback do modelo por distância). */
  delivery_fee?: number | string | null;
  /** Distância inclusa na taxa base (km). */
  distance_base_km?: number | string | null;
  /** Valor cobrado até `distance_base_km`. */
  distance_base_fee?: number | string | null;
  /** Valor por km excedente. */
  distance_extra_km_fee?: number | string | null;
  /** Raio máximo de entrega em km (null = sem limite). */
  max_delivery_radius_km?: number | string | null;
  /** CEP da loja usado como origem do cálculo (somente dígitos). */
  store_cep?: string | null;
  /**
   * Endereço da loja por extenso (origem do cálculo do frete) — coluna
   * `store_address`, migração 20261113000003.
   */
  store_address?: string | null;
  store_latitude?: number | string | null;
  store_longitude?: number | string | null;
  /** Tempo mínimo estimado de entrega (minutos) — migração 20261110000015. */
  estimated_delivery_time_min?: number | string | null;
  /** Tempo máximo estimado de entrega (minutos) — migração 20261110000015. */
  estimated_delivery_time_max?: number | string | null;
  /**
   * Pedido mínimo do estabelecimento (coluna `min_order_value`, migração
   * 20261111000003): valor mínimo do subtotal dos itens (sem frete) para
   * aceitar o pedido. `0`/ausente = sem mínimo.
   */
  min_order_value?: number | string | null;
  /**
   * Bandeiras de vale-refeição/alimentação aceitas NA ENTREGA (maquininha) —
   * coluna `accepted_meal_vouchers` (jsonb), migração 20261111000004.
   * Lista vazia/ausente = loja não aceita vale na entrega.
   * Normalize com `normalizeMealVouchers` (`lib/mealVouchers.ts`).
   */
  accepted_meal_vouchers?: unknown;
  /**
   * Bandeiras de cartão de CRÉDITO aceitas na entrega (maquininha) — coluna
   * `accepted_credit_brands` (jsonb), migração 20261116000001.
   * Normalize com `normalizeCardBrands` (`lib/cardBrands.ts`).
   */
  accepted_credit_brands?: unknown;
  /**
   * Bandeiras de cartão de DÉBITO aceitas na entrega (maquininha) — coluna
   * `accepted_debit_brands` (jsonb), migração 20261116000001.
   * Normalize com `normalizeCardBrands` (`lib/cardBrands.ts`).
   */
  accepted_debit_brands?: unknown;
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001).
   * `return_fee_enabled` liga/desliga a cobrança; `return_fee_amount` é o valor
   * fixo em R$; `return_fee_apply_card`/`return_fee_apply_cash` escolhem as
   * formas de pagamento; `return_fee_own_delivery`/`return_fee_partner_delivery`
   * escolhem o escopo (entregador próprio × sistema de entregas/parceiro).
   * Normalize com `normalizeReturnFeeSettings` (`lib/returnFee.ts`).
   */
  return_fee_enabled?: boolean | null;
  return_fee_amount?: number | string | null;
  return_fee_apply_card?: boolean | null;
  return_fee_apply_cash?: boolean | null;
  return_fee_own_delivery?: boolean | null;
  return_fee_partner_delivery?: boolean | null;
  /**
   * Fim do período de teste grátis (coluna `trial_ends_at`).
   * Ver `lib/subscriptions.ts` para a regra dos 30 dias.
   */
  trial_ends_at?: string | null;
  /** Estado da assinatura (coluna `subscription_status`). */
  subscription_status?: SubscriptionStatus | null;
  /** ID da assinatura no gateway de pagamento (coluna `subscription_id`). */
  subscription_id?: string | null;
  /** ID do cliente no gateway de pagamento (coluna `customer_payment_id`). */
  customer_payment_id?: string | null;
  /** Plano contratado (coluna `plan_id`). */
  plan_id?: string | null;
  /**
   * Momento do cancelamento da assinatura (coluna `canceled_at`).
   * Preenchido por `POST /api/billing/cancel` — migração 20261110000022.
   */
  canceled_at?: string | null;
  /**
   * Vencimento da cobrança em aberto (coluna `payment_due_date`, migração
   * 20261110000023). Null quando não há fatura pendente.
   */
  payment_due_date?: string | null;
  /** Link da fatura no Asaas (banner de regularização do painel). */
  payment_invoice_url?: string | null;
  /** Momento do último pagamento recebido (coluna `last_payment_at`). */
  last_payment_at?: string | null;
  /**
   * Momento da suspensão automática por atraso acima de 15 dias
   * (coluna `overdue_suspended_at`, migração 20261110000023).
   */
  overdue_suspended_at?: string | null;
  /**
   * Pix Direto (migração 20261130000001): o checkout monta o BR Code com a
   * chave Pix da própria loja — sem subconta, gateway ou repasse.
   * `false`/ausente = Pix Direto desligado no cardápio.
   */
  pix_enabled?: boolean | null;
  /** Tipo da chave Pix (`cpf` | `cnpj` | `email` | `phone` | `random`). */
  pix_key_type?: PixKeyType | string | null;
  /**
   * Chave Pix normalizada (CPF/CNPJ só dígitos, telefone com `+55`, e-mail em
   * minúsculas, aleatória em UUID). Validada com `normalizePixKey`.
   */
  pix_key?: string | null;
  /** Nome do recebedor no BR Code (campo 59, até 25 caracteres). */
  pix_merchant_name?: string | null;
  /** Cidade do recebedor no BR Code (campo 60, até 15 caracteres). */
  pix_merchant_city?: string | null;
  /**
   * Conta de recebimento de gateway legada (migração 20261110000027) — mantida
   * apenas para leitura de bases antigas. Não é mais usada pelo checkout.
   */
  asaas_account_id?: string | null;
  /** Wallet de recebimento legada (migração 20261110000027). */
  asaas_wallet_id?: string | null;
  /**
   * Atendente virtual de IA no WhatsApp (migração
   * 20261111000005_add_ai_whatsapp_assistant).
   * `false`/ausente = a IA não responde nenhuma mensagem.
   */
  ai_enabled?: boolean | null;
  /** Nome com que a IA se apresenta ao cliente (`ai_assistant_name`). */
  ai_assistant_name?: string | null;
  /**
   * Tom de voz do atendente (`ai_personality`): `simpatico` | `direto` |
   * `formal`. Ausente/inválido → `simpatico` (ver `lib/whatsappAssistant.ts`).
   */
  ai_personality?: AiPersonality | string | null;
  /** Instruções livres da loja acrescentadas ao prompt (`ai_custom_instructions`). */
  ai_custom_instructions?: string | null;
  /**
   * Nome da instância da Evolution API vinculada à loja
   * (`whatsapp_instance_name`). Único no banco: o webhook resolve a loja por ele.
   */
  whatsapp_instance_name?: string | null;
  /** Último estado de conexão conhecido do WhatsApp da loja (`whatsapp_connected`). */
  whatsapp_connected?: boolean | null;
  /**
   * Configuração de impressão térmica/agente local ESC/POS (coluna
   * `print_settings`, migração 20261214000001). Ausente em bases legadas —
   * normalize com `normalizePrintSettings` (`lib/printSettings.ts`).
   */
  print_settings?: PrintSettings | null;
  created_at: string;
  updated_at: string;
}

/**
 * Tom de voz do atendente virtual de WhatsApp
 * (coluna `establishments.ai_personality`).
 */
export type AiPersonality = "simpatico" | "direto" | "formal";

/**
 * Categoria do cardápio de um estabelecimento (ex: "Lanches", "Bebidas").
 * Persistida na tabela `public.categories`. A ordem de exibição é `position`.
 */
export interface Category {
  id: string;
  establishment_id: string;
  name: string;
  /**
   * Ordem de exibição. Pode vir nula em bases legadas — a ordenação trata o
   * fallback (ver `lib/menuOrder.ts`).
   */
  position: number | null;
  /** Alias alternativo de ordenação, quando a base usa `sort_order`. */
  sort_order?: number | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Adicional/opcional de um produto do cardápio (ex: "Bacon +R$ 5,00").
 * Persistida na tabela `public.addons`, vinculada ao produto (`product_id`)
 * e ao estabelecimento (`establishment_id`).
 */
export interface MenuAddon {
  id: string;
  establishment_id: string;
  product_id: string;
  name: string;
  /** Preço adicional cobrado por unidade (numeric(10,2) no banco). */
  price: number;
  /**
   * Legado: a coluna continua no banco/API por compatibilidade. Na interface
   * os adicionais são sempre opcionais — a vitrine não exige seleção.
   */
  is_required: boolean;
  /** false = opcional pausado (não exibido no cardápio). */
  is_active: boolean;
  /**
   * Grupo de opcionais ao qual o item pertence (`addon_groups.id`).
   * `null`/ausente = item "sem grupo" (legado ou avulso).
   */
  group_id?: string | null;
  /** Ordem de exibição (tolerante a nulo; ver `lib/menuOrder.ts`). */
  position: number | null;
  /** Alias alternativo de ordenação, quando a base usa `sort_order`. */
  sort_order?: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Grupo de opcionais de um produto (estilo Menudino/iFood).
 * Persistido na tabela `public.addon_groups`.
 *
 * Ex.: "Escolha o tipo de carne" (obrigatório, mínimo 1, máximo 1) ou
 * "Escolha 3 acompanhamentos" (obrigatório, mínimo 3, máximo 3).
 */
export interface MenuAddonGroup {
  id: string;
  establishment_id: string;
  product_id: string;
  name: string;
  /** Instrução exibida ao cliente (ex.: "Escolha entre 1 e 3 opções"). */
  description: string;
  /** true = grupo de seleção obrigatória na vitrine. */
  is_required: boolean;
  /** Mínimo de itens que o cliente deve escolher no grupo. */
  min_selectors: number;
  /** Máximo de itens que o cliente pode escolher no grupo. */
  max_selectors: number;
  /** false = grupo oculto/pausado (não exibido no cardápio). */
  is_active: boolean;
  /** Ordem de exibição (tolerante a nulo; ver `lib/menuOrder.ts`). */
  position: number | null;
  /** Alias alternativo de ordenação, quando a base usa `sort_order`. */
  sort_order?: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Produto do cardápio gerido no painel (/painel/produtos).
 * Persistido na tabela `public.products`.
 *
 * Distinto do `Product` do cardápio do cliente (mock), que permanece intacto
 * para não afetar o carrinho/checkout atuais.
 */
export interface MenuProduct {
  id: string;
  establishment_id: string;
  category_id: string | null;
  /** Nome da categoria relacionada (preenchido pelo GET /api/products). */
  category_name?: string | null;
  name: string;
  description: string;
  price: number;
  image_url: string;
  /** false = item pausado (esgotado) — não aparece como disponível. */
  is_active: boolean;
  /**
   * true = controla estoque limitado (usa `stock_quantity`).
   * false/ausente = estoque ilimitado.
   */
  track_stock?: boolean;
  /** Quantidade em estoque (relevante apenas quando `track_stock = true`). */
  stock_quantity?: number;
  /**
   * true = o produto pode ser vendido inteiro (1 sabor) ou meio a meio
   * (2 sabores), combinado com outro sabor habilitado da mesma categoria
   * (migração 20261111000001_add_half_half_to_products.sql). No meio a meio o
   * preço é o do sabor mais caro.
   */
  allow_half_half?: boolean;
  /**
   * Unidade de medida (`un` | `kg` | `g` | `l` | `ml`, migração
   * 20261227000001). Ausente em bases antigas = `un`: quantidade inteira e
   * preço por unidade. Em peso/volume a quantidade é decimal e `price` é por
   * unidade de medida (ex.: R$ 69,90/kg).
   */
  unit_type?: ProductUnit;
  /**
   * Código interno/SKU do produto (coluna `sku`, migração 20261230000001).
   * Opcional: `null`/ausente = não informado (ver `lib/productCodes.ts`).
   */
  sku?: string | null;
  /**
   * Código de barras EAN/GTIN do produto (coluna `barcode`, migração
   * 20261230000001). Opcional: `null`/ausente = não informado. Lido pela busca
   * do PDV (`lib/productSearch.ts`) quando o lojista bipa o leitor.
   */
  barcode?: string | null;
  /** Ordem de exibição (tolerante a nulo; ver `lib/menuOrder.ts`). */
  position: number | null;
  /** Alias alternativo de ordenação, quando a base usa `sort_order`. */
  sort_order?: number | null;
  created_at: string;
  updated_at: string;
}

/** Payload retornado pelo GET /api/products (categorias + produtos + adicionais). */
export interface MenuData {
  categories: Category[];
  products: MenuProduct[];
  /** Adicionais de todos os produtos do estabelecimento (filtre por `product_id`). */
  addons: MenuAddon[];
  /**
   * Grupos de opcionais de todos os produtos do estabelecimento
   * (filtre por `product_id`). Opcional para compatibilidade com payloads
   * antigos; use `menu.addon_groups ?? []`.
   */
  addon_groups?: MenuAddonGroup[];
}

/**
 * Opcional/adicional extraído de um cardápio pela IA.
 * Usado apenas na revisão do painel — a gravação em `public.addons` acontece
 * em lote via `POST /api/ai/import-menu/save`.
 */
export interface ImportedMenuAddon {
  name: string;
  /** Preço adicional em reais (ex.: 5). 0 = gratuito. */
  price: number;
}

/**
 * Grupo de opcionais extraído de um cardápio pela IA (ex.: "Borda",
 * "Escolha 3 acompanhamentos"). Vira uma linha em `public.addon_groups`.
 */
export interface ImportedMenuAddonGroup {
  name: string;
  description: string;
  /** true = o cliente precisa escolher ao menos `min_selectors` itens. */
  is_required: boolean;
  min_selectors: number;
  max_selectors: number;
  addons: ImportedMenuAddon[];
}

/**
 * Produto extraído do texto de um cardápio pela IA (DeepSeek).
 * Usado apenas na revisão do painel — antes de gravar em lote em
 * `public.products` via `POST /api/ai/import-menu/save`.
 */
export interface ImportedMenuProduct {
  name: string;
  description: string;
  /** Preço em reais (ex.: 29.9). 0 quando o preço está ausente/ilegível. */
  price: number;
  /** true = sabor que pode ser vendido inteiro ou meio a meio. */
  allow_half_half: boolean;
  /** Grupos de opcionais/adicionais do produto (vazio quando não houver). */
  addon_groups: ImportedMenuAddonGroup[];
}

/** Categoria extraída de um cardápio pela IA (ver `ImportedMenu`). */
export interface ImportedMenuCategory {
  name: string;
  products: ImportedMenuProduct[];
}

/**
 * Payload JSON devolvido por `POST /api/ai/import-menu`.
 * O DeepSeek é instruído a responder exatamente neste formato.
 */
export interface ImportedMenu {
  categories: ImportedMenuCategory[];
}

/**
 * Dados públicos do estabelecimento expostos pela vitrine (/) e pelo checkout.
 * Vem do GET /api/menu (somente lojas `status = 'ativo'`).
 */
export interface StorefrontInfo {
  id: string;
  /** Slug público (URL: `/?slug=xxx`). Pode ser null em bases legadas. */
  slug: string | null;
  /**
   * Ramo de atuação da loja (coluna `business_segment`, migração
   * 20261230000001): `food_service` (Alimentação, padrão) ou `retail` (Outros
   * ramos). O `GET /api/menu` já entrega o valor normalizado
   * (`normalizeBusinessSegment`); a vitrine deriva o perfil com
   * `getBusinessProfile(menu.establishment)` (`lib/businessProfile.ts`) para
   * trocar rótulos ("Cardápio" × "Catálogo") e o texto de ajuda das
   * observações.
   */
  business_segment?: BusinessSegment;
  name: string;
  description: string | null;
  banner_url: string | null;
  logo_url: string | null;
  /** WhatsApp do estabelecimento (usado na confirmação do pedido). */
  whatsapp: string | null;
  /**
   * Indica se a loja oferece o envio do resumo do pedido no WhatsApp ao
   * finalizar o checkout (`establishments.whatsapp_checkout_enabled`).
   * Ausente/`undefined` = ativo (compatibilidade com bases legadas).
   */
  whatsapp_checkout_enabled?: boolean;
  /**
   * Modo catálogo (`establishments.direct_whatsapp_checkout`, migração
   * 20261110000017). Quando `true`, a sacola envia o pedido/orçamento direto
   * para o WhatsApp da loja, sem passar pelo checkout.
   *
   * ATENÇÃO: já vem "efetivo" de `/api/menu` — a API só devolve `true` quando o
   * Super Admin liberou a loja (`catalog_mode_allowed`, migração
   * 20261110000025). As telas não precisam revalidar a liberação.
   * Ausente = desligado.
   */
  direct_whatsapp_checkout?: boolean;
  /**
   * Pix Direto (migração 20261130000001). `pix_enabled` já vem “efetivo” de
   * `/api/menu`: `true` somente quando a loja ligou a chave no painel E tem uma
   * `pix_key` válida cadastrada. Com isso o checkout monta o BR Code na hora.
   * Ausente = desligado.
   */
  pix_enabled?: boolean;
  /** Tipo da chave Pix (`cpf` | `cnpj` | `email` | `phone` | `random`). */
  pix_key_type?: PixKeyType | string | null;
  /** Chave Pix normalizada da loja (destino do pagamento). */
  pix_key?: string | null;
  /** Nome do recebedor exibido no app do banco (campo 59 do BR Code). */
  pix_merchant_name?: string | null;
  /** Cidade do recebedor (campo 60 do BR Code). */
  pix_merchant_city?: string | null;
  /** Telefone de contato (fallback quando `whatsapp` não existe). */
  phone: string | null;
  /** Taxa de entrega padrão cobrada no checkout. */
  delivery_fee: number;
  /**
   * Pedido mínimo (subtotal dos itens, sem a taxa de entrega) — coluna
   * `establishments.min_order_value`, migração 20261111000003.
   * `0`/ausente = loja sem pedido mínimo. Normalize com
   * `normalizeMinOrderValue` (`lib/minOrder.ts`) antes de comparar.
   */
  min_order_value?: number;
  /**
   * Bandeiras de vale-refeição/alimentação que a loja aceita cobrar NA ENTREGA
   * (maquininha) — coluna `establishments.accepted_meal_vouchers`, migração
   * 20261111000004. Já normalizada por `/api/menu` (array de strings).
   * Lista vazia/ausente = a opção não aparece no checkout.
   */
  accepted_meal_vouchers?: string[];
  /**
   * Bandeiras de cartão de CRÉDITO que a loja aceita cobrar NA ENTREGA
   * (maquininha) — coluna `establishments.accepted_credit_brands`, migração
   * 20261116000001. Já normalizada por `/api/menu` (array de strings).
   *
   * Lista vazia = tipo não oferecido no checkout. As duas listas vazias =
   * loja ainda não configurou bandeiras: o checkout aceita cartão livremente,
   * sem exigir bandeira.
   */
  accepted_credit_brands?: string[];
  /**
   * Bandeiras de cartão de DÉBITO aceitas na entrega (maquininha) — coluna
   * `establishments.accepted_debit_brands`. Mesma regra da lista de crédito.
   */
  accepted_debit_brands?: string[];
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001). O
   * checkout espelha a configuração da loja com `normalizeReturnFeeSettings`
   * (`lib/returnFee.ts`) + `computeReturnFee` para exibir a taxa discriminada
   * no resumo — o servidor recalcula tudo em `POST /api/orders`.
   *
   * `partner_delivery_active` é resolvido por `/api/menu`: `true` quando a loja
   * envia os pedidos ao sistema de entregas/parceiro externo (webhook pronto ou
   * Open Delivery ligado) — é o que decide qual escopo
   * (`return_fee_own_delivery` × `return_fee_partner_delivery`) vale.
   */
  return_fee_enabled?: boolean;
  return_fee_amount?: number;
  return_fee_apply_card?: boolean;
  return_fee_apply_cash?: boolean;
  return_fee_own_delivery?: boolean;
  return_fee_partner_delivery?: boolean;
  partner_delivery_active?: boolean;
  /** Modelo de frete configurado pela loja. */
  delivery_type: DeliveryType;
  /** Distância inclusa na taxa base (km) — modelo por distância. */
  distance_base_km?: number;
  /** Valor cobrado até `distance_base_km`. */
  distance_base_fee?: number;
  /** Valor por km excedente. */
  distance_extra_km_fee?: number;
  /** Raio máximo de entrega em km (null = sem limite). */
  max_delivery_radius_km?: number | null;
  /** Tempo mínimo estimado de entrega (minutos) — migração 20261110000015. */
  estimated_delivery_time_min?: number | null;
  /** Tempo máximo estimado de entrega (minutos) — migração 20261110000015. */
  estimated_delivery_time_max?: number | null;
  /**
   * Horários de funcionamento por dia da semana (coluna `opening_hours`).
   * Objeto vazio = loja sem horário configurado (considerada aberta).
   */
  opening_hours: OpeningHours;
}

/**
 * Payload do GET /api/menu (público, sem sessão): loja + cardápio ativo.
 * `products`/`categories`/`addons` vêm já filtrados por `is_active = true`.
 */
export interface StorefrontMenu extends MenuData {
  establishment: StorefrontInfo;
}

/** Período de agregação do dashboard de vendas. */
export type DashboardPeriod = "day" | "month" | "year";

/** Ponto da série temporal do dashboard (hora, dia ou mês). */
export interface DashboardSeriesPoint {
  /** Chave estável do bucket (ex.: "h18", "2026-10-20", "2026-10"). */
  key: string;
  /** Rótulo curto para exibição (ex.: "18h", "20/10", "Out"). */
  label: string;
  revenue: number;
  orders: number;
}

/** Destaque de dia (maior/menor venda) no período consultado. */
export interface DashboardDayHighlight {
  date: string;
  label: string;
  revenue: number;
  orders: number;
}

/** Payload do GET /api/dashboard. */
export interface DashboardData {
  period: DashboardPeriod;
  value: string;
  startIso: string;
  endIso: string;
  revenue: number;
  orders: number;
  averageTicket: number;
  /** Pedidos cancelados no período (não entram nos indicadores). */
  canceledOrders: number;
  topDay: DashboardDayHighlight | null;
  bottomDay: DashboardDayHighlight | null;
  series: DashboardSeriesPoint[];
}

/**
 * Cliente agregado a partir dos pedidos da loja
 * (GET /api/customers/history).
 *
 * A chave `key` identifica o cliente dentro do estabelecimento: telefone
 * normalizado quando existe, senão o nome normalizado. Pedidos cancelados não
 * entram em `totalOrders`/`totalSpent`/`averageTicket`.
 */
export interface CustomerSummary {
  key: string;
  name: string;
  /** Telefone somente com dígitos (como salvo em `orders.customer_phone`). */
  phone: string | null;
  /** Pedidos válidos (não cancelados). */
  totalOrders: number;
  /** Pedidos com status `finalizado`. */
  completedOrders: number;
  /** Pedidos cancelados (informativos, não somam faturamento). */
  canceledOrders: number;
  /** Soma de `total` dos pedidos não cancelados. */
  totalSpent: number;
  /** Ticket médio dos pedidos não cancelados. */
  averageTicket: number;
  firstOrderAt: string;
  lastOrderAt: string;
}

/** Pedido exibido no histórico completo do cliente (modal). */
export interface CustomerOrderHistory {
  id: string;
  total: number;
  status: OrderStatus;
  /** Modalidade escolhida no checkout (`entrega` | `retirada`). */
  delivery_type?: string | null;
  created_at: string;
  items: PanelOrderItem[];
  coupon_code?: string | null;
  coupon_discount?: number | null;
  /** Desconto total (cupom fixo/percentual ou frete grátis). */
  discount_amount?: number | null;
}

/** Cliente + histórico completo (GET /api/customers/history?key=...). */
export interface CustomerHistory extends CustomerSummary {
  orders: CustomerOrderHistory[];
}

/** Status do turno de caixa do PDV (`cash_registers.status`). */
export type CashRegisterStatus = "open" | "closed";

/**
 * Tipo de movimento da gaveta (`cash_register_movements.type`):
 * `sale` = venda recebida, `sangria` = retirada, `suprimento` = reforço.
 */
export type CashMovementType = "sale" | "sangria" | "suprimento";

/** Turno de caixa do PDV (linha de `public.cash_registers`). */
export interface CashRegister {
  id: string;
  establishment_id: string;
  status: CashRegisterStatus | string;
  opened_at: string;
  opened_by: string | null;
  /** Fundo de troco informado na abertura. */
  opening_amount: number;
  closed_at: string | null;
  closed_by: string | null;
  /** Dinheiro contado no fechamento. */
  closing_amount: number | null;
  /** Dinheiro que o sistema esperava encontrar no fechamento. */
  expected_amount: number | null;
  /** `closing_amount - expected_amount` (positivo = sobra). */
  difference_amount: number | null;
  notes: string | null;
  closing_notes: string | null;
  created_at: string;
  updated_at: string;
}

/** Movimento da gaveta (linha de `public.cash_register_movements`). */
export interface CashRegisterMovement {
  id: string;
  cash_register_id: string;
  establishment_id: string;
  /** Pedido de origem (vendas do PDV). */
  order_id: string | null;
  type: CashMovementType | string;
  /** Forma de pagamento recebida (códigos de `IN_STORE_PAYMENT_OPTIONS`). */
  payment_method: string | null;
  /**
   * Tipo do cartão (`credito`/`debito`) quando a venda foi no cartão do salão.
   * Ausente nas bases que ainda não rodaram a migração
   * `20261206000001_add_card_brand_to_cash_movements.sql`.
   */
  card_type?: string | null;
  /** Bandeira informada na maquininha (ex.: "Visa"); `null` quando não informada. */
  card_brand?: string | null;
  amount: number;
  /** Desconto concedido na venda (lançado no 1º movimento do pedido). */
  discount: number;
  note: string | null;
  created_at: string;
}

/** Resumo do turno, calculado a partir dos movimentos (`lib/cashRegister`). */
export interface CashRegisterSummary {
  opening_amount: number;
  /** Total vendido no turno (todas as formas). */
  sales_total: number;
  /** Quantas vendas entraram no turno. */
  sales_count: number;
  /** Descontos concedidos no turno. */
  discount_total: number;
  /** Vendas recebidas em dinheiro. */
  cash_sales_total: number;
  /** Suprimentos (reforço de troco). */
  supplies_total: number;
  /** Sangrias (retiradas). */
  withdrawals_total: number;
  /** Total recebido por forma de pagamento (chaves de `IN_STORE_PAYMENT_OPTIONS`). */
  by_method: Record<string, number>;
  /**
   * Total de cartão por bandeira (chave = bandeira informada, ex.: "Visa").
   * Movimentos de cartão sem bandeira não entram aqui — eles continuam
   * somados em `by_method` (`credito_salao`/`debito_salao`).
   */
  by_card_brand: Record<string, number>;
  /** Dinheiro que deve estar na gaveta (fundo + vendas em dinheiro + suprimentos - sangrias). */
  expected_cash: number;
  /** Total recebido no turno, somando todas as formas. */
  received_total: number;
}

/** Estado do caixa (payload de `GET /api/cash-register`). */
export interface CashRegisterState {
  /** Turno aberto (`null` = caixa fechado). */
  register: CashRegister | null;
  /** Movimentos do turno aberto (vazio com o caixa fechado). */
  movements: CashRegisterMovement[];
  summary: CashRegisterSummary;
  /** Último turno fechado — conferência anterior da gaveta. */
  last_closed: CashRegister | null;
  /**
   * `true` quando a migração `20261205000001_create_cash_registers.sql` ainda
   * não foi aplicada: o PDV continua vendendo, sem movimentar o caixa.
   */
  migration_required?: boolean;
}

/** Venda enviada ao caixa (PDV e fechamento de mesa). */
export interface CashSaleEntry {
  /** Forma de pagamento recebida (`IN_STORE_PAYMENT_OPTIONS`). */
  method: string;
  amount: number;
  /** Desconto concedido na venda. */
  discount?: number;
  /** Pedido de origem, quando houver. */
  order_id?: string | null;
  /** Texto livre ("Mesa 03", "Venda PDV"). */
  note?: string | null;
  /** Tipo do cartão (`credito`/`debito`), quando a venda foi no cartão. */
  card_type?: string | null;
  /** Bandeira informada na maquininha (ex.: "Visa"). */
  card_brand?: string | null;
}

/**
 * Linha do histórico de caixa (`GET /api/cash-register/history`): um turno
 * encerrado (ou o turno aberto) com o resumo recalculado a partir dos
 * movimentos — mesma conta do fechamento, então `expected_cash` aqui é o valor
 * que o operador deveria ter contado.
 */
export interface CashRegisterHistoryEntry {
  register: CashRegister;
  summary: CashRegisterSummary;
  /** Movimentos do turno, do mais recente para o mais antigo. */
  movements: CashRegisterMovement[];
}

/** Resposta de `GET /api/cash-register/history`. */
export interface CashRegisterHistory {
  /** Turnos do período, do mais recente para o mais antigo. */
  entries: CashRegisterHistoryEntry[];
  /** Início do período consultado (ISO/UTC). */
  start_date: string;
  /** Fim do período consultado (ISO/UTC). */
  end_date: string;
  /** Somatório do período (todos os turnos retornados). */
  totals: {
    shifts: number;
    sales_total: number;
    sales_count: number;
    discount_total: number;
    cash_sales_total: number;
    supplies_total: number;
    withdrawals_total: number;
    received_total: number;
    /** Diferença acumulada de conferência (sobra positiva / falta negativa). */
    difference_total: number;
    by_method: Record<string, number>;
    by_card_brand: Record<string, number>;
  };
  /**
   * `true` quando a migração do caixa ainda não foi aplicada — a tela mostra o
   * aviso de "migração pendente" em vez de um histórico vazio.
   */
  migration_required?: boolean;
}

/**
 * Resposta de `POST /api/pdv/checkout`: o pedido criado + o troco calculado no
 * servidor (é o que o cupom imprime).
 */
export interface PdvCheckoutResult {
  order_id: string;
  /** Número curto do pedido ("#a1b2c3d4"), igual ao Kanban. */
  order_number: string;
  /** Senha do balcão ("007"), quando foi possível numerar. */
  senha: string | null;
  created_at: string;
  /** Status inicial: `pendente` (vai para a cozinha) ou `finalizado`. */
  status: OrderStatus;
  /** Canal de atendimento gravado em `orders.service_channel`. */
  service_channel: string;
  /** Mesa da venda (canal `table`); `null` nos demais canais. */
  table_id: string | null;
  /** Rótulo da mesa (ex.: Mesa 03); `null` nos demais canais. */
  table_label: string | null;
  /** Modalidade logística gravada em `orders.delivery_type`. */
  delivery_type: string;
  /** Taxa de entrega cobrada (somente Delivery). */
  delivery_fee: number;
  /** Nome/telefone do cliente gravados no pedido. */
  customer_name: string | null;
  customer_phone: string | null;
  /** Endereço de entrega (somente Delivery); `null` nos demais canais. */
  customer_address: {
    street: string;
    number: string;
    neighborhood: string;
    complement: string;
    reference: string;
    city: string;
    state: string;
    zip_code: string;
  } | null;
  /** `pago` (recebido agora) ou `pendente` (lançado na comanda da mesa). */
  payment_status: string;
  subtotal: number;
  discount: number;
  total: number;
  /** Valores por forma de pagamento (somam o total). */
  payments: Array<{
    method: string;
    amount: number;
    /** Tipo do cartão (`credito`/`debito`); `null` nas demais formas. */
    card_type: string | null;
    /** Bandeira informada na maquininha; `null` quando não informada. */
    card_brand: string | null;
  }>;
  /** Tipo/bandeira do cartão gravados no pedido (`orders.card_type`/`card_brand`). */
  card_type: string | null;
  card_brand: string | null;
  /** Quanto o operador recebeu. */
  received: number;
  /** Troco a devolver. */
  change: number;
  /** Valor entregue em dinheiro, quando há troco. */
  change_for: number | null;
  /** Turno de caixa que recebeu a venda (`null` = caixa fechado ou migração ausente). */
  cash_register_id: string | null;
  /** Aviso não bloqueante (ex.: caixa fechado/migração do caixa ausente). */
  cash_warning: string | null;
  /**
   * `true` quando o servidor enfileirou ao menos um `print_job` ESC/POS
   * (impressão automática configurada em `/painel/configuracoes`). Nesse caso
   * o painel NÃO chama `window.print()` para não duplicar o cupom; sem job,
   * segue o fallback do navegador.
   */
  print_queued?: boolean;
  /** Aviso não bloqueante da fila de impressão (ex.: migração pendente). */
  print_warning?: string | null;
}

/** Parcela recebida de uma venda em pagamento parcial do PDV. */
export interface PdvPartialPaymentLine {
  /** Forma de pagamento (`IN_STORE_PAYMENT_OPTIONS`). */
  method: string;
  /** Valor alocado na venda nesta parcela. */
  amount: number;
  /** Tipo do cartão (`credito`/`debito`); `null` nas demais formas. */
  card_type: string | null;
  /** Bandeira informada na maquininha; `null` quando não informada. */
  card_brand: string | null;
  /** Dinheiro entregue nesta parcela (somente dinheiro); `null` nas demais. */
  cash_received: number | null;
  /** Troco devolvido nesta parcela; `null` quando não houve. */
  change_amount: number | null;
  created_at: string;
}

/**
 * Resposta de `POST /api/pdv/payments` (recebimento parcial do PDV).
 *
 * Vale tanto para a primeira parcela (o pedido é criado com
 * `orders.payment_status = 'parcial'`) quanto para as seguintes; quando
 * `settled` é `true` o saldo zerou, o pedido vira `pago` e o cupom final pode
 * ser impresso.
 */
export interface PdvPartialPaymentResult {
  order_id: string;
  /** Número curto do pedido ("#a1b2c3d4"), igual ao Kanban. */
  order_number: string;
  /** Senha do balcão ("007"), quando foi possível numerar. */
  senha: string | null;
  created_at: string;
  /** Status do pedido: `pendente` (cozinha) ou `finalizado`. */
  status: OrderStatus;
  /** Canal de atendimento gravado em `orders.service_channel`. */
  service_channel: string;
  table_id: string | null;
  table_label: string | null;
  /** Modalidade logística gravada em `orders.delivery_type`. */
  delivery_type: string;
  customer_name: string | null;
  customer_phone: string | null;
  /** Endereço de entrega (somente Delivery); `null` nos demais canais. */
  customer_address: PdvCheckoutResult["customer_address"];
  notes: string | null;
  subtotal: number;
  discount: number;
  delivery_fee: number;
  total: number;
  /** `pago` (saldo zerou) ou `parcial` (ainda falta receber). */
  payment_status: string;
  /** `true` quando este recebimento quitou a venda. */
  settled: boolean;
  /** Valor alocado na venda neste recebimento. */
  paid_now: number;
  /** Forma de pagamento usada neste recebimento. */
  payment_method: string;
  /** Tipo/bandeira do cartão deste recebimento (`null` nas demais formas). */
  card_type: string | null;
  card_brand: string | null;
  /** Dinheiro entregue neste recebimento (somente dinheiro). */
  cash_received: number | null;
  /** Troco devolvido neste recebimento (0 quando não há). */
  change: number;
  /** Soma das parcelas já recebidas (inclui `paid_now`). */
  paid_total: number;
  /** Quanto falta receber (`0` quando `settled`). */
  remaining_total: number;
  /** Todas as parcelas da venda, em ordem de recebimento. */
  payments: PdvPartialPaymentLine[];
  /** Turno de caixa que recebeu esta parcela (`null` = caixa fechado). */
  cash_register_id: string | null;
  /** Aviso não bloqueante (ex.: caixa fechado/migração do caixa ausente). */
  cash_warning: string | null;
  /** `true` quando o servidor enfileirou o cupom/ficha ESC/POS ao quitar. */
  print_queued?: boolean;
  /** Aviso não bloqueante da fila de impressão. */
  print_warning?: string | null;
  /**
   * Aviso não bloqueante quando o saldo zerou mas o pedido não pôde ser
   * marcado como `pago` no banco (a baixa é tentada de novo na lista de
   * parciais em aberto).
   */
  settle_warning?: string | null;
}

/** Venda do PDV com pagamento parcial em aberto (`GET /api/pdv/payments`). */
export interface PdvPartialSale {
  order_id: string;
  order_number: string;
  senha: string | null;
  created_at: string;
  status: OrderStatus;
  service_channel: string;
  table_id: string | null;
  table_label: string | null;
  delivery_type: string;
  customer_name: string | null;
  customer_phone: string | null;
  customer_address: PdvCheckoutResult["customer_address"];
  notes: string | null;
  subtotal: number;
  discount: number;
  delivery_fee: number;
  total: number;
  paid_total: number;
  remaining_total: number;
  payments: PdvPartialPaymentLine[];
  /** Itens gravados no pedido (para reimprimir o cupom ao quitar). */
  items: PanelOrderItem[];
}

/** Resposta de `GET /api/pdv/payments` (parciais em aberto da loja). */
export interface PdvPartialSalesResponse {
  sales: PdvPartialSale[];
  /**
   * `true` quando a migração `20261221000001_create_pdv_partial_payments.sql`
   * ainda não foi aplicada (o modo parcial fica indisponível).
   */
  migration_required?: boolean;
}





