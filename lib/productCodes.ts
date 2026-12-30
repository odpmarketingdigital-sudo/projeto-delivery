/**
 * Códigos de produto: SKU e código de barras (EAN/GTIN).
 *
 * Colunas `products.sku` e `products.barcode` (migração
 * 20261230000001_add_business_segment_and_product_codes.sql). Ambas são
 * **opcionais**: `null` significa "não informado" e é o valor gravado quando o
 * campo chega vazio.
 *
 * Regras únicas (cliente e servidor usam este módulo):
 *  - SKU → texto aparado, espaços internos colapsados (`"  CX 01 "` → `"CX 01"`);
 *  - código de barras → texto aparado e **sem espaços** (`"789 1000 1001 03"` →
 *    `"7891000100103"`), porque o leitor bipa só os dígitos;
 *  - vazio (`""`, `"   "`) ou ausente → `null` (limpa o campo);
 *  - tamanho máximo: `SKU_MAX_LENGTH` / `BARCODE_MAX_LENGTH` (acima disso o
 *    `readProductCode` devolve erro e a rota responde 400).
 *
 * Módulo **puro** (sem Node/React/Supabase): é importado por Client Components
 * (formulário de produto), por Route Handlers (`/api/products`) e pela busca do
 * PDV (`lib/productSearch.ts`).
 */

/** Tamanho máximo do SKU (`products.sku`). */
export const SKU_MAX_LENGTH = 40;

/**
 * Tamanho máximo do código de barras (`products.barcode`).
 *
 * Folga confortável sobre o GTIN-14 (14 dígitos): cobre EAN-13/UPC-A, DUN-14 e
 * códigos internos numéricos da loja sem permitir lixo ilimitado no banco.
 */
export const BARCODE_MAX_LENGTH = 32;

/** Campos de código do produto tratados por este módulo. */
export type ProductCodeField = "sku" | "barcode";

const CODE_MAX_LENGTH: Record<ProductCodeField, number> = {
  sku: SKU_MAX_LENGTH,
  barcode: BARCODE_MAX_LENGTH,
};

const CODE_LABEL: Record<ProductCodeField, string> = {
  sku: "SKU",
  barcode: "código de barras",
};

/**
 * Remove caracteres de controle e normaliza os espaços conforme o campo.
 * Não trunca: o corte é feito à parte (`normalizeProductCode`) para que a
 * leitura de payload consiga recusar valores grandes demais.
 */
function cleanProductCode(value: string, field: ProductCodeField): string {
  const withoutControl = value.replace(/[\u0000-\u001f\u007f]/g, " ");
  return field === "barcode"
    ? withoutControl.replace(/\s+/g, "")
    : withoutControl.replace(/\s+/g, " ").trim();
}

/**
 * Normaliza um código vindo do banco/API para gravação ou comparação.
 *
 * Devolve `null` para ausente, não-texto ou vazio. Valores acima do limite são
 * truncados (leitura tolerante do banco); payloads de API passam antes por
 * `readProductCode`, que **recusa** em vez de truncar.
 */
export function normalizeProductCode(
  value: unknown,
  field: ProductCodeField
): string | null {
  if (typeof value !== "string") return null;
  const cleaned = cleanProductCode(value, field);
  if (!cleaned) return null;
  return cleaned.slice(0, CODE_MAX_LENGTH[field]);
}

/** SKU normalizado (`null` quando vazio/ausente). */
export function normalizeSku(value: unknown): string | null {
  return normalizeProductCode(value, "sku");
}

/** Código de barras normalizado (`null` quando vazio/ausente). */
export function normalizeBarcode(value: unknown): string | null {
  return normalizeProductCode(value, "barcode");
}

/** Resultado da leitura de um código no payload de API. */
export type ProductCodeReadResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

/**
 * Valida `sku`/`barcode` de um payload de API.
 *
 * - ausente (`undefined`) ou `null` → `{ ok: true, value: null }` (limpa);
 * - vazio (`""`, `"   "`) → `{ ok: true, value: null }`;
 * - não-texto ou acima do limite → `{ ok: false, error }` (a rota responde 400).
 */
export function readProductCode(
  value: unknown,
  field: ProductCodeField
): ProductCodeReadResult {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") {
    return {
      ok: false,
      error: `O ${CODE_LABEL[field]} deve ser informado como texto.`,
    };
  }
  const cleaned = cleanProductCode(value, field);
  if (!cleaned) return { ok: true, value: null };
  const max = CODE_MAX_LENGTH[field];
  if (cleaned.length > max) {
    return {
      ok: false,
      error: `O ${CODE_LABEL[field]} deve ter no máximo ${max} caracteres.`,
    };
  }
  return { ok: true, value: cleaned };
}

/** Lê `sku` de um payload de API (ver `readProductCode`). */
export function readSku(value: unknown): ProductCodeReadResult {
  return readProductCode(value, "sku");
}

/** Lê `barcode` de um payload de API (ver `readProductCode`). */
export function readBarcode(value: unknown): ProductCodeReadResult {
  return readProductCode(value, "barcode");
}
