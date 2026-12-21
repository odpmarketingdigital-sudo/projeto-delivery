/**
 * Pagamento parcial / múltiplas formas de pagamento no PDV (`/painel/pdv`).
 *
 *   GET  /api/pdv/payments?establishment_id=…
 *     Lista as vendas do PDV com pagamento parcial em aberto
 *     (`orders.payment_status = 'parcial'`), com total, já pago, restante e as
 *     parcelas recebidas — é o que o painel mostra para retomar um recebimento
 *     que ficou pela metade.
 *
 *   POST /api/pdv/payments
 *     Registra UMA parcela (valor a receber agora + forma de pagamento):
 *      - sem `order_id` (primeira parcela): cria a venda com as mesmas regras
 *        de `POST /api/pdv/checkout` (`lib/pdvOrder`) e grava o pedido com
 *        `payment_status = 'parcial'` (ou `'pago'` se a parcela já cobrir o
 *        total);
 *      - com `order_id`: soma a parcela à venda já aberta e só marca o pedido
 *        como `'pago'` quando o saldo zera.
 *
 * Integridade de caixa: cada parcela entra em `cash_register_movements` com a
 * SUA forma de pagamento e o SEU valor (`amount` da parcela — nunca o total da
 * venda), então R$ 100,00 em R$ 30,00 (Dinheiro) + R$ 70,00 (Crédito) viram
 * dois lançamentos de gaveta (+30 Dinheiro e +70 Crédito), sem duplicar a
 * venda. As parcelas ficam em `pdv_partial_payments` (migração
 * 20261221000001): é a soma delas que define o saldo — o servidor recalcula
 * tudo e recusa qualquer parcela acima do restante (troco só existe em
 * dinheiro, via `cash_received`).
 *
 * Pedido "Parcialmente pago": se o operador fechar o painel no meio, a venda
 * continua no banco com `payment_status = 'parcial'` e o que já entrou no caixa
 * não se perde — ela aparece na lista de parciais em aberto para ser retomada.
 */

