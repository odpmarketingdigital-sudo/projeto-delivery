/**
 * Taxa de retorno no pagamento na entrega (cartão na maquininha e dinheiro).
 *
 * O entregador (próprio ou do sistema de entregas/parceiro externo) recebe o
 * pagamento no ato da entrega e precisa **devolver à loja** o que levou:
 *  - cartão/vale na maquininha → "Retornar maquininha";
 *  - dinheiro → "Retornar dinheiro" (o valor recebido + eventual troco).
 *
 * Quando a loja liga a cobrança (`establishments.return_fee_enabled`), o
 * checkout soma `return_fee_amount` ao total do pedido, mas SOMENTE em pedidos
 * de ENTREGA cuja forma de pagamento esteja marcada
 * (`return_fee_apply_card` / `return_fee_apply_cash`) e cuja rota logística
 * esteja no escopo configurado (`return_fee_own_delivery` para entregador
 * próprio, `return_fee_partner_delivery` quando o pedido é enviado ao sistema de
 * entregas/parceiro externo).
 *
 * Pagamentos online/antecipados (Pix Direto, PIX Online), Pix na entrega,
 * retirada no balcão e mesa não recebem a taxa.
 *
 * Módulo **puro** (sem banco/rede), compartilhado entre servidor (`POST
 * /api/orders`, `/api/menu`, impressão, webhook) e navegador (checkout, painel).
 */

import { CARD_PAYMENT_METHOD } from "@/lib/cardBrands";
import { MEAL_VOUCHER_PAYMENT_METHOD } from "@/lib/mealVouchers";
import { normalizeOrderDeliveryType } from "@/lib/orderStatus";

/** Rótulo exibido no resumo do pedido (checkout, painel, cupom, WhatsApp). */
export const RETURN_FEE_LABEL = "Taxa de retorno (pagamento na entrega)";

/** Teto da taxa configurada no painel (R$ 1.000,00). */
export const RETURN_FEE_MAX_AMOUNT = 1000;

/** Forma de pagamento cujo dinheiro precisa voltar para a loja. */
export const RETURN_FEE_CASH_PAYMENT_METHOD = "dinheiro";

/**
 * Formas de pagamento com maquininha na entrega: cartão (crédito/débito) e
 * vale-refeição/alimentação — as duas exigem que o entregador leve e devolva a
 * maquininha.
 */
export const RETURN_FEE_POS_PAYMENT_METHODS = [
  CARD_PAYMENT_METHOD,
  MEAL_VOUCHER_PAYMENT_METHOD,
] as const;

/** Grupo de pagamento usado pelos checkboxes do painel. */
export type ReturnFeePaymentGroup = "card" | "cash";

/**
 * Motivo pelo qual o entregador precisa devolver dinheiro à loja:
 *  - `return_fee`: a taxa de retorno foi cobrada em dinheiro;
 *  - `payment_on_delivery`: apenas o valor do pedido pago em dinheiro.
 */
export type CashReturnReason = "return_fee" | "payment_on_delivery";

/** Configuração da loja (espelha as colunas `establishments.return_fee_*`). */
export interface ReturnFeeSettings {
  /** Interruptor "Cobrar taxa de retorno no pagamento na entrega". */
  enabled: boolean;
  /** Valor fixo em R$ cobrado uma vez por pedido. */
  amount: number;
  /** Aplica em cartão na entrega (maquininha) — inclui vale-refeição. */
  applyCard: boolean;
  /** Aplica em dinheiro na entrega (devolução do valor ao estabelecimento). */
  applyCash: boolean;
  /** Escopo: entregador próprio da loja. */
  ownDelivery: boolean;
  /** Escopo: pedido enviado ao sistema de entregas / parceiro externo. */
  partnerDelivery: boolean;
}

/** Padrão de uma loja que nunca configurou a taxa (bases legadas). */
export const DEFAULT_RETURN_FEE_SETTINGS: ReturnFeeSettings = {
  enabled: false,
  amount: 0,
  applyCard: true,
  applyCash: true,
  ownDelivery: true,
  partnerDelivery: true,
};

/** Número finito (aceita string numérica vinda do banco/formulário). */
function toNumber(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim().replace(",", "."))
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/** Dinheiro arredondado em centavos e limitado ao teto da taxa. */
function clampAmount(value: unknown): number {
  const parsed = toNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  return Math.min(RETURN_FEE_MAX_AMOUNT, Math.round(parsed * 100) / 100);
}

/** Booleano com padrão (coluna ausente em base legada = padrão). */
function readBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  return fallback;
}

/**
 * Normaliza a configuração da taxa a partir de uma linha de `establishments`
 * (ou do `StorefrontInfo` de `/api/menu`). Bases legadas sem as colunas caem no
 * padrão desligado (`DEFAULT_RETURN_FEE_SETTINGS`).
 */
