/**
 * Regras de cálculo do PDV de balcão (`/painel/pdv`).
 *
 * Módulo **puro** (sem `next/server`, sem Supabase): é importado tanto pelo
 * navegador — para mostrar total, troco e "falta" em tempo real — quanto pelas
 * rotas de API, que recalculam tudo no servidor e são a fonte da verdade.
 *
 * Cobre:
 *  - arredondamento monetário em centavos (`roundCurrency`);
 *  - desconto em R$ ou em % aplicado sobre o subtotal dos itens;
 *  - divisão de pagamento em várias formas (`IN_STORE_PAYMENT_OPTIONS`) com
 *    troco — que só pode sair em **dinheiro**, exatamente como na gaveta;
 *  - o canal de atendimento da venda (`counter` | `pickup` | `delivery` |
 *    `table`) e o tipo/bandeira do cartão de cada linha de pagamento;
 *  - a "senha" do balcão (número curto impresso no cupom);
 *  - o início do dia operacional, usado para numerar as senhas.
 */

import {
  normalizeInStorePaymentMethod,
  inStoreCardType,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import {
  CARD_BRAND_OPTIONS,
  normalizeCardBrandName,
  type CardType,
} from "@/lib/cardBrands";

/** Arredonda para centavos (evita `0.30000000000000004` em somas de preço). */
export function roundCurrency(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

/** Formata um valor em R$ ("R$ 12,90"). */
export function formatPdvCurrency(value: number): string {
  return (Number.isFinite(value) ? value : 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

/** Teto de sanidade dos valores digitados no PDV (R$ 1 milhão). */
export const MAX_PDV_AMOUNT = 1_000_000;

/**
 * Converte o texto digitado no PDV em R$ ("50", "50,00", "50.00", "R$ 1.234,56").
 *
 * O caixa digita no teclado numérico (vírgula), mas teclados de notebook
 * entregam ponto. Regra: **sem vírgula**, o último ponto com 1–2 casas é
 * separador DECIMAL ("50.00" = R$ 50,00) e com 3 casas é de MILHAR ("1.234" =
 * R$ 1.234,00); **com vírgula**, o ponto é sempre de milhar.
 *
 * Devolve 0 para vazio/inválido/negativo e nunca passa de `MAX_PDV_AMOUNT`.
 * Espelha o `readAmount` das rotas (mesmo teto e mesmo arredondamento).
 */
export function parsePdvMoneyInput(value: string): number {
  const cleaned = value.replace(/[^\d,.-]/g, "").trim();
  if (!cleaned) return 0;

  let normalized: string;
  if (cleaned.includes(",")) {
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else {
    const lastDot = cleaned.lastIndexOf(".");
    if (lastDot < 0) {
      normalized = cleaned;
    } else {
      const decimals = cleaned.length - lastDot - 1;
      normalized =
        decimals > 0 && decimals <= 2
          ? `${cleaned.slice(0, lastDot).replace(/\./g, "")}.${cleaned.slice(lastDot + 1)}`
          : cleaned.replace(/\./g, "");
    }
  }

  const raw = Number(normalized);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return roundCurrency(Math.min(raw, MAX_PDV_AMOUNT));
}

/** Tipo de desconto aceito no PDV. */
export type PdvDiscountType = "value" | "percent";

/** Desconto escolhido no caixa. */
export interface PdvDiscountInput {
  type: PdvDiscountType;
  /** Valor em R$ (tipo `value`) ou percentual de 0 a 100 (tipo `percent`). */
  value: number;
}

/** Normaliza o tipo de desconto vindo do navegador. */
export function normalizePdvDiscountType(value: unknown): PdvDiscountType {
  return typeof value === "string" && value.trim().toLowerCase() === "percent"
    ? "percent"
    : "value";
}

/**
 * Desconto em R$ a partir do subtotal.
 *
 * Nunca passa do subtotal (desconto de 100% zera a venda) e nunca é negativo.
 * Percentual é limitado a 0–100.
 */
export function computePdvDiscount(
  subtotal: number,
  type: PdvDiscountType,
  value: number
): number {
  const base = roundCurrency(Math.max(0, Number(subtotal) || 0));
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0 || base <= 0) return 0;

  if (type === "percent") {
    const percent = Math.min(100, raw);
    return roundCurrency(Math.min(base, (base * percent) / 100));
  }

  return roundCurrency(Math.min(base, raw));
}

/** Pagamento já saneado (forma válida + valor > 0). */
export interface PdvPaymentSplit {
  method: InStorePaymentMethod;
  /** Valor efetivamente alocado na venda (já limitado ao total). */
  amount: number;
  /**
   * Tipo do cartão (`credito`/`debito`) quando a forma é de cartão do salão.
   * `null` nas demais formas. Vai para `orders.card_type`, para o cupom e para o
   * movimento do caixa (`cash_register_movements.card_type`).
   */
  cardType: CardType | null;
  /**
   * Bandeira informada pelo operador (opcional — "Visa", "Mastercard"...).
   * `null` quando o cartão é passado sem bandeira cadastrada.
   */
  cardBrand: string | null;
}

/** Resultado do cálculo de pagamentos/troco de uma venda. */
export interface PdvPaymentPlan {
  /**
   * Valores por forma de pagamento, já limitados ao total da venda (o que entra
   * no resumo do caixa). Vazio quando a venda é cortesia (total R$ 0,00).
   */
  payments: PdvPaymentSplit[];
  /** Quanto o operador recebeu (soma do que foi digitado). */
  received: number;
  /** Troco a devolver (0 quando não há). */
  change: number;
  /**
   * Valor entregue em dinheiro ("troco para"). É o que vai em
   * `orders.change_for` e no cupom; `null` quando não há troco.
   */
  changeFor: number | null;
  /** Total recebido em dinheiro (base para validar o troco). */
  cashReceived: number;
  /** Forma predominante da venda (`orders.payment_method`). */
  primaryMethod: InStorePaymentMethod;
  /** Mensagem de erro de validação (`null` quando a venda pode fechar). */
  error: string | null;
}

/**
 * Calcula a alocação dos pagamentos e o troco de uma venda.
 *
 * Regras (as mesmas da gaveta):
 *  - cada linha tem uma forma de `IN_STORE_PAYMENT_OPTIONS` e um valor > 0;
 *  - a soma precisa cobrir o total — falta = erro com o quanto falta;
 *  - sobra só pode ser devolvida em **dinheiro**: sem pagamento em dinheiro (ou
 *    com troco maior que o dinheiro recebido) a venda é recusada;
 *  - os valores são alocados na ordem digitada, limitados ao total (assim um
 *    pagamento de R$ 50,00 em uma venda de R$ 43,90 registra R$ 43,90 e devolve
 *    R$ 6,10 de troco);
 *  - total R$ 0,00 (desconto de 100%) fecha sem pagamento e sem movimento.
 */
export function planPdvPayments(
  rawPayments: unknown,
  total: number
): PdvPaymentPlan {
  const grossTotal = roundCurrency(Math.max(0, Number(total) || 0));
  const empty: PdvPaymentPlan = {
    payments: [],
    received: 0,
    change: 0,
    changeFor: null,
    cashReceived: 0,
    primaryMethod: "dinheiro",
    error: null,
  };

  // Cortesia: nada a receber, nada a lançar no caixa.
  if (grossTotal <= 0) return empty;

  const rows = Array.isArray(rawPayments) ? rawPayments : [];
  const parsed: Array<{
    method: InStorePaymentMethod;
    amount: number;
    cardType: CardType | null;
    cardBrand: string | null;
  }> = [];

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const entry = row as {
      method?: unknown;
      amount?: unknown;
      card_brand?: unknown;
      cardBrand?: unknown;
    };
    const amount = roundCurrency(Number(entry.amount));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const method = normalizeInStorePaymentMethod(entry.method);
    const cardType = inStoreCardType(method);
    parsed.push({
      method,
      amount,
      cardType,
      // Bandeira só faz sentido no cartão; texto livre é normalizado para a
      // grafia do catálogo (`lib/cardBrands`) ou descartado.
      cardBrand: cardType
        ? normalizeCardBrandName(entry.card_brand ?? entry.cardBrand)
        : null,
    });
  }

  if (parsed.length === 0) {
    return {
      ...empty,
      error: "Informe o valor recebido para concluir a venda.",
    };
  }

  const received = roundCurrency(
    parsed.reduce((sum, row) => sum + row.amount, 0)
  );
  const cashReceived = roundCurrency(
    parsed
      .filter((row) => row.method === "dinheiro")
      .reduce((sum, row) => sum + row.amount, 0)
  );
  const change = roundCurrency(Math.max(0, received - grossTotal));

  if (received + 0.005 < grossTotal) {
    const missing = roundCurrency(grossTotal - received);
    return {
      ...empty,
      received,
      cashReceived,
      primaryMethod: parsed[0].method,
      error: `Faltam ${formatPdvCurrency(missing)} para fechar a venda.`,
    };
  }

  if (change > 0 && cashReceived <= 0) {
    return {
      ...empty,
      received,
      cashReceived,
      primaryMethod: parsed[0].method,
      error: "O troco só pode ser devolvido em dinheiro. Ajuste os valores.",
    };
  }

  if (change > cashReceived + 0.005) {
    return {
      ...empty,
      received,
      cashReceived,
      primaryMethod: parsed[0].method,
      error:
        "O troco não pode ser maior que o valor recebido em dinheiro. Ajuste os valores.",
    };
  }

  // Alocação na ordem digitada, limitada ao total da venda.
  const payments: PdvPaymentSplit[] = [];
  let remaining = grossTotal;
  for (const row of parsed) {
    if (remaining <= 0) break;
    const amount = roundCurrency(Math.min(row.amount, remaining));
    if (amount <= 0) continue;
    const existing = payments.find((item) => item.method === row.method);
    if (existing) {
      existing.amount = roundCurrency(existing.amount + amount);
      // Linhas iguais são somadas; a bandeira da primeira linha prevalece.
      if (!existing.cardBrand && row.cardBrand) {
        existing.cardBrand = row.cardBrand;
      }
    } else {
      payments.push({
        method: row.method,
        amount,
        cardType: row.cardType,
        cardBrand: row.cardBrand,
      });
    }
    remaining = roundCurrency(remaining - amount);
  }

  // Forma predominante = a de maior valor (desempate: a primeira digitada).
  const primaryMethod = parsed.reduce(
    (best, row) => (row.amount > best.amount ? row : best),
    parsed[0]
  ).method;

  return {
    payments,
    received,
    change,
    changeFor: change > 0 ? cashReceived : null,
    cashReceived,
    primaryMethod,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// Pagamento parcial (PDV): uma parcela por vez até zerar o saldo
// ---------------------------------------------------------------------------

/** Valor monetário vindo do navegador/banco (número ou texto "50,00"). */
function readPdvMoneyAmount(value: unknown): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return roundCurrency(Math.min(value, MAX_PDV_AMOUNT));
  }
  if (typeof value === "string") return parsePdvMoneyInput(value);
  return 0;
}

/** Resultado do cálculo de UMA parcela do pagamento parcial do PDV. */
export interface PdvPartialPaymentPlan {
  /** Valor efetivamente alocado na venda neste recebimento (0 quando inválido). */
  amount: number;
  /** `true` quando este recebimento zera o saldo restante. */
  settled: boolean;
  /** Forma de pagamento normalizada (`IN_STORE_PAYMENT_OPTIONS`). */
  method: InStorePaymentMethod;
  /** Dinheiro entregue (somente dinheiro; `null` nas demais formas/ausente). */
  cashReceived: number | null;
  /** Troco a devolver neste recebimento (0 quando não há). */
  change: number;
  /** Saldo que continua em aberto depois deste recebimento. */
  remainingAfter: number;
  /** Mensagem de validação (`null` quando a parcela pode ser registrada). */
  error: string | null;
}

/**
 * Valida e calcula UMA parcela do pagamento parcial do PDV.
 *
 * Mesmas regras no navegador (pré-visualização) e no servidor (fonte da
 * verdade em `POST /api/pdv/payments`):
 *  - o valor recebido agora precisa ser maior que zero e **nunca pode passar do
 *    saldo restante** (parcela maior que o saldo é recusada — troco só existe
 *    em dinheiro, via `cashReceived`, que é o dinheiro entregue pelo cliente);
 *  - em dinheiro, o dinheiro entregue precisa cobrir o valor da parcela e a
 *    sobra vira troco (`change`); nas demais formas `cashReceived` é ignorado;
 *  - valor a menos de R$ 0,005 do saldo quita a venda (evita sobrar R$ 0,01 que
 *    nunca mais seria cobrado).
 */
export function planPdvPartialPayment(
  raw: { amount?: unknown; method?: unknown; cashReceived?: unknown },
  remainingTotal: number
): PdvPartialPaymentPlan {
  const remaining = roundCurrency(Math.max(0, Number(remainingTotal) || 0));
  const method = normalizeInStorePaymentMethod(raw.method);
  const empty: PdvPartialPaymentPlan = {
    amount: 0,
    settled: false,
    method,
    cashReceived: null,
    change: 0,
    remainingAfter: remaining,
    error: null,
  };

  if (remaining <= 0) {
    return { ...empty, error: "Esta venda já está totalmente recebida." };
  }

  const amount = readPdvMoneyAmount(raw.amount);
  if (amount <= 0) {
    return { ...empty, error: "Informe um valor a receber agora maior que zero." };
  }
  if (amount > remaining + 0.005) {
    return {
      ...empty,
      error: `O valor a receber agora (${formatPdvCurrency(amount)}) excede o restante (${formatPdvCurrency(remaining)}).`,
    };
  }

  // Tolerância de centavos: um valor a 0,005 do saldo quita a venda.
  const applied = amount >= remaining - 0.005 ? remaining : amount;

  const cashReceived =
    method === "dinheiro" ? readPdvMoneyAmount(raw.cashReceived) || null : null;
  if (cashReceived !== null && cashReceived + 0.005 < applied) {
    return {
      ...empty,
      amount: applied,
      cashReceived,
      error: "O dinheiro entregue é menor que o valor a receber agora.",
    };
  }

  const change =
    cashReceived !== null ? roundCurrency(Math.max(0, cashReceived - applied)) : 0;
  const remainingAfter = roundCurrency(Math.max(0, remaining - applied));

  return {
    amount: applied,
    settled: remainingAfter <= 0.005,
    method,
    cashReceived,
    change,
    remainingAfter: remainingAfter <= 0.005 ? 0 : remainingAfter,
    error: null,
  };
}

/** Senha do balcão com 3 dígitos ("007"). */
export function formatPdvSenha(sequence: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sequence) ? sequence : 0));
  return String(safe).padStart(3, "0");
}