import { NextResponse } from "next/server";
import { normalizeCardBrandName } from "@/lib/cardBrands";
import {
  CASH_REGISTER_MIGRATION_MESSAGE,
  fetchOpenCashRegister,
  isCashRegisterSchemaMissing,
  recordCashSaleMovements,
  type CashAdminClient,
} from "@/lib/cashRegister";
import {
  inStoreCardType,
  normalizeInStorePaymentMethod,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import {
  normalizePdvServiceChannel,
  pdvChannelDeliveryType,
  pdvChannelRequiresAddress,
  pdvServiceChannelLabel,
  planPdvPartialPayment,
  roundCurrency,
  type PdvPartialPaymentPlan,
  type PdvServiceChannel,
} from "@/lib/pdv";
import {
  buildPdvOrderDraft,
  insertPdvOrder,
  readPdvAddress,
  readText,
  type PdvDeliveryAddress,
  type PdvOrderBody,
} from "@/lib/pdvOrder";
import { enqueueAutoOrderPrintJobs } from "@/lib/printQueue";
import {
  canManageEstablishment,
  requireMenuAccess,
  resolveMenuEstablishment,
} from "@/lib/supabase/menuGuard";
import { createAdminClient } from "@/lib/supabase/server";
import type {
  OrderStatus,
  PanelOrderItem,
  PdvPartialPaymentLine,
  PdvPartialPaymentResult,
  PdvPartialSale,
  PdvPartialSalesResponse,
} from "@/lib/types";

/** Migração que cria a tabela de parcelas do PDV. */
export const PDV_PARTIAL_PAYMENTS_MIGRATION_FILE =
  "20261221000001_create_pdv_partial_payments.sql";

/** Mensagem padrão quando a migração do pagamento parcial está pendente. */
export const PDV_PARTIAL_PAYMENTS_MIGRATION_MESSAGE = `Pagamento parcial indisponível: execute a migração ${PDV_PARTIAL_PAYMENTS_MIGRATION_FILE} no Supabase.`;

/** Corpo do POST: campos do carrinho (`PdvOrderBody`) + a parcela. */
interface PdvPaymentBody extends PdvOrderBody {
  /** Venda já aberta (parcelas seguintes); ausente na primeira parcela. */
  order_id?: string;
  /** Forma de pagamento desta parcela (`IN_STORE_PAYMENT_OPTIONS`). */
  payment_method?: unknown;
  /** Valor a receber AGORA (alocado na venda; nunca acima do restante). */
  amount?: unknown;
  /** Dinheiro entregue (somente dinheiro; a sobra vira troco). */
  cash_received?: unknown;
  /** Bandeira do cartão (opcional; só cartão). */
  card_brand?: unknown;
}

/** Linha de `orders` usada nas duas rotas. */
interface PartialOrderRow {
  id: string;
  total?: number | string | null;
  subtotal?: number | string | null;
  discount_amount?: number | string | null;
  delivery_fee?: number | string | null;
  payment_status?: string | null;
  status?: string | null;
  payment_method?: string | null;
  card_type?: string | null;
  card_brand?: string | null;
  service_channel?: string | null;
  table_id?: string | null;
  table_label?: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  customer_address?: unknown;
  notes?: string | null;
  items?: PanelOrderItem[] | null;
  counter_senha?: string | null;
  created_at?: string | null;
}

/** Linha de `pdv_partial_payments`. */
interface PartialPaymentRow {
  amount: number | string | null;
  payment_method: string | null;
  card_type: string | null;
  card_brand: string | null;
  cash_received: number | string | null;
  change_amount: number | string | null;
  created_at?: string | null;
}

/** Campos de `orders` lidos pelos dois endpoints (sem `counter_senha`). */
const PARTIAL_ORDER_FIELDS = [
  "id",
  "total",
  "subtotal",
  "discount_amount",
  "delivery_fee",
  "payment_status",
  "status",
  "payment_method",
  "card_type",
  "card_brand",
  "service_channel",
  "table_id",
  "table_label",
  "customer_name",
  "customer_phone",
  "customer_address",
  "notes",
  "items",
  "created_at",
] as const;

/** Mesma lista + a senha do balcão (coluna da migração do pagamento parcial). */
const PARTIAL_ORDER_FIELDS_WITH_SENHA = [
  ...PARTIAL_ORDER_FIELDS,
  "counter_senha",
] as const;

/** `true` quando o erro do PostgREST é "tabela/coluna não existe". */
function isMissingSchemaError(message: string | undefined): boolean {
  return /does not exist|could not find|schema cache/i.test(message ?? "");
}

/**
 * Garante que a tabela `pdv_partial_payments` existe antes de criar o pedido —
 * assim uma migração pendente vira erro limpo em vez de deixar a venda criada
 * sem o primeiro recebimento.
 */
async function ensurePartialSchema(client: CashAdminClient): Promise<string | null> {
  const { error } = await client.from("pdv_partial_payments").select("id").limit(1);
  if (!error) return null;
  if (isMissingSchemaError(error.message)) {
    return PDV_PARTIAL_PAYMENTS_MIGRATION_MESSAGE;
  }
  return error.message ?? "Falha ao consultar os pagamentos parciais.";
}

/** Carrega as parcelas das vendas informadas, agrupadas por `order_id`. */
async function loadPartialPayments(
  client: CashAdminClient,
  orderIds: string[]
): Promise<{
  byOrder: Map<string, PartialPaymentRow[]>;
  missing: boolean;
  error: string | null;
}> {
  const byOrder = new Map<string, PartialPaymentRow[]>();
  if (orderIds.length === 0) return { byOrder, missing: false, error: null };

  const { data, error } = await client
    .from("pdv_partial_payments")
    .select(
      "order_id, amount, payment_method, card_type, card_brand, cash_received, change_amount, created_at"
    )
    .in("order_id", orderIds)
    .order("created_at", { ascending: true });

  if (error) {
    if (isMissingSchemaError(error.message)) {
      return { byOrder, missing: true, error: null };
    }
    return {
      byOrder,
      missing: false,
      error: error.message ?? "Falha ao carregar os pagamentos parciais.",
    };
  }

  for (const raw of (data ?? []) as Array<PartialPaymentRow & { order_id?: string }>) {
    const orderId = typeof raw.order_id === "string" ? raw.order_id : "";
    if (!orderId) continue;
    const list = byOrder.get(orderId) ?? [];
    list.push(raw);
    byOrder.set(orderId, list);
  }
  return { byOrder, missing: false, error: null };
}

/** Converte a linha do banco na linha pública (`PdvPartialPaymentLine`). */
function toPartialLine(row: PartialPaymentRow): PdvPartialPaymentLine {
  return {
    method: normalizeInStorePaymentMethod(row.payment_method),
    amount: roundCurrency(Number(row.amount) || 0),
    card_type: row.card_type ?? null,
    card_brand: normalizeCardBrandName(row.card_brand) ?? null,
    cash_received:
      row.cash_received === null || row.cash_received === undefined
        ? null
        : roundCurrency(Number(row.cash_received) || 0),
    change_amount:
      row.change_amount === null || row.change_amount === undefined
        ? null
        : roundCurrency(Number(row.change_amount) || 0),
    created_at: row.created_at ?? new Date().toISOString(),
  };
}

/** Soma das parcelas recebidas de uma venda. */
function sumPaid(rows: PartialPaymentRow[]): number {
  return roundCurrency(
    rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0)
  );
}