export function normalizeReturnFeeSettings(source: unknown): ReturnFeeSettings {
  if (!source || typeof source !== "object") {
    return { ...DEFAULT_RETURN_FEE_SETTINGS };
  }
  const row = source as Record<string, unknown>;
  return {
    enabled: row.return_fee_enabled === true,
    amount: clampAmount(row.return_fee_amount),
    applyCard: readBoolean(row.return_fee_apply_card, true),
    applyCash: readBoolean(row.return_fee_apply_cash, true),
    ownDelivery: readBoolean(row.return_fee_own_delivery, true),
    partnerDelivery: readBoolean(row.return_fee_partner_delivery, true),
  };
}

/** Grupo de pagamento que sofre a taxa (`null` = forma não elegível). */
export function returnFeePaymentGroup(
  method: string | null | undefined
): ReturnFeePaymentGroup | null {
  const normalized = (method ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === RETURN_FEE_CASH_PAYMENT_METHOD) return "cash";
  const posMethods: ReadonlyArray<string> = RETURN_FEE_POS_PAYMENT_METHODS;
  if (posMethods.includes(normalized)) return "card";
  return null;
}

/** Entrada do cálculo da taxa (mesma função no servidor e no checkout). */
export interface ReturnFeeQuoteInput {
  settings?: ReturnFeeSettings | null;
  /** Modalidade do pedido (`entrega` | `retirada`). */
  orderType?: string | null;
  /** `orders.payment_method` escolhido no checkout. */
  paymentMethod?: string | null;
  /**
   * `true` quando a loja envia o pedido ao sistema de entregas/parceiro externo
   * (webhook ativo ou Open Delivery ativo). `false` = entregador próprio.
   */
  partnerDeliveryActive?: boolean;
  /** Canal de atendimento (`table`/`counter` nunca geram entrega). */
  serviceChannel?: string | null;
}

/** Resultado do cálculo: valor da taxa + o que precisa voltar para a loja. */
export interface ReturnFeeQuote {
  /** Taxa efetivamente cobrada (R$). `0` = não se aplica. */
  amount: number;
  /** `true` quando o entregador leva a maquininha e precisa devolvê-la. */
  requiresPosTerminal: boolean;
  /** `true` quando o entregador recebe dinheiro e precisa devolvê-lo à loja. */
  requiresCashReturn: boolean;
  /** Motivo do retorno em dinheiro (`null` quando não há retorno em dinheiro). */
  cashReturnReason: CashReturnReason | null;
}

/** Resultado neutro (pedido sem taxa de retorno). */
export const EMPTY_RETURN_FEE_QUOTE: ReturnFeeQuote = {
  amount: 0,
  requiresPosTerminal: false,
  requiresCashReturn: false,
  cashReturnReason: null,
};

/**
 * Calcula a taxa de retorno e as obrigações de retorno do entregador.
 *
 * Regras (aplicadas no servidor — o navegador só espelha a mesma conta):
 *  1. a loja precisa ter ligado o interruptor;
 *  2. somente pedidos de ENTREGA e fora dos canais de mesa/balcão;
 *  3. forma de pagamento marcada no painel (cartão/vale ou dinheiro);
 *  4. escopo compatível com a rota logística do pedido.
 */
export function computeReturnFee(input: ReturnFeeQuoteInput): ReturnFeeQuote {
  const settings = input.settings ?? null;
  if (!settings || settings.enabled !== true) {
    return { ...EMPTY_RETURN_FEE_QUOTE };
  }

  // Retirada no balcão e mesa não têm entregador: nada a retornar/cobrar.
  const orderType = normalizeOrderDeliveryType(input.orderType) ?? "entrega";
  if (orderType !== "entrega") return { ...EMPTY_RETURN_FEE_QUOTE };
  const channel = (input.serviceChannel ?? "").trim().toLowerCase();
  if (channel === "table" || channel === "counter") {
    return { ...EMPTY_RETURN_FEE_QUOTE };
  }

  // Pagamento online/antecipado e Pix na entrega ficam fora da taxa.
  const group = returnFeePaymentGroup(input.paymentMethod);
  if (!group) return { ...EMPTY_RETURN_FEE_QUOTE };
  if (group === "card" && !settings.applyCard) {
    return { ...EMPTY_RETURN_FEE_QUOTE };
  }
  if (group === "cash" && !settings.applyCash) {
    return { ...EMPTY_RETURN_FEE_QUOTE };
  }

  // Escopo: entregador próprio × sistema de entregas/parceiro externo.
  const partnerDelivery = input.partnerDeliveryActive === true;
  const scopeEnabled = partnerDelivery
    ? settings.partnerDelivery
    : settings.ownDelivery;
  if (!scopeEnabled) return { ...EMPTY_RETURN_FEE_QUOTE };

  const amount = clampAmount(settings.amount);
  const isCard = group === "card";
  return {
    amount,
    requiresPosTerminal: isCard,
    requiresCashReturn: !isCard,
    cashReturnReason: isCard
      ? null
      : amount > 0
        ? "return_fee"
        : "payment_on_delivery",
  };
}

