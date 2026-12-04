/**
 * Rótulos das formas de pagamento do checkout (`orders.payment_method`).
 *
 * Módulo puro compartilhado pelo WhatsApp (`lib/whatsappOrder.ts`), pelo painel
 * (`OrderCard`/`OrderDetailsModal`), pelo acompanhamento (`PedidoTracker`) e por
 * "Meus Pedidos" (`/[slug]/pedidos`). A ideia é ter UM único texto para cada
 * forma de pagamento — inclusive o vale-refeição, que precisa deixar claro que
 * a cobrança é presencial, na entrega.
 */

import {
  CARD_PAYMENT_METHOD,
  cardPaymentDetailLabel,
} from "@/lib/cardBrands";
import {
  MEAL_VOUCHER_PAYMENT_METHOD,
  mealVoucherPaymentLabel,
} from "@/lib/mealVouchers";
import { PIX_DIRECT_PAYMENT_METHOD } from "@/lib/pix/brcode";

/**
 * Formas de pagamento do LANÇAMENTO NO SALÃO (mesa e balcão).
 *
 * A cobrança acontece no próprio salão, então os rótulos do checkout
 * ("Pix na entrega", "Cartão na entrega") não se aplicam. Os códigos são
 * próprios (`*_salao`) para que painel, cupom térmico, WhatsApp e relatórios
 * exibam o texto correto sem precisar saber o canal do pedido.
 */
export const IN_STORE_PAYMENT_OPTIONS = [
  { value: "dinheiro", label: "Dinheiro" },
  { value: "pix_salao", label: "Pix (no salão)" },
  { value: "cartao_salao", label: "Cartão (maquininha)" },
  { value: "vale_salao", label: "Vale-Refeição (maquininha)" },
] as const;

/** Códigos aceitos em `orders.payment_method` para pedidos de mesa/balcão. */
export type InStorePaymentMethod =
  (typeof IN_STORE_PAYMENT_OPTIONS)[number]["value"];

/**
 * Normaliza a forma de pagamento do lançamento no salão.
 * Valores desconhecidos/ausentes caem em `dinheiro` (padrão do checkout).
 */
export function normalizeInStorePaymentMethod(
  value: unknown
): InStorePaymentMethod {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  const match = IN_STORE_PAYMENT_OPTIONS.find(
    (option) => option.value === raw
  );
  return match?.value ?? "dinheiro";
}

/** Rótulos base (cartão e vale-refeição dependem do que o cliente escolheu). */
export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  // `pix` = Pix pago NA ENTREGA (o checkout não abre QR Code; o cliente
  // transfere para a loja ao receber). O rótulo precisa dizer isso para não ser
  // confundido com o Pix Direto, que é pago antes da entrega.
  pix: "Pix na entrega",
  [CARD_PAYMENT_METHOD]: "Cartão na entrega",
  dinheiro: "Dinheiro",
  // Pix Direto: BR Code montado com a chave da própria loja, conferido por ela.
  [PIX_DIRECT_PAYMENT_METHOD]: "Pix Direto",
  // Forma legada (gateway/subconta) — mantida só para exibir pedidos antigos.
  pix_online: "PIX Online",
  [MEAL_VOUCHER_PAYMENT_METHOD]: "Vale-Refeição - na entrega",
  // Lançamento no salão (mesa/balcão): a cobrança é presencial, então os
  // rótulos não mencionam entrega. Ver `IN_STORE_PAYMENT_OPTIONS`.
  ...Object.fromEntries(
    IN_STORE_PAYMENT_OPTIONS.filter(
      (option) => option.value !== "dinheiro"
    ).map((option) => [option.value, option.label] as [string, string])
  ),
};

/**
 * Rótulo final da forma de pagamento.
 *
 * - Vale-refeição: inclui a bandeira escolhida ("Vale-Refeição (Alelo) - na
 *   entrega") para o entregador levar a maquininha correta;
 * - Cartão na entrega: inclui tipo e bandeira escolhidos ("Cartão na entrega
 *   (Crédito · Visa)") — informação que o entregador precisa conferir antes de
 *   passar o cartão;
 * - Demais formas: rótulo de `PAYMENT_METHOD_LABELS`;
 * - Valor desconhecido: devolve o próprio código (mesmo comportamento das
 *   telas antes deste helper);
 * - Vazio/ausente: string vazia (cada tela decide o fallback).
 */
export function paymentMethodLabel(
  paymentMethod: string | null | undefined,
  mealVoucher?: string | null,
  cardBrand?: string | null,
  cardType?: string | null
): string {
  const method = typeof paymentMethod === "string" ? paymentMethod.trim() : "";
  if (!method) return "";
  if (method === MEAL_VOUCHER_PAYMENT_METHOD) {
    return mealVoucherPaymentLabel(mealVoucher);
  }
  if (method === CARD_PAYMENT_METHOD) {
    const base = PAYMENT_METHOD_LABELS[CARD_PAYMENT_METHOD];
    const detail = cardPaymentDetailLabel(cardType, cardBrand);
    return detail ? `${base} (${detail})` : base;
  }
  return PAYMENT_METHOD_LABELS[method] ?? method;
}
