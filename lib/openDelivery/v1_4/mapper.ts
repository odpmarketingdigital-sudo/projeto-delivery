/**
 * Mappers do contrato **Open Delivery 1.4**.
 *
 * Funções puras (sem I/O): o mesmo mapper é usado no disparo real, no reenvio e
 * nos testes. Duas direções:
 *
 *  - `toOpenDeliveryOrderV14`: pedido do iPepper (`public.orders`) → payload
 *    1.4 enviado ao PDV (itens, adicionais/sabores, cliente, endereço/retirada,
 *    pagamento, taxas, descontos e totais);
 *  - `fromOpenDeliveryEventV14`: corpo do webhook do PDV → evento normalizado
 *    com o status interno do iPepper (`lib/openDelivery/types.ts`).
 *
 * O payload 1.4 mantém os nomes do padrão (`displayId`, `otherFees`,
 * `delivery.deliveryAddress`, `payments.methods`) e valores monetários como
 * número com 2 casas decimais — nunca string.
 */

import {
  orderWebhookCode,
  parseWebhookItems,
  resolveWebhookDeliveryType,
} from "@/lib/integrations/orderWebhookPayload";
import { CARD_PAYMENT_METHOD } from "@/lib/cardBrands";
import { MEAL_VOUCHER_PAYMENT_METHOD } from "@/lib/mealVouchers";
import { PIX_DIRECT_PAYMENT_METHOD } from "@/lib/pix/brcode";
import { returnDeliveryInstructions } from "@/lib/returnFee";
import { normalizeProductUnit } from "@/lib/units";
import { openDeliveryRecord } from "../http";
import {
  OPEN_DELIVERY_EVENT_STATUS,
  normalizeOpenDeliveryInboundEventType,
  onlyDigits,
  toOpenDeliveryMoney,
  toOpenDeliveryNumber,
  toOpenDeliveryText,
  type OpenDeliveryAddress,
  type OpenDeliveryCustomer,
  type OpenDeliveryDiscount,
  type OpenDeliveryFee,
  type OpenDeliveryInboundEvent,
  type OpenDeliveryItem,
  type OpenDeliveryItemOption,
  type OpenDeliveryOrderPayload,
  type OpenDeliveryOrderSource,
  type OpenDeliveryPayment,
  type OpenDeliveryPaymentMethod,
  type OpenDeliveryPhone,
} from "../types";

