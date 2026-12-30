import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { deleteProductImageFromStorage, isProductsBucketFile } from "@/lib/supabase/storage";
import {
  requireMenuAccess,
  canManageEstablishment,
  getOwnedEstablishmentId,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import type {
  Category,
  MenuAddon,
  MenuAddonGroup,
  MenuData,
  MenuProduct,
} from "@/lib/types";
import { normalizeProductUnit, readProductUnit } from "@/lib/units";
import {
  normalizeBarcode,
  normalizeSku,
  readBarcode,
  readSku,
} from "@/lib/productCodes";

/** Linha crua de `products` como vem do PostgREST (price pode ser string). */
type ProductRow = Omit<
  MenuProduct,
  "price" | "category_name" | "unit_type" | "sku" | "barcode"
> & {
  price: number | string;
  /** Unidade de medida (migração 20261227000001); ausente em bases antigas. */
  unit_type?: string | null;
  /** SKU/código de barras (migração 20261230000001); ausentes em bases antigas. */
  sku?: string | null;
  barcode?: string | null;
  sort_order?: number | null;
  /** Join opcional: `categories ( name )` quando usado no select. */
  categories?: { name?: string | null } | null;
};

/** Normaliza uma linha do banco para o tipo `MenuProduct` (price → number). */
function mapProduct(row: ProductRow): MenuProduct {
  const { categories, unit_type, ...rest } = row;
  return {
    ...rest,
    category_name: categories?.name ?? null,
    price: Number(row.price) || 0,
    // Produto sem a coluna (base antiga) ou com valor desconhecido vira `un`.
    unit_type: normalizeProductUnit(unit_type),
    // Códigos opcionais: vazio/ausente na base vira `null`.
    sku: normalizeSku(row.sku),
    barcode: normalizeBarcode(row.barcode),
  };
}

/**
 * A coluna `sku`/`barcode` ainda não existe na base (migração
 * 20261230000001 pendente)? Nesse caso o produto é salvo sem os códigos e a
 * resposta traz um `warning` — o cadastro nunca quebra por migração pendente.
 */
function isMissingProductCodeColumn(
  error: { message?: string | null } | null
): boolean {
  const message = error?.message ?? "";
  return (
    /(sku|barcode)/i.test(message) &&
    (/does not exist/i.test(message) || /could not find/i.test(message))
  );
}

/** Aviso devolvido quando os códigos não puderam ser gravados. */
const PRODUCT_CODE_MIGRATION_WARNING =
  "O SKU/código de barras ainda não foi gravado: as colunas `sku` e `barcode` " +
  "não existem em products. Execute a migração " +
  "20261230000001_add_business_segment_and_product_codes.sql no SQL Editor do " +
  "Supabase.";

/**
 * Próxima ordem de ordenação (maior valor atual + 1).
 */
async function nextSortOrder(establishmentId: string): Promise<number> {
  const adminClient = createAdminClient();
  const { data } = await adminClient
    .from("products")
    .select("sort_order")
    .eq("establishment_id", establishmentId)
    .order("sort_order", { ascending: false })
    .limit(1);

  const row = Array.isArray(data) ? data[0] : undefined;
  return (row?.sort_order ?? 0) + 1;
}

/**
 * Verifica se a imagem informada ainda é usada por outro produto da loja.
 *
 * A duplicação de produto (`POST /api/products/duplicate`) reaproveita a URL da
 * imagem original; apagar o arquivo do bucket ao excluir ou trocar a imagem de
 * uma das cópias quebraria a imagem das demais. Nesse caso o arquivo é
 * preservado.
 */
async function isProductImageShared(
  establishmentId: string,
  imageUrl: string,
  excludeProductId: string
): Promise<boolean> {
  if (!imageUrl) return false;

  const adminClient = createAdminClient();
  const { count } = await adminClient
    .from("products")
    .select("id", { count: "exact", head: true })
    .eq("establishment_id", establishmentId)
    .eq("image_url", imageUrl)
    .neq("id", excludeProductId);

  return (count ?? 0) > 0;
}

/**
 * GET /api/products?establishment_id=xxx
 */
export async function GET(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const requestedId = new URL(request.url).searchParams.get(
    "establishment_id"
  );

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    requestedId
  );
  if ("response" in resolved) return resolved.response;
  const establishmentId = resolved.id;

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    establishmentId
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso ao cardápio deste estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();

  const fetchProducts = async (withJoin: boolean) =>
    adminClient
      .from("products")
      .select(withJoin ? "*, categories ( name )" : "*")
      .eq("establishment_id", establishmentId)
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true });

  const [categoriesRes, addonsRes, addonGroupsRes] = await Promise.all([
    adminClient
      .from("categories")
      .select("*")
      .eq("establishment_id", establishmentId)
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true }),
    adminClient
      .from("addons")
      .select("*")
      .eq("establishment_id", establishmentId)
      .order("name", { ascending: true }),
    // Grupos de opcionais (inclui inativos: o painel precisa gerenciá-los).
    // Se a tabela ainda não existir, o erro é ignorado e devolvemos [].
    adminClient
      .from("addon_groups")
      .select("*")
      .eq("establishment_id", establishmentId)
      .order("position", { ascending: true })
      .order("name", { ascending: true }),
  ]);

  let productsRes = await fetchProducts(true);
  if (productsRes.error) {
    const message = String(productsRes.error.message ?? "").toLowerCase();
    const isJoinError =
      message.includes("categories") &&
      (message.includes("relationship") ||
        message.includes("foreign") ||
        message.includes("could not find") ||
        message.includes("does not exist"));
    if (isJoinError) productsRes = await fetchProducts(false);
  }

  if (categoriesRes.error || productsRes.error) {
    return NextResponse.json(
      {
        error:
          categoriesRes.error?.message ??
          productsRes.error?.message ??
          "Falha ao carregar o cardápio. Verifique se as tabelas existem.",
      },
      { status: 400 }
    );
  }

  const categories = (categoriesRes.data as Category[]) ?? [];
  const categoryNameById = new Map(
    categories.map((category) => [category.id, category.name])
  );
  // `as unknown as` é necessário porque, sem os tipos gerados do Supabase, o
  // parser não resolve o join `categories ( name )` e infere `ParserError[]`.
  const products = (
    (productsRes.data as unknown as ProductRow[]) ?? []
  ).map((row) => {
    const mapped = mapProduct(row);
    if (!mapped.category_name && mapped.category_id) {
      mapped.category_name =
        categoryNameById.get(mapped.category_id) ?? null;
    }
    return mapped;
  });

  const payload: MenuData = {
    categories,
    products,
    addons: (addonsRes.data as MenuAddon[]) ?? [],
    addon_groups: addonGroupsRes.error
      ? []
      : ((addonGroupsRes.data as MenuAddonGroup[]) ?? []),
  };

  return NextResponse.json(payload, { status: 200 });
}

