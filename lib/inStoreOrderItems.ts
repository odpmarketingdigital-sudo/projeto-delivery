/**
 * Montagem dos itens de um pedido lançado NO SALÃO (mesa e balcão).
 *
 * Usado por `POST /api/tables/orders` (lançamento pela mesa) e por
 * `POST /api/pdv/checkout` (venda do PDV): os dois caminhos precisam das MESMAS
 * regras de preço, então a lógica ficou aqui em vez de duplicada.
 *
 * Garantias:
 *  - preço, adicionais e meio a meio são lidos do BANCO — o total enviado pelo
 *    navegador nunca é aceito;
 *  - produto precisa existir, ser `is_active` e pertencer ao estabelecimento;
 *  - adicional precisa existir, ser ativo e pertencer ao item;
 *  - meio a meio segue `lib/halfHalf` (1º sabor = produto do item, 2º ativo, da
 *    mesma categoria e habilitado; preço = sabor mais caro);
 *  - `category_id`/`allow_half_half` são opcionais na consulta: em bases antigas
 *    (migração do meio a meio ausente) a busca é repetida sem eles e o meio a
 *    meio apenas fica indisponível.
 */

import {
  HALF_HALF_FLAVOR_COUNT,
  resolveHalfHalfBasePrice,
  toHalfHalfSelection,
  withHalfHalfLabel,
} from "@/lib/halfHalf";
import { roundCurrency } from "@/lib/pdv";
import { createAdminClient } from "@/lib/supabase/server";
import type { HalfHalfFlavor, PanelOrderItem } from "@/lib/types";
import {
  lineTotalOf,
  maxQuantityFor,
  normalizeProductUnit,
  normalizeQuantity,
  PRODUCT_UNIT_LABELS,
} from "@/lib/units";

/** Quantidade máxima de itens distintos em um lançamento. */
export const MAX_IN_STORE_ITEMS = 100;

/** Item recebido do navegador (já validado como objeto pela rota). */
export interface InStoreOrderItemInput {
  productId?: string;
  quantity?: number;
  addonIds?: string[];
  /**
   * Meio a meio: dois ids de sabor, sendo o 1º o próprio produto do item.
   * Ausente/vazio = produto inteiro (comportamento padrão).
   */
  halfHalfFlavorIds?: string[];
  notes?: string;
}

/** Itens prontos para gravar em `orders.items`. */
export interface BuiltInStoreItems {
  items: PanelOrderItem[];
  subtotal: number;
}

/** Resultado da montagem: itens prontos ou mensagem de erro (HTTP 400). */
export type BuildInStoreItemsResult =
  | ({ ok: true } & BuiltInStoreItems)
  | { ok: false; error: string };

/** Produto carregado para o cálculo dos itens (preços sempre do banco). */
interface ProductRow {
  id: string;
  name: string;
  price: number | string;
  is_active: boolean;
  /** Categoria — usada para validar o 2º sabor do meio a meio. */
  category_id?: string | null;
  /** Habilitado para meio a meio (migração do cardápio). */
  allow_half_half?: boolean | null;
  /** Unidade de medida (migração 20261227000001); ausente em bases legadas. */
  unit_type?: string | null;
}

/** Adicional carregado do banco. */
interface AddonRow {
  id: string;
  product_id: string;
  name: string;
  price: number | string;
  is_active: boolean;
}

/**
 * Lê os itens do corpo da requisição.
 * Devolve `null` quando o payload não é um array (vira erro na rota).
 */
export function readInStoreItems(raw: unknown): InStoreOrderItemInput[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (item): item is InStoreOrderItemInput =>
      Boolean(item) && typeof item === "object"
  );
}

/**
 * Recria os itens do pedido a partir do banco.
 *
 * Não lança exceção: qualquer problema vira `{ ok: false, error }` para a rota
 * responder 400 com a mensagem exata do que precisa ser corrigido.
 */
