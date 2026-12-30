/**
 * Payload canônico do webhook de pedidos.
 *
 * O JSON enviado ao parceiro é construído aqui (função pura, sem acesso a
 * banco/rede) para que o mesmo formato seja usado no disparo real e no evento
 * de teste. Valores monetários saem como número com 2 casas decimais e campos
 * opcionais ausentes viram `null` (contrato estável, sem `undefined`).
 */

import { orderDeliveryType, type OrderDeliveryType } from "@/lib/orderStatus";
import { normalizeProductUnit, normalizeQuantity } from "@/lib/units";
import {
  normalizeCashReturnReason,
  returnDeliveryInstructions,
} from "@/lib/returnFee";
import {
  WEBHOOK_PAYLOAD_VERSION,
  WEBHOOK_TEST_EVENT,
  type WebhookEvent,
} from "./webhookEvents";

/** Dados do estabelecimento expostos no payload. */
export interface WebhookEstablishment {
  id: string;
  name: string | null;
  slug: string | null;
  whatsapp: string | null;
  phone: string | null;
}

/**
 * Linha de `public.orders` (ou um pedido de exemplo no teste). Todos os campos
 * são `unknown` porque o jsonb/colunas novas podem chegar em formatos variados
 * e o parser abaixo normaliza tudo.
 */
export interface WebhookOrderSource {
  id?: unknown;
  status?: unknown;
  delivery_type?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  customer_name?: unknown;
  customer_phone?: unknown;
  customer_address?: unknown;
  items?: unknown;
  subtotal?: unknown;
  delivery_fee?: unknown;
  discount_amount?: unknown;
  total?: unknown;
  payment_method?: unknown;
  payment_status?: unknown;
  change_for?: unknown;
  notes?: unknown;
  coupon_code?: unknown;
  estimated_delivery_time?: unknown;
  estimated_delivery_at?: unknown;
  delivery_distance_km?: unknown;
  delivery_duration_minutes?: unknown;
  delivery_distance_source?: unknown;
  /**
   * Taxa de retorno no pagamento na entrega (migração 20261226000001):
   * `return_fee_amount` (R$, já somado em `total`), `requires_pos_terminal`,
   * `requires_cash_return` e `cash_return_reason`.
   */
  return_fee_amount?: unknown;
  requires_pos_terminal?: unknown;
  requires_cash_return?: unknown;
  cash_return_reason?: unknown;
}