/**
 * Forma predominante da venda (maior parcela; empate fica com a primeira) —
 * vai para `orders.payment_method`/`card_type`/`card_brand` ao quitar.
 */
function pickPrimaryPayment(rows: PartialPaymentRow[]): {
  method: InStorePaymentMethod;
  cardType: string | null;
  cardBrand: string | null;
} {
  let best: PartialPaymentRow | null = null;
  for (const row of rows) {
    const amount = Number(row.amount) || 0;
    if (!best || amount > (Number(best.amount) || 0)) best = row;
  }
  if (!best) {
    return { method: "dinheiro", cardType: null, cardBrand: null };
  }
  const method = normalizeInStorePaymentMethod(best.payment_method);
  return {
    method,
    cardType: inStoreCardType(method),
    cardBrand: normalizeCardBrandName(best.card_brand) ?? null,
  };
}

/**
 * Marca o pedido como `pago` com a forma predominante. Tolera bases sem
 * `card_type`/`card_brand`/`payment_status` (mesma degradação do insert em
 * `lib/pdvOrder`). Devolve `null` em sucesso ou a mensagem de erro.
 */
async function markOrderPaid(
  client: CashAdminClient,
  orderId: string,
  establishmentId: string,
  primary: { method: InStorePaymentMethod; cardType: string | null; cardBrand: string | null }
): Promise<string | null> {
  let payload: Record<string, unknown> = {
    payment_status: "pago",
    payment_method: primary.method,
    card_type: primary.cardType,
    card_brand: primary.cardBrand,
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { error } = await client
      .from("orders")
      .update(payload)
      .eq("id", orderId)
      .eq("establishment_id", establishmentId);
    if (!error) return null;

    const message = error.message ?? "";
    const next = { ...payload };
    let degraded = false;
    for (const column of ["payment_status", "card_type", "card_brand"]) {
      if (column in next && new RegExp(column, "i").test(message)) {
        delete next[column];
        degraded = true;
      }
    }
    if (!degraded) return message || "Falha ao atualizar o pedido.";
    payload = next;
  }
  return "Falha ao atualizar o pedido.";
}

/** Grava UMA parcela em `pdv_partial_payments`. */
async function insertPartialRow(
  client: CashAdminClient,
  args: {
    establishmentId: string;
    orderId: string;
    plan: PdvPartialPaymentPlan;
    method: InStorePaymentMethod;
    cardType: string | null;
    cardBrand: string | null;
  }
): Promise<
  { ok: true; row: PartialPaymentRow } | { ok: false; response: NextResponse }