/**
 * Início do dia operacional da loja (meia-noite local) em ISO/UTC.
 *
 * Usado para numerar a senha do balcão: a contagem reinicia todo dia e não
 * depende de configuração de fuso no banco (o Postgres roda em UTC).
 */
export function startOfStoreDayIso(now: Date = new Date()): string {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

// ---------------------------------------------------------------------------
// Canal de atendimento
// ---------------------------------------------------------------------------

/**
 * Canal escolhido pelo operador no PDV.
 *
 * Os códigos são os mesmos de `orders.service_channel` (migração
 * 20261202000001) para que a venda caia direto na coluna certa do pedido.
 */
export type PdvServiceChannel = "counter" | "pickup" | "delivery" | "table";

/** Opção do seletor de canal (rótulo + texto de apoio). */
export interface PdvServiceChannelOption {
  value: PdvServiceChannel;
  label: string;
  /** Texto curto de apoio exibido embaixo do seletor. */
  description: string;
}

/** Canais disponíveis no PDV, na ordem exibida na tela. */
export const PDV_SERVICE_CHANNEL_OPTIONS: readonly PdvServiceChannelOption[] = [
  {
    value: "counter",
    label: "Balcão",
    description:
      "Cliente está na loja: consome no local ou leva. Sem endereço e sem taxa.",
  },
  {
    value: "pickup",
    label: "Retirada",
    description:
      "Pedido por telefone/WhatsApp para buscar na loja. Sem taxa de entrega.",
  },
  {
    value: "delivery",
    label: "Delivery",
    description:
      "Entrega no endereço do cliente: exige nome, telefone e endereço; pode cobrar taxa.",
  },
  {
    value: "table",
    label: "Mesa",
    description:
      "Lança na comanda da mesa. O pagamento pode ficar para o fechamento da conta.",
  },
];

/**
 * Normaliza o canal vindo do navegador/banco.
 * Qualquer valor desconhecido (ou pedidos antigos sem a coluna) cai em
 * `counter` — o comportamento histórico do PDV de balcão.
 */
export function normalizePdvServiceChannel(value: unknown): PdvServiceChannel {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  const match = PDV_SERVICE_CHANNEL_OPTIONS.find(
    (option) => option.value === raw
  );
  return match?.value ?? "counter";
}

/** Rótulo do canal (cupom, histórico e cards). */
export function pdvServiceChannelLabel(value: unknown): string {
  const channel = normalizePdvServiceChannel(value);
  return (
    PDV_SERVICE_CHANNEL_OPTIONS.find((option) => option.value === channel)
      ?.label ?? "Balcão"
  );
}

/** `true` quando o canal exige endereço de entrega (só Delivery). */
export function pdvChannelRequiresAddress(channel: PdvServiceChannel): boolean {
  return channel === "delivery";
}

/**
 * Modalidade logística gravada em `orders.delivery_type`.
 *
 * Só o Delivery é `entrega`; balcão, retirada e mesa/balcão são `retirada`
 * (sem taxa e sem endereço), o que mantém checkout, WhatsApp e rastreio
 * intactos — mesma regra da migração 20261202000001.
 */
export function pdvChannelDeliveryType(
  channel: PdvServiceChannel
): "entrega" | "retirada" {
  return channel === "delivery" ? "entrega" : "retirada";
}

// ---------------------------------------------------------------------------
// Cartão (tipo + bandeira)
// ---------------------------------------------------------------------------

/** Valor do seletor de bandeira para "não informar". */
export const PDV_CARD_BRAND_NONE = "";

/** Valor do seletor de bandeira para "Outra…" (libera o campo livre). */
export const PDV_CARD_BRAND_OTHER = "__outra";

/**
 * Bandeiras oferecidas no PDV (catálogo compartilhado de `lib/cardBrands`,
 * o mesmo do checkout público), mais as opções "não informar" e "Outra…".
 */
export const PDV_CARD_BRAND_OPTIONS = CARD_BRAND_OPTIONS;

/**
 * Bandeira efetiva a gravar: a escolhida no seletor ou, em "Outra…", o texto
 * digitado pelo operador — sempre normalizado pela grafia do catálogo.
 * Devolve `null` quando nada foi informado (opcional no salão).
 */
export function resolvePdvCardBrand(
  selectedOption: string,
  customBrand: string
): string | null {
  const raw = selectedOption === PDV_CARD_BRAND_OTHER ? customBrand : selectedOption;
  return normalizeCardBrandName(raw);
}

// ---------------------------------------------------------------------------
// Dinheiro (valor recebido, troco e cédulas rápidas)
// ---------------------------------------------------------------------------

/**
 * Cédulas sugeridas nos botões rápidos do pagamento em dinheiro.
 *
 * O operador toca na nota que o cliente entregou e o valor recebido é
 * preenchido na hora — o troco aparece em seguida. Valores acima do total da
 * venda continuam válidos (geram troco).
 */
export const PDV_CASH_QUICK_AMOUNTS: readonly number[] = [10, 20, 50, 100];

/**
 * Valor em R$ pronto para o `<input inputMode="decimal">` do PDV ("43,90").
 * Complementa `parsePdvMoneyInput`, que faz o caminho inverso.
 */
export function formatPdvMoneyInput(value: number): string {
  const safe = roundCurrency(Math.max(0, Number(value) || 0));
  return safe.toFixed(2).replace(".", ",");
}

// ---------------------------------------------------------------------------
// Endereço de entrega
// ---------------------------------------------------------------------------

/**
 * Endereço de entrega digitado no PDV.
 *
 * As chaves são as mesmas gravadas em `orders.customer_address` pelo checkout
 * público (e lidas por `/api/pdv/checkout`), então o cupom e o rastreio mostram
 * o mesmo texto independentemente de quem lançou o pedido.
 */
export interface PdvAddressInput {
  street?: string | null;
  number?: string | null;
  neighborhood?: string | null;
  complement?: string | null;
  reference?: string | null;
  city?: string | null;
  state?: string | null;
  zip_code?: string | null;
}

/** Endereço de entrega em branco (estado inicial do formulário do PDV). */
export function emptyPdvAddress(): Required<PdvAddressInput> {
  return {
    street: "",
    number: "",
    neighborhood: "",
    complement: "",
    reference: "",
    city: "",
    state: "",
    zip_code: "",
  };
}

/** Texto limpo de um campo do endereço (trim + espaços repetidos). */
function addressPart(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

/**
 * Endereço em UMA linha para cupom, conferência e resumo na tela.
 *
 * Formato: `Rua X, 123 - Centro (apto 2) · Ref.: portão azul · Cidade/UF · CEP
 * 12345-000`. Campos vazios são omitidos; endereço sem nada devolve "".
 * `true`/`false` é decidido por `isPdvAddressComplete`.
 */
export function formatPdvAddress(
  address: PdvAddressInput | null | undefined
): string {
  if (!address) return "";

  const street = addressPart(address.street);
  const number = addressPart(address.number);
  const neighborhood = addressPart(address.neighborhood);
  const complement = addressPart(address.complement);
  const reference = addressPart(address.reference);
  const city = addressPart(address.city);
  const state = addressPart(address.state);
  const zip = addressPart(address.zip_code);

  const parts: string[] = [];
  if (street) parts.push(number ? `${street}, ${number}` : street);
  const district = [neighborhood, complement ? `(${complement})` : ""]
    .filter(Boolean)
    .join(" ");
  if (district) parts.push(district);
  if (reference) parts.push(`Ref.: ${reference}`);
  if (city) parts.push(state ? `${city}/${state}` : city);
  if (zip) parts.push(`CEP ${zip}`);

  return parts.join(" · ");
}

/**
 * `true` quando o endereço tem o mínimo para a entrega (rua, número e bairro).
 * Mesma regra aplicada por `POST /api/pdv/checkout`.
 */
export function isPdvAddressComplete(
  address: PdvAddressInput | null | undefined
): boolean {
  if (!address) return false;
  return Boolean(
    addressPart(address.street) &&
      addressPart(address.number) &&
      addressPart(address.neighborhood)
  );
}
