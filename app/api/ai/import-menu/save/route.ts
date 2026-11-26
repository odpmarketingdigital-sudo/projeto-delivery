import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  getOwnedEstablishmentId,
  requireMenuAccess,
} from "@/lib/supabase/menuGuard";
import {
  normalizeMenuName,
  sanitizeImportedMenu,
} from "@/lib/ai/menuImport";
import type { ImportedMenuAddonGroup } from "@/lib/types";

type OrderColumn = "position" | "sort_order";
type OrderTable = "categories" | "products" | "addon_groups" | "addons";
type AdminClient = ReturnType<typeof createAdminClient>;
type InsertPayload = Record<string, string | number | boolean | null>;

/** Linha devolvida pelo insert de produtos (apenas o necessário para o mapa). */
interface InsertedProductRow {
  id: string;
  name: string;
  category_id: string | null;
}

/** Linha devolvida pelo insert de grupos de opcionais. */
interface InsertedGroupRow {
  id: string;
  product_id: string;
  name: string;
}

/** Detecta erro de "coluna não existe" (Postgres 42703 / PostgREST). */
function isMissingColumnError(
  error: { code?: string | null; message?: string | null } | null,
): boolean {
  if (!error) return false;
  if (error.code === "42703" || error.code === "PGRST204") return true;
  const message = String(error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") || message.includes("undefined_column")
  );
}

/**
 * Descobre qual coluna de ordenação a base usa: `position` (schema atual) ou
 * `sort_order` (bases legadas) — mesma tolerância de `lib/menuOrder.ts`.
 */
async function resolveOrderColumn(
  adminClient: AdminClient,
  table: OrderTable,
  establishmentId: string,
): Promise<OrderColumn> {
  const candidates: OrderColumn[] = ["position", "sort_order"];

  for (const column of candidates) {
    const { error } = await adminClient
      .from(table)
      .select(column)
      .eq("establishment_id", establishmentId)
      .limit(1);

    if (!error) return column;
    if (!isMissingColumnError(error)) {
      throw new Error(error.message);
    }
  }

  throw new Error(
    `A tabela ${table} não possui coluna de ordenação (position/sort_order).`,
  );
}

/** Próxima ordem livre da tabela (maior valor atual + 1). */
async function nextOrderValue(
  adminClient: AdminClient,
  table: "categories" | "products",
  establishmentId: string,
  column: OrderColumn,
): Promise<number> {
  const { data, error } = await adminClient
    .from(table)
    .select(column)
    .eq("establishment_id", establishmentId)
    .order(column, { ascending: false })
    .limit(1);

  if (error) throw new Error(error.message);

  const row = Array.isArray(data)
    ? (data[0] as Record<string, unknown> | undefined)
    : undefined;
  const current = Number(row?.[column]);
  return (Number.isFinite(current) && current >= 0 ? current : 0) + 1;
}

/**
 * A coluna `allow_half_half` é recente: em bases antigas ela pode não existir.
 * Só enviamos o campo quando a coluna estiver disponível para não quebrar o
 * cadastro inteiro por causa de uma migração pendente.
 */
async function hasAllowHalfHalfColumn(
  adminClient: AdminClient,
): Promise<boolean> {
  const { error } = await adminClient
    .from("products")
    .select("allow_half_half")
    .limit(1);

  if (!error) return true;
  if (isMissingColumnError(error)) return false;
  throw new Error(error.message);
}

/** Chave do mapa de produtos/categorias criados. */
function buildProductKey(
  categoryId: string | null,
  productName: string,
): string {
  return `${categoryId ?? "null"}:${normalizeMenuName(productName)}`;
}

/** Chave do mapa de grupos de opcionais criados (única por produto). */
function buildGroupKey(productId: string, groupName: string): string {
  return `${productId}:${normalizeMenuName(groupName)}`;
}

