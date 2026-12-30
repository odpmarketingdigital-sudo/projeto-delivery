import type { TableSessionOrder } from "@/lib/types";
import type { InStorePaymentMethod } from "@/lib/paymentLabels";
import {
  normalizeProductUnit,
  normalizeQuantity,
  type ProductUnit,
} from "@/lib/units";

/**
 * Regras de conta compartilhada entre a gaveta da comanda (`/painel/mesas`) e o
 * modal de mesas em aberto (`/painel/pdv`): pagamento total, pagamento por
 * item (inclusive quantidade), valor livre e divisão por pessoa.
 *
 * A função é PURA para que o mesmo cálculo seja usado no preview da tela e no
 * payload enviado a `POST /api/tables/payments` — o servidor revalida o saldo.
 */

/** Como o valor a receber foi escolhido. */
export type TablePaymentMode = "total" | "items" | "amount" | "people";

/** Item "cobrável" de um pedido da comanda. */
export interface TableBillItem {
  /** Índice do item dentro de `order.items`. */
  index: number;
  orderId: string;
  orderLabel: string;
  name: string;
  /** Quantidade total do item: decimal (kg/l) ou inteira (`un`). */
  quantity: number;
  /** Unidade de medida gravada no pedido (`un` para pedidos antigos). */
  unitType: ProductUnit;
  /** Preço por unidade de medida. */
  unitPrice: number;
  /** Quantidade ainda não paga (decimal em peso/volume). */
  remaining: number;
  paid: boolean;
}

