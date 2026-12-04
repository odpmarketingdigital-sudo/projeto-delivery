import type { OrderServiceChannel, OrderStatus } from "@/lib/types";

/**
 * Reexportado para que as telas importem canal de atendimento e rótulos do
 * mesmo módulo (`@/lib/orderStatus`), sem precisar de dois caminhos.
 */
export type { OrderServiceChannel };

/** Metadados visuais de cada status de pedido no painel. */
export interface OrderStatusMeta {
  label: string;
  /** Classes do badge (fundo/texto/anel) no tema claro do painel. */
  badgeClass: string;
  /** Cor do ponto indicador. */
  dotClass: string;
}

/**
 * Modalidade de atendimento escolhida pelo cliente no checkout:
 * - `entrega`  → receber em casa (cobra taxa de entrega e exige endereço);
 * - `retirada` → retirar no balcão da loja (sem taxa e sem endereço).
 *
 * É gravada em `orders.delivery_type` (migração 20261113000001). Pedidos
 * antigos, anteriores à coluna, são classificados pela presença de endereço
 * (mesma regra histórica do painel: sem endereço = retirada).
 */
export type OrderDeliveryType = "entrega" | "retirada";

/** Campos mínimos usados para descobrir a modalidade de um pedido. */
interface OrderDeliveryTypeFields {
  delivery_type?: string | null;
  customer_address?: {
    street?: string | null;
    number?: string | null;
    neighborhood?: string | null;
  } | null;
}

/**
 * Normaliza o valor da coluna/entrada (`entrega`/`delivery`,
 * `retirada`/`pickup`). Retorna `null` para valores desconhecidos.
 */
export function normalizeOrderDeliveryType(
  value: unknown
): OrderDeliveryType | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "retirada" ||
    normalized === "pickup" ||
    normalized === "takeaway"
  ) {
    return "retirada";
  }
  if (normalized === "entrega" || normalized === "delivery") return "entrega";
  return null;
}

/**
 * Modalidade efetiva do pedido.
 *
 * Usa `orders.delivery_type` quando gravado e, para pedidos legados (sem a
 * coluna), cai na regra do painel: endereço preenchido = entrega; sem endereço
 * = retirada no balcão.
 */
export function orderDeliveryType(
  order: OrderDeliveryTypeFields | null | undefined
): OrderDeliveryType {
  const explicit = normalizeOrderDeliveryType(order?.delivery_type);
  if (explicit) return explicit;

  const address = order?.customer_address;
  const text = (value: unknown): string =>
    typeof value === "string" ? value.trim() : "";
  const hasAddress = Boolean(
    address &&
      (text(address.street) || text(address.number) || text(address.neighborhood))
  );
  return hasAddress ? "entrega" : "retirada";
}

/** `true` quando o pedido é para retirada no balcão. */
export function isPickupOrder(
  order: OrderDeliveryTypeFields | null | undefined
): boolean {
  return orderDeliveryType(order) === "retirada";
}

/** Rótulo curto da modalidade ("Entrega" | "Retirada"). */
export function orderDeliveryTypeLabel(
  deliveryType: OrderDeliveryType
): "Entrega" | "Retirada" {
  return deliveryType === "retirada" ? "Retirada" : "Entrega";
}

// ---------------------------------------------------------------------------
// Canal de atendimento (origem do pedido)
// ---------------------------------------------------------------------------

/**
 * Campos mínimos usados para descobrir o canal de atendimento de um pedido.
 * `service_channel`, `table_id` e `table_label` vêm da migração 20261202000001.
 */
export interface OrderServiceChannelFields extends OrderDeliveryTypeFields {
  service_channel?: string | null;
  table_id?: string | null;
  table_label?: string | null;
}

/** Normaliza `orders.service_channel` (aceita aliases em pt-BR). */
export function normalizeOrderServiceChannel(
  value: unknown
): OrderServiceChannel | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "delivery") return "delivery";
  if (normalized === "pickup" || normalized === "retirada") return "pickup";
  if (normalized === "table" || normalized === "mesa") return "table";
  if (normalized === "counter" || normalized === "balcao" || normalized === "balcão") {
    return "counter";
  }
  return null;
}

/**
 * Canal de atendimento efetivo do pedido.
 *
 * Usa `service_channel` quando gravado e, para pedidos anteriores à coluna,
 * deriva da modalidade: `retirada` → `pickup`, `entrega` → `delivery`. Um
 * pedido com `table_id` (mas sem `service_channel`, cenário de base legada
 * atualizada pela metade) é tratado como `table`.
 */
export function orderServiceChannel(
  order: OrderServiceChannelFields | null | undefined
): OrderServiceChannel {
  const explicit = normalizeOrderServiceChannel(order?.service_channel);
  if (explicit) return explicit;

  const text = (value: unknown): string =>
    typeof value === "string" ? value.trim() : "";
  if (text(order?.table_id)) return "table";

  return orderDeliveryType(order) === "retirada" ? "pickup" : "delivery";
}

