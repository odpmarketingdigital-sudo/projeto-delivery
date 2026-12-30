import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  requireMenuAccess,
  canManageEstablishment,
} from "@/lib/supabase/menuGuard";
import { buildCopyName } from "@/lib/products/copyName";
import type { MenuAddon, MenuAddonGroup, MenuProduct } from "@/lib/types";

/**
 * POST /api/products/duplicate
 *
 * Duplica um produto do cardápio ("Duplicar" na lista de produtos).
 *
 * O que é copiado do original:
 *  - todos os campos de `products` (nome, descrição, preço, categoria,
 *    `is_active`/disponibilidade, `track_stock`/`stock_quantity`,
 *    `allow_half_half`, imagem etc.), exceto `id`, `name`, `created_at`,
 *    `updated_at` e os códigos `sku`/`barcode` (identidade do item — a cópia
 *    nasce sem código, para o lojista informar o dela);
 *  - os grupos de opcionais (`addon_groups`) e os adicionais (`addons`) do
 *    produto, religados à cópia (o vínculo grupo → item é reconstruído com o
 *    mapa de ids antigos → novos).
 *
 * O nome recebe o sufixo " (Cópia)" e, se esse nome já existir na loja, a
 * próxima variação livre (" (Cópia 2)", " (Cópia 3)"…). A ordenação
 * (`sort_order`/`position`, conforme as colunas existentes na base) vai para o
 * fim da lista.
 *
 * Segurança: mesma guarda das demais rotas do cardápio — sessão obrigatória,
 * `admin` só duplica produtos do próprio estabelecimento e `super_admin`
 * qualquer um (ver `lib/supabase/menuGuard.ts`).
 *
 * Body: { id }
 * Resposta: { product, addon_groups_copied, addons_copied, warnings }
 */

/** Colunas de ordenação possíveis; só as existentes na base são copiadas. */
const ORDER_COLUMNS = ["sort_order", "position"] as const;

/** Colunas de `products` que nunca são copiadas do original. */
const PRODUCT_COLUMNS_NOT_COPIED = new Set([
  "id",
  "name",
  "created_at",
  "updated_at",
  // Join opcional `categories ( name )` (não é coluna da tabela).
  "categories",
  // Códigos de identificação (migração 20261230000001): uma cópia não pode
  // herdar o SKU/código de barras do original (são a identidade do item).
  "sku",
  "barcode",
]);

/** Linha crua de `products` como vem do PostgREST (`price` pode ser string). */
type ProductRow = Omit<MenuProduct, "price" | "category_name"> & {
  price: number | string;
  /** Join opcional: `categories ( name )` quando usado no select. */
  categories?: { name?: string | null } | null;
};

/** Normaliza uma linha do banco para o tipo `MenuProduct` (price → number). */
function mapProduct(row: ProductRow): MenuProduct {
  const { categories, ...rest } = row;
  return {
    ...rest,
    category_name: categories?.name ?? null,
    price: Number(row.price) || 0,
  };
}

/** Detecta erro de tabela/coluna ausente ou de join não reconhecido. */
function isMissingSchemaError(message: string | undefined): boolean {
  const text = String(message ?? "").toLowerCase();
  return (
    text.includes("does not exist") ||
    text.includes("could not find") ||
    text.includes("schema cache") ||
    text.includes("relationship")
  );
}

/** Nomes já usados no estabelecimento (minúsculos, para evitar conflito). */
async function listTakenNames(establishmentId: string): Promise<Set<string>> {
  const adminClient = createAdminClient();
  const { data } = await adminClient
    .from("products")
    .select("name")
    .eq("establishment_id", establishmentId);

  const rows = (data as unknown as Array<{ name?: unknown }> | null) ?? [];
  const taken = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") taken.add(row.name.toLowerCase());
  }
  return taken;
}

/**
 * Próximo valor de ordenação para cada coluna de ordem existente na base
 * (`sort_order` e/ou `position`): maior valor atual + 1.
 */