/** Arredonda para centavos (evita 0.30000000000000004). */
export function roundBillCurrency(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/** Percentual padrão da taxa de garçom quando a loja ainda não configurou (10%). */
export const DEFAULT_SERVICE_FEE_PERCENT = 10;

/** Teto aceito na configuração da taxa de garçom (%). */
export const MAX_SERVICE_FEE_PERCENT = 100;

/**
 * Normaliza o percentual da taxa de garçom (`establishments.service_fee_percent`).
 *
 * `0` desativa a cobrança; valores inválidos/negativos viram `0`, o teto é
 * `MAX_SERVICE_FEE_PERCENT` e o resultado é arredondado em duas casas (a coluna
 * é `numeric(5,2)`).
 */
export function normalizeServiceFeePercent(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return roundBillCurrency(Math.min(MAX_SERVICE_FEE_PERCENT, numeric));
}

/**
 * Taxa de garçom sobre um valor de consumo.
 *
 * A taxa é calculada **por fora** do consumo (o valor devido da conta continua
 * sendo só o consumo) e arredondada em centavos. Mesma função no preview do
 * modal e na API, para o valor exibido ser exatamente o cobrado.
 */
export function computeServiceFee(base: number, percent: number): number {
  const amount = roundBillCurrency(Math.max(0, Number(base) || 0));
  const pct = normalizeServiceFeePercent(percent);
  if (amount <= 0 || pct <= 0) return 0;
  return roundBillCurrency((amount * pct) / 100);
}

/**
 * Total de um recebimento com a taxa OPCIONAL já resolvida.
 *
 * - `applied` = `false` (switch desligado ou loja sem taxa) devolve só o
 *   consumo, com taxa zero;
 * - `applied` = `true` soma `computeServiceFee(base, percent)` ao consumo.
 */
export function computeServiceFeeCharge(input: {
  base: number;
  percent: number;
  applied: boolean;
}): { serviceFeePercent: number; serviceFeeAmount: number; total: number } {
  const base = roundBillCurrency(Math.max(0, Number(input.base) || 0));
  const percent = normalizeServiceFeePercent(input.percent);
  const serviceFeeAmount =
    input.applied && percent > 0 ? computeServiceFee(base, percent) : 0;
  return {
    serviceFeePercent: serviceFeeAmount > 0 ? percent : 0,
    serviceFeeAmount,
    total: roundBillCurrency(base + serviceFeeAmount),
  };
}

/** `true` quando o pedido já está marcado como pago. */
export function isOrderPaid(order: TableSessionOrder): boolean {
  return (order.payment_status ?? "").trim().toLowerCase() === "pago";
}

/** Total do pedido como número. */
export function orderTotal(order: TableSessionOrder): number {
  return roundBillCurrency(Number(order.total) || 0);
}

/** Lista os itens dos pedidos ainda pendentes (os pagos não podem ser cobrados). */
export function buildBillItems(orders: TableSessionOrder[]): TableBillItem[] {
  const items: TableBillItem[] = [];
  for (const order of orders) {
    if (isOrderPaid(order)) continue;
    const orderItems = Array.isArray(order.items) ? order.items : [];
    const orderLabel =
      (order.customer_name ?? "").trim() ||
      `Pedido ${order.id.slice(0, 6)}`;
    orderItems.forEach((item, index) => {
      // Unidade gravada no pedido (`un` para pedidos antigos). A quantidade é
      // decimal em peso/volume e inteira em `un` — nada de `Math.floor`, que
      // cobraria 1 kg inteiro de um item de 0,5 kg.
      const unitType = normalizeProductUnit(item.unit_type);
      const quantity = normalizeQuantity(item.quantity, unitType) ?? 1;
      const lineTotal = Number(item.line_total);
      const unitPrice = roundBillCurrency(
        Number.isFinite(lineTotal) && lineTotal > 0
          ? lineTotal / quantity
          : Number(item.unit_price) || 0
      );
      items.push({
        index,
        orderId: order.id,
        orderLabel,
        name: item.name || "Item",
        quantity,
        unitType,
        unitPrice,
        remaining: quantity,
        paid: false,
      });
    });
  }
  return items;
}

/**
 * Quantidade escolhida para um item, dentro do que ainda falta receber.
 *
 * Aceita decimal (kg/l) na precisão da coluna (`numeric(12,3)`) e nunca passa
 * do `remaining`; valores inválidos/negativos viram `0`. Em `un` a quantidade
 * continua obrigatoriamente inteira (`normalizeQuantity` rejeita frações).
 */
function clampSelectedQuantity(
  value: number | undefined,
  item: TableBillItem
): number {
  const normalized = normalizeQuantity(value, item.unitType);
  if (normalized === null) return 0;
  return Math.min(item.remaining, normalized);
}

/**
 * Valor a receber conforme o modo escolhido.
 *
 * - `total`: todo o saldo restante;
 * - `items`: soma das quantidades selecionadas por item;
 * - `amount`: valor digitado;
 * - `people`: cota igual do saldo restante (`ceil` no centavo para fechar).
 */
export function computeBillCharge(input: {
  mode: TablePaymentMode;
  unpaidTotal: number;
  people: number;
  customAmount: number;
  selectedQuantities: Record<string, number>;
  items: TableBillItem[];
}): number {
  const unpaid = Math.max(0, roundBillCurrency(input.unpaidTotal));
  if (input.mode === "total") return unpaid;
  if (input.mode === "amount") {
    return Math.min(unpaid, Math.max(0, roundBillCurrency(input.customAmount)));
  }
  if (input.mode === "people") {
    const people = Math.max(1, Math.floor(input.people) || 1);
    if (people <= 1) return unpaid;
    return Math.min(unpaid, roundBillCurrency(Math.ceil((unpaid / people) * 100) / 100));
  }
  let sum = 0;
  for (const item of input.items) {
    const key = `${item.orderId}:${item.index}`;
    const qty = clampSelectedQuantity(input.selectedQuantities[key], item);
    sum += qty * item.unitPrice;
  }
  // O valor por item não é limitado ao saldo aqui: o modal precisa mostrar o
  // total real selecionado para avisar quando passa do restante (pagamentos
  // livres já lançados não abatem quantidade de itens).
  return roundBillCurrency(sum);
}

/**
 * Número de pessoas sugerido depois de um pagamento parcial no modo "Dividir".
 *
 * Quem pagou sua cota sai da divisão: o saldo restante passa a ser dividido
 * entre as pessoas que ainda faltam pagar (ex.: 2 pagantes → 1), em vez de
 * dividir o restante por 2 novamente. Nunca desce abaixo de 1 e não mexe no
 * valor quando a conta já foi quitada.
 */
export function nextPeopleAfterPartial(
  people: number,
  remaining: number
): number {
  const current = Math.max(1, Math.floor(people) || 1);
  if (roundBillCurrency(remaining) <= 0.005) return current;
  return Math.max(1, current - 1);
}

/** Payload de um pagamento enviado ao servidor. */
export interface TablePaymentPayload {
  order_id: string;
  item_index: number;
  quantity: number;
  amount: number;
}

/**
 * Distribui o valor por item selecionado em pagamentos parciais.
 *
 * O servidor grava a quantidade de cada item e recalcula o valor; o envio do
 * `amount` é só conferência (precisa bater com `quantity * unit_price`).
 */
export function buildItemPayments(
  selectedQuantities: Record<string, number>,
  items: TableBillItem[]
): TablePaymentPayload[] {
  const payloads: TablePaymentPayload[] = [];
  for (const item of items) {
    const key = `${item.orderId}:${item.index}`;
    const qty = clampSelectedQuantity(selectedQuantities[key], item);
    if (qty <= 0) continue;
    payloads.push({
      order_id: item.orderId,
      item_index: item.index,
      quantity: qty,
      amount: roundBillCurrency(qty * item.unitPrice),
    });
  }
  return payloads;
}

/** Forma de pagamento + valor (opcional) para o corpo da requisição. */
export interface TablePaymentRequest {
  table_id: string;
  payment_method: InStorePaymentMethod;
  /** Consumo recebido agora (sem a taxa de garçom, que entra por fora). */
  amount: number;
  /** Dinheiro entregue pelo cliente (troco calculado no servidor). */
  cash_received?: number;
  card_brand?: string | null;
  items?: TablePaymentPayload[];
  /** `true` quando o operador ligou "Cobrar taxa de garçom" neste recebimento. */
  service_fee_applied?: boolean;
  /** Percentual vigente na loja no momento do clique (conferência no servidor). */
  service_fee_percent?: number;
  /** Taxa calculada sobre `amount` (conferência no servidor). */
  service_fee_amount?: number;
}