/** Mensagem resumida de um erro desconhecido para o campo `warnings`. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "erro desconhecido";
}

/**
 * POST /api/ai/import-menu/save
 *
 * Grava em lote o cardápio revisado no painel. Categorias com o mesmo nome de
 * uma categoria existente são reaproveitadas (evita duplicar "Bebidas"), e os
 * produtos novos sempre apontam para o `establishment_id` autorizado.
 *
 * Depois dos produtos, cria também os grupos de opcionais (`addon_groups`) e
 * os adicionais (`addons`) extraídos pela IA. Se a base ainda não tiver as
 * tabelas/colunas de opcionais, os produtos continuam salvos e a resposta traz
 * um aviso em `warnings` (o lojista pode cadastrar os grupos manualmente).
 *
 * Body: { establishment_id?, categories: [{ name, products: [...] }] }
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: { establishment_id?: unknown; categories?: unknown };
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json(
        { error: "Corpo da requisição inválido." },
        { status: 400 },
      );
    }
    body = parsed as { establishment_id?: unknown; categories?: unknown };
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 },
    );
  }

  let establishmentId: string;
  if (guard.isSuperAdmin) {
    establishmentId =
      typeof body.establishment_id === "string"
        ? body.establishment_id.trim()
        : "";
    if (!establishmentId) {
      return NextResponse.json(
        { error: "Informe o establishment_id da importação." },
        { status: 400 },
      );
    }
  } else {
    const ownedId = await getOwnedEstablishmentId(guard.user.id);
    if (!ownedId) {
      return NextResponse.json(
        { error: "A sua conta não possui um estabelecimento associado." },
        { status: 403 },
      );
    }
    establishmentId = ownedId;
  }

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    establishmentId,
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso ao cardápio deste estabelecimento." },
      { status: 403 },
    );
  }

  const menu = sanitizeImportedMenu({ categories: body.categories });
  if (menu.categories.length === 0) {
    return NextResponse.json(
      {
        error:
          "Nenhum produto válido para salvar. Revise os nomes e os preços antes de enviar.",
      },
      { status: 400 },
    );
  }

  const adminClient = createAdminClient();

  try {
    const [categoryOrderColumn, productOrderColumn, allowHalfHalf] =
      await Promise.all([
        resolveOrderColumn(adminClient, "categories", establishmentId),
        resolveOrderColumn(adminClient, "products", establishmentId),
        hasAllowHalfHalfColumn(adminClient),
      ]);

    let nextCategoryOrder = await nextOrderValue(
      adminClient,
      "categories",
      establishmentId,
      categoryOrderColumn,
    );
    let nextProductOrder = await nextOrderValue(
      adminClient,
      "products",
      establishmentId,
      productOrderColumn,
    );

    // Categorias existentes: reutiliza pelo nome (case-insensitive).
    const { data: existingCategories, error: existingError } = await adminClient
      .from("categories")
      .select("id, name")
      .eq("establishment_id", establishmentId);

    if (existingError) {
      return NextResponse.json(
        { error: existingError.message },
        { status: 400 },
      );
    }

    const categoryIdByKey = new Map<string, string>();
    for (const category of (existingCategories ?? []) as {
      id: string;
      name: string;
    }[]) {
      categoryIdByKey.set(normalizeMenuName(category.name), category.id);
    }

    // Só cria as categorias que ainda não existem no cardápio.
    const categoriesToCreate = menu.categories.filter(
      (category) => !categoryIdByKey.has(normalizeMenuName(category.name)),
    );

    const categoryPayload = categoriesToCreate.map((category) => {
      const payload: InsertPayload = {
        establishment_id: establishmentId,
        name: category.name,
        is_active: true,
      };
      payload[categoryOrderColumn] = nextCategoryOrder;
      nextCategoryOrder += 1;
      return payload;
    });

    let createdCategoryIds: string[] = [];

    if (categoryPayload.length > 0) {
      const { data: createdCategories, error: createError } = await adminClient
        .from("categories")
        .insert(categoryPayload)
        .select("id, name");

      if (createError || !createdCategories) {
        return NextResponse.json(
          { error: createError?.message ?? "Falha ao criar as categorias." },
          { status: 400 },
        );
      }

      const created = createdCategories as { id: string; name: string }[];
      createdCategoryIds = created.map((category) => category.id);
      for (const category of created) {
        categoryIdByKey.set(normalizeMenuName(category.name), category.id);
      }
    }

    const productPayload: InsertPayload[] = [];
    for (const category of menu.categories) {
      const categoryId =
        categoryIdByKey.get(normalizeMenuName(category.name)) ?? null;

      for (const product of category.products) {
        const payload: InsertPayload = {
          establishment_id: establishmentId,
          category_id: categoryId,
          name: product.name,
          description: product.description,
          price: product.price,
          image_url: "",
          is_active: true,
        };
        if (allowHalfHalf) {
          payload.allow_half_half = product.allow_half_half;
        }
        payload[productOrderColumn] = nextProductOrder;
        nextProductOrder += 1;
        productPayload.push(payload);
      }
    }

    const { data: insertedProducts, error: productsError } = await adminClient
      .from("products")
      .insert(productPayload)
      .select("id, name, category_id");

    if (productsError || !insertedProducts) {
      // Rollback manual: remove apenas as categorias criadas nesta chamada,
      // para não deixar seções vazias no cardápio.
      if (createdCategoryIds.length > 0) {
        await adminClient
          .from("categories")
          .delete()
          .in("id", createdCategoryIds);
      }
      return NextResponse.json(
        {
          error:
            productsError?.message ?? "Falha ao salvar os produtos.",
        },
        { status: 400 },
      );
    }

    // Mapa categoria + nome → id, usado para ligar os grupos de opcionais.
    const productIdByKey = new Map<string, string>();
    for (const product of insertedProducts as InsertedProductRow[]) {
      productIdByKey.set(
        buildProductKey(product.category_id, product.name),
        product.id,
      );
    }

    // Une os grupos extraídos por produto, resolvendo o id criado no insert.
    const groupEntries: {
      productId: string;
      group: ImportedMenuAddonGroup;
      position: number;
    }[] = [];

    for (const category of menu.categories) {
      const categoryId =
        categoryIdByKey.get(normalizeMenuName(category.name)) ?? null;

      for (const product of category.products) {
        if (product.addon_groups.length === 0) continue;
        const productId = productIdByKey.get(
          buildProductKey(categoryId, product.name),
        );
        if (!productId) continue;
        product.addon_groups.forEach((group, index) => {
          groupEntries.push({
            productId,
            group,
            position: index + 1,
          });
        });
      }
    }

    let createdGroupIds: string[] = [];
    let createdAddons = 0;
    const warnings: string[] = [];

    if (groupEntries.length > 0) {
      try {
        const groupOrderColumn = await resolveOrderColumn(
          adminClient,
          "addon_groups",
          establishmentId,
        );

        const groupPayload: InsertPayload[] = groupEntries.map(
          ({ productId, group, position }) => ({
            establishment_id: establishmentId,
            product_id: productId,
            name: group.name,
            description: group.description,
            is_required: group.is_required,
            min_selectors: group.min_selectors,
            max_selectors: group.max_selectors,
            is_active: true,
            [groupOrderColumn]: position,
          }),
        );

        const { data: insertedGroups, error: groupsError } = await adminClient
          .from("addon_groups")
          .insert(groupPayload)
          .select("id, product_id, name");

        if (groupsError || !insertedGroups) {
          throw new Error(
            groupsError?.message ?? "Falha ao criar os grupos de opcionais.",
          );
        }

        const groups = insertedGroups as InsertedGroupRow[];
        createdGroupIds = groups.map((group) => group.id);

        const groupIdByKey = new Map<string, string>();
        for (const group of groups) {
          groupIdByKey.set(buildGroupKey(group.product_id, group.name), group.id);
        }

        const addonOrderColumn = await resolveOrderColumn(
          adminClient,
          "addons",
          establishmentId,
        );

        const addonPayload: InsertPayload[] = [];
        const nextPositionByProduct = new Map<string, number>();

        for (const entry of groupEntries) {
          const groupId = groupIdByKey.get(
            buildGroupKey(entry.productId, entry.group.name),
          );
          if (!groupId) continue;

          for (const addon of entry.group.addons) {
            const position =
              (nextPositionByProduct.get(entry.productId) ?? 0) + 1;
            nextPositionByProduct.set(entry.productId, position);

            addonPayload.push({
              establishment_id: establishmentId,
              product_id: entry.productId,
              group_id: groupId,
              name: addon.name,
              price: addon.price,
              is_required: false,
              is_active: true,
              [addonOrderColumn]: position,
            });
          }
        }

        if (addonPayload.length > 0) {
          const { error: addonsError } = await adminClient
            .from("addons")
            .insert(addonPayload);

          if (addonsError) {
            throw new Error(addonsError.message);
          }
          createdAddons = addonPayload.length;
        }
      } catch (error) {
        // Os grupos são opcionais: mantém os produtos salvos e desfaz apenas
        // os grupos criados nesta chamada (o insert de adicionais é atômico).
        if (createdGroupIds.length > 0) {
          await adminClient
            .from("addon_groups")
            .delete()
            .in("id", createdGroupIds);
          createdGroupIds = [];
        }
        warnings.push(
          `Os produtos foram salvos, mas os grupos de opcionais não puderam ser criados (${errorMessage(error)}). Cadastre-os manualmente em "Adicionais".`,
        );
      }
    }

    return NextResponse.json(
      {
        created: {
          categories: createdCategoryIds.length,
          products: productPayload.length,
          addon_groups: createdGroupIds.length,
          addons: createdAddons,
        },
        warnings,
        establishment_id: establishmentId,
      },
      { status: 201 },
    );
  } catch (error) {
    console.error("[ai/import-menu/save] erro inesperado:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Erro inesperado ao salvar o cardápio importado.",
      },
      { status: 500 },
    );
  }
}
