import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { normalizeInStorePaymentMethod } from "@/lib/paymentLabels";
import {
  HALF_HALF_FLAVOR_COUNT,
  resolveHalfHalfBasePrice,
  toHalfHalfSelection,
  withHalfHalfLabel,
} from "@/lib/halfHalf";
import type { HalfHalfFlavor, PanelOrderItem } from "@/lib/types";

/**
 * POST /api/tables/orders — lançamento de pedido NO SALÃO.
 *
 * Cria um pedido de **Mesa** (`service_channel = "table"`, com `table_id`) ou de
 * **Balcão** (`service_channel = "counter"`, sem mesa) direto do painel, sem
 * passar pelo checkout público. Regras:
 *
 * - `delivery_type` continua sendo `retirada`: mesa/balcão não têm entrega, e
 *   isso mantém WhatsApp, rastreio e relatórios existentes funcionando;
 * - `delivery_fee` é sempre 0 e o endereço fica vazio (`{}`);
 * - preços são recalculados no servidor a partir de `products`/`addons` — o
 *   total enviado pelo navegador nunca é aceito;
 * - meio a meio: o 1º sabor é sempre o produto escolhido e o 2º precisa ser
 *   ativo, da MESMA categoria e também habilitado (`allow_half_half`); o preço
 *   é o do sabor mais caro (`lib/halfHalf`), igual ao checkout da vitrine;
 * - a mesa escolhida é marcada como `ocupada` e recebe `session_started_at` na
 *   primeira comanda (a sessão só termina em `PUT /api/tables { action:
 *   "close" }`);
 * - não há cobrança online: `payment_method` usa os códigos do salão
 *   (`lib/paymentLabels` → `IN_STORE_PAYMENT_OPTIONS`) e o pedido nasce com
 *   `payment_status = "pendente"`, sendo quitado no painel (ver `PATCH`).
 *
 * PATCH /api/tables/orders — marca/desmarca o pedido como **pago** no salão.
 *
 * Usado pela comanda da mesa: cada pedido pode ser quitado individualmente
 * (conta dividida) e o resumo da mesa (`GET /api/tables` e `GET
 * /api/tables/session`) passa a mostrar quanto já foi recebido.
 */

/** Quantidade máxima de itens distintos em um lançamento. */
const MAX_ITEMS = 100;

/** Corpo esperado pelo POST. */
interface InStoreOrderBody {
  /** Estabelecimento alvo (obrigatório para `super_admin`). */
  establishment_id?: string;
  /** Canal do pedido: `table` (mesa) ou `counter` (balcão). */
  channel?: string;
  /** Mesa escolhida (obrigatória no canal `table`). */
  table_id?: string;
  /** Nome do cliente na comanda (opcional). */
  customer_name?: string;
  /** Forma de pagamento do salão (`normalizeInStorePaymentMethod`). */
  payment_method?: string;
  /** Observação geral da comanda. */
  notes?: string;
  items?: Array<{
    productId?: string;
    quantity?: number;
    addonIds?: string[];
    /**
     * Meio a meio: dois ids de sabor, sendo o 1º o próprio produto do item.
     * Ausente/vazio = produto inteiro (comportamento padrão).
     */
    halfHalfFlavorIds?: string[];
    notes?: string;
  }>;
}

/** Corpo esperado pelo PATCH (marcar/desmarcar pagamento). */
interface InStoreOrderPaymentBody {
  /** Pedido alvo. */
  order_id?: string;
  /** `mark_paid` (padrão) | `mark_unpaid`. */
  action?: string;
  /**
   * Forma de pagamento recebida ao quitar ESTE pedido na comanda (conta
   * dividida: cada um pode pagar de um jeito). Aceita os códigos de
   * `IN_STORE_PAYMENT_OPTIONS`; ausente = mantém a forma do lançamento.
   */
  payment_method?: string;
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Mesa carregada para o lançamento. */
interface TableRow {
  id: string;
  establishment_id: string;
  label: string;
  status: string;
  session_started_at: string | null;
}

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
}