export async function buildInStoreOrderItems(
  establishmentId: string,
  rawItems: unknown
): Promise<BuildInStoreItemsResult> {
  const items = readInStoreItems(rawItems);
  if (!items) {
    return { ok: false, error: "Lista de itens inválida." };
  }
  if (items.length === 0) {
    return { ok: false, error: "Adicione pelo menos um item ao pedido." };
  }
  if (items.length > MAX_IN_STORE_ITEMS) {
    return {
      ok: false,
      error: `O pedido pode ter no máximo ${MAX_IN_STORE_ITEMS} itens.`,
    };
  }

  const adminClient = createAdminClient();

  // `category_id`/`allow_half_half`/`unit_type` são opcionais: em bases antigas
  // as colunas podem não existir. Nesse caso a consulta é repetida com o
  // conjunto mínimo — o meio a meio fica indisponível, mas o lançamento normal
  // continua (produtos sem `unit_type` são tratados como `un`).
  const productsQuery = (fields: string) =>
    adminClient
      .from("products")
      .select(fields)
      .eq("establishment_id", establishmentId);

  let { data: productRows, error: productsError } = await productsQuery(
    "id, name, price, is_active, category_id, allow_half_half, unit_type"
  );

  if (
    productsError &&
    /category_id|allow_half_half|unit_type/i.test(productsError.message ?? "")
  ) {
    ({ data: productRows, error: productsError } = await productsQuery(
      "id, name, price, is_active"
    ));
  }

  if (productsError) {
    return {
      ok: false,
      error: productsError.message ?? "Falha ao carregar os produtos.",
    };
  }

  const productById = new Map(
    ((productRows ?? []) as unknown as ProductRow[]).map((row) => [row.id, row])
  );

  const addonIds = [
    ...new Set(
      items.flatMap((item) =>
        Array.isArray(item.addonIds) ? item.addonIds.filter(Boolean) : []
      )
    ),
  ];

  const addonsQuery = adminClient
    .from("addons")
    .select("id, product_id, name, price, is_active")
    .eq("establishment_id", establishmentId);

  const { data: addonRows, error: addonsError } =
    addonIds.length > 0
      ? await addonsQuery.in("id", addonIds)
      : await addonsQuery;

  if (addonsError) {
    return {
      ok: false,
      error: addonsError.message ?? "Falha ao carregar os adicionais.",
    };
  }

  const addonById = new Map(
    ((addonRows ?? []) as AddonRow[]).map((row) => [row.id, row])
  );

  const orderItems: PanelOrderItem[] = [];
  let subtotal = 0;

  for (const item of items) {
    const productId = item.productId?.trim() ?? "";
    const product = productById.get(productId);
    if (!product || !product.is_active) {
      return {
        ok: false,
        error: "Um dos itens do pedido não está mais disponível.",
      };
    }

    // Unidade de medida do cadastro (`un` é o padrão das bases legadas).
    const unitType = normalizeProductUnit(product.unit_type);
    // Peso/volume (`kg`/`g`/`l`/`ml`) aceita decimal; `un` continua inteiro.
    const quantity = normalizeQuantity(item.quantity, unitType);
    if (quantity === null || quantity > maxQuantityFor(unitType)) {
      return {
        ok: false,
        error:
          unitType === "un"
            ? `Quantidade inválida para "${product.name}".`
            : `Quantidade inválida para "${product.name}" (informe em ${PRODUCT_UNIT_LABELS[unitType]}, até ${maxQuantityFor(unitType)}).`,
      };
    }

    const selectedAddons: Array<{ id: string; name: string; price: number }> = [];
    let addonsPrice = 0;
    const selectedAddonIds = Array.isArray(item.addonIds) ? item.addonIds : [];

    for (const addonId of selectedAddonIds) {
      const addon = addonById.get(addonId);
      if (!addon || !addon.is_active || addon.product_id !== productId) {
        return {
          ok: false,
          error: `Adicional inválido para "${product.name}".`,
        };
      }
      const price = Number(addon.price) || 0;
      addonsPrice += price;
      selectedAddons.push({ id: addon.id, name: addon.name, price });
    }

    // ---- Meio a meio (pizzas) ----------------------------------------------
    // Mesmas regras da vitrine (`lib/halfHalf`): o 1º sabor é o produto do item
    // e o 2º precisa ser ativo, da mesma categoria e habilitado. O preço base
    // passa a ser o do sabor mais caro (os adicionais somam normalmente).
    const requestedFlavors = Array.isArray(item.halfHalfFlavorIds)
      ? item.halfHalfFlavorIds
      : [];
    const flavorIds = [
      ...new Set(
        requestedFlavors
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean)
      ),
    ];

    let basePrice = Number(product.price) || 0;
    let itemName = product.name;
    let halfHalf: PanelOrderItem["half_half"];

    if (flavorIds.length > 0) {
      if (flavorIds.length !== HALF_HALF_FLAVOR_COUNT) {
        return {
          ok: false,
          error: `Escolha ${HALF_HALF_FLAVOR_COUNT} sabores no meio a meio.`,
        };
      }
      if (flavorIds[0] !== product.id) {
        return {
          ok: false,
          error: `O primeiro sabor do meio a meio precisa ser "${product.name}".`,
        };
      }
      if (product.allow_half_half !== true) {
        return {
          ok: false,
          error: `"${product.name}" não está habilitado para meio a meio.`,
        };
      }

      const secondFlavor = productById.get(flavorIds[1]);
      if (!secondFlavor || !secondFlavor.is_active) {
        return {
          ok: false,
          error: "O segundo sabor do meio a meio não está mais disponível.",
        };
      }
      if (secondFlavor.allow_half_half !== true) {
        return {
          ok: false,
          error: `"${secondFlavor.name}" não está habilitado para meio a meio.`,
        };
      }
      if ((secondFlavor.category_id ?? null) !== (product.category_id ?? null)) {
        return {
          ok: false,
          error:
            "Os sabores do meio a meio precisam ser da mesma categoria do cardápio.",
        };
      }

      const flavors: HalfHalfFlavor[] = [
        { id: product.id, name: product.name, price: Number(product.price) || 0 },
        {
          id: secondFlavor.id,
          name: secondFlavor.name,
          price: Number(secondFlavor.price) || 0,
        },
      ];

      const halfHalfPrice = resolveHalfHalfBasePrice(flavors);
      if (halfHalfPrice === null) {
        return {
          ok: false,
          error: `Ajuste o preço de "${product.name}" e "${secondFlavor.name}": o meio a meio precisa dos dois valores.`,
        };
      }

      basePrice = halfHalfPrice;
      itemName = withHalfHalfLabel(product.name, flavors);
      halfHalf = toHalfHalfSelection(flavors);
    }

    const unitPrice = roundCurrency(basePrice + addonsPrice);
    // `lineTotalOf` arredonda preço × quantidade decimal (kg/l) para centavos.
    const lineTotal = lineTotalOf(unitPrice, quantity);
    subtotal += lineTotal;

    const itemNotes = item.notes?.trim();

    orderItems.push({
      product_id: product.id,
      name: itemName,
      quantity,
      unit_type: unitType,
      unit_price: unitPrice,
      line_total: lineTotal,
      addons: selectedAddons,
      ...(halfHalf ? { half_half: halfHalf } : {}),
      ...(itemNotes ? { notes: itemNotes } : {}),
    });
  }

  return { ok: true, items: orderItems, subtotal: roundCurrency(subtotal) };
}
