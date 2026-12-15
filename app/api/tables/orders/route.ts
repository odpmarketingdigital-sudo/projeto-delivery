import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import {
  buildInStoreOrderItems,
  type InStoreOrderItemInput,
} from "@/lib/inStoreOrderItems";
import { normalizeInStorePaymentMethod } from "@/lib/paymentLabels";
import { enqueueAutoOrderPrintJobs } from "@/lib/printQueue";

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
  /** Itens (`lib/inStoreOrderItems`); preços sempre recalculados no servidor. */
  items?: InStoreOrderItemInput[];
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

/** Mesa carregada para o lançamento. */
interface TableRow {
  id: string;
  establishment_id: string;
  label: string;
  status: string;
  session_started_at: string | null;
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
  // A montagem (produto, adicionais, meio a meio) é compartilhada com o PDV em
  // `lib/inStoreOrderItems.ts`: nenhum preço/total do navegador é aceito.
  const built = await buildInStoreOrderItems(establishmentId, body.items);
  if (!built.ok) {
    return NextResponse.json({ error: built.error }, { status: 400 });
  }
  const orderItems = built.items;
  const subtotal = built.subtotal;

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

  // Impressão automática (best-effort): balcão/mesa entram como `pendente` e,
  // quando configurado em `/painel/configuracoes`, geram cupom no Balcão/Caixa
  // e/ou ficha na Cozinha. Falha/migração pendente nunca bloqueia o pedido.
  let printQueued = false;
  let printWarning: string | null = null;
  const createdId =
    typeof (created as { id?: unknown } | null)?.id === "string"
      ? (created as { id: string }).id
      : "";
  if (createdId) {
    try {
      const printOutcome = await enqueueAutoOrderPrintJobs({
        establishmentId,
        orderId: createdId,
        includeCounter: true,
        includeKitchen: true,
        context: { service_channel: channel },
      });
      printQueued = printOutcome.queued > 0;
      printWarning = printOutcome.warning;
    } catch (printError) {
      printWarning =
        "Pedido criado, mas não foi possível enfileirar a impressão ESC/POS.";
      console.warn(
        "[tables/orders] Falha ao enfileirar impressão ESC/POS:",
        printError
      );
    }
  }

  return NextResponse.json(
    {
      order: created,
      table: updatedTable,
      print_queued: printQueued,
      print_warning: printWarning,
    },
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
