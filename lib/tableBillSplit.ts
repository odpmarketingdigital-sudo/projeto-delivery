import type { TableSessionOrder } from "@/lib/types";
import type { InStorePaymentMethod } from "@/lib/paymentLabels";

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
  quantity: number;
  unitPrice: number;
  /** Quantidade ainda não paga (null quando a comanda não controla por item). */
  remaining: number;
  paid: boolean;
}

/** Arredonda para centavos (evita 0.30000000000000004). */
export function roundBillCurrency(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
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
      const quantity = Math.max(1, Math.floor(Number(item.quantity) || 1));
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
        unitPrice,
        remaining: quantity,
        paid: false,
      });
    });
  }
  return items;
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
    const qty = Math.max(
      0,
      Math.min(item.remaining, Math.floor(input.selectedQuantities[key] ?? 0))
    );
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
    const qty = Math.max(
      0,
      Math.min(item.remaining, Math.floor(selectedQuantities[key] ?? 0))
    );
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
  amount: number;
  /** Dinheiro entregue pelo cliente (troco calculado no servidor). */
  cash_received?: number;
  card_brand?: string | null;
  items?: TablePaymentPayload[];
}