/**
 * Modalidade logística equivalente ao canal: mesa e balcão não têm entrega
 * (sem taxa e sem endereço), portanto são tratados como `retirada` em todo o
 * fluxo já existente (rótulos, WhatsApp, rastreio).
 */
export function orderDeliveryTypeForChannel(
  channel: OrderServiceChannel
): OrderDeliveryType {
  return channel === "delivery" ? "entrega" : "retirada";
}

/** Metadados visuais do canal de atendimento (badge de origem no card). */
export interface OrderChannelMeta {
  channel: OrderServiceChannel;
  /** Nome do canal: "Delivery" | "Retirada" | "Mesa" | "Balcão". */
  label: string;
  /** Origem completa: "Delivery" | "Retirada" | "Mesa 01" | "Balcão". */
  originLabel: string;
  /** Classes do badge (fundo/texto/anel) no tema claro do painel. */
  badgeClass: string;
  /** Ícone curto exibido antes do rótulo de origem. */
  icon: string;
}

/**
 * Metadados do canal do pedido para os badges de origem (Kanban, tabela e
 * detalhes). No canal de mesa o rótulo completo usa o snapshot `table_label`
 * ("Mesa 01"), preservado mesmo se a mesa for excluída.
 */
export function orderChannelMeta(
  order: OrderServiceChannelFields | null | undefined
): OrderChannelMeta {
  const channel = orderServiceChannel(order);
  const label = (value: unknown): string =>
    typeof value === "string" ? value.trim() : "";
  const tableLabel = label(order?.table_label);

  if (channel === "table") {
    return {
      channel,
      label: "Mesa",
      originLabel: tableLabel || "Mesa",
      badgeClass: "bg-teal-100 text-teal-800 ring-teal-200",
      icon: "🍽️",
    };
  }
  if (channel === "counter") {
    return {
      channel,
      label: "Balcão",
      originLabel: "Balcão",
      badgeClass: "bg-indigo-100 text-indigo-800 ring-indigo-200",
      icon: "🧾",
    };
  }
  if (channel === "pickup") {
    return {
      channel,
      label: "Retirada",
      originLabel: "Retirada",
      badgeClass: "bg-violet-100 text-violet-800 ring-violet-200",
      icon: "🛍️",
    };
  }
  return {
    channel,
    label: "Delivery",
    originLabel: "Delivery",
    badgeClass: "bg-sky-100 text-sky-800 ring-sky-200",
    icon: "🛵",
  };
}

/** `true` quando o pedido foi lançado pelo painel (mesa ou balcão). */
export function isInStoreOrder(
  order: OrderServiceChannelFields | null | undefined
): boolean {
  const channel = orderServiceChannel(order);
  return channel === "table" || channel === "counter";
}

export const ORDER_STATUS_META: Record<OrderStatus, OrderStatusMeta> = {
  pendente: {
    label: "Pendente",
    badgeClass: "bg-amber-100 text-amber-700 ring-amber-200",
    dotClass: "bg-yellow-400",
  },
  preparando: {
    label: "Em Preparo",
    badgeClass: "bg-sky-100 text-sky-700 ring-sky-200",
    dotClass: "bg-sky-400",
  },
  entrega: {
    label: "Saiu para Entrega",
    badgeClass: "bg-orange-100 text-orange-700 ring-orange-200",
    dotClass: "bg-orange-400",
  },
  finalizado: {
    label: "Concluído",
    badgeClass: "bg-emerald-100 text-emerald-700 ring-emerald-200",
    dotClass: "bg-emerald-500",
  },
  cancelado: {
    label: "Cancelado",
    badgeClass: "bg-red-100 text-red-700 ring-red-200",
    dotClass: "bg-red-500",
  },
};

/**
 * Fluxo operacional canônico do pedido. `cancelado` fica de fora porque é um
 * estado lateral: o operador pode cancelar de qualquer etapa e reativar o
 * pedido voltando para uma destas etapas.
 */
export const ORDER_STATUS_FLOW: OrderStatus[] = [
  "pendente",
  "preparando",
  "entrega",
  "finalizado",
];

/** Status oferecidos no seletor do painel (fluxo + cancelamento). */
export const ORDER_STATUS_OPTIONS: OrderStatus[] = [
  ...ORDER_STATUS_FLOW,
  "cancelado",
];

/** Etapa anterior no fluxo (null quando já está na primeira ou cancelado). */
export function previousOrderStatus(status: OrderStatus): OrderStatus | null {
  const index = ORDER_STATUS_FLOW.indexOf(status);
  return index > 0 ? ORDER_STATUS_FLOW[index - 1] : null;
}

/** Próxima etapa no fluxo (null quando já está na última ou cancelado). */
export function nextOrderStatus(status: OrderStatus): OrderStatus | null {
  const index = ORDER_STATUS_FLOW.indexOf(status);
  return index >= 0 && index < ORDER_STATUS_FLOW.length - 1
    ? ORDER_STATUS_FLOW[index + 1]
    : null;
}

/**
 * Campos mínimos de um pedido para resolver a etapa seguinte pelo canal.
 * `PanelOrder` satisfaz esta forma sem conversão.
 */