/**
 * POST /api/tables/orders
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: InStoreOrderBody;
  try {
    body = (await request.json()) as InStoreOrderBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    typeof body.establishment_id === "string" ? body.establishment_id : null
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
      { error: "Você não tem acesso aos pedidos deste estabelecimento." },
      { status: 403 }
    );
  }

  const channel = body.channel === "table" ? "table" : "counter";
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (rawItems.length === 0) {
    return NextResponse.json(
      { error: "Adicione pelo menos um item ao pedido." },
      { status: 400 }
    );
  }
  if (rawItems.length > MAX_ITEMS) {
    return NextResponse.json(
      { error: `O pedido pode ter no máximo ${MAX_ITEMS} itens.` },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  // ---- Mesa -----------------------------------------------------------------
  let table: TableRow | null = null;
  if (channel === "table") {
    const tableId = typeof body.table_id === "string" ? body.table_id.trim() : "";
    if (!tableId) {
      return NextResponse.json(
        { error: "Escolha a mesa que vai receber o pedido." },
        { status: 400 }
      );
    }

    const { data: tableData, error: tableError } = await adminClient
      .from("restaurant_tables")
      .select("id, establishment_id, label, status, session_started_at")
      .eq("id", tableId)
      .maybeSingle();

    if (tableError) {
      return NextResponse.json(
        { error: tableError.message ?? "Falha ao carregar a mesa." },
        { status: 400 }
      );
    }
    if (!tableData || (tableData as TableRow).establishment_id !== establishmentId) {
      return NextResponse.json(
        { error: "Mesa não encontrada neste estabelecimento." },
        { status: 404 }
      );
    }
    table = tableData as TableRow;
  }

  // ---- Itens (preços sempre recalculados a partir do banco) -----------------
  // `category_id`/`allow_half_half` são opcionais: em bases antigas as colunas
  // podem não existir (migração do meio a meio). Nesse caso a consulta é
  // repetida com o conjunto mínimo — o meio a meio fica indisponível, mas o
  // lançamento normal continua funcionando.
  const productsQuery = (fields: string) =>
    adminClient
      .from("products")
      .select(fields)
      .eq("establishment_id", establishmentId);

  let { data: productRows, error: productsError } = await productsQuery(
    "id, name, price, is_active, category_id, allow_half_half"
  );

  if (productsError && /category_id|allow_half_half/i.test(productsError.message ?? "")) {
    ({ data: productRows, error: productsError } = await productsQuery(
      "id, name, price, is_active"
    ));
  }

  if (productsError) {
    return NextResponse.json(
      { error: productsError.message ?? "Falha ao carregar os produtos." },
      { status: 400 }
    );
  }

  const productById = new Map(
    ((productRows ?? []) as unknown as ProductRow[]).map((row) => [row.id, row])
  );

  const addonIds = [
    ...new Set(
      rawItems.flatMap((item) =>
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
    return NextResponse.json(
      { error: addonsError.message ?? "Falha ao carregar os adicionais." },
      { status: 400 }
    );
  }

  const addonById = new Map(
    ((addonRows ?? []) as Array<{
      id: string;
      product_id: string;
      name: string;
      price: number | string;
      is_active: boolean;
    }>).map((row) => [row.id, row])
  );

  const orderItems: PanelOrderItem[] = [];
  let subtotal = 0;

  for (const item of rawItems) {
    const productId = item.productId?.trim() ?? "";
    const product = productById.get(productId);
    if (!product || !product.is_active) {
      return NextResponse.json(
        { error: "Um dos itens do pedido não está mais disponível." },
        { status: 400 }
      );
    }

    const quantity = Math.floor(Number(item.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 99) {
      return NextResponse.json(
        { error: `Quantidade inválida para "${product.name}".` },
        { status: 400 }
      );
    }

    const selectedAddons: Array<{ id: string; name: string; price: number }> = [];
    let addonsPrice = 0;
    const selectedAddonIds = Array.isArray(item.addonIds) ? item.addonIds : [];

    for (const addonId of selectedAddonIds) {
      const addon = addonById.get(addonId);
      if (!addon || !addon.is_active || addon.product_id !== productId) {
        return NextResponse.json(
          { error: `Adicional inválido para "${product.name}".` },
          { status: 400 }
        );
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
        return NextResponse.json(
          { error: `Escolha ${HALF_HALF_FLAVOR_COUNT} sabores no meio a meio.` },
          { status: 400 }
        );
      }
      if (flavorIds[0] !== product.id) {
        return NextResponse.json(
          {
            error: `O primeiro sabor do meio a meio precisa ser "${product.name}".`,
          },
          { status: 400 }
        );
      }
      if (product.allow_half_half !== true) {
        return NextResponse.json(
          { error: `"${product.name}" não está habilitado para meio a meio.` },
          { status: 400 }
        );
      }

      const secondFlavor = productById.get(flavorIds[1]);
      if (!secondFlavor || !secondFlavor.is_active) {
        return NextResponse.json(
          { error: "O segundo sabor do meio a meio não está mais disponível." },
          { status: 400 }
        );
      }
      if (secondFlavor.allow_half_half !== true) {
        return NextResponse.json(
          {
            error: `"${secondFlavor.name}" não está habilitado para meio a meio.`,
          },
          { status: 400 }
        );
      }
      if ((secondFlavor.category_id ?? null) !== (product.category_id ?? null)) {
        return NextResponse.json(
          {
            error:
              "Os sabores do meio a meio precisam ser da mesma categoria do cardápio.",
          },
          { status: 400 }
        );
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
        return NextResponse.json(
          {
            error: `Ajuste o preço de "${product.name}" e "${secondFlavor.name}": o meio a meio precisa dos dois valores.`,
          },
          { status: 400 }
        );
      }

      basePrice = halfHalfPrice;
      itemName = withHalfHalfLabel(product.name, flavors);
      halfHalf = toHalfHalfSelection(flavors);
    }

    const unitPrice = roundCurrency(basePrice + addonsPrice);
    const lineTotal = roundCurrency(unitPrice * quantity);
    subtotal += lineTotal;

    const itemNotes = item.notes?.trim();

    orderItems.push({
      product_id: product.id,
      name: itemName,
      quantity,
      unit_price: unitPrice,
      line_total: lineTotal,
      addons: selectedAddons,
      ...(halfHalf ? { half_half: halfHalf } : {}),
      ...(itemNotes ? { notes: itemNotes } : {}),
    });
  }

  subtotal = roundCurrency(subtotal);

  // ---- Comanda --------------------------------------------------------------
  const paymentMethod = normalizeInStorePaymentMethod(body.payment_method);
  const customerName =
    (body.customer_name ?? "").trim().slice(0, 80) ||
    table?.label ||
    "Balcão";
  const notesValue = (body.notes ?? "").trim().slice(0, 500);

  const orderPayload: Record<string, unknown> = {
    establishment_id: establishmentId,
    customer_name: customerName,
    customer_phone: null,
    customer_address: {},
    items: orderItems,
    subtotal,
    delivery_fee: 0,
    total: subtotal,
    total_amount: subtotal,
    payment_method: paymentMethod,
    change_for: null,
    notes: notesValue || null,
    status: "pendente",
    // Pagamento no salão é confirmado manualmente na comanda (ver PATCH).
    payment_status: "pendente",
    // Mesa/balcão não têm entrega: `delivery_type` segue sendo a modalidade
    // logística (`retirada`), o que preserva WhatsApp, rastreio e relatórios.
    delivery_type: "retirada",
    service_channel: channel,
    table_id: table?.id ?? null,
    table_label: table?.label ?? null,
  };

  const { data: created, error: insertError } = await adminClient
    .from("orders")
    .insert(orderPayload)
    .select("*")
    .single();

  if (insertError) {
    const message = insertError.message ?? "";
    if (/does not exist|could not find|schema cache/i.test(message)) {
      const isChannelColumn = /service_channel|table_id|table_label/i.test(
        message
      );
      return NextResponse.json(
        {
          error: isChannelColumn
            ? "Canais de salão indisponíveis: execute a migração 20261202000001_create_restaurant_tables_and_service_channels.sql no Supabase."
            : message,
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: message || "Falha ao criar o pedido." },
      { status: 400 }
    );
  }

  // Mesa ocupada: `session_started_at` marca a abertura da conta e só é
  // preenchido na primeira comanda da sessão (as seguintes mantêm o horário).
  //
  // O marco inicial é o `created_at` do próprio pedido de abertura (relógio do
  // banco): é por essa data que a comanda decide quais pedidos já entregues
  // ainda pertencem à sessão (`lib/tableSession.ts`), então usar o mesmo
  // relógio do pedido evita perder o primeiro lançamento por diferença de
  // horário entre a aplicação e o Postgres.
  let updatedTable: TableRow | null = null;
  if (table) {
    const createdRow = created as { created_at?: string | null } | null;
    const sessionStartedAt =
      table.session_started_at ??
      createdRow?.created_at ??
      new Date().toISOString();

    const { data: tableUpdate } = await adminClient
      .from("restaurant_tables")
      .update({
        status: "ocupada",
        session_started_at: sessionStartedAt,
      })
      .eq("id", table.id)
      .select("id, establishment_id, label, status, session_started_at")
      .maybeSingle();
    updatedTable = (tableUpdate as TableRow | null) ?? null;
  }

  return NextResponse.json(
    { order: created, table: updatedTable },
    { status: 201 }
  );
}

/**
 * PATCH /api/tables/orders
 *
 * Quita (ou reabre) o pagamento de um pedido do salão:
 *
 * - `{ order_id, action: "mark_paid" }`   → `payment_status = "pago"`;
 * - `{ order_id, action: "mark_unpaid" }` → volta para `"pendente"`.
 *
 * Não mexe em `status` (produção/entrega seguem o fluxo normal do painel) e
 * recusa pedidos cancelados. O resumo da mesa é recalculado no próximo
 * `GET /api/tables` / `GET /api/tables/session`.
 */