/** Arredonda para 2 casas (mesma regra dos totais do pedido). */
function money(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Telefone brasileiro no formato do padrão.
 * `5511987654321` → `{ countryCode: "55", areaCode: "11", number: "987654321" }`.
 */
export function toOpenDeliveryPhone(value: unknown): OpenDeliveryPhone | null {
  let digits = onlyDigits(value);
  if (digits.length < 8) return null;
  if (digits.length > 11 && digits.startsWith("55")) digits = digits.slice(2);

  const areaCode = digits.length >= 10 ? digits.slice(0, 2) : null;
  const number = areaCode ? digits.slice(2) : digits;
  if (!number) return null;

  return { countryCode: "55", areaCode, number };
}

/** Endereço do pedido no formato do padrão (`null` quando vazio). */
export function toOpenDeliveryAddress(
  value: unknown
): OpenDeliveryAddress | null {
  const record = openDeliveryRecord(value);
  if (!record) return null;

  const address: OpenDeliveryAddress = {
    country: toOpenDeliveryText(record.country) ?? "BR",
    state: toOpenDeliveryText(record.state) ?? toOpenDeliveryText(record.uf),
    city: toOpenDeliveryText(record.city),
    district:
      toOpenDeliveryText(record.neighborhood) ??
      toOpenDeliveryText(record.district),
    street: toOpenDeliveryText(record.street),
    number: toOpenDeliveryText(record.number),
    complement: toOpenDeliveryText(record.complement),
    reference: toOpenDeliveryText(record.reference),
    postalCode:
      onlyDigits(record.cep ?? record.postalCode ?? record.postal_code) || null,
    latitude: toOpenDeliveryNumber(record.latitude),
    longitude: toOpenDeliveryNumber(record.longitude),
  };

  const hasContent = Boolean(
    address.street || address.number || address.district || address.postalCode
  );
  return hasContent ? address : null;
}

/**
 * Método de pagamento do pedido no padrão.
 *
 * Os valores de `orders.payment_method` são os do checkout
 * (`dinheiro`, `cartao`, `pix`, `pix_direto`, `vale_refeicao`). O cartão usa
 * `card_type` (`credito`/`debito`) para distinguir CREDIT/DEBIT.
 */
export function toOpenDeliveryPaymentMethod(
  order: OpenDeliveryOrderSource
): OpenDeliveryPaymentMethod {
  const method = (toOpenDeliveryText(order.payment_method) ?? "").toLowerCase();

  if (method === "dinheiro" || method === "cash") return "CASH";
  if (method === CARD_PAYMENT_METHOD || method === "cartao") {
    const cardType = (toOpenDeliveryText(order.card_type) ?? "").toLowerCase();
    return cardType === "debito" || cardType === "debit" ? "DEBIT" : "CREDIT";
  }
  if (
    method === "pix" ||
    method === PIX_DIRECT_PAYMENT_METHOD ||
    method === "pix_online"
  ) {
    return "PIX";
  }
  if (method === MEAL_VOUCHER_PAYMENT_METHOD || method === "vale") {
    return "MEAL_VOUCHER";
  }
  return "OTHER";
}

/** Cliente do pedido (nome, telefone e CPF/CNPJ). */
export function toOpenDeliveryCustomer(
  order: OpenDeliveryOrderSource
): OpenDeliveryCustomer {
  return {
    id: null,
    name: toOpenDeliveryText(order.customer_name) ?? "Cliente",
    phone: toOpenDeliveryPhone(order.customer_phone),
    documentNumber: onlyDigits(order.customer_document) || null,
  };
}

/**
 * Itens do pedido.
 *
 * `orders.items` guarda `unit_price` já com os adicionais somados e
 * `addons[].price` separado. Para o PDV não somar duas vezes, o preço unitário
 * enviado é o **produto sem adicionais** (`unit_price - soma dos adicionais`) e
 * cada adicional vira uma `option` com preço próprio. Sabores do meio a meio
 * entram como `option` de tipo `FLAVOR` com preço zero: o nome do item já traz
 * "½ sabor A / ½ sabor B" e o preço combinado (sabor mais caro) está no
 * `unitPrice` — repetir o valor duplicaria o total no PDV.
 */
export function toOpenDeliveryItems(
  order: OpenDeliveryOrderSource
): OpenDeliveryItem[] {
  return parseWebhookItems(order.items).map((item, index) => {
    const addonsPrice = item.addons.reduce(
      (total, addon) => total + addon.price,
      0
    );
    const fallbackId = `item-${index + 1}`;
    const productId = item.product_id ?? fallbackId;

    const addonOptions: OpenDeliveryItemOption[] = item.addons.map(
      (addon, addonIndex) => ({
        id: addon.id ?? `${productId}-addon-${addonIndex + 1}`,
        name: addon.name,
        quantity: item.quantity,
        unitPrice: money(addon.price),
        totalPrice: money(addon.price * item.quantity),
        type: "ADDON",
        observations: null,
      })
    );

    const flavorOptions: OpenDeliveryItemOption[] = (
      item.half_half?.flavors ?? []
    ).map((flavor, flavorIndex) => ({
      id: flavor.id ?? `${productId}-flavor-${flavorIndex + 1}`,
      name: flavor.name,
      quantity: item.quantity,
      unitPrice: 0,
      totalPrice: 0,
      type: "FLAVOR",
      observations: null,
    }));

    return {
      id: productId,
      name: item.name,
      externalCode: item.product_id,
      quantity: item.quantity,
      unitType: normalizeProductUnit(item.unit_type),
      unitPrice: money(Math.max(0, item.unit_price - addonsPrice)),
      totalPrice: money(item.unit_price * item.quantity),
      observations: item.notes,
      options: [...addonOptions, ...flavorOptions],
    };
  });
}

/**
 * Monta o payload 1.4 do pedido.
 *
 * `merchantId` vem da configuração da loja (não do navegador). Pedidos de
 * retirada/mesa/balcão saem como `TAKEOUT` (sem endereço); pedidos de entrega
 * como `DELIVERY` com o endereço do cliente.
 */
export function toOpenDeliveryOrderV14(input: {
  order: OpenDeliveryOrderSource;
  merchantId: string;
}): OpenDeliveryOrderPayload {
  const { order } = input;
  const deliveryType = resolveWebhookDeliveryType(order);
  const isDelivery = deliveryType === "entrega";

  const items = toOpenDeliveryItems(order);
  const itemsPrice = money(
    items.length > 0
      ? items.reduce((total, item) => total + item.totalPrice, 0)
      : toOpenDeliveryMoney(order.subtotal)
  );
  const otherFeesPrice = toOpenDeliveryMoney(order.delivery_fee);
  const discountValue = toOpenDeliveryMoney(order.discount_amount);
  const orderAmount = money(
    Math.max(
      0,
      toOpenDeliveryMoney(order.total) || itemsPrice + otherFeesPrice - discountValue
    )
  );

  const otherFees: OpenDeliveryFee[] =
    otherFeesPrice > 0 ? [{ type: "DELIVERY_FEE", price: otherFeesPrice }] : [];
  const discounts: OpenDeliveryDiscount[] =
    discountValue > 0 ? [{ type: "COUPON", amount: discountValue }] : [];

  const paymentMethod = toOpenDeliveryPaymentMethod(order);
  const changeFor = toOpenDeliveryMoney(order.change_for);
  const payments: OpenDeliveryPayment[] = [
    {
      method: paymentMethod,
      currency: "BRL",
      // A loja recebe no ato da entrega/retirada (dinheiro, maquininha ou Pix
      // direto). Nada é pré-pago no checkout do cardápio.
      type: "OFFLINE",
      value: orderAmount,
      changeFor: paymentMethod === "CASH" && changeFor > 0 ? changeFor : null,
    },
  ];

  const notes = toOpenDeliveryText(order.notes);
  const couponCode = toOpenDeliveryText(order.coupon_code);
  // Taxa de retorno no pagamento na entrega (migração 20261226000001): o
  // contrato 1.4 não tem campo próprio de instrução, então o aviso para o
  // entregador do PDV entra em `observations` (campo de texto livre do padrão),
  // sem mexer em `notes` do pedido: "LEVAR MAQUININHA DE CARTÃO (e retornar à
  // loja)" / "PAGAMENTO EM DINHEIRO — retornar valor à loja (troco para R$ …)".
  const returnInstructions = returnDeliveryInstructions({
    requiresPosTerminal: order.requires_pos_terminal === true,
    requiresCashReturn: order.requires_cash_return === true,
    changeFor,
  }).join(" · ");
  const observations = [
    notes,
    returnInstructions || null,
    couponCode ? `Cupom: ${couponCode}` : null,
  ]
    .filter((value): value is string => Boolean(value))
    .join(" | ");

  const estimatedDeliveryAt =
    toOpenDeliveryText(order.estimated_delivery_at) ??
    toOpenDeliveryText(order.estimated_delivery_time);

  return {
    id: toOpenDeliveryText(order.id) ?? "",
    displayId: orderWebhookCode(order.id),
    merchantId: input.merchantId,
    type: isDelivery ? "DELIVERY" : "TAKEOUT",
    createdAt: toOpenDeliveryText(order.created_at) ?? new Date().toISOString(),
    orderTiming: estimatedDeliveryAt ? "SCHEDULED" : "IMMEDIATE",
    customer: toOpenDeliveryCustomer(order),
    items,
    otherFees,
    discounts,
    deliveryAddress: isDelivery ? toOpenDeliveryAddress(order.customer_address) : null,
    estimatedDeliveryAt,
    observations: observations || null,
    totals: {
      itemsPrice,
      otherFees: otherFeesPrice,
      discount: discountValue,
      orderAmount,
    },
    payments: {
      prepaid: 0,
      pending: orderAmount,
      methods: payments,
    },
  };
}

/**
 * Traduz o corpo enviado pelo PDV em evento normalizado.
 *
 * Aceita o envelope do padrão (`{ id, eventType, orderId, orderExternalId,
 * createdAt }`), variações de caixa/underscore e envelopes comuns
 * (`{ event: {...} }`, `{ data: {...} }`). `null` = evento desconhecido (o
 * chamador registra e responde 2xx sem mexer no pedido).
 */
export function fromOpenDeliveryEventV14(
  payload: unknown
): OpenDeliveryInboundEvent | null {
  const root = openDeliveryRecord(payload);
  if (!root) return null;

  const body =
    openDeliveryRecord(root.event) ?? openDeliveryRecord(root.data) ?? root;
  const metadata = openDeliveryRecord(body.metadata);

  const rawEventType =
    toOpenDeliveryText(body.eventType) ??
    toOpenDeliveryText(body.event_type) ??
    toOpenDeliveryText(body.type) ??
    toOpenDeliveryText(body.eventName) ??
    toOpenDeliveryText(body.status);

  const eventType = normalizeOpenDeliveryInboundEventType(rawEventType);
  if (!eventType) return null;

  return {
    eventId:
      toOpenDeliveryText(body.id) ??
      toOpenDeliveryText(body.eventId) ??
      toOpenDeliveryText(body.event_id),
    eventType,
    rawEventType: rawEventType ?? eventType,
    // `orderId` é o id no PDV (Hub); `orderExternalId` é o id do pedido no
    // canal de vendas (nosso UUID).
    externalOrderId:
      toOpenDeliveryText(body.orderId) ??
      toOpenDeliveryText(body.order_id) ??
      toOpenDeliveryText(metadata?.orderId),
    orderId:
      toOpenDeliveryText(body.orderExternalId) ??
      toOpenDeliveryText(body.order_external_id) ??
      toOpenDeliveryText(body.merchantOrderId) ??
      toOpenDeliveryText(metadata?.orderExternalId),
    occurredAt:
      toOpenDeliveryText(body.createdAt) ??
      toOpenDeliveryText(body.created_at) ??
      toOpenDeliveryText(body.timestamp),
    status: OPEN_DELIVERY_EVENT_STATUS[eventType],
  };
}

// ---------------------------------------------------------------------------
// Serialização para o contrato 1.4
// ---------------------------------------------------------------------------

/** JSON exatamente como o PDV 1.4 espera receber o pedido. */
export interface OpenDeliveryV14OrderJson {
  id: string;
  type: OpenDeliveryOrderPayload["type"];
  displayId: string;
  merchantId: string;
  createdAt: string;
  orderTiming: OpenDeliveryOrderPayload["orderTiming"];
  customer: {
    id: string | null;
    name: string;
    phone: OpenDeliveryPhone | null;
    documentNumber: string | null;
  };
  items: Array<{
    id: string;
    name: string;
    externalCode: string | null;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
    observations: string | null;
    options: Array<{
      id: string;
      name: string;
      quantity: number;
      unitPrice: number;
      totalPrice: number;
      type: OpenDeliveryItemOption["type"];
      observations: string | null;
    }>;
  }>;
  otherFees: OpenDeliveryFee[];
  discounts: OpenDeliveryDiscount[];
  /** Bloco de logística: endereço em entrega, `null` em retirada. */
  delivery: { deliveryAddress: OpenDeliveryAddress | null } | null;
  /** Preenchido apenas quando a loja informa previsão (`SCHEDULED`). */
  schedule: {
    deliveryDateTimeStart: string | null;
    deliveryDateTimeEnd: string | null;
  } | null;
  observations: string | null;
  total: OpenDeliveryOrderPayload["totals"];
  payments: OpenDeliveryOrderPayload["payments"];
}

/**
 * Serializa o modelo interno no contrato 1.4.
 *
 * Único ponto que conhece o "formato de fio" da versão: o dia em que a 2.0
 * mudar nomes de campo, só o adapter 2.0 muda.
 */
export function toOpenDeliveryV14Json(
  payload: OpenDeliveryOrderPayload
): OpenDeliveryV14OrderJson {
  return {
    id: payload.id,
    type: payload.type,
    displayId: payload.displayId,
    merchantId: payload.merchantId,
    createdAt: payload.createdAt,
    orderTiming: payload.orderTiming,
    customer: {
      id: payload.customer.id,
      name: payload.customer.name,
      phone: payload.customer.phone,
      documentNumber: payload.customer.documentNumber,
    },
    items: payload.items.map((item) => ({
      id: item.id,
      name: item.name,
      externalCode: item.externalCode,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      totalPrice: item.totalPrice,
      observations: item.observations,
      options: item.options.map((option) => ({
        id: option.id,
        name: option.name,
        quantity: option.quantity,
        unitPrice: option.unitPrice,
        totalPrice: option.totalPrice,
        type: option.type,
        observations: option.observations,
      })),
    })),
    otherFees: payload.otherFees,
    discounts: payload.discounts,
    delivery:
      payload.type === "DELIVERY"
        ? { deliveryAddress: payload.deliveryAddress }
        : null,
    schedule: payload.estimatedDeliveryAt
      ? {
          deliveryDateTimeStart: payload.estimatedDeliveryAt,
          deliveryDateTimeEnd: payload.estimatedDeliveryAt,
        }
      : null,
    observations: payload.observations,
    total: payload.totals,
    payments: payload.payments,
  };
}