> {
  const { data, error } = await client
    .from("pdv_partial_payments")
    .insert({
      establishment_id: args.establishmentId,
      order_id: args.orderId,
      amount: args.plan.amount,
      payment_method: args.method,
      card_type: args.cardType,
      card_brand: args.cardBrand,
      cash_received: args.plan.cashReceived,
      change_amount: args.plan.cashReceived !== null ? args.plan.change : null,
    })
    .select(
      "amount, payment_method, card_type, card_brand, cash_received, change_amount, created_at"
    )
    .single();

  if (error) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: isMissingSchemaError(error.message)
            ? PDV_PARTIAL_PAYMENTS_MIGRATION_MESSAGE
            : error.message ?? "Falha ao registrar o pagamento parcial.",
        },
        { status: 400 }
      ),
    };
  }

  return { ok: true, row: data as PartialPaymentRow };
}

/**
 * Lança a parcela na gaveta do turno aberto (`cash_register_movements`).
 *
 * Entra SÓ o valor da parcela (`plan.amount`), com a forma de pagamento dela —
 * o total da venda nunca é lançado de novo. O desconto da venda vai no primeiro
 * movimento do pedido (mesma regra do checkout). Sem caixa aberto a venda
 * continua e a resposta traz o aviso em `warning`.
 */
async function recordPartialCash(
  client: CashAdminClient,
  args: {
    establishmentId: string;
    orderId: string;
    plan: PdvPartialPaymentPlan;
    method: InStorePaymentMethod;
    cardType: string | null;
    cardBrand: string | null;
    discount: number;
    note: string;
  }
): Promise<{ registerId: string | null; warning: string | null }> {
  const open = await fetchOpenCashRegister(client, args.establishmentId);

  if (open.missingSchema) {
    return { registerId: null, warning: CASH_REGISTER_MIGRATION_MESSAGE };
  }
  if (open.error) {
    return {
      registerId: null,
      warning: `Pagamento registrado, mas o caixa não pôde ser consultado: ${open.error}`,
    };
  }
  if (!open.register) {
    return {
      registerId: null,
      warning:
        "Pagamento registrado sem movimentar o caixa: abra o caixa no PDV para controlar a gaveta.",
    };
  }

  const recorded = await recordCashSaleMovements(
    client,
    open.register,
    args.establishmentId,
    [
      {
        method: args.method,
        amount: args.plan.amount,
        card_type: args.cardType,
        card_brand: args.cardBrand,
        discount: args.discount,
        order_id: args.orderId,
        note: args.note,
      },
    ]
  );

  if (recorded.error) {
    return {
      registerId: null,
      warning: isCashRegisterSchemaMissing(recorded.error)
        ? CASH_REGISTER_MIGRATION_MESSAGE
        : `Pagamento registrado, mas falhou o lançamento no caixa: ${recorded.error}`,
    };
  }

  return { registerId: open.register.id, warning: null };
}

/**
 * Enfileira o cupom/ficha ESC/POS quando a venda é quitada (best-effort):
 * mesma fila automática do checkout (`lib/printQueue`), com TODAS as parcelas
 * no contexto do cupom. Sem setor habilitado/migração pendente nada é
 * enfileirado e o painel cai no `window.print()`.
 */
async function printSettledOrder(args: {
  establishmentId: string;
  orderId: string;
  includeKitchen: boolean;
  senha: string | null;
  channel: PdvServiceChannel;
  payments: PdvPartialPaymentLine[];
  cashWarning: string | null;
}): Promise<{ queued: boolean; warning: string | null }> {
  const totalChange = roundCurrency(
    args.payments.reduce((sum, p) => sum + (Number(p.change_amount) || 0), 0)
  );
  const totalReceived = roundCurrency(
    args.payments.reduce(
      (sum, p) => sum + (Number(p.amount) || 0) + (Number(p.change_amount) || 0),
      0
    )
  );

  try {
    const outcome = await enqueueAutoOrderPrintJobs({
      establishmentId: args.establishmentId,
      orderId: args.orderId,
      includeCounter: true,
      includeKitchen: args.includeKitchen,
      context: {
        senha: args.senha,
        service_channel: args.channel,
        payments: args.payments.map((payment) => ({
          method: payment.method,
          amount: payment.amount,
          card_type: payment.card_type,
          card_brand: payment.card_brand,
        })),
        received: totalReceived,
        change: totalChange,
        cash_warning: args.cashWarning,
      },
    });
    return { queued: outcome.queued > 0, warning: outcome.warning };
  } catch (error) {
    console.warn(
      "[pdv] Falha ao enfileirar impressão ESC/POS do pagamento parcial:",
      error
    );
    return {
      queued: false,
      warning: "Venda quitada, mas não foi possível enfileirar a impressão ESC/POS.",
    };
  }
}

