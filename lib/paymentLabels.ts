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
  type CardType,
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
 *
 * O cartão é dividido por TIPO (`credito_salao` / `debito_salao`): o resumo do
 * caixa, o cupom e os relatórios precisam saber se a maquininha passou crédito
 * ou débito — a bandeira é opcional e vai em `cardBrand`/`orders.card_brand`.
 */
export const IN_STORE_PAYMENT_OPTIONS = [
  { value: "dinheiro", label: "Dinheiro" },
  { value: "pix_salao", label: "Pix (no salão)" },
  { value: "credito_salao", label: "Cartão de Crédito" },
  { value: "debito_salao", label: "Cartão de Débito" },
  { value: "vale_salao", label: "Vale-Refeição (maquininha)" },
] as const;

/** Códigos aceitos em `orders.payment_method` para pedidos de mesa/balcão. */
export type InStorePaymentMethod =
  (typeof IN_STORE_PAYMENT_OPTIONS)[number]["value"];

/**
 * Código LEGADO do cartão do salão (antes da separação crédito/débito).
 *
 * Não aparece mais nos seletores, mas continua gravado em pedidos e movimentos
 * de caixa antigos — por isso é normalizado (nunca pode cair em `dinheiro`, o
 * que inflaria o dinheiro esperado na gaveta).
 */
export const LEGACY_IN_STORE_CARD_METHOD = "cartao_salao";

/** Formas de cartão do salão (crédito e débito). */
export const IN_STORE_CARD_METHODS = [
  "credito_salao",
  "debito_salao",
] as const;

/**
 * Tipo do cartão (`credito`/`debito`) a partir da forma de pagamento.
 * `null` quando a forma não é de cartão do salão.
 */
export function inStoreCardType(method: unknown): CardType | null {
  const raw = typeof method === "string" ? method.trim().toLowerCase() : "";
  if (raw === "credito_salao" || raw === LEGACY_IN_STORE_CARD_METHOD) {
    return "credito";
  }
  if (raw === "debito_salao") return "debito";
  return null;
}

/**
 * Normaliza a forma de pagamento do lançamento no salão.
 *
 * Valores desconhecidos/ausentes caem em `dinheiro` (padrão do checkout), mas o
 * código legado do cartão (`cartao_salao`) é convertido em `credito_salao`:
 * transformá-lo em dinheiro somaria cartão ao dinheiro esperado na gaveta.
 */
export function normalizeInStorePaymentMethod(
  value: unknown
): InStorePaymentMethod {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === LEGACY_IN_STORE_CARD_METHOD) return "credito_salao";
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
  // Forma legada do cartão do salão (antes da separação crédito/débito) —
  // mantida só para exibir pedidos e movimentos de caixa antigos.
  [LEGACY_IN_STORE_CARD_METHOD]: "Cartão (maquininha)",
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
  // Cartão do salão (crédito/débito + bandeira opcional): o operador e o cupom
  // precisam saber qual maquininha passou — "Cartão de Crédito (Visa)".
  if (inStoreCardType(method)) {
    const base = PAYMENT_METHOD_LABELS[method] ?? method;
    const detail = cardPaymentDetailLabel(cardType ?? inStoreCardType(method), cardBrand);
    return detail ? `${base} (${detail})` : base;
  }
  return PAYMENT_METHOD_LABELS[method] ?? method;
}