async function nextOrderValues(
  establishmentId: string,
  source: ProductRow
): Promise<Record<string, number>> {
  const adminClient = createAdminClient();
  const values: Record<string, number> = {};

  for (const column of ORDER_COLUMNS) {
    if (!(column in source)) continue;
    const { data } = await adminClient
      .from("products")
      .select(column)
      .eq("establishment_id", establishmentId)
      .order(column, { ascending: false })
      .limit(1);

    const rows = (data as unknown as Array<Record<string, unknown>> | null) ?? [];
    const current = Number(rows[0]?.[column]);
    values[column] = Number.isFinite(current) ? current + 1 : 1;
  }

  return values;
}


/** Monta o payload do INSERT da cópia a partir da linha original. */
function buildCopyPayload(
  source: ProductRow,
  name: string,
  orderValues: Record<string, number>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};

  for (const [column, value] of Object.entries(source)) {
    if (PRODUCT_COLUMNS_NOT_COPIED.has(column)) continue;
    payload[column] = value;
  }

  payload.name = name;
  // Sobrescreve as colunas de ordenação existentes (cópia vai para o fim).
  Object.assign(payload, orderValues);

  return payload;
}

/** Resultado da cópia dos opcionais (grupos + itens). */
interface CopiedExtras {
  addonGroupsCopied: number;
  addonsCopied: number;
  /** Avisos não bloqueantes (ex.: tabela `addon_groups` inexistente). */
  warnings: string[];
}

/**
 * Copia os grupos de opcionais e os adicionais do produto original para a
 * cópia, religando `product_id` e `group_id`. Falhas aqui não invalidam a
 * duplicação do produto: o item é criado e o motivo volta em `warnings`.
 */
async function copyAddonsAndGroups(
  sourceProductId: string,
  target: { productId: string; establishmentId: string }
): Promise<CopiedExtras> {
  const adminClient = createAdminClient();
  const warnings: string[] = [];
  const groupIdMap = new Map<string, string>();
  let addonGroupsCopied = 0;
  let addonsCopied = 0;

  // 1) Grupos de opcionais — inseridos um a um para mapear id antigo → novo.
  const groupsRes = await adminClient
    .from("addon_groups")
    .select("*")
    .eq("product_id", sourceProductId);

  if (groupsRes.error) {
    if (!isMissingSchemaError(groupsRes.error.message)) {
      warnings.push(
        `Grupos de opcionais não copiados: ${groupsRes.error.message}`
      );
    }
  } else {
    const groups = (groupsRes.data as unknown as MenuAddonGroup[]) ?? [];
    for (const group of groups) {
      const groupPayload: Record<string, unknown> = {};
      for (const [column, value] of Object.entries(group)) {
        if (
          column === "id" ||
          column === "created_at" ||
          column === "updated_at"
        ) {
          continue;
        }
        groupPayload[column] = value;
      }
      groupPayload.product_id = target.productId;
      groupPayload.establishment_id = target.establishmentId;

      const inserted = await adminClient
        .from("addon_groups")
        .insert(groupPayload)
        .select("id")
        .single();

      if (inserted.error || !inserted.data) {
        warnings.push(
          `Grupo "${group.name}" não copiado: ${
            inserted.error?.message ?? "resposta vazia do banco."
          }`
        );
        continue;
      }

      groupIdMap.set(group.id, inserted.data.id);
      addonGroupsCopied += 1;
    }
  }

  // 2) Adicionais (itens das opções), religados à cópia do produto.
  const addonsRes = await adminClient
    .from("addons")
    .select("*")
    .eq("product_id", sourceProductId);

  if (addonsRes.error) {
    if (!isMissingSchemaError(addonsRes.error.message)) {
      warnings.push(`Adicionais não copiados: ${addonsRes.error.message}`);
    }
    return { addonGroupsCopied, addonsCopied, warnings };
  }

  const addons = (addonsRes.data as unknown as MenuAddon[]) ?? [];
  if (addons.length === 0) {
    return { addonGroupsCopied, addonsCopied, warnings };
  }

  const addonPayloads = addons.map((addon) => {
    const payload: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(addon)) {
      if (
        column === "id" ||
        column === "created_at" ||
        column === "updated_at"
      ) {
        continue;
      }
      payload[column] = value;
    }
    payload.product_id = target.productId;
    payload.establishment_id = target.establishmentId;
    // `group_id` só é enviado quando a coluna existe na base; grupo que não
    // pôde ser copiado vira "sem grupo" (evita apontar para o grupo do
    // produto original).
    if ("group_id" in addon) {
      payload.group_id = addon.group_id
        ? groupIdMap.get(addon.group_id) ?? null
        : null;
    }
    return payload;
  });

  const insertedAddons = await adminClient
    .from("addons")
    .insert(addonPayloads)
    .select("id");

  if (insertedAddons.error) {
    warnings.push(`Adicionais não copiados: ${insertedAddons.error.message}`);
    return { addonGroupsCopied, addonsCopied, warnings };
  }

  addonsCopied =
    (insertedAddons.data as unknown as Array<{ id: string }> | null)?.length ??
    0;

  return { addonGroupsCopied, addonsCopied, warnings };
}

