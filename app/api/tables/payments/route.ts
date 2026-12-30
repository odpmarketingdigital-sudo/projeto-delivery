import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { requireMenuAccess, canManageEstablishment } from "@/lib/supabase/menuGuard";
import { fetchOpenCashRegister, recordCashSaleMovements } from "@/lib/cashRegister";
import {
  normalizeInStorePaymentMethod,
  inStoreCardType,
  type InStorePaymentMethod,
} from "@/lib/paymentLabels";
import { normalizeCardBrandName } from "@/lib/cardBrands";
import { roundCurrency } from "@/lib/pdv";
import { belongsToTableSession } from "@/lib/tableSession";
import { computeServiceFee } from "@/lib/tableBillSplit";
import { fetchEstablishmentServiceFeePercent } from "@/lib/tableServiceFee";
import {
  lineTotalOf,
  normalizeProductUnit,
  normalizeQuantity,
  PRODUCT_UNIT_LABELS,
} from "@/lib/units";

/**
 * POST /api/tables/payments
 *
 * Recebe um pagamento PARCIAL (ou o fechamento) da comanda de uma mesa:
 * total, por item/quantidade, valor livre ou cota da divisão por pessoa.
 * Lança o valor no caixa (best-effort) e só libera a mesa quando o saldo zera.
 *
 * Taxa de garçom (opcional, migração 20261219000001): quando o corpo traz
 * `service_fee_applied: true`, a taxa é calculada sobre o consumo recebido
 * usando o percentual configurado na loja (`establishments.service_fee_percent`)
 * e entra POR FORA do `amount` — o saldo da comanda (`paid_total`/
 * `remaining_total`) continua medindo só o consumo, enquanto a gaveta recebe
 * `amount + service_fee_amount`. A linha gravada em `table_session_payments`
 * registra se a taxa foi cobrada, o percentual e o valor
 * (`service_fee_applied`, `service_fee_percent`, `service_fee_amount`).
 */

interface PaymentItemInput {
  order_id?: unknown;
  item_index?: unknown;
  quantity?: unknown;
}

interface PaymentBody {
  table_id?: unknown;
  payment_method?: unknown;
  amount?: unknown;
  cash_received?: unknown;
  card_brand?: unknown;
  items?: unknown;
  /** `true` quando o operador ligou "Cobrar taxa de garçom" neste recebimento. */
  service_fee_applied?: unknown;
  /** Percentual usado no preview do painel (conferência contra a loja). */
  service_fee_percent?: unknown;
  /** Taxa calculada no preview do painel (conferência contra o servidor). */
  service_fee_amount?: unknown;
}

interface SessionOrderRow {
  id: string;
  status?: string | null;
  payment_status?: string | null;
  total?: number | string | null;
  created_at?: string | null;
  payment_method?: string | null;
  items?: Array<{
    name?: string;
    quantity?: number;
    /** Unidade gravada no pedido (`un` para pedidos antigos). */
    unit_type?: string | null;
    unit_price?: number;
    line_total?: number;
  }> | null;
}

interface PartialPaymentRow {
  order_id: string;
  item_index: number | null;
  quantity: number | null;
  amount: number | string | null;
}

function isMissingSchemaError(message: string | undefined): boolean {
  return /does not exist|could not find|schema cache/i.test(message ?? "");
}

/**
 * Arredonda quantidades para a precisão da coluna (`numeric(12,3)`, migração
 * 20261227000002) — evita `1.1 - 0.3 = 0.8000000000000001` no saldo do item.
 */