/**
 * POST /api/products
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: {
    establishment_id?: string;
    category_id?: string | null;
    name?: string;
    description?: string;
    price?: number | string;
    image_url?: string;
    is_active?: boolean;
    track_stock?: boolean;
    stock_quantity?: number | string;
    /** true = produto vendido meio a meio (2 sabores da mesma categoria). */
    allow_half_half?: boolean;
    /** Unidade de medida: un (padrão) | kg | g | l | ml. */
    unit_type?: string;
    /** Código interno/SKU (opcional, migração 20261230000001). */
    sku?: string | null;
    /** Código de barras EAN/GTIN (opcional, migração 20261230000001). */
    barcode?: string | null;
    sort_order?: number | string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  let establishmentId: string | null;
  if (guard.isSuperAdmin) {
    establishmentId = body.establishment_id?.trim() ?? null;
    if (!establishmentId) {
      return NextResponse.json(
        { error: "Informe o establishment_id do produto." },
        { status: 400 }
      );
    }
  } else {
    establishmentId = await getOwnedEstablishmentId(guard.user.id);
    if (!establishmentId) {
      return NextResponse.json(
        { error: "Sua conta não possui um estabelecimento associado." },
        { status: 403 }
      );
    }
  }

  const name = body.name?.trim();
  const price = Number(body.price);

  if (!name) {
    return NextResponse.json(
      { error: "Informe o nome do produto." },
      { status: 400 }
    );
  }
  if (!Number.isFinite(price) || price < 0) {
    return NextResponse.json(
      { error: "Informe um preço válido (maior ou igual a zero)." },
      { status: 400 }
    );
  }

  // Estoque: quando o controle está desativado, o produto é ilimitado e a
  // quantidade persistida é zerada.
  const trackStock = body.track_stock === true;
  const stockQuantity = Number(body.stock_quantity ?? 0);
  if (!Number.isInteger(stockQuantity) || stockQuantity < 0) {
    return NextResponse.json(
      {
        error:
          "Informe uma quantidade em estoque válida (inteiro maior ou igual a zero).",
      },
      { status: 400 }
    );
  }

  // Unidade de medida: ausente = `un` (payloads antigos continuam válidos).
  const unitType = readProductUnit(body.unit_type);
  if (!unitType) {
    return NextResponse.json(
      { error: "Informe uma unidade de medida válida (un, kg, g, l ou ml)." },
      { status: 400 }
    );
  }

  // SKU e código de barras (migração 20261230000001) — opcionais. Vazio limpa
  // (não grava nada); valor acima do limite ou não-texto é recusado com 400.
  const sku = readSku(body.sku);
  if (!sku.ok) {
    return NextResponse.json({ error: sku.error }, { status: 400 });
  }
  const barcode = readBarcode(body.barcode);
  if (!barcode.ok) {
    return NextResponse.json({ error: barcode.error }, { status: 400 });
  }

  const adminClient = createAdminClient();

  const categoryId = body.category_id?.trim() || null;
  if (categoryId) {
    const { data: category, error: categoryError } = await adminClient
      .from("categories")
      .select("establishment_id")
      .eq("id", categoryId)
      .maybeSingle();
    if (categoryError) {
      return NextResponse.json(
        { error: categoryError.message ?? "Falha ao validar a categoria." },
        { status: 400 }
      );
    }
    if (!category) {
      return NextResponse.json(
        { error: "Categoria não encontrada." },
        { status: 404 }
      );
    }
    if (category.establishment_id !== establishmentId) {
      return NextResponse.json(
        { error: "A categoria informada não pertence a este estabelecimento." },
        { status: 400 }
      );
    }
  }

  const explicitOrder =
    body.sort_order !== undefined ? Number(body.sort_order) : NaN;
  const sort_order = Number.isFinite(explicitOrder)
    ? explicitOrder
    : await nextSortOrder(establishmentId);

  const insertPayload: Record<string, unknown> = {
    establishment_id: establishmentId,
    category_id: categoryId,
    name,
    description: body.description?.trim() ?? "",
    price,
    // Sem foto = string vazia (a coluna é `not null default ''`). A
    // ilustração padrão é resolvida só na leitura, nunca gravada aqui.
    image_url: body.image_url?.trim() ?? "",
    is_active: body.is_active ?? true,
    track_stock: trackStock,
    stock_quantity: trackStock ? stockQuantity : 0,
    allow_half_half: body.allow_half_half === true,
    unit_type: unitType,
    sort_order,
  };
  // Códigos opcionais: só entram no INSERT quando informados (bases sem a
  // migração 20261230000001 continuam criando produtos normalmente).
  if (sku.value !== null) insertPayload.sku = sku.value;
  if (barcode.value !== null) insertPayload.barcode = barcode.value;

  let { data: created, error } = await adminClient
    .from("products")
    .insert(insertPayload)
    .select("*, categories ( name )")
    .single();

  let warning: string | null = null;
  if (error && isMissingProductCodeColumn(error)) {
    const withoutCodes: Record<string, unknown> = { ...insertPayload };
    delete withoutCodes.sku;
    delete withoutCodes.barcode;
    const retry = await adminClient
      .from("products")
      .insert(withoutCodes)
      .select("*, categories ( name )")
      .single();
    created = retry.data;
    error = retry.error;
    warning = PRODUCT_CODE_MIGRATION_WARNING;
  }

  if (error || !created) {
    return NextResponse.json(
      { error: error?.message ?? "Falha ao criar o produto." },
      { status: 400 }
    );
  }

  return NextResponse.json(
    {
      product: mapProduct(created as ProductRow),
      ...(warning ? { warning } : {}),
    },
    { status: 201 }
  );
}

