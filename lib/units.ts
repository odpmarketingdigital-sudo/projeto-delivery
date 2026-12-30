/**
 * Unidades de medida de produto (migração 20261227000001).
 *
 * - `un` → unidade (padrão histórico): quantidade SEMPRE inteira e preço por
 *   unidade;
 * - `kg`, `g`, `l`, `ml` → peso/volume: quantidade DECIMAL (até 3 casas, a
 *   mesma precisão do `numeric(12,3)` de `table_session_payments.quantity`) e
 *   `price`/`unit_price` cobrados **por unidade de medida** (ex.: `price = 69.9`
 *   com `unit_type = "kg"` significa R$ 69,90 por quilo).
 *
 * Regra única de preço (carrinho, checkout, mesa, PDV, impressão, integrações):
 *
 *     line_total = roundCurrency(unit_price * quantity)
 *
 * `unit_price` continua sendo o valor POR unidade de medida (base + adicionais
 * do item), então tudo o que já soma `line_total` segue funcionando.
 *
 * Compatibilidade: produto/pedido sem `unit_type` é tratado como `un` — a
 * validação, a formatação (`2x`) e todos os totais ficam idênticos ao que era
 * antes da migração.
 *
 * Módulo **puro** (sem Node/Supabase): é importado por componentes client, pelas
 * rotas de API e pelos geradores de impressão/integração.
 */

import { roundCurrency } from "@/lib/pdv";

/** Unidades aceitas em `products.unit_type` / `orders.items[].unit_type`. */
export type ProductUnit = "un" | "kg" | "g" | "l" | "ml";

/** Ordem exibida nos seletores do painel. */
export const PRODUCT_UNITS: readonly ProductUnit[] = [
  "un",
  "kg",
  "g",
  "l",
  "ml",
];

/** Unidade padrão (produtos antigos e default da coluna). */
export const DEFAULT_PRODUCT_UNIT: ProductUnit = "un";

/**
 * Sigla curta de cada unidade (sufixo de preço "R$ 69,90 / kg", badges,
 * comandas, cupom e mensagens de validação).
 */
export const PRODUCT_UNIT_LABELS: Record<ProductUnit, string> = {
  un: "un",
  kg: "kg",
  g: "g",
  l: "l",
  ml: "ml",
};

/**
 * Rótulo completo de cada unidade, usado apenas nos seletores do painel
 * (`<select>` de "Unidade de medida" no cadastro/edição de produto).
 *
 * O nome por extenso evita a ambiguidade das siglas (ex.: `g` x `mg`, `l` x
 * `ml`). O valor salvo no banco continua sendo a sigla (`un`, `kg`, `g`, `l`,
 * `ml`) — em litro o `L` maiúsculo é só exibição.
 */
export const PRODUCT_UNIT_FULL_LABELS: Record<ProductUnit, string> = {
  un: "Unidade (un)",
  kg: "Quilograma (kg)",
  g: "Grama (g)",
  l: "Litro (L)",
  ml: "Mililitro (ml)",
};

/** Casas decimais da quantidade (mesma precisão de `numeric(12,3)`). */
export const QUANTITY_DECIMALS = 3;

const QUANTITY_FACTOR = 10 ** QUANTITY_DECIMALS;

/**
 * Normaliza o valor vindo do banco/API (`"kg"`, `" KG "`, `null`, `undefined`)
 * para uma unidade válida. Qualquer valor desconhecido cai para `un`.
 */
export function normalizeProductUnit(value: unknown): ProductUnit {
  if (typeof value !== "string") return DEFAULT_PRODUCT_UNIT;
  const normalized = value.trim().toLowerCase();
  return (PRODUCT_UNITS as readonly string[]).includes(normalized)
    ? (normalized as ProductUnit)
    : DEFAULT_PRODUCT_UNIT;
}

/**
 * Lê `unit_type` de um payload de API.
 *
 * - ausente/vazio → `un` (compatibilidade com payloads antigos);
 * - valor desconhecido → `null` (a rota responde 400).
 */
export function readProductUnit(value: unknown): ProductUnit | null {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_PRODUCT_UNIT;
  }
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return (PRODUCT_UNITS as readonly string[]).includes(normalized)
    ? (normalized as ProductUnit)
    : null;
}

/** `true` quando a quantidade é decimal (peso/volume). */
export function isWeightedUnit(unit: ProductUnit): boolean {
  return unit !== "un";
}

/**
 * Sufixo do preço unitário (`""` para `un`, `" / kg"` para peso/volume).
 * Usado em "R$ 69,90 / kg" para deixar claro que o valor é por quilo.
 */
export function unitPriceSuffix(unit: ProductUnit): string {
  return isWeightedUnit(unit) ? ` / ${PRODUCT_UNIT_LABELS[unit]}` : "";
}

/** Formata o preço unitário com o sufixo da unidade ("R$ 69,90 / kg"). */
export function formatUnitPrice(price: number, unit: ProductUnit): string {
  const value = Number.isFinite(price) ? price : 0;
  return `R$ ${value.toFixed(2).replace(".", ",")}${unitPriceSuffix(unit)}`;
}