export interface OrderWebhookAddress {
  street: string | null;
  number: string | null;
  neighborhood: string | null;
  city: string | null;
  complement: string | null;
  reference: string | null;
  cep: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface OrderWebhookAddon {
  id: string | null;
  name: string;
  price: number;
}

export interface OrderWebhookFlavor {
  id: string | null;
  name: string;
  price: number;
}

export interface OrderWebhookItem {
  product_id: string | null;
  name: string;
  /**
   * Quantidade: inteira em `un`, decimal (até 3 casas) em `kg`/`g`/`l`/`ml`.
   * O preço unitário é sempre POR unidade de medida (`unit_type`).
   */
  quantity: number;
  /** Unidade de medida do item (`un` quando o pedido não traz o campo). */
  unit_type: string;
  unit_price: number;
  line_total: number;
  notes: string | null;
  addons: OrderWebhookAddon[];
  half_half: { flavors: OrderWebhookFlavor[]; price_rule: string } | null;
}

export interface OrderWebhookPayload {
  /** Id único do evento (uuid) — use como chave de idempotência. */
  id: string;
  event: WebhookEvent | typeof WEBHOOK_TEST_EVENT;
  /** `true` quando veio de `POST /api/integrations/webhooks/test`. */
  test: boolean;
  version: typeof WEBHOOK_PAYLOAD_VERSION;
  sent_at: string;
  establishment: WebhookEstablishment;
  order: {
    id: string;
    code: string;
    status: string;
    delivery_type: OrderDeliveryType;
    created_at: string | null;
    updated_at: string | null;
    estimated_delivery_time: string | null;
    estimated_delivery_at: string | null;
    subtotal: number;
    delivery_fee: number;
    /**
     * Taxa de retorno no pagamento na entrega (migração 20261226000001), em
     * CENTAVOS. `0` quando o pedido não tem a taxa. Já está somada em `total`
     * (`subtotal + delivery_fee + return_fee - discount_amount = total`).
     */
    return_fee_cents: number;
    /** `true` = o entregador leva a maquininha e precisa devolvê-la à loja. */
    requires_pos_terminal: boolean;
    /** `true` = o entregador recebe dinheiro e precisa devolvê-lo à loja. */
    requires_cash_return: boolean;
    /**
     * Motivo do retorno em dinheiro: `return_fee` (taxa de retorno cobrada em
     * dinheiro) ou `payment_on_delivery` (só o valor do pedido). `null` quando
     * não há dinheiro a devolver.
     */
    cash_return_reason: string | null;
    /**
     * Instruções textuais para o entregador/operador do parceiro, prontas para
     * exibir na tela do entregador. `null` quando o pedido não tem nada a
     * devolver à loja. Composição:
     *  - cartão/vale na maquininha → `"LEVAR MAQUININHA DE CARTÃO (e retornar à loja)"`;
     *  - dinheiro na entrega → `"PAGAMENTO EM DINHEIRO — retornar valor à loja"`
     *    (+ `"(troco para R$ 50,00)"` quando o cliente informou troco).
     */
    delivery_instructions: string | null;
    discount_amount: number;
    total: number;
    payment_method: string | null;
    payment_status: string | null;
    change_for: number | null;
    notes: string | null;
    coupon_code: string | null;
    customer: {
      name: string | null;
      phone: string | null;
      address: OrderWebhookAddress | null;
    };
    delivery: {
      distance_km: number | null;
      duration_minutes: number | null;
      distance_source: string | null;
    };
    items: OrderWebhookItem[];
  };
}

/** Texto limpo ou `null` (nunca string vazia). */
function toText(value: unknown): string | null {
  if (typeof value !== "string") {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Número finito ou `null`. */
function toNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Dinheiro com 2 casas (ausente/inválido = 0). */
function toMoney(value: unknown): number {
  const parsed = toNumber(value);
  if (parsed === null) return 0;
  return Math.round(parsed * 100) / 100;
}

/** Dinheiro com 2 casas, preservando `null` quando não informado. */
function toOptionalMoney(value: unknown): number | null {
  const parsed = toNumber(value);
  if (parsed === null) return null;
  return Math.round(parsed * 100) / 100;
}

/** Código curto exibido ao parceiro (ex.: `#A1B2C3`). */
export function orderWebhookCode(id: unknown): string {
  const text = typeof id === "string" ? id.replace(/-/g, "") : "";
  return text ? `#${text.slice(0, 6).toUpperCase()}` : "#";
}

/** Normaliza o jsonb `orders.customer_address`. */
function parseAddress(value: unknown): OrderWebhookAddress | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const address: OrderWebhookAddress = {
    street: toText(record.street),
    number: toText(record.number),
    neighborhood: toText(record.neighborhood),
    city: toText(record.city),
    complement: toText(record.complement),
    reference: toText(record.reference),
    cep: toText(record.cep),
    latitude: toNumber(record.latitude),
    longitude: toNumber(record.longitude),
  };
  const hasContent = Boolean(
    address.street || address.number || address.neighborhood || address.cep
  );
  return hasContent ? address : null;
}

/** Normaliza a lista jsonb `orders.items`. */
export function parseWebhookItems(value: unknown): OrderWebhookItem[] {
  if (!Array.isArray(value)) return [];

  const items: OrderWebhookItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const name = toText(record.name);
    if (!name) continue;

    // Unidade de medida do item (`un` quando o pedido não traz o campo) — o
    // `unit_price` continua sendo o valor POR unidade de medida e a quantidade
    // é decimal em peso/volume (`1.5` = 1,5 kg) e inteira em `un`.
    const unitType = normalizeProductUnit(record.unit_type);
    const quantityRaw = toNumber(record.quantity);
    const quantity =
      normalizeQuantity(quantityRaw, unitType) ??
      (quantityRaw !== null && quantityRaw > 0 ? quantityRaw : 1);
    const unitPrice = toMoney(record.unit_price);
    const lineTotalRaw = toNumber(record.line_total);

    const addons: OrderWebhookAddon[] = Array.isArray(record.addons)
      ? record.addons
          .map((addon) => {
            if (!addon || typeof addon !== "object") return null;
            const addonRecord = addon as Record<string, unknown>;
            const addonName = toText(addonRecord.name);
            if (!addonName) return null;
            return {
              id: toText(addonRecord.id),
              name: addonName,
              price: toMoney(addonRecord.price),
            };
          })
          .filter((addon): addon is OrderWebhookAddon => addon !== null)
      : [];

    const halfHalfRaw = record.half_half;
    let halfHalf: OrderWebhookItem["half_half"] = null;
    if (halfHalfRaw && typeof halfHalfRaw === "object") {
      const halfHalfRecord = halfHalfRaw as Record<string, unknown>;
      const flavors: OrderWebhookFlavor[] = Array.isArray(halfHalfRecord.flavors)
        ? halfHalfRecord.flavors
            .map((flavor) => {
              if (!flavor || typeof flavor !== "object") return null;
              const flavorRecord = flavor as Record<string, unknown>;
              const flavorName = toText(flavorRecord.name);
              if (!flavorName) return null;
              return {
                id: toText(flavorRecord.id),
                name: flavorName,
                price: toMoney(flavorRecord.price),
              };
            })
            .filter((flavor): flavor is OrderWebhookFlavor => flavor !== null)
        : [];
      if (flavors.length > 0) {
        halfHalf = {
          flavors,
          price_rule: toText(halfHalfRecord.price_rule) ?? "highest",
        };
      }
    }

    items.push({
      product_id: toText(record.product_id),
      name,
      quantity,
      unit_type: unitType,
      unit_price: unitPrice,
      line_total: toMoney(lineTotalRaw ?? unitPrice * quantity),
      notes: toText(record.notes),
      addons,
      half_half: halfHalf,
    });
  }

  // Limite defensivo para não gerar payloads gigantes.
  return items.slice(0, 200);
}

/** Modalidade efetiva do pedido (com fallback legado por endereço). */
export function resolveWebhookDeliveryType(
  order: WebhookOrderSource | null | undefined
): OrderDeliveryType {
  return orderDeliveryType({
    delivery_type: toText(order?.delivery_type),
    customer_address: parseAddress(order?.customer_address),
  });
}

/**
 * Monta o payload enviado ao parceiro.
 *
 * `eventId`/`sentAt` são injetados para manter a função determinística nos
 * testes; em produção o despachante gera um `randomUUID` por entrega.
 */
export function buildOrderWebhookPayload(input: {
  event: WebhookEvent | typeof WEBHOOK_TEST_EVENT;
  order: WebhookOrderSource;
  establishment: WebhookEstablishment;
  eventId: string;
  sentAt?: string;
  test?: boolean;
}): OrderWebhookPayload {
  const { order, establishment } = input;
  const address = parseAddress(order.customer_address);
  const deliveryType = resolveWebhookDeliveryType(order);
  const changeFor = toOptionalMoney(order.change_for);

  // Taxa de retorno no pagamento na entrega (migração 20261226000001): texto
  // pronto para o entregador/sistema parceiro ler — independe de o parceiro
  // interpretar as flags booleanas.
  const deliveryInstructions = returnDeliveryInstructions({
    requiresPosTerminal: order.requires_pos_terminal === true,
    requiresCashReturn: order.requires_cash_return === true,
    changeFor,
  });

  return {
    id: input.eventId,
    event: input.event,
    test: input.test === true,
    version: WEBHOOK_PAYLOAD_VERSION,
    sent_at: input.sentAt ?? new Date().toISOString(),
    establishment: {
      id: establishment.id,
      name: establishment.name,
      slug: establishment.slug,
      whatsapp: establishment.whatsapp,
      phone: establishment.phone,
    },
    order: {
      id: toText(order.id) ?? "",
      code: orderWebhookCode(order.id),
      status: toText(order.status) ?? "pendente",
      delivery_type: deliveryType,
      created_at: toText(order.created_at),
      updated_at: toText(order.updated_at),
      estimated_delivery_time: toText(order.estimated_delivery_time),
      estimated_delivery_at: toText(order.estimated_delivery_at),
      subtotal: toMoney(order.subtotal),
      delivery_fee: toMoney(order.delivery_fee),
      // Taxa de retorno no pagamento na entrega (migração 20261226000001):
      // campos opcionais e não-destrutivos (pedidos sem a taxa → 0/false/null).
      return_fee_cents: Math.round(toMoney(order.return_fee_amount) * 100),
      requires_pos_terminal: order.requires_pos_terminal === true,
      requires_cash_return: order.requires_cash_return === true,
      cash_return_reason: normalizeCashReturnReason(order.cash_return_reason),
      delivery_instructions:
        deliveryInstructions.length > 0
          ? deliveryInstructions.join(" · ")
          : null,
      discount_amount: toMoney(order.discount_amount),
      total: toMoney(order.total),
      payment_method: toText(order.payment_method),
      payment_status: toText(order.payment_status),
      // Troco só faz sentido quando o cliente informa um valor maior que zero.
      change_for: changeFor !== null && changeFor > 0 ? changeFor : null,
      notes: toText(order.notes),
      coupon_code: toText(order.coupon_code),
      customer: {
        name: toText(order.customer_name),
        phone: toText(order.customer_phone),
        address: deliveryType === "entrega" ? address : null,
      },
      delivery: {
        distance_km: toNumber(order.delivery_distance_km),
        duration_minutes: toNumber(order.delivery_duration_minutes),
        distance_source: toText(order.delivery_distance_source),
      },
      items: parseWebhookItems(order.items),
    },
  };
}

/**
 * Payload de exemplo usado pelo botão “Enviar teste”.
 * Os valores são fictícios e `test: true` permite ao parceiro descartá-los.
 */
export function buildWebhookTestPayload(input: {
  establishment: WebhookEstablishment;
  eventId: string;
  sentAt?: string;
}): OrderWebhookPayload {
  const now = input.sentAt ?? new Date().toISOString();
  const sample: WebhookOrderSource = {
    id: "00000000-0000-4000-8000-000000000000",
    status: "pendente",
    delivery_type: "entrega",
    created_at: now,
    updated_at: now,
    customer_name: "Cliente de teste",
    customer_phone: "11999999999",
    customer_address: {
      street: "Rua de Teste",
      number: "100",
      neighborhood: "Centro",
      city: "São Paulo",
      complement: "Apto 12",
      reference: "Próximo à praça",
      cep: "01001000",
      latitude: null,
      longitude: null,
    },
    items: [
      {
        product_id: "00000000-0000-4000-8000-000000000001",
        name: "Produto de exemplo",
        quantity: 1,
        unit_price: 29.9,
        line_total: 33.9,
        addons: [
          {
            id: "00000000-0000-4000-8000-000000000002",
            name: "Adicional de exemplo",
            price: 4,
          },
        ],
        notes: "Sem cebola",
        half_half: null,
      },
    ],
    subtotal: 33.9,
    delivery_fee: 7.9,
    discount_amount: 0,
    total: 41.8,
    payment_method: "dinheiro",
    payment_status: "pendente",
    change_for: 50,
    notes: "Pedido de teste do webhook — ignore.",
    coupon_code: null,
    estimated_delivery_time: "30-45 min",
    estimated_delivery_at: null,
    delivery_distance_km: 3.2,
    delivery_duration_minutes: 18,
    delivery_distance_source: "google_routes",
  };

  return buildOrderWebhookPayload({
    event: WEBHOOK_TEST_EVENT,
    order: sample,
    establishment: input.establishment,
    eventId: input.eventId,
    sentAt: now,
    test: true,
  });
}