/**
 * PUT /api/products
 */
export async function PUT(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: {
    id?: string;
    name?: string;
    category_id?: string | null;
    description?: string;
    price?: number | string;
    image_url?: string;
    is_active?: boolean;
    track_stock?: boolean;
    stock_quantity?: number | string;
    /** true = produto vendido meio a meio (2 sabores da mesma categoria). */
    allow_half_half?: boolean;
    /** Unidade de medida: un (padrão) | kg | g | l | ml. */
    unit_type?: string;
    /** Código interno/SKU (opcional, migração 20261230000001). */
    sku?: string | null;
    /** Código de barras EAN/GTIN (opcional, migração 20261230000001). */
    barcode?: string | null;
    sort_order?: number | string;
  };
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
      { error: "Informe o id do produto." },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  const { data: existing, error: findError } = await adminClient
    .from("products")
    .select("establishment_id, image_url")
    .eq("id", id)
    .maybeSingle();

  if (findError) {
    return NextResponse.json(
      { error: findError.message ?? "Falha ao localizar o produto." },
      { status: 400 }
    );
  }
  if (!existing) {
    return NextResponse.json({ error: "Produto não encontrado." }, { status: 404 });
  }

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    existing.establishment_id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não pode editar produtos deste estabelecimento." },
      { status: 403 }
    );
  }

  const patch: Record<string, unknown> = {};

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (!name) {
      return NextResponse.json(
        { error: "O nome do produto não pode ficar vazio." },
        { status: 400 }
      );
    }
    patch.name = name;
  }
  if (body.category_id !== undefined) {
    const nextCategoryId = body.category_id?.trim() || null;
    if (nextCategoryId) {
      const { data: category, error: categoryError } = await adminClient
        .from("categories")
        .select("establishment_id")
        .eq("id", nextCategoryId)
        .maybeSingle();
      if (categoryError) {
        return NextResponse.json(
          { error: categoryError.message ?? "Falha ao validar a categoria." },
          { status: 400 }
        );
      }
      if (!category) {
        return NextResponse.json(
          { error: "Categoria não encontrada." },
          { status: 404 }
        );
      }
      if (category.establishment_id !== existing.establishment_id) {
        return NextResponse.json(
          {
            error: "A categoria informada não pertence a este estabelecimento.",
          },
          { status: 400 }
        );
      }
    }
    patch.category_id = nextCategoryId;
  }
  if (body.description !== undefined) {
    patch.description = body.description.trim();
  }
  if (body.price !== undefined) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price < 0) {
      return NextResponse.json(
        { error: "Informe um preço válido (maior ou igual a zero)." },
        { status: 400 }
      );
    }
    patch.price = price;
  }
  if (body.image_url !== undefined) {
    // Grava exatamente o que o lojista informou. A ilustração padrão de
    // produto é resolvida apenas na exibição (`lib/products/productImage.ts`)
    // e nunca é persistida em `products.image_url`.
    patch.image_url = body.image_url?.trim() ?? "";
  }
  if (body.is_active !== undefined) {
    patch.is_active = Boolean(body.is_active);
  }
  if (body.track_stock !== undefined) {
    patch.track_stock = Boolean(body.track_stock);
  }
  if (body.stock_quantity !== undefined) {
    const stockQuantity = Number(body.stock_quantity);
    if (!Number.isInteger(stockQuantity) || stockQuantity < 0) {
      return NextResponse.json(
        {
          error:
            "Informe uma quantidade em estoque válida (inteiro maior ou igual a zero).",
        },
        { status: 400 }
      );
    }
    patch.stock_quantity = stockQuantity;
  }
  if (body.allow_half_half !== undefined) {
    patch.allow_half_half = Boolean(body.allow_half_half);
  }
  if (body.unit_type !== undefined) {
    const unitType = readProductUnit(body.unit_type);
    if (!unitType) {
      return NextResponse.json(
        { error: "Informe uma unidade de medida válida (un, kg, g, l ou ml)." },
        { status: 400 }
      );
    }
    patch.unit_type = unitType;
  }
  // SKU e código de barras (migração 20261230000001) — opcionais. Vazio grava
  // `null` (limpa o campo); valor acima do limite ou não-texto é recusado.
  if (body.sku !== undefined) {
    const sku = readSku(body.sku);
    if (!sku.ok) {
      return NextResponse.json({ error: sku.error }, { status: 400 });
    }
    patch.sku = sku.value;
  }
  if (body.barcode !== undefined) {
    const barcode = readBarcode(body.barcode);
    if (!barcode.ok) {
      return NextResponse.json({ error: barcode.error }, { status: 400 });
    }
    patch.barcode = barcode.value;
  }
  // Desativar o controle de estoque zera a quantidade (estoque ilimitado).
  if (patch.track_stock === false) {
    patch.stock_quantity = 0;
  }
  if (body.sort_order !== undefined) {
    const order = Number(body.sort_order);
    if (!Number.isFinite(order)) {
      return NextResponse.json(
        { error: "Informe uma ordenação válida para o produto." },
        { status: 400 }
      );
    }
    patch.sort_order = order;
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json(
      { error: "Nenhum campo para atualizar." },
      { status: 400 }
    );
  }

  let { data: updated, error: updateError } = await adminClient
    .from("products")
    .update(patch)
    .eq("id", id)
    .select("*, categories ( name )")
    .single();

  // Base sem as colunas `sku`/`barcode` (migração 20261230000001 pendente):
  // salva o restante e avisa, como nas demais colunas novas.
  let warning: string | null = null;
  if (updateError && isMissingProductCodeColumn(updateError)) {
    const withoutCodes: Record<string, unknown> = { ...patch };
    delete withoutCodes.sku;
    delete withoutCodes.barcode;
    if (Object.keys(withoutCodes).length > 0) {
      const retry = await adminClient
        .from("products")
        .update(withoutCodes)
        .eq("id", id)
        .select("*, categories ( name )")
        .single();
      updated = retry.data;
      updateError = retry.error;
      warning = PRODUCT_CODE_MIGRATION_WARNING;
    }
  }

  if (updateError || !updated) {
    return NextResponse.json(
      { error: updateError?.message ?? "Falha ao atualizar o produto." },
      { status: 400 }
    );
  }

  // Se a imagem foi alterada, remove a antiga do bucket para evitar órfãos —
  // exceto quando outro produto (ex.: uma cópia) ainda usa a mesma URL ou
  // quando o valor não é um arquivo do Storage (caminhos locais de `public/`,
  // como as ilustrações padrão `/pastel.webp`, jamais são removidos).
  const newImageUrl = body.image_url?.trim();
  const oldImageUrl = existing.image_url ?? undefined;
  if (
    newImageUrl !== undefined &&
    newImageUrl !== oldImageUrl &&
    isProductsBucketFile(oldImageUrl)
  ) {
    const sharedImage = await isProductImageShared(
      existing.establishment_id,
      oldImageUrl ?? "",
      id
    );
    if (!sharedImage) {
      await deleteProductImageFromStorage(oldImageUrl);
    }
  }

  return NextResponse.json(
    {
      product: mapProduct(updated as ProductRow),
      ...(warning ? { warning } : {}),
    },
    { status: 200 }
  );
}