/**
 * Teto de sanidade da quantidade por linha.
 *
 * `un` mantém o limite histórico de 99; `kg`/`l` aceitam até 99 (medida
 * "grande"); `g`/`ml` até 9999 (equivalente a ~10 kg / ~10 l).
 */
export function maxQuantityFor(unit: ProductUnit): number {
  if (unit === "g" || unit === "ml") return 9999;
  return 99;
}

/** Incremento dos botões +/- do carrinho/comanda em cada unidade. */
export function quantityStep(unit: ProductUnit): number {
  if (unit === "kg" || unit === "l") return 0.1;
  return 1;
}

/** Menor quantidade aceita pela validação. */
export function minQuantityFor(unit: ProductUnit): number {
  return isWeightedUnit(unit) ? quantityStep(unit) : 1;
}

/**
 * Valida e arredonda uma quantidade para a precisão da coluna.
 *
 * Devolve `null` quando: não é número, é `<= 0`, passa do teto da unidade, ou
 * (para `un`) não é inteiro. Aceita string com vírgula (`"1,5"`).
 */
export function normalizeQuantity(
  value: unknown,
  unit: ProductUnit
): number | null {
  const numeric =
    typeof value === "string"
      ? Number(value.trim().replace(",", "."))
      : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  if (unit === "un" && !Number.isInteger(numeric)) return null;

  const rounded = Math.round(numeric * QUANTITY_FACTOR) / QUANTITY_FACTOR;
  if (rounded <= 0 || rounded > maxQuantityFor(unit)) return null;
  return rounded;
}

/** Quantidade formatada para exibição (`2` ou `1,5`), sem a unidade. */
export function formatQuantity(value: number, unit: ProductUnit): string {
  const normalized = normalizeQuantity(value, unit) ?? 0;
  if (unit === "un") return String(normalized);
  return normalized
    .toFixed(QUANTITY_DECIMALS)
    .replace(/\.?0+$/, "")
    .replace(".", ",");
}

/**
 * Rótulo curto usado nas listas ("2x Calabresa" continua igual; itens pesados
 * viram "1,5 kg Calabresa").
 */
export function formatQuantityLabel(
  quantity: number,
  unit: ProductUnit
): string {
  if (unit === "un") return `${formatQuantity(quantity, unit)}x`;
  return `${formatQuantity(quantity, unit)} ${PRODUCT_UNIT_LABELS[unit]}`;
}

/** Total da linha: `roundCurrency(unit_price * quantity)`. */
export function lineTotalOf(unitPrice: number, quantity: number): number {
  return roundCurrency((Number(unitPrice) || 0) * (Number(quantity) || 0));
}

/**
 * Aplica um passo de +/- respeitando a granularidade e os limites da unidade.
 * Usado pelos steppers do carrinho, mesa e PDV.
 */
export function stepQuantity(
  value: number,
  delta: 1 | -1,
  unit: ProductUnit
): number {
  const step = quantityStep(unit);
  const min = minQuantityFor(unit);
  const current = Number.isFinite(value) && value > 0 ? value : min;
  const next =
    Math.round((current + delta * step) * QUANTITY_FACTOR) / QUANTITY_FACTOR;
  if (!Number.isFinite(next)) return min;
  return Math.min(maxQuantityFor(unit), Math.max(min, next));
}

/**
 * Quantos "itens" a linha representa nos contadores agregados (badge da sacola,
 * resumo do pedido). Peso/volume conta como 1 item para não exibir "3,5 itens".
 */
export function countAsItems(quantity: number, unit: ProductUnit): number {
  if (unit === "un") return Math.max(0, Math.round(Number(quantity) || 0));
  return quantity > 0 ? 1 : 0;
}

/**
 * Formata progressivamente o texto digitado no campo de quantidade.
 *
 * - `un`: somente dígitos inteiros;
 * - peso/volume: até 3 casas decimais, ponto do teclado vira vírgula
 *   (`"1.5"` → `"1,5"`), sem separador de milhar.
 */
export function formatQuantityInput(raw: string, unit: ProductUnit): string {
  const cleaned = raw.replace(/\./g, ",").replace(/[^\d,]/g, "");
  if (!cleaned) return "";

  const [rawInteger, ...decimalParts] = cleaned.split(",");
  const integerDigits = rawInteger.replace(/^0+(?=\d)/, "").slice(0, 5);
  const integerPart = integerDigits || (decimalParts.length > 0 ? "0" : "");

  if (unit === "un" || decimalParts.length === 0) return integerPart;

  const decimalPart = decimalParts.join("").slice(0, QUANTITY_DECIMALS);
  return `${integerPart},${decimalPart}`;
}

/**
 * Converte o texto do campo de quantidade (`"1,5"`, `"1.5"`, `"2"`) em número.
 * Devolve `NaN` quando não há quantidade válida para a unidade.
 */
export function parseQuantityInput(raw: string, unit: ProductUnit): number {
  const formatted = formatQuantityInput(raw, unit);
  if (!formatted) return Number.NaN;
  const normalized = normalizeQuantity(formatted.replace(",", "."), unit);
  return normalized === null ? Number.NaN : normalized;
}