/** Monta a resposta (`PdvPartialPaymentResult`) das duas ramificações do POST. */
function buildPartialResult(args: {
  orderId: string;
  orderNumber: string;
  senha: string | null;
  createdAt: string;
  status: OrderStatus;
  channel: PdvServiceChannel;
  tableId: string | null;
  tableLabel: string | null;
  customerName: string | null;
  customerPhone: string | null;
  address: PdvDeliveryAddress | null;
  notes: string | null;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  plan: PdvPartialPaymentPlan;
  method: InStorePaymentMethod;
  cardType: string | null;
  cardBrand: string | null;
  payments: PdvPartialPaymentLine[];
  paidTotal: number;
  remainingTotal: number;
  cash: { registerId: string | null; warning: string | null };
  print: { queued: boolean; warning: string | null };
  settleWarning: string | null;
}): PdvPartialPaymentResult {
  return {
    order_id: args.orderId,
    order_number: args.orderNumber,
    senha: args.senha,
    created_at: args.createdAt,
    status: args.status,
    service_channel: args.channel,
    table_id: args.tableId,
    table_label: args.tableLabel,
    delivery_type: pdvChannelDeliveryType(args.channel),
    customer_name: args.customerName,
    customer_phone: args.customerPhone,
    customer_address: args.address,
    notes: args.notes,
    subtotal: args.subtotal,
    discount: args.discount,
    delivery_fee: args.deliveryFee,
    total: args.total,
    payment_status: args.plan.settled && !args.settleWarning ? "pago" : "parcial",
    settled: args.plan.settled,
    paid_now: args.plan.amount,
    payment_method: args.method,
    card_type: args.cardType,
    card_brand: args.cardBrand,
    cash_received: args.plan.cashReceived,
    change: args.plan.change,
    paid_total: args.paidTotal,
    remaining_total: args.remainingTotal,
    payments: args.payments,
    cash_register_id: args.cash.registerId,
    cash_warning: args.cash.warning,
    print_queued: args.print.queued,
    print_warning: args.print.warning,
    settle_warning: args.settleWarning,
  };
}

/**
 * GET /api/pdv/payments?establishment_id=…
 *
 * Vendas do PDV com pagamento parcial em aberto (`payment_status = 'parcial'`),
 * da mais recente para a mais antiga. `migration_required: true` quando a
 * tabela de parcelas ainda não foi criada (o painel mostra o aviso).
 */