/**
 * DELETE /api/products
 */
export async function DELETE(request: Request) {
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
      { error: "Informe o id do produto." },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  const { data: existing, error: findError } = await adminClient
    .from("products")
    .select("establishment_id, image_url")
    .eq("id", id)
    .maybeSingle();

  if (findError) {
    return NextResponse.json(
      { error: findError.message ?? "Falha ao localizar o produto." },
      { status: 400 }
    );
  }
  if (!existing) {
    return NextResponse.json({ error: "Produto não encontrado." }, { status: 404 });
  }

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    existing.establishment_id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não pode excluir produtos deste estabelecimento." },
      { status: 403 }
    );
  }

  // 1. Remove a imagem do bucket `products` (evita arquivos órfãos) — apenas
  //    quando a URL aponta para um arquivo do Storage (caminhos locais de
  //    `public/`, como `/pastel.webp`, nunca são removidos) e a mesma URL não
  //    é usada por outro produto (duplicado/cópia).
  if (isProductsBucketFile(existing.image_url)) {
    const sharedImage = await isProductImageShared(
      existing.establishment_id,
      existing.image_url ?? "",
      id
    );
    if (!sharedImage) {
      await deleteProductImageFromStorage(existing.image_url ?? undefined);
    }
  }

  // 2. Remove o registro do banco de dados.
  const { error: deleteError } = await adminClient
    .from("products")
    .delete()
    .eq("id", id);

  if (deleteError) {
    return NextResponse.json(
      { error: deleteError.message ?? "Falha ao excluir o produto." },
      { status: 400 }
    );
  }

  return NextResponse.json({ success: true, id }, { status: 200 });
}