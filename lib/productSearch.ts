/**
 * Busca de produtos por nome, SKU e código de barras.
 *
 * Usada pelas telas de venda (PDV/balcão e lançamento de pedido no salão) para
 * que o lojista encontre o item digitando o nome ou **bipando o leitor de
 * código de barras** (que digita os dígitos e manda `Enter`).
 *
 * Ordem de relevância (`productSearchRank`, menor = melhor):
 *
 *   0. código de barras exato (comparação por dígitos, tolerante a máscara);
 *   1. SKU exato;
 *   2. nome exato;
 *   3. prefixo de código de barras / SKU;
 *   4. prefixo do nome;
 *   5. trecho em nome, descrição, SKU ou código de barras.
 *
 * Assim, ao bipar um código, o item correspondente aparece **primeiro** na
 * lista — e `findExactProductByCode` devolve o item direto para quem quiser
 * abrir o configurador no `Enter`, sem clique.
 *
 * Comparações ignoram acentos e caixa (`"Açaí"` casa com `"acai"`).
 *
 * Módulo **puro** (sem Node/React/Supabase): é importado por Client Components.
 */

/** Campos de um produto considerados na busca (subconjunto de `MenuProduct`). */
export interface ProductSearchTarget {
  name?: string | null;
  description?: string | null;
  sku?: string | null;
  barcode?: string | null;
}

/** Menor valor = melhor correspondência (ver doc do módulo). */
export const PRODUCT_SEARCH_RANK = {
  barcodeExact: 0,
  skuExact: 1,
  nameExact: 2,
  codePrefix: 3,
  namePrefix: 4,
  contains: 5,
} as const;

/** Texto normalizado para comparação: sem acentos, minúsculo, sem espaços extras. */
export function normalizeProductSearchText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Somente os dígitos de um texto (para comparar código de barras com máscara). */
function onlyDigits(value: string): string {
  return value.replace(/\D+/g, "");
}

/**
 * Relevância de `product` para o termo digitado/bipado.
 *
 * Devolve `null` quando o produto não casa. Termo vazio casa com tudo (rank 0).
 */
export function productSearchRank(
  product: ProductSearchTarget,
  query: string
): number | null {
  const term = normalizeProductSearchText(query);
  if (!term) return 0;

  const name = normalizeProductSearchText(product.name);
  const description = normalizeProductSearchText(product.description);
  const sku = normalizeProductSearchText(product.sku);
  const barcode = normalizeProductSearchText(product.barcode);

  const termDigits = onlyDigits(term);
  const barcodeDigits = onlyDigits(barcode);

  if (barcode && (barcode === term || (termDigits && termDigits === barcodeDigits))) {
    return PRODUCT_SEARCH_RANK.barcodeExact;
  }
  if (sku && sku === term) return PRODUCT_SEARCH_RANK.skuExact;
  if (name && name === term) return PRODUCT_SEARCH_RANK.nameExact;
  if ((barcode && barcode.startsWith(term)) || (sku && sku.startsWith(term))) {
    return PRODUCT_SEARCH_RANK.codePrefix;
  }
  if (name.startsWith(term)) return PRODUCT_SEARCH_RANK.namePrefix;
  if (
    name.includes(term) ||
    sku.includes(term) ||
    barcode.includes(term) ||
    description.includes(term)
  ) {
    return PRODUCT_SEARCH_RANK.contains;
  }
  return null;
}

/**
 * Filtra e ordena os produtos pela busca (nome, SKU e código de barras).
 *
 * A ordenação é estável: produtos com a mesma relevância mantêm a ordem
 * original da lista. Termo vazio devolve a lista inteira, na ordem original.
 */
export function filterProductsBySearch<T extends ProductSearchTarget>(
  products: readonly T[],
  query: string
): T[] {
  if (!normalizeProductSearchText(query)) return [...products];

  const scored: Array<{ product: T; rank: number; index: number }> = [];
  products.forEach((product, index) => {
    const rank = productSearchRank(product, query);
    if (rank !== null) scored.push({ product, rank, index });
  });

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return scored.map((entry) => entry.product);
}

/**
 * Produto com **código exato** (código de barras ou SKU) igual ao termo.
 *
 * É o caminho do leitor de código de barras: o leitor digita os dígitos e
 * envia `Enter`, e a tela abre o item sem precisar clicar na lista. Devolve
 * `null` quando nenhum produto tem aquele código.
 */
export function findExactProductByCode<T extends ProductSearchTarget>(
  products: readonly T[],
  query: string
): T | null {
  const term = normalizeProductSearchText(query);
  if (!term) return null;
  const termDigits = onlyDigits(term);

  for (const product of products) {
    const barcode = normalizeProductSearchText(product.barcode);
    if (!barcode) continue;
    if (barcode === term) return product;
    if (termDigits && onlyDigits(barcode) === termDigits) return product;
  }

  for (const product of products) {
    const sku = normalizeProductSearchText(product.sku);
    if (sku && sku === term) return product;
  }

  return null;
}