export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: { id?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const id = body.id?.trim();
  if (!id) {
    return NextResponse.json(
      { error: "Informe o id do produto que será duplicado." },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  // 1) Lê o produto completo (com o nome da categoria, quando o join existe).
  const withJoin = await adminClient
    .from("products")
    .select("*, categories ( name )")
    .eq("id", id)
    .maybeSingle();

  let source = withJoin.data as unknown as ProductRow | null;
  let readError = withJoin.error;

  if (readError) {
    const fallback = await adminClient
      .from("products")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    source = fallback.data as unknown as ProductRow | null;
    readError = fallback.error;
  }

  if (readError) {
    return NextResponse.json(
      { error: readError.message ?? "Falha ao localizar o produto." },
      { status: 400 }
    );
  }
  if (!source) {
    return NextResponse.json(
      { error: "Produto não encontrado." },
      { status: 404 }
    );
  }

  const establishmentId = source.establishment_id;
  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    establishmentId
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não pode duplicar produtos deste estabelecimento." },
      { status: 403 }
    );
  }

  // 2) Nome livre ("(Cópia)", "(Cópia 2)"…) e ordenação no fim da lista.
  const taken = await listTakenNames(establishmentId);
  const name = buildCopyName(source.name, taken);
  if (!name) {
    return NextResponse.json(
      {
        error:
          "Não foi possível gerar um nome para a cópia. Renomeie o produto original e tente novamente.",
      },
      { status: 409 }
    );
  }

  const orderValues = await nextOrderValues(establishmentId, source);
  const payload = buildCopyPayload(source, name, orderValues);

  // 3) Cria a cópia (o join da categoria é opcional).
  const insertWithJoin = await adminClient
    .from("products")
    .insert(payload)
    .select("*, categories ( name )")
    .single();

  let created = insertWithJoin.data as unknown as ProductRow | null;
  let insertError = insertWithJoin.error;

  if (insertError && isMissingSchemaError(insertError.message)) {
    const fallback = await adminClient
      .from("products")
      .insert(payload)
      .select("*")
      .single();
    created = fallback.data as unknown as ProductRow | null;
    insertError = fallback.error;
  }

  if (insertError || !created) {
    return NextResponse.json(
      { error: insertError?.message ?? "Falha ao duplicar o produto." },
      { status: 400 }
    );
  }

  const product = mapProduct(created);

  // O GET /api/products preenche `category_name` a partir da lista de
  // categorias; aqui fazemos o mesmo quando o join não estiver disponível.
  if (!product.category_name && product.category_id) {
    const { data: category } = await adminClient
      .from("categories")
      .select("name")
      .eq("id", product.category_id)
      .maybeSingle();
    product.category_name = category?.name ?? null;
  }

  // 4) Copia os opcionais (grupos + adicionais) do produto original.
  const extras = await copyAddonsAndGroups(id, {
    productId: product.id,
    establishmentId,
  });

  return NextResponse.json(
    {
      product,
      addon_groups_copied: extras.addonGroupsCopied,
      addons_copied: extras.addonsCopied,
      warnings: extras.warnings,
    },
    { status: 201 }
  );
}