export async function GET(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  const params = new URL(request.url).searchParams;
  const resolved = await resolveMenuEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    params.get("establishment_id")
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
      { error: "Você não tem acesso ao PDV deste estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();

  // `counter_senha` é opcional (migração 20261221000001): sem a coluna a busca
  // é repetida sem ela e o cupom sai sem senha.
  const loadOrders = (fields: readonly string[]) =>
    adminClient
      .from("orders")
      .select(fields.join(", "))
      .eq("establishment_id", establishmentId)
      .eq("payment_status", "parcial")
      .order("created_at", { ascending: false })
      .limit(50);

  let query = await loadOrders(PARTIAL_ORDER_FIELDS_WITH_SENHA);
  if (query.error && /counter_senha/i.test(query.error.message ?? "")) {
    query = await loadOrders(PARTIAL_ORDER_FIELDS);
  }
  if (query.error) {
    return NextResponse.json(
      {
        error:
          query.error.message ?? "Falha ao carregar os pagamentos parciais.",
      },
      { status: 400 }
    );
  }

  const orders = ((query.data ?? []) as unknown) as PartialOrderRow[];
  if (orders.length === 0) {
    const empty: PdvPartialSalesResponse = { sales: [] };
    return NextResponse.json(empty, { status: 200 });
  }

  const loaded = await loadPartialPayments(
    adminClient,
    orders.map((order) => order.id)
  );
  if (loaded.missing) {
    const missing: PdvPartialSalesResponse = {
      sales: [],
      migration_required: true,
    };
    return NextResponse.json(missing, { status: 200 });
  }
  if (loaded.error) {
    return NextResponse.json({ error: loaded.error }, { status: 400 });
  }

  const sales: PdvPartialSale[] = [];
  for (const order of orders) {
    const rows = loaded.byOrder.get(order.id) ?? [];
    const total = roundCurrency(Number(order.total) || 0);
    const paid = sumPaid(rows);
    const remaining = roundCurrency(Math.max(0, total - paid));

    // Saldo zerado mas o pedido ficou como 'parcial' (ex.: falha na baixa):
    // tenta marcar como pago e tira da lista de abertos.
    if (remaining <= 0.005) {
      await markOrderPaid(
        adminClient,
        order.id,
        establishmentId,
        pickPrimaryPayment(rows)
      );
      continue;
    }

    const channel = normalizePdvServiceChannel(order.service_channel);
    sales.push({
      order_id: order.id,
      order_number: `#${order.id.slice(0, 8)}`,
      senha: order.counter_senha ?? null,
      created_at: order.created_at ?? new Date().toISOString(),
      status: (order.status as OrderStatus | null) ?? "pendente",
      service_channel: channel,
      table_id: order.table_id ?? null,
      table_label: order.table_label ?? null,
      delivery_type: pdvChannelDeliveryType(channel),
      customer_name: order.customer_name ?? null,
      customer_phone: order.customer_phone ?? null,
      customer_address: pdvChannelRequiresAddress(channel)
        ? readPdvAddress(order.customer_address)
        : null,
      notes: order.notes ?? null,
      subtotal: roundCurrency(Number(order.subtotal) || 0),
      discount: roundCurrency(Number(order.discount_amount) || 0),
      delivery_fee: roundCurrency(Number(order.delivery_fee) || 0),
      total,
      paid_total: paid,
      remaining_total: remaining,
      payments: rows.map(toPartialLine),
      items: Array.isArray(order.items) ? order.items : [],
    });
  }

  const response: PdvPartialSalesResponse = { sales };
  return NextResponse.json(response, { status: 200 });
}

/**
 * POST /api/pdv/payments — registra UMA parcela do pagamento parcial.
 *
 * Sem `order_id` cria a venda (mesmas regras do checkout) e grava a primeira
 * parcela; com `order_id` soma a parcela à venda aberta. Cada parcela entra no
 * caixa com a sua forma de pagamento; o pedido só vira `pago` quando o saldo
 * zera.
 */
export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: PdvPaymentBody;
  try {
    body = (await request.json()) as PdvPaymentBody;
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
      { error: "Você não tem acesso ao PDV deste estabelecimento." },
      { status: 403 }
    );
  }

  const adminClient = createAdminClient();

  // Migração pendente vira erro limpo ANTES de criar o pedido.
  const schemaError = await ensurePartialSchema(adminClient);
  if (schemaError) {
    return NextResponse.json({ error: schemaError }, { status: 400 });
  }

  // ---- Forma de pagamento desta parcela -------------------------------------
  const method = normalizeInStorePaymentMethod(body.payment_method);
  const cardType = inStoreCardType(method);
  const cardBrand = cardType
    ? normalizeCardBrandName(body.card_brand) ?? null
    : null;

  const orderIdInput = readText(body.order_id, 64);

  // ======================= Parcela de uma venda já aberta ====================
  if (orderIdInput) {
    const loadOrder = (fields: readonly string[]) =>
      adminClient
        .from("orders")
        .select(fields.join(", "))
        .eq("id", orderIdInput)
        .eq("establishment_id", establishmentId)
        .maybeSingle();

    let orderQuery = await loadOrder(PARTIAL_ORDER_FIELDS_WITH_SENHA);
    if (
      orderQuery.error &&
      /counter_senha/i.test(orderQuery.error.message ?? "")
    ) {
      orderQuery = await loadOrder(PARTIAL_ORDER_FIELDS);
    }
    if (orderQuery.error) {
      return NextResponse.json(
        { error: orderQuery.error.message ?? "Falha ao carregar a venda." },
        { status: 400 }
      );
    }
    if (!orderQuery.data) {
      return NextResponse.json(
        { error: "Venda não encontrada neste estabelecimento." },
        { status: 404 }
      );
    }
    const order = (orderQuery.data as unknown) as PartialOrderRow;

    const status = (order.payment_status ?? "").trim().toLowerCase();
    if (status === "pago") {
      return NextResponse.json(
        { error: "Esta venda já está totalmente paga." },
        { status: 400 }
      );
    }
    if (status !== "parcial") {
      return NextResponse.json(
        {
          error:
            'Esta venda não está em pagamento parcial. Inicie o recebimento no modo "Pagamento parcial / dividir".',
        },
        { status: 400 }
      );
    }

    const loaded = await loadPartialPayments(adminClient, [order.id]);
    if (loaded.missing) {
      return NextResponse.json(
        { error: PDV_PARTIAL_PAYMENTS_MIGRATION_MESSAGE },
        { status: 400 }
      );
    }
    if (loaded.error) {
      return NextResponse.json({ error: loaded.error }, { status: 400 });
    }
    const rows = loaded.byOrder.get(order.id) ?? [];

    const total = roundCurrency(Number(order.total) || 0);
    const subtotal = roundCurrency(Number(order.subtotal) || 0);
    const discount = roundCurrency(Number(order.discount_amount) || 0);
    const deliveryFee = roundCurrency(Number(order.delivery_fee) || 0);
    const paidBefore = sumPaid(rows);
    const remainingBefore = roundCurrency(Math.max(0, total - paidBefore));

    const plan = planPdvPartialPayment(
      {
        amount: body.amount,
        method: body.payment_method,
        cashReceived: body.cash_received,
      },
      remainingBefore
    );
    if (plan.error) {
      return NextResponse.json({ error: plan.error }, { status: 400 });
    }

    // A parcela é gravada ANTES do caixa: sem o registro em
    // `pdv_partial_payments` o saldo não muda, então o caixa não se move.
    const insertedRow = await insertPartialRow(adminClient, {
      establishmentId,
      orderId: order.id,
      plan,
      method,
      cardType,
      cardBrand,
    });
    if (!insertedRow.ok) return insertedRow.response;

    const channel = normalizePdvServiceChannel(order.service_channel);
    const cash = await recordPartialCash(adminClient, {
      establishmentId,
      orderId: order.id,
      plan,
      method,
      cardType,
      cardBrand,
      // Desconto da venda no primeiro movimento do pedido (não repete).
      discount: rows.length === 0 ? discount : 0,
      note: `Pagamento parcial PDV · ${pdvServiceChannelLabel(channel)} · #${order.id.slice(0, 8)}`,
    });

    const allRows = [...rows, insertedRow.row];
    const payments = allRows.map(toPartialLine);
    const paidTotal = roundCurrency(paidBefore + plan.amount);
    const remainingTotal = plan.settled
      ? 0
      : roundCurrency(Math.max(0, total - paidTotal));

    let settleWarning: string | null = null;
    if (plan.settled) {
      settleWarning = await markOrderPaid(
        adminClient,
        order.id,
        establishmentId,
        pickPrimaryPayment(allRows)
      );
    }

    const print = plan.settled
      ? await printSettledOrder({
          establishmentId,
          orderId: order.id,
          includeKitchen: (order.status ?? "") === "pendente",
          senha: order.counter_senha ?? null,
          channel,
          payments,
          cashWarning: cash.warning,
        })
      : { queued: false, warning: null };

    const result = buildPartialResult({
      orderId: order.id,
      orderNumber: `#${order.id.slice(0, 8)}`,
      senha: order.counter_senha ?? null,
      createdAt: order.created_at ?? new Date().toISOString(),
      status: (order.status as OrderStatus | null) ?? "pendente",
      channel,
      tableId: order.table_id ?? null,
      tableLabel: order.table_label ?? null,
      customerName: order.customer_name ?? null,
      customerPhone: order.customer_phone ?? null,
      address: pdvChannelRequiresAddress(channel)
        ? readPdvAddress(order.customer_address)
        : null,
      notes: order.notes ?? null,
      subtotal,
      discount,
      deliveryFee,
      total,
      plan,
      method,
      cardType,
      cardBrand,
      payments,
      paidTotal,
      remainingTotal,
      cash,
      print,
      settleWarning,
    });

    return NextResponse.json(result, { status: 200 });
  }

  // ======================= Primeira parcela (cria a venda) ===================
  const draftResult = await buildPdvOrderDraft(
    adminClient,
    establishmentId,
    body
  );
  if (!draftResult.ok) return draftResult.response;
  const draft = draftResult.draft;

  // Comanda da mesa fica para o fechamento (`payment_on_account`): o
  // recebimento dela é `POST /api/tables/payments`, não o pagamento parcial.
  if (draft.payOnAccount) {
    return NextResponse.json(
      {
        error:
          'Venda lançada na comanda da mesa é paga no fechamento da conta — desmarque "Lançar na comanda" para receber no PDV.',
      },
      { status: 400 }
    );
  }

  const plan = planPdvPartialPayment(
    {
      amount: body.amount,
      method: body.payment_method,
      cashReceived: body.cash_received,
    },
    draft.total
  );
  if (plan.error) {
    return NextResponse.json({ error: plan.error }, { status: 400 });
  }

  const insertedOrder = await insertPdvOrder(
    adminClient,
    establishmentId,
    draft,
    {
      paymentStatus: plan.settled ? "pago" : "parcial",
      paymentMethod: method,
      cardType,
      cardBrand,
      changeFor:
        plan.cashReceived !== null && plan.change > 0 ? plan.cashReceived : null,
    }
  );
  if (!insertedOrder.ok) return insertedOrder.response;
  const order = insertedOrder.order;

  const insertedRow = await insertPartialRow(adminClient, {
    establishmentId,
    orderId: order.id,
    plan,
    method,
    cardType,
    cardBrand,
  });
  if (!insertedRow.ok) {
    // Rollback best-effort: sem a parcela gravada o pedido não pode ficar
    // "parcial" sem recebimento (o caixa também ainda não foi movimentado).
    await adminClient
      .from("orders")
      .delete()
      .eq("id", order.id)
      .eq("establishment_id", establishmentId);
    // Mesa que estava livre antes da venda volta a ficar livre.
    if (draft.table && (draft.table.status ?? "livre") === "livre") {
      await adminClient
        .from("restaurant_tables")
        .update({
          status: "livre",
          session_started_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", draft.table.id)
        .eq("establishment_id", establishmentId);
    }
    return insertedRow.response;
  }

  const payments = [toPartialLine(insertedRow.row)];
  const cash = await recordPartialCash(adminClient, {
    establishmentId,
    orderId: order.id,
    plan,
    method,
    cardType,
    cardBrand,
    // Primeira parcela: o desconto da venda entra neste movimento.
    discount: draft.discount,
    note: `Pagamento parcial PDV · ${pdvServiceChannelLabel(draft.channel)}${
      order.senha ? ` · senha ${order.senha}` : ""
    } · ${order.number}`,
  });

  const print = plan.settled
    ? await printSettledOrder({
        establishmentId,
        orderId: order.id,
        includeKitchen: draft.sendToKitchen,
        senha: order.senha,
        channel: draft.channel,
        payments,
        cashWarning: cash.warning,
      })
    : { queued: false, warning: null };

  const result = buildPartialResult({
    orderId: order.id,
    orderNumber: order.number,
    senha: order.senha,
    createdAt: order.createdAt,
    status: order.status,
    channel: draft.channel,
    tableId: draft.table?.id ?? null,
    tableLabel: draft.table?.label ?? null,
    customerName: draft.customerName,
    customerPhone: draft.customerPhone || null,
    address: draft.address,
    notes: draft.notes || null,
    subtotal: draft.subtotal,
    discount: draft.discount,
    deliveryFee: draft.deliveryFee,
    total: draft.total,
    plan,
    method,
    cardType,
    cardBrand,
    payments,
    paidTotal: plan.amount,
    remainingTotal: plan.settled ? 0 : plan.remainingAfter,
    cash,
    print,
    settleWarning: null,
  });

  return NextResponse.json(result, { status: 201 });
}