export async function PATCH(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: InStoreOrderPaymentBody;
  try {
    body = (await request.json()) as InStoreOrderPaymentBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
  if (!orderId) {
    return NextResponse.json(
      { error: "Informe o pedido (order_id)." },
      { status: 400 }
    );
  }

  const markPaid =
    body.action === "mark_paid"
      ? true
      : body.action === "mark_unpaid"
        ? false
        : null;
  if (markPaid === null) {
    return NextResponse.json(
      { error: 'Ação inválida: use "mark_paid" ou "mark_unpaid".' },
      { status: 400 }
    );
  }

  const adminClient = createAdminClient();

  const { data: orderData, error: orderError } = await adminClient
    .from("orders")
    .select("id, establishment_id, status, table_id, table_label")
    .eq("id", orderId)
    .maybeSingle();

  if (orderError) {
    return NextResponse.json(
      { error: orderError.message ?? "Falha ao carregar o pedido." },
      { status: 400 }
    );
  }

  const order = orderData as {
    id: string;
    establishment_id: string;
    status: string | null;
    table_id: string | null;
    table_label: string | null;
  } | null;

  if (!order) {
    return NextResponse.json(
      { error: "Pedido não encontrado." },
      { status: 404 }
    );
  }

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    order.establishment_id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso aos pedidos deste estabelecimento." },
      { status: 403 }
    );
  }

  if (order.status === "cancelado") {
    return NextResponse.json(
      { error: "Pedido cancelado não pode ser marcado como pago." },
      { status: 409 }
    );
  }

  // Forma de pagamento recebida ao quitar este pedido (conta dividida).
  // Em `mark_unpaid` é ignorada: o pedido volta a "a receber".
  const paymentMethod =
    markPaid &&
    typeof body.payment_method === "string" &&
    body.payment_method.trim()
      ? normalizeInStorePaymentMethod(body.payment_method)
      : null;

  const paymentPayload: Record<string, unknown> = {
    payment_status: markPaid ? "pago" : "pendente",
  };
  if (paymentMethod) paymentPayload.payment_method = paymentMethod;

  const applyPayment = () =>
    adminClient
      .from("orders")
      .update(paymentPayload)
      .eq("id", orderId)
      .select("id, table_id, table_label, payment_status, total")
      .maybeSingle();

  let { data: updated, error: updateError } = await applyPayment();

  // `payment_method` pode não existir em bases antigas (migração pendente):
  // repete a quitação sem ele para não travar o caixa.
  if (
    updateError &&
    paymentMethod &&
    /payment_method/i.test(updateError.message ?? "")
  ) {
    delete paymentPayload.payment_method;
    ({ data: updated, error: updateError } = await applyPayment());
  }

  if (updateError) {
    const message = updateError.message ?? "";
    if (/payment_status/i.test(message)) {
      return NextResponse.json(
        {
          error:
            "Marcação de pagamento indisponível: execute a migração 20261110000028_add_asaas_pix_online_payments.sql no Supabase.",
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: message || "Falha ao atualizar o pagamento." },
      { status: 400 }
    );
  }

  return NextResponse.json({ order: updated }, { status: 200 });
}