export interface OrderFlowOrder extends OrderServiceChannelFields {
  status: OrderStatus;
}

/**
 * Próxima etapa considerando o canal de atendimento.
 *
 * Pedido de **mesa** (`table`) é servido no próprio salão, então não existe a
 * etapa "saiu para entrega" para ele: a ação de **Próxima etapa** a partir do
 * preparo conclui o pedido direto em `finalizado` (coluna
 * "Concluídos / Entregues"), pulando a etapa intermediária `entrega`. Os demais
 * canais (`delivery`, `pickup`, `counter`) mantêm o fluxo linear de
 * `nextOrderStatus`.
 *
 * Somente as ações de avanço passam por aqui. A alteração manual — o seletor de
 * status do modal e o arraste entre colunas do Kanban — continua livre para
 * posicionar o pedido em qualquer etapa.
 */
export function nextOrderStatusForOrder(
  order: OrderFlowOrder
): OrderStatus | null {
  const next = nextOrderStatus(order.status);
  if (!next) return null;
  if (next === "entrega" && orderServiceChannel(order) === "table") {
    return "finalizado";
  }
  return next;
}

/** Rótulo curto da ação rápida que avança o pedido para a próxima etapa. */
const NEXT_ORDER_ACTION_LABEL: Partial<Record<OrderStatus, string>> = {
  pendente: "Preparar",
  preparando: "Enviar",
  entrega: "Finalizar",
};

/**
 * Rótulo do status adaptado à modalidade do pedido.
 *
 * Na etapa `entrega` a mensagem muda de sentido para quem retira no balcão:
 * - entrega  → "Saiu para Entrega";
 * - retirada → "Pronto para buscar".
 *
 * Demais etapas usam o rótulo padrão de `ORDER_STATUS_META`.
 */
export function orderStatusLabel(
  status: OrderStatus,
  deliveryType: OrderDeliveryType = "entrega"
): string {
  if (status === "entrega" && deliveryType === "retirada") {
    return "Pronto para buscar";
  }
  return ORDER_STATUS_META[status].label;
}

/**
 * Rótulo do status considerando o CANAL de atendimento.
 *
 * A etapa `entrega` (pedido saiu do preparo) muda de nome conforme a origem:
 * - `delivery` → "Saiu para Entrega";
 * - `pickup`   → "Pronto para buscar";
 * - `table`    → "Pronto para servir";
 * - `counter`  → "Pronto para retirar".
 */
export function orderStatusLabelForChannel(
  status: OrderStatus,
  channel: OrderServiceChannel
): string {
  if (status === "entrega") {
    if (channel === "table") return "Pronto para servir";
    if (channel === "counter") return "Pronto para retirar";
    if (channel === "pickup") return "Pronto para buscar";
  }
  return ORDER_STATUS_META[status].label;
}

/** Rótulo do status a partir do próprio pedido (canal já resolvido). */
export function orderStatusLabelForOrder(order: {
  status: OrderStatus;
  service_channel?: string | null;
  table_id?: string | null;
  delivery_type?: string | null;
  customer_address?: OrderServiceChannelFields["customer_address"];
}): string {
  return orderStatusLabelForChannel(order.status, orderServiceChannel(order));
}

/**
 * Texto da ação de avançar exibido no card (ex.: "Preparar").
 * Retorna null quando não há próxima etapa (finalizado/cancelado).
 *
 * Em pedidos de retirada, `preparando → entrega` significa "ficou pronto no
 * balcão", então a ação é rotulada como "Marcar pronto".
 */
export function nextOrderActionLabel(
  status: OrderStatus,
  deliveryType: OrderDeliveryType = "entrega"
): string | null {
  if (!nextOrderStatus(status)) return null;
  if (status === "preparando" && deliveryType === "retirada") {
    return "Marcar pronto";
  }
  return NEXT_ORDER_ACTION_LABEL[status] ?? null;
}

/**
 * Ação de avançar a partir do próprio pedido.
 *
 * Em mesa (`table`) o pedido sai do preparo direto para a mesa e é concluído
 * ("Servir e concluir" — ver `nextOrderStatusForOrder`, que pula a etapa
 * `entrega`); no balcão a ação entrega o pedido ao cliente. Nos canais do
 * checkout mantemos o comportamento histórico de `nextOrderActionLabel`.
 */
export function nextOrderActionLabelForOrder(
  order: OrderFlowOrder
): string | null {
  if (!nextOrderStatusForOrder(order)) return null;

  const channel = orderServiceChannel(order);
  if (order.status === "preparando") {
    if (channel === "table") return "Servir e concluir";
    if (channel === "counter") return "Entregar no balcão";
    if (channel === "pickup") return "Marcar pronto";
  }
  return nextOrderActionLabel(
    order.status,
    orderDeliveryTypeForChannel(channel)
  );
}

/**
 * true = o pedido pode ser cancelado pelo atendente.
 * O cancelamento é permitido em qualquer etapa (inclusive após finalizado);
 * apenas um pedido já cancelado não pode ser cancelado novamente.
 */
export function canCancelOrder(status: OrderStatus): boolean {
  return status !== "cancelado";
}