function roundQuantity(value: number): number {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

export async function POST(request: Request) {
  const guard = await requireMenuAccess();
  if (!guard.ok) return guard.response;

  let body: PaymentBody;
  try {
    body = (await request.json()) as PaymentBody;
  } catch {
    return NextResponse.json(
      { error: "Corpo da requisição inválido (JSON esperado)." },
      { status: 400 }
    );
  }

  const tableId = typeof body.table_id === "string" ? body.table_id.trim() : "";
  if (!tableId) {
    return NextResponse.json({ error: "Informe a mesa (table_id)." }, { status: 400 });
  }

  const adminClient = createAdminClient();

  const { data: tableData, error: tableError } = await adminClient
    .from("restaurant_tables")
    .select("*")
    .eq("id", tableId)
    .maybeSingle();

  if (tableError) {
    if (isMissingSchemaError(tableError.message)) {
      return NextResponse.json(
        { error: "As mesas ainda não foram migradas neste banco." },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: tableError.message }, { status: 400 });
  }
  if (!tableData) {
    return NextResponse.json({ error: "Mesa não encontrada." }, { status: 404 });
  }

  const table = tableData as {
    id: string;
    establishment_id: string;
    label: string;
    session_started_at: string | null;
  };

  const allowed = await canManageEstablishment(
    guard.user.id,
    guard.isSuperAdmin,
    table.establishment_id
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Você não tem acesso às mesas deste estabelecimento." },
      { status: 403 }
    );
  }

  // ---- Comanda da sessão (mesma regra de GET /api/tables/session) ----------
  const { data: sessionOrders, error: ordersError } = await adminClient
    .from("orders")
    .select("id, status, payment_status, total, created_at, payment_method, items")
    .eq("table_id", tableId);

  if (ordersError) {
    if (isMissingSchemaError(ordersError.message)) {
      return NextResponse.json(
        { error: "A tabela de pedidos ainda não foi migrada neste banco." },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: ordersError.message }, { status: 400 });
  }

  const orders = ((sessionOrders ?? []) as SessionOrderRow[]).filter((order) =>
    belongsToTableSession(order, table.session_started_at)
  );
  const orderIds = orders.map((order) => order.id);
  if (orderIds.length === 0) {
    return NextResponse.json(
      { error: "Esta mesa não tem consumo em aberto." },
      { status: 400 }
    );
  }


  // Pagamentos parciais já registrados nesta sessão.
  const { data: partialData, error: partialError } = await adminClient
    .from("table_session_payments")
    .select("order_id, item_index, quantity, amount")
    .eq("table_id", tableId)
    .in("order_id", orderIds);

  if (partialError) {
    if (isMissingSchemaError(partialError.message)) {
      return NextResponse.json(
        {
          error:
            "Execute a migração 20261207000001_create_table_session_payments.sql para habilitar pagamentos parciais.",
        },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: partialError.message }, { status: 400 });
  }
  const partials = (partialData ?? []) as PartialPaymentRow[];

  // Saldo por pedido: pedido marcado como `pago` tem saldo zero; nos demais,
  // o parcial pago é a soma das linhas de `table_session_payments`.
  const partialByOrder = new Map<string, PartialPaymentRow[]>();
  for (const row of partials) {
    const list = partialByOrder.get(row.order_id) ?? [];
    list.push(row);
    partialByOrder.set(row.order_id, list);
  }

  const orderPaidAmount = (order: SessionOrderRow): number => {
    const total = roundCurrency(Number(order.total) || 0);
    if ((order.payment_status ?? "").trim().toLowerCase() === "pago") return total;
    const rows = partialByOrder.get(order.id) ?? [];
    const sum = rows.reduce((acc, row) => acc + (Number(row.amount) || 0), 0);
    return Math.min(total, roundCurrency(sum));
  };

  const totalAmount = roundCurrency(
    orders.reduce((sum, order) => sum + (Number(order.total) || 0), 0)
  );
  const alreadyPaid = roundCurrency(
    orders.reduce((sum, order) => sum + orderPaidAmount(order), 0)
  );
  const unpaid = roundCurrency(Math.max(0, totalAmount - alreadyPaid));
  if (unpaid <= 0) {
    return NextResponse.json(
      { error: "A conta desta mesa já está totalmente recebida." },
      { status: 400 }
    );
  }

  const method: InStorePaymentMethod = normalizeInStorePaymentMethod(
    body.payment_method
  );



  // ---- Validação dos itens (pagamento por item) ---------------------------
  const rawItems = Array.isArray(body.items)
    ? (body.items as PaymentItemInput[])
    : null;
  const itemPayments: Array<{
    orderId: string;
    itemIndex: number;
    quantity: number;
    amount: number;
  }> = [];

  if (rawItems && rawItems.length > 0) {
    const seen = new Set<string>();
    for (const raw of rawItems) {
      const orderId = typeof raw.order_id === "string" ? raw.order_id.trim() : "";
      const itemIndex = Number(raw.item_index);
      const order = orders.find((candidate) => candidate.id === orderId);
      if (!order || !Number.isInteger(itemIndex) || itemIndex < 0) {
        return NextResponse.json(
          { error: "Item de pagamento inválido." },
          { status: 400 }
        );
      }
      const key = `${orderId}:${itemIndex}`;
      if (seen.has(key)) {
        return NextResponse.json(
          { error: "O mesmo item foi enviado mais de uma vez." },
          { status: 400 }
        );
      }
      seen.add(key);
      const items = Array.isArray(order.items) ? order.items : [];
      const item = items[itemIndex];
      if (!item) {
        return NextResponse.json(
          { error: "Item não encontrado no pedido." },
          { status: 400 }
        );
      }

      // Unidade gravada no pedido (`un` para pedidos antigos): a quantidade
      // recebida é decimal em peso/volume (`kg`/`g`/`l`/`ml`) e inteira em `un`.
      const unitType = normalizeProductUnit(item.unit_type);
      const quantity = normalizeQuantity(raw.quantity, unitType);
      if (quantity === null) {
        return NextResponse.json(
          {
            error:
              unitType === "un"
                ? "Item de pagamento inválido."
                : `Quantidade inválida para "${item.name ?? ""}" (informe em ${PRODUCT_UNIT_LABELS[unitType]}).`,
          },
          { status: 400 }
        );
      }

      const itemQty = normalizeQuantity(item.quantity, unitType) ?? 1;
      const lineTotal = Number(item.line_total);
      const unitPrice = roundCurrency(
        Number.isFinite(lineTotal) && lineTotal > 0
          ? lineTotal / itemQty
          : Number(item.unit_price) || 0
      );
      const alreadyQty = (partialByOrder.get(orderId) ?? [])
        .filter((row) => row.item_index === itemIndex)
        .reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
      const remainingQty = Math.max(0, roundQuantity(itemQty - alreadyQty));
      if (quantity > remainingQty) {
        return NextResponse.json(
          { error: `Quantidade maior que o saldo do item "${item.name ?? ""}".` },
          { status: 400 }
        );
      }
      itemPayments.push({
        orderId,
        itemIndex,
        quantity,
        amount: lineTotalOf(quantity, unitPrice),
      });
    }
    if (itemPayments.length === 0) {
      return NextResponse.json(
        { error: "Selecione ao menos um item." },
        { status: 400 }
      );
    }
  }

  const requestedAmount =
    itemPayments.length > 0
      ? roundCurrency(itemPayments.reduce((sum, entry) => sum + entry.amount, 0))
      : roundCurrency(Number(body.amount) || 0);

  if (requestedAmount <= 0) {
    return NextResponse.json(
      { error: "Informe um valor de pagamento maior que zero." },
      { status: 400 }
    );
  }
  if (requestedAmount > unpaid + 0.005) {
    return NextResponse.json(
      {
        error: `O valor recebido (${requestedAmount.toFixed(2)}) excede o saldo de ${unpaid.toFixed(2)}.`,
      },
      { status: 400 }
    );
  }

  // ---- Taxa de garçom (opcional, decidida neste recebimento) ---------------
  // O percentual efetivo é SEMPRE o configurado na loja agora: se o painel
  // mandou outro percentual/valor, o pagamento é recusado para o operador
  // reabrir o recebimento com o valor vigente (evita cobrar taxa diferente da
  // configurada, inclusive quando a taxa foi desativada no meio do turno).
  const feeRequested = body.service_fee_applied === true;
  const configuredFeePercent = feeRequested
    ? await fetchEstablishmentServiceFeePercent(table.establishment_id)
    : 0;
  const serviceFeeAmount = feeRequested
    ? computeServiceFee(requestedAmount, configuredFeePercent)
    : 0;
  if (feeRequested) {
    const sentPercent = body.service_fee_percent;
    const sentAmount = body.service_fee_amount;
    const percentMismatch =
      sentPercent !== undefined &&
      sentPercent !== null &&
      (!Number.isFinite(Number(sentPercent)) ||
        Math.abs(Number(sentPercent) - configuredFeePercent) > 0.005);
    const amountMismatch =
      sentAmount !== undefined &&
      sentAmount !== null &&
      (!Number.isFinite(Number(sentAmount)) ||
        Math.abs(Number(sentAmount) - serviceFeeAmount) > 0.005);
    if (percentMismatch || amountMismatch) {
      return NextResponse.json(
        {
          error: `A taxa de garçom da loja mudou (${configuredFeePercent}% agora). Feche e reabra o recebimento da mesa.`,
        },
        { status: 400 }
      );
    }
  }
  /** `true` quando a taxa realmente entra neste pagamento (percentual > 0). */
  const serviceFeeCharged = feeRequested && serviceFeeAmount > 0;
  /** Total que o cliente paga agora: consumo + taxa (quando cobrada). */
  const totalReceived = roundCurrency(requestedAmount + serviceFeeAmount);

  const cashReceived =
    method === "dinheiro" && Number(body.cash_received) > 0
      ? roundCurrency(Number(body.cash_received))
      : null;
  if (cashReceived !== null && cashReceived < totalReceived - 0.005) {
    return NextResponse.json(
      {
        error: serviceFeeCharged
          ? "O dinheiro entregue é menor que o total a receber (consumo + taxa de garçom)."
          : "O dinheiro entregue é menor que o valor recebido.",
      },
      { status: 400 }
    );
  }
  const changeAmount =
    cashReceived !== null
      ? roundCurrency(Math.max(0, cashReceived - totalReceived))
      : null;

  // ---- Distribui o valor nos pedidos e grava as linhas parciais ------------
  const rowsToInsert: Array<Record<string, unknown>> = [];

  if (itemPayments.length > 0) {
    for (const entry of itemPayments) {
      rowsToInsert.push({
        order_id: entry.orderId,
        item_index: entry.itemIndex,
        quantity: entry.quantity,
        amount: entry.amount,
      });
    }
  } else {
    // Valor livre/total/cota: abate pedido por pedido (na ordem da comanda)
    // até esgotar o valor recebido.
    let left = requestedAmount;
    for (const order of orders) {
      if (left <= 0) break;
      const orderTotal = roundCurrency(Number(order.total) || 0);
      const paid = orderPaidAmount(order);
      const orderRemaining = roundCurrency(Math.max(0, orderTotal - paid));
      if (orderRemaining <= 0) continue;
      const take = Math.min(orderRemaining, roundCurrency(left));
      rowsToInsert.push({
        order_id: order.id,
        item_index: null,
        quantity: null,
        amount: take,
      });
      left = roundCurrency(left - take);
    }
    if (left > 0.005) {
      return NextResponse.json(
        { error: "Não foi possível distribuir o valor entre os pedidos da comanda." },
        { status: 400 }
      );
    }
  }

  const cardType = inStoreCardType(method);
  const cardBrand = cardType ? normalizeCardBrandName(body.card_brand) : null;

  // Colunas da taxa de garçom (migração 20261219000001): gravadas apenas na
  // primeira linha do recebimento, que é a que concentra `cash_received`/
  // `change_amount`; as demais linhas do mesmo pagamento ficam com os defaults
  // (`service_fee_applied = false`, `service_fee_amount = 0`).
  const serviceFeeColumns = serviceFeeCharged
    ? {
        service_fee_applied: true,
        service_fee_percent: configuredFeePercent,
        service_fee_amount: serviceFeeAmount,
      }
    : {};

  const buildPaymentRows = (includeServiceFee: boolean) =>
    rowsToInsert.map((row, index) => ({
      establishment_id: table.establishment_id,
      table_id: tableId,
      ...row,
      payment_method: method,
      card_brand: cardBrand,
      cash_received: index === 0 ? cashReceived : null,
      change_amount: index === 0 ? changeAmount : null,
      ...(includeServiceFee && index === 0 ? serviceFeeColumns : {}),
    }));

  let insertResult = await adminClient
    .from("table_session_payments")
    .insert(buildPaymentRows(serviceFeeCharged));

  // Base ainda sem a migração da taxa: grava o pagamento sem as colunas novas
  // (a taxa cobrada continua no caixa, mas não fica registrada na comanda).
  if (
    insertResult.error &&
    serviceFeeCharged &&
    /service_fee_/i.test(insertResult.error.message ?? "")
  ) {
    insertResult = await adminClient
      .from("table_session_payments")
      .insert(buildPaymentRows(false));
  }

  if (insertResult.error) {
    if (isMissingSchemaError(insertResult.error.message)) {
      return NextResponse.json(
        {
          error:
            "Execute a migração 20261207000001_create_table_session_payments.sql para habilitar pagamentos parciais.",
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: insertResult.error.message ?? "Falha ao registrar o pagamento." },
      { status: 400 }
    );
  }

  // ---- Caixa (best-effort) -------------------------------------------------
  let cashMovements = 0;
  const open = await fetchOpenCashRegister(adminClient, table.establishment_id);
  if (open.register) {
    const firstOrderId = rowsToInsert[0]?.order_id;
    // A gaveta recebe o total pago pelo cliente: consumo + taxa de garçom.
    const serviceFeeNote = serviceFeeCharged
      ? ` · inclui taxa de garçom ${configuredFeePercent}% (R$ ${serviceFeeAmount
          .toFixed(2)
          .replace(".", ",")})`
      : "";
    const recorded = await recordCashSaleMovements(
      adminClient,
      open.register,
      table.establishment_id,
      [
        {
          method,
          amount: totalReceived,
          order_id: typeof firstOrderId === "string" ? firstOrderId : null,
          note: `Pagamento parcial · ${table.label}${serviceFeeNote}`,
          card_type: cardType,
          card_brand: cardBrand,
        },
      ]
    );
    if (!recorded.error) cashMovements = 1;
  }

  // ---- Novo saldo e fechamento automático ----------------------------------
  const newPaid = roundCurrency(alreadyPaid + requestedAmount);
  const remaining = roundCurrency(Math.max(0, totalAmount - newPaid));
  const settled = remaining <= 0.005;
  let ordersClosed = 0;

  if (settled) {
    const stillOpenIds = orders
      .filter(
        (order) => (order.payment_status ?? "").trim().toLowerCase() !== "pago"
      )
      .map((order) => order.id);

    if (stillOpenIds.length > 0) {
      await adminClient
        .from("orders")
        .update({ payment_status: "pago", payment_method: method })
        .in("id", stillOpenIds);
    }
    await adminClient
      .from("orders")
      .update({ status: "finalizado" })
      .in("id", orders.map((order) => order.id));

    await adminClient
      .from("restaurant_tables")
      .update({ status: "livre", session_started_at: null })
      .eq("id", tableId);
    ordersClosed = stillOpenIds.length;
  } else {
    await adminClient
      .from("restaurant_tables")
      .update({ status: "ocupada" })
      .eq("id", tableId);
  }

  return NextResponse.json({
    ok: true,
    paid_now: requestedAmount,
    service_fee_applied: serviceFeeCharged,
    service_fee_percent: serviceFeeCharged ? configuredFeePercent : 0,
    service_fee_amount: serviceFeeAmount,
    total_received: totalReceived,
    paid_total: newPaid,
    remaining_total: remaining,
    settled,
    change: changeAmount,
    cash_received: cashReceived,
    cash_movements: cashMovements,
    payment_method: method,
    card_brand: cardBrand,
    orders_closed: ordersClosed,
  });
}