/**
 * `true` quando a taxa está configurada de forma cobrável (interruptor ligado,
 * valor > 0, ao menos uma forma e ao menos um escopo marcados). Usado pelo
 * painel e por `/api/menu` para não exibir uma taxa que nunca será cobrada.
 */
export function isReturnFeeConfigured(
  settings: ReturnFeeSettings | null | undefined
): boolean {
  if (!settings || settings.enabled !== true) return false;
  if (clampAmount(settings.amount) <= 0) return false;
  if (!settings.applyCard && !settings.applyCash) return false;
  return settings.ownDelivery || settings.partnerDelivery;
}

/** Valor monetário no padrão brasileiro (`R$ 5,00`). */
function formatReturnFeeCurrency(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `R$ ${safe.toFixed(2).replace(".", ",")}`;
}

/**
 * Linhas de instrução para a comanda/cupom, o alerta do entregador e o resumo
 * no WhatsApp — o que precisa voltar para a loja.
 */
export function returnInstructionLines(input: {
  requiresPosTerminal?: boolean | null;
  requiresCashReturn?: boolean | null;
  changeFor?: number | null;
}): string[] {
  const lines: string[] = [];
  if (input.requiresPosTerminal === true) {
    lines.push("Retornar maquininha");
  }
  if (input.requiresCashReturn === true) {
    const change = toNumber(input.changeFor);
    lines.push(
      change != null && change > 0
        ? `Retornar dinheiro (troco para ${formatReturnFeeCurrency(change)})`
        : "Retornar dinheiro"
    );
  }
  return lines;
}

/** Instrução textual (caixa alta) quando o entregador precisa levar a maquininha. */
export const POS_TERMINAL_DELIVERY_INSTRUCTION =
  "LEVAR MAQUININHA DE CARTÃO (e retornar à loja)";

/** Instrução textual (caixa alta) quando o entregador recebe dinheiro na porta. */
export const CASH_RETURN_DELIVERY_INSTRUCTION =
  "PAGAMENTO EM DINHEIRO — retornar valor à loja";

/**
 * Instruções textuais de retorno para o **entregador / sistema de entregas
 * parceiro** — texto pronto para leitura humana, enviado no webhook de pedidos
 * (`order.delivery_instructions`) e nas `observations` do Open Delivery:
 *
 *  - maquininha → `"LEVAR MAQUININHA DE CARTÃO (e retornar à loja)"`;
 *  - dinheiro → `"PAGAMENTO EM DINHEIRO — retornar valor à loja"` (+ troco,
 *    quando o cliente informou: `"(troco para R$ 50,00)"`).
 *
 * Lista vazia quando o pedido não tem nada a devolver à loja.
 */
export function returnDeliveryInstructions(input: {
  requiresPosTerminal?: boolean | null;
  requiresCashReturn?: boolean | null;
  changeFor?: number | null;
}): string[] {
  const lines: string[] = [];
  if (input.requiresPosTerminal === true) {
    lines.push(POS_TERMINAL_DELIVERY_INSTRUCTION);
  }
  if (input.requiresCashReturn === true) {
    const change = toNumber(input.changeFor);
    lines.push(
      change != null && change > 0
        ? `${CASH_RETURN_DELIVERY_INSTRUCTION} (troco para ${formatReturnFeeCurrency(change)})`
        : CASH_RETURN_DELIVERY_INSTRUCTION
    );
  }
  return lines;
}

/**
 * Linha da taxa para observações do pedido/cupom:
 * `"Taxa de retorno (pagamento na entrega): R$ 5,00"` (`null` quando 0).
 */
export function returnFeeNote(amount: number | null | undefined): string | null {
  const value = clampAmount(amount);
  if (value <= 0) return null;
  return `${RETURN_FEE_LABEL}: ${formatReturnFeeCurrency(value)}`;
}

/** Rótulo legível do motivo do retorno em dinheiro. */
export function cashReturnReasonLabel(
  reason: CashReturnReason | string | null | undefined
): string | null {
  const normalized = typeof reason === "string" ? reason.trim() : "";
  if (!normalized) return null;
  if (normalized === "return_fee") return RETURN_FEE_LABEL;
  if (normalized === "payment_on_delivery") {
    return "Pagamento em dinheiro na entrega";
  }
  return null;
}

/** Motivo normalizado (`return_fee` | `payment_on_delivery` | null). */
export function normalizeCashReturnReason(
  reason: unknown
): CashReturnReason | null {
  const normalized =
    typeof reason === "string" ? reason.trim().toLowerCase() : "";
  if (normalized === "return_fee" || normalized === "payment_on_delivery") {
    return normalized;
  }
  return null;
}
